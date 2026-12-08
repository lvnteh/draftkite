// src/db.js
const fs = require('fs');
const path = require('path');
const { Pool } = require('pg');
const { nanoid } = require('nanoid');
const config = require('./config');

let _pool = null;

// Schema lifecycle (2026-12 baseline):
//   1. BASELINE_SQL (src/schema/baseline.sql) — the full current schema, all
//      IF NOT EXISTS. Applied once per database and recorded in schema_migrations
//      as BASELINE_ID; already-initialized databases (built by the former
//      ALTER-chain) are structurally identical, so applying it there is a no-op.
//   2. MIGRATIONS — ordered, append-only list of {id, sql} for FUTURE changes.
//      Each runs once, in its own transaction, and is recorded by id. Never edit
//      or reorder an entry once shipped; never edit baseline.sql for a change
//      that existing databases need (add a migration instead).
// Everything runs on one dedicated connection holding a Postgres advisory lock,
// so concurrent boots (multi-replica deploys, parallel Jest workers) serialize.
// schema_migrations is the pre-existing ledger (name TEXT PK, applied_at TEXT);
// migration ids live in its `name` column.
const BASELINE_SQL = fs.readFileSync(path.join(__dirname, 'schema', 'baseline.sql'), 'utf8');
const BASELINE_ID = 'baseline-2026-12';
const MIGRATIONS = [
  // { id: '2027-01-01-example', sql: 'ALTER TABLE ... ;' },
];
const SCHEMA_LOCK_KEY = 91537; // same key the previous init used (rolling deploys stay serialized)

// TLS for managed Postgres: off for localhost / PGSSLMODE=disable. When a CA is
// supplied (DATABASE_CA_CERT = PEM text or a file path, or PGSSLROOTCERT = file
// path) the server certificate is verified; otherwise encryption without
// verification (rejectUnauthorized: false), as before.
function sslConfig(url) {
  const isLocal = /@(localhost|127\.0\.0\.1)[:/]/.test(url) || process.env.PGSSLMODE === 'disable';
  if (isLocal) return false;
  const raw = process.env.DATABASE_CA_CERT || '';
  let ca = null;
  if (raw.includes('-----BEGIN')) ca = raw.replace(/\\n/g, '\n');
  else if (raw) ca = fs.readFileSync(raw, 'utf8');
  else if (process.env.PGSSLROOTCERT) ca = fs.readFileSync(process.env.PGSSLROOTCERT, 'utf8');
  return ca ? { ca, rejectUnauthorized: true } : { rejectUnauthorized: false };
}

async function initDb() {
  if (!_pool) {
    const url = config.databaseUrl || '';
    _pool = new Pool({
      connectionString: config.databaseUrl,
      ssl: sslConfig(url),
      connectionTimeoutMillis: 10000,
    });

    // Managed Postgres (Railway) can accept the app before the DB is reachable,
    // producing an ETIMEDOUT on the first connect that would otherwise crash the
    // boot (server.js exits on initDb failure). Retry the initial connection with
    // linear backoff so a slow-starting DB self-heals instead of crash-looping.
    let lastErr;
    for (let attempt = 1; attempt <= 10; attempt++) {
      try {
        const client = await _pool.connect();
        client.release();
        lastErr = null;
        break;
      } catch (err) {
        lastErr = err;
        const waitMs = Math.min(attempt * 1000, 5000);
        console.warn(`initDb: Postgres not ready (attempt ${attempt}/10): ${err.code || err.message}; retrying in ${waitMs}ms`);
        await new Promise((r) => setTimeout(r, waitMs));
      }
    }
    if (lastErr) throw lastErr;
  }

  const client = await _pool.connect();
  try {
    await client.query('SELECT pg_advisory_lock($1)', [SCHEMA_LOCK_KEY]);
    await client.query(`CREATE TABLE IF NOT EXISTS schema_migrations (name TEXT PRIMARY KEY, applied_at TEXT)`);
    const { rows } = await client.query('SELECT name FROM schema_migrations');
    const applied = new Set(rows.map((r) => r.name));

    for (const m of [{ id: BASELINE_ID, sql: BASELINE_SQL }, ...MIGRATIONS]) {
      if (applied.has(m.id)) continue;
      await client.query('BEGIN');
      try {
        await client.query(m.sql);
        await client.query(
          'INSERT INTO schema_migrations (name, applied_at) VALUES ($1, $2)',
          [m.id, new Date().toISOString()]);
        await client.query('COMMIT');
      } catch (e) {
        await client.query('ROLLBACK');
        throw new Error(`initDb: migration ${m.id} failed: ${e.message}`, { cause: e });
      }
    }

    await seedEnvAdmin(client);
  } finally {
    // Always release the advisory lock on the same connection that took it.
    await client.query('SELECT pg_advisory_unlock($1)', [SCHEMA_LOCK_KEY]).catch(() => {});
    client.release();
  }

  return _pool;
}

// First-boot bootstrap: seed the env admin as the first user, only while the
// users table is empty (a no-op on every later boot).
async function seedEnvAdmin(db) {
  if (!config.adminEmail || !config.adminPasswordHash) return;
  await db.query(
    `INSERT INTO users (id, email, password_hash, created_at)
     SELECT $1, $2, $3, $4
     WHERE NOT EXISTS (SELECT 1 FROM users)`,
    [nanoid(12), config.adminEmail.trim().toLowerCase(), config.adminPasswordHash, new Date().toISOString()]
  );
}

function getDb() {
  if (!_pool) throw new Error('Database not initialized. Call initDb() first.');
  return _pool;
}

async function closeDb() {
  if (_pool) {
    await _pool.end();
    _pool = null;
  }
}

async function seedDevUser() {
  // In dev mode: ensure a dev user + org exists so the auto-auth middleware
  // can reference valid IDs. Runs once on startup (idempotent).
  if (process.env.NODE_ENV === 'production') return;

  const devUserId = 'dev-user-12345';
  const devOrgId = 'dev-org-12345';

  try {
    // Insert dev user if it doesn't exist.
    await _pool.query(
      `INSERT INTO users (id, email, password_hash, created_at)
       VALUES ($1, $2, $3, $4) ON CONFLICT DO NOTHING`,
      [devUserId, 'dev@sap.com', 'dev-hash', new Date().toISOString()]
    );

    // Insert dev org if it doesn't exist.
    await _pool.query(
      `INSERT INTO organizations (id, name, created_at)
       VALUES ($1, $2, $3) ON CONFLICT DO NOTHING`,
      [devOrgId, 'Dev Organization', new Date().toISOString()]
    );

    // Add dev user to dev org as admin (idempotent).
    await _pool.query(
      `INSERT INTO org_memberships (id, org_id, user_id, role, created_at)
       VALUES ($1, $2, $3, 'admin', $4) ON CONFLICT DO NOTHING`,
      [`m_dev_${devUserId}`, devOrgId, devUserId, new Date().toISOString()]
    );
  } catch (err) {
    console.error('Warning: Failed to seed dev user:', err.message);
  }
}

// Test-isolation helper: wipe all DATA tables (not schema_migrations, which is
// migration bookkeeping) in one FK-safe TRUNCATE. RESTART IDENTITY resets the
// SERIAL sequences on access_log/nav_events; CASCADE lets the single statement
// truncate the whole FK graph regardless of ordering. No-ops if there is no pool
// so callers don't need to guard on initialization order.
async function cleanDb() {
  if (!_pool) return;
  await _pool.query(`
    TRUNCATE TABLE comments, prototype_version_threads, prototype_versions, prototypes, allowlist,
                   access_log, nav_events, explanations, api_tokens,
                   org_invitations, storage_cleanup_queue,
                   reviewer_grants, reviewer_sessions,
                   reviewer_invitation_events, reviewer_invitations,
                   account_security_events, account_sessions,
                   api_operations,
                   review_brief_dismissals, prototype_version_briefs, review_brief_revisions,
                   org_memberships, organizations, users
    RESTART IDENTITY CASCADE
  `);
}

module.exports = { initDb, getDb, closeDb, cleanDb, seedDevUser };
