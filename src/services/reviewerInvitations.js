// src/services/reviewerInvitations.js
// Lifecycle + status service for PERSONAL reviewer invitations (2026-11-30 plan).
//
// An invitation binds ONE normalized email to ONE prototype. A raw link secret
// authorizes entry as that reviewer; the email gate confirms intent. This module
// owns: issuing, repeat-copy (encrypted recovery), extend, replace, revoke,
// reissue, archive-expired, status computation, and the audit trail. Delivery
// and admin routes call these; they never touch the tables directly.
//
// SECURITY INVARIANTS enforced here (not left to callers):
//   - The raw secret never persists in clear. token_hash (SHA-256) is for lookup;
//     secret_enc (AES-256-GCM) is the only reversible copy and is nulled on
//     revoke/archive so a retired link can neither be matched nor recovered.
//   - credential_version is bumped by replace/reissue ONLY; a grant minted on an
//     old version fails its next check (see reviewerSessions). Extend changes the
//     expiry + row_revision but NOT credential_version, so live sessions survive.
//   - row_revision is bumped by every mutation; admin actions pass the revision
//     they saw and a mismatch is a 409 (stale-action guard) — no double rotation.
//   - Every management call takes the authenticated actor + explicit prototype,
//     runs under a per-invitation advisory lock, and writes an audit event.
//   - Status is COMPUTED from stored timestamps + server now (no expiry job):
//     archived > revoked > expired(now > expires_at) > active.
const crypto = require('crypto');
const { nanoid } = require('nanoid');
const { getDb } = require('../db');
const invitationCrypto = require('./invitationCrypto');
const orgs = require('./orgs');

// Fixed advisory-lock namespace for per-invitation serialization. hashtextextended
// isn't portable, so we fold a stable hash of the invitation id into two int4s and
// use pg_advisory_xact_lock(int4, int4) inside the transaction.
function lockKeysFor(invitationId) {
  const h = crypto.createHash('sha256').update(String(invitationId)).digest();
  // two signed 32-bit ints
  const a = h.readInt32BE(0);
  const b = h.readInt32BE(4);
  return [a, b];
}

const DEFAULT_WINDOW_DAYS = 14;

function nowIso() { return new Date().toISOString(); }
function daysFromNowIso(days) { return new Date(Date.now() + days * 86400000).toISOString(); }

// Compute a display status from the stored row + server time. Does NOT mutate.
//   archived   : status === 'archived'
//   revoked    : status === 'revoked'
//   expired    : active row whose expires_at is in the past
//   active     : otherwise
// The Expired *filter/count* (see listForOrg) includes a row that is BOTH past
// expiry AND revoked — but the single status label here is revoked-wins for a
// revoked row, because a revoked link is dead regardless of its clock. Callers
// that build the expired cleanup set use `isExpiredUnarchived` instead.
function computeStatus(row, now = Date.now()) {
  if (!row) return null;
  if (row.status === 'archived') return 'archived';
  if (row.status === 'revoked') return 'revoked';
  if (new Date(row.expires_at).getTime() < now) return 'expired';
  return 'active';
}

// Cleanup-eligibility: an unarchived row whose expiry has passed, EVEN if it also
// carries a revoked timestamp (the plan: the Expired set includes revoked+past).
function isExpiredUnarchived(row, now = Date.now()) {
  if (!row || row.status === 'archived') return false;
  return new Date(row.expires_at).getTime() < now;
}

function generateSecret() {
  // >=256 bits of randomness, url-safe.
  return crypto.randomBytes(32).toString('base64url');
}
function hashSecret(secret) {
  return crypto.createHash('sha256').update(String(secret)).digest('hex');
}

// Build the public link path for an invitation + raw secret. Callers prepend the
// origin. The secret rides in the path (not a query) so it is never logged by
// default access logs that strip query strings, and is covered by no-referrer.
function linkPath(invitationId, secret) {
  return `/review/${invitationId}/link/${secret}`;
}

async function recordEvent(db, invitationId, event, actorUserId, detail) {
  await db.query(
    `INSERT INTO reviewer_invitation_events (id, invitation_id, event, actor_user_id, detail, created_at)
     VALUES ($1,$2,$3,$4,$5,$6)`,
    [nanoid(12), invitationId, event, actorUserId || null, detail ? JSON.stringify(detail) : null, nowIso()]);
}

// Run `fn(client)` inside a transaction holding the per-invitation advisory lock.
// Serializes issue/extend/replace/revoke/archive/reissue against each other.
async function withInvitationLock(invitationId, fn) {
  const client = await getDb().connect();
  try {
    await client.query('BEGIN');
    const [a, b] = lockKeysFor(invitationId);
    await client.query('SELECT pg_advisory_xact_lock($1,$2)', [a, b]);
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (e) {
    try { await client.query('ROLLBACK'); } catch { /* ignore */ }
    throw e;
  } finally {
    client.release();
  }
}

// A typed stale-action conflict (caller maps to HTTP 409).
class StaleActionError extends Error {
  constructor(message) { super(message || 'The invitation changed since you loaded it.'); this.name = 'StaleActionError'; this.code = 'STALE_ACTION'; }
}
class NotFoundError extends Error {
  constructor(message) { super(message || 'Invitation not found.'); this.name = 'NotFoundError'; this.code = 'NOT_FOUND'; }
}
class ConflictError extends Error {
  constructor(message) { super(message || 'Conflict.'); this.name = 'ConflictError'; this.code = 'CONFLICT'; }
}

// --- Issue / find --------------------------------------------------------------

// Create (or adopt) the single managed invitation for (prototypeId, email) and
// return { invitation, secret } with a FRESH secret. The RAW secret is returned
// exactly once here (and via copy()); it is never persisted in clear.
//
// Behavior for an already-active managed row (plan §4): do NOT silently rotate —
// return the existing row WITHOUT a secret (caller then offers Copy). A caller
// wanting a new credential uses replace(). A revoked (non-archived) managed row
// blocks a plain issue; the caller must reissue() deliberately.
//
// `email` is normalized here. The partial unique index guarantees at most one
// non-archived row per prototype+email, so a concurrent duplicate create collides
// (23505) → surfaced as ConflictError (caller treats as "already exists, Copy").
async function issue(db, { prototypeId, email, actorUserId, windowDays }) {
  invitationCrypto.assertConfigured();
  const norm = orgs.normalizeEmail(email);
  if (!prototypeId || !norm) throw new ConflictError('prototypeId and email are required.');

  // Existing managed row?
  const { rows: existing } = await db.query(
    `SELECT * FROM reviewer_invitations
      WHERE prototype_id = $1 AND LOWER(email) = $2 AND status <> 'archived'
      LIMIT 1`, [prototypeId, norm]);
  if (existing[0]) {
    const row = existing[0];
    if (row.status === 'revoked') {
      throw new ConflictError('A revoked invitation exists for this reviewer; use Reissue to deliberately create a new link.');
    }
    // Active managed row already exists → return it, NO new secret (no silent rotation).
    return { invitation: row, secret: null, created: false };
  }

  const id = nanoid(16);
  const secret = generateSecret();
  const now = nowIso();
  const expiresAt = daysFromNowIso(windowDays || DEFAULT_WINDOW_DAYS);
  try {
    const { rows } = await db.query(
      `INSERT INTO reviewer_invitations
         (id, prototype_id, email, credential_version, row_revision, token_hash, secret_enc,
          status, created_by, created_at, issued_at, expires_at)
       VALUES ($1,$2,$3,1,1,$4,$5,'active',$6,$7,$7,$8)
       RETURNING *`,
      [id, prototypeId, norm, hashSecret(secret), invitationCrypto.encrypt(secret), actorUserId || null, now, expiresAt]);
    await recordEvent(db, id, 'issue', actorUserId, { expiresAt });
    return { invitation: rows[0], secret, created: true };
  } catch (e) {
    if (e.code === '23505') throw new ConflictError('An invitation for this reviewer already exists.');
    throw e;
  }
}

// Transactional issue for the common "add reviewer + create invitation in one
// unit" admin path (plan §4 step 3). Also ensures an explicit allowlist row so
// effective access holds for a brand-new external reviewer. Wrapped in ONE tx.
async function addReviewerAndIssue({ prototypeId, email, actorUserId, windowDays, ensureAllowlist = true }) {
  invitationCrypto.assertConfigured();
  const norm = orgs.normalizeEmail(email);
  const client = await getDb().connect();
  try {
    await client.query('BEGIN');
    if (ensureAllowlist) {
      await client.query(
        'INSERT INTO allowlist (prototype_id, email) VALUES ($1,$2) ON CONFLICT DO NOTHING',
        [prototypeId, norm]);
    }
    const result = await issue(client, { prototypeId, email: norm, actorUserId, windowDays });
    await client.query('COMMIT');
    return result;
  } catch (e) {
    try { await client.query('ROLLBACK'); } catch { /* ignore */ }
    throw e;
  } finally {
    client.release();
  }
}

async function getById(invitationId, prototypeId) {
  const params = [invitationId];
  let sql = 'SELECT * FROM reviewer_invitations WHERE id = $1';
  if (prototypeId) { sql += ' AND prototype_id = $2'; params.push(prototypeId); }
  const { rows } = await getDb().query(sql, params);
  return rows[0] || null;
}

// Resolve an invitation by its raw link secret for the entry gate. Returns the
// row ONLY when the hash matches AND it is currently usable (active status, not
// past expiry). A revoked/archived/expired link resolves to null so the gate
// shows a recovery message without leaking which condition failed.
async function findUsableBySecret(invitationId, secret) {
  if (!invitationId || !secret) return null;
  const { rows } = await getDb().query(
    'SELECT * FROM reviewer_invitations WHERE id = $1 AND token_hash = $2',
    [invitationId, hashSecret(secret)]);
  const row = rows[0];
  if (!row) return null;
  if (computeStatus(row) !== 'active') return null;
  return row;
}

// Reveal the current raw link for an authorized admin Copy action. Decrypts
// secret_enc; throws NotFoundError if the invitation is gone or its secret was
// erased (revoked/archived). Never logs the secret.
async function copyLink(invitationId, prototypeId) {
  const row = await getById(invitationId, prototypeId);
  if (!row) throw new NotFoundError();
  if (!row.secret_enc) throw new NotFoundError('This invitation no longer has a shareable link.');
  const secret = invitationCrypto.decrypt(row.secret_enc);
  return { invitation: row, path: linkPath(row.id, secret) };
}

// --- Lifecycle mutations (each locked, revision-guarded, audited) --------------

// Extend: set a later expiry, retain the secret + credential version. Allowed on
// an active OR expired (unarchived, unrevoked) row. Bumps row_revision only.
async function extend({ invitationId, prototypeId, actorUserId, expiresAt, expectedRevision }) {
  return withInvitationLock(invitationId, async (client) => {
    const row = await lockedRow(client, invitationId, prototypeId);
    assertRevision(row, expectedRevision);
    if (row.status === 'revoked') throw new ConflictError('Cannot extend a revoked invitation; use Reissue.');
    if (row.status === 'archived') throw new ConflictError('Cannot extend an archived invitation; use Reissue.');
    const newExpiry = expiresAt || daysFromNowIso(DEFAULT_WINDOW_DAYS);
    const { rows } = await client.query(
      `UPDATE reviewer_invitations
         SET expires_at = $1, row_revision = row_revision + 1
       WHERE id = $2 RETURNING *`, [newExpiry, invitationId]);
    await recordEvent(client, invitationId, 'extend', actorUserId, { expiresAt: newExpiry });
    return rows[0];
  });
}

// Replace: mint a NEW secret, bump credential_version (invalidating old-version
// grants) and row_revision. Preserves reviewer identity + comments. Not allowed
// on revoked/archived (use Reissue, which is the deliberate re-activation path).
async function replace({ invitationId, prototypeId, actorUserId, expectedRevision }) {
  invitationCrypto.assertConfigured();
  return withInvitationLock(invitationId, async (client) => {
    const row = await lockedRow(client, invitationId, prototypeId);
    assertRevision(row, expectedRevision);
    if (row.status !== 'active') throw new ConflictError('Cannot replace a non-active invitation; use Reissue.');
    const secret = generateSecret();
    const { rows } = await client.query(
      `UPDATE reviewer_invitations
         SET token_hash = $1, secret_enc = $2,
             credential_version = credential_version + 1,
             row_revision = row_revision + 1,
             issued_at = $3
       WHERE id = $4 RETURNING *`,
      [hashSecret(secret), invitationCrypto.encrypt(secret), nowIso(), invitationId]);
    await recordEvent(client, invitationId, 'replace', actorUserId, { credentialVersion: rows[0].credential_version });
    return { invitation: rows[0], path: linkPath(invitationId, secret) };
  });
}

// Revoke: immediately close the invitation. Null the hash + encrypted secret so
// the link can neither be matched (entry) nor recovered (copy). Old grants fail
// because the row is no longer active (reviewerSessions re-checks status).
async function revoke({ invitationId, prototypeId, actorUserId, expectedRevision }) {
  return withInvitationLock(invitationId, async (client) => {
    const row = await lockedRow(client, invitationId, prototypeId);
    if (expectedRevision != null) assertRevision(row, expectedRevision);
    if (row.status === 'archived') throw new ConflictError('Invitation is archived.');
    const { rows } = await client.query(
      `UPDATE reviewer_invitations
         SET status = 'revoked', revoked_at = $1, token_hash = NULL, secret_enc = NULL,
             row_revision = row_revision + 1
       WHERE id = $2 RETURNING *`, [nowIso(), invitationId]);
    await recordEvent(client, invitationId, 'revoke', actorUserId, null);
    return rows[0];
  });
}

// Archive: hide an EXPIRED invitation from normal lists and make it permanently
// unusable while preserving comments + history. Erase the recoverable secret.
// Only an expired-or-revoked (i.e. not active) row may be archived here; the bulk
// path double-checks expiry under the lock.
async function archive({ invitationId, prototypeId, actorUserId, expectedRevision, requireExpired = true }) {
  return withInvitationLock(invitationId, async (client) => {
    const row = await lockedRow(client, invitationId, prototypeId);
    if (expectedRevision != null) assertRevision(row, expectedRevision);
    if (row.status === 'archived') return row; // idempotent
    if (requireExpired && !isExpiredUnarchived(row)) {
      throw new StaleActionError('Invitation is no longer expired; skipped.');
    }
    const { rows } = await client.query(
      `UPDATE reviewer_invitations
         SET status = 'archived', archived_at = $1, token_hash = NULL, secret_enc = NULL,
             row_revision = row_revision + 1
       WHERE id = $2 RETURNING *`, [nowIso(), invitationId]);
    await recordEvent(client, invitationId, 'archive', actorUserId, null);
    return rows[0];
  });
}

// Reissue: deliberately create a NEW credential (new secret, bumped version) for
// an archived or revoked invitation, re-activating it with a fresh expiry. The
// old secret/sessions never reactivate (version bumped, old hash was already
// nulled). Preserves the stable invitation id → comments keep their author.
async function reissue({ invitationId, prototypeId, actorUserId, windowDays, expectedRevision }) {
  invitationCrypto.assertConfigured();
  return withInvitationLock(invitationId, async (client) => {
    const row = await lockedRow(client, invitationId, prototypeId);
    if (expectedRevision != null) assertRevision(row, expectedRevision);
    if (row.status === 'active') throw new ConflictError('Invitation is already active; use Replace to rotate its link.');
    // Re-adopting an archived row would collide with any newer managed row for the
    // same prototype+email. Guard it so reissue can't create two live credentials.
    const { rows: clash } = await client.query(
      `SELECT 1 FROM reviewer_invitations
        WHERE prototype_id = $1 AND LOWER(email) = LOWER($2) AND status <> 'archived' AND id <> $3
        LIMIT 1`, [row.prototype_id, row.email, invitationId]);
    if (clash.length) throw new ConflictError('A managed invitation already exists for this reviewer.');
    const secret = generateSecret();
    const expiresAt = daysFromNowIso(windowDays || DEFAULT_WINDOW_DAYS);
    const { rows } = await client.query(
      `UPDATE reviewer_invitations
         SET status = 'active', token_hash = $1, secret_enc = $2,
             credential_version = credential_version + 1,
             row_revision = row_revision + 1,
             issued_at = $3, expires_at = $4, revoked_at = NULL, archived_at = NULL
       WHERE id = $5 RETURNING *`,
      [hashSecret(secret), invitationCrypto.encrypt(secret), nowIso(), expiresAt, invitationId]);
    await recordEvent(client, invitationId, 'reissue', actorUserId, { credentialVersion: rows[0].credential_version, expiresAt });
    return { invitation: rows[0], path: linkPath(invitationId, secret) };
  });
}

// Invalidate every invitation for (prototypeId, email) when effective access is
// lost (allowlist entry removed AND no membership). System event; no actor. Does
// NOT delete — flips to revoked so history + comments survive, and re-adding
// access later never resurrects the old secret (it was nulled; a new credential
// requires an explicit issue/reissue).
async function revokeForLostAccess({ prototypeId, email, reason }) {
  const norm = orgs.normalizeEmail(email);
  const { rows } = await getDb().query(
    `SELECT id FROM reviewer_invitations
      WHERE prototype_id = $1 AND LOWER(email) = $2 AND status = 'active'`, [prototypeId, norm]);
  for (const r of rows) {
    await revoke({ invitationId: r.id, prototypeId, actorUserId: null, expectedRevision: null })
      .then((row) => recordEvent(getDb(), row.id, 'authorization-removed', null, { reason: reason || 'access-lost' }))
      .catch(() => { /* best-effort; a concurrent revoke is fine */ });
  }
}

// --- Listing / status ----------------------------------------------------------

function toView(row, now = Date.now()) {
  return {
    id: row.id,
    prototypeId: row.prototype_id,
    email: row.email,
    status: computeStatus(row, now),
    rawStatus: row.status,
    credentialVersion: row.credential_version,
    rowRevision: row.row_revision,
    expiresAt: row.expires_at,
    issuedAt: row.issued_at,
    createdAt: row.created_at,
    revokedAt: row.revoked_at,
    archivedAt: row.archived_at,
    firstOpenedAt: row.first_opened_at,
    lastActivityAt: row.last_activity_at,
    hasLink: !!row.token_hash,
  };
}

// All managed+archived invitations for a prototype, as view objects (no secrets).
async function listForPrototype(prototypeId) {
  const { rows } = await getDb().query(
    'SELECT * FROM reviewer_invitations WHERE prototype_id = $1 ORDER BY created_at DESC', [prototypeId]);
  const now = Date.now();
  return rows.map((r) => toView(r, now));
}

// Org-wide overview with optional status filter + prototype/email search.
// filter ∈ {all, active, expired, revoked, archived}. Returns view objects joined
// to their prototype name. Expired filter uses isExpiredUnarchived semantics.
async function listForOrg(orgId, { filter = 'all', search = '' } = {}) {
  const params = [orgId];
  let sql = `SELECT ri.*, p.name AS prototype_name, p.share_token
               FROM reviewer_invitations ri
               JOIN prototypes p ON p.id = ri.prototype_id
              WHERE p.org_id = $1`;
  if (search) {
    params.push(`%${search.toLowerCase()}%`);
    sql += ` AND (LOWER(ri.email) LIKE $${params.length} OR LOWER(p.name) LIKE $${params.length})`;
  }
  sql += ' ORDER BY ri.created_at DESC';
  const { rows } = await getDb().query(sql, params);
  const now = Date.now();
  const mapped = rows.map((r) => ({ ...toView(r, now), prototypeName: r.prototype_name, shareToken: r.share_token }));
  if (filter === 'all') return mapped;
  if (filter === 'expired') return rows.filter((r) => isExpiredUnarchived(r, now)).map((r) => ({ ...toView(r, now), prototypeName: r.prototype_name, shareToken: r.share_token }));
  return mapped.filter((v) => v.status === filter);
}

// Count of expired (unarchived) invitations across an org, for the cleanup badge.
async function expiredCountForOrg(orgId) {
  const { rows } = await getDb().query(
    `SELECT ri.expires_at, ri.status
       FROM reviewer_invitations ri JOIN prototypes p ON p.id = ri.prototype_id
      WHERE p.org_id = $1 AND ri.status <> 'archived'`, [orgId]);
  const now = Date.now();
  return rows.filter((r) => new Date(r.expires_at).getTime() < now).length;
}

// Bulk-archive a bounded selection of still-expired invitations, scoped to one
// org. Re-checks org ownership, status, and expiry under each row's lock. Returns
// { archived: [...ids], skipped: [{id, reason}] } so the UI can explain conflicts
// (another admin extended/replaced a row after the list loaded).
const MAX_BULK_ARCHIVE = 200;
async function archiveExpired({ orgId, invitationIds, actorUserId }) {
  const ids = Array.from(new Set((invitationIds || []).filter(Boolean))).slice(0, MAX_BULK_ARCHIVE);
  const archived = [];
  const skipped = [];
  for (const id of ids) {
    // Ownership check OUTSIDE the lock first (cheap scope guard), then archive()
    // re-reads under the lock and re-verifies expiry.
    const { rows } = await getDb().query(
      `SELECT ri.id FROM reviewer_invitations ri JOIN prototypes p ON p.id = ri.prototype_id
        WHERE ri.id = $1 AND p.org_id = $2`, [id, orgId]);
    if (!rows[0]) { skipped.push({ id, reason: 'not-in-org' }); continue; }
    try {
      await archive({ invitationId: id, prototypeId: null, actorUserId, requireExpired: true });
      archived.push(id);
    } catch (e) {
      skipped.push({ id, reason: e.code === 'STALE_ACTION' ? 'no-longer-expired' : (e.code || 'error') });
    }
  }
  return { archived, skipped };
}

// Activity stamps (called by delivery/entry + protected reads). first_opened_at
// is set once, on the first SUCCESSFUL entry. last_activity_at on each authorized
// request. Both are best-effort and never block the response.
async function markOpened(invitationId) {
  await getDb().query(
    `UPDATE reviewer_invitations SET first_opened_at = COALESCE(first_opened_at, $1), last_activity_at = $1 WHERE id = $2`,
    [nowIso(), invitationId]).catch(() => {});
}
async function markActivity(invitationId) {
  await getDb().query(
    'UPDATE reviewer_invitations SET last_activity_at = $1 WHERE id = $2',
    [nowIso(), invitationId]).catch(() => {});
}

// --- internals ----------------------------------------------------------------

async function lockedRow(client, invitationId, prototypeId) {
  const params = [invitationId];
  let sql = 'SELECT * FROM reviewer_invitations WHERE id = $1';
  if (prototypeId) { sql += ' AND prototype_id = $2'; params.push(prototypeId); }
  sql += ' FOR UPDATE';
  const { rows } = await client.query(sql, params);
  if (!rows[0]) throw new NotFoundError();
  return rows[0];
}
function assertRevision(row, expected) {
  if (expected == null) return;
  if (Number(expected) !== Number(row.row_revision)) throw new StaleActionError();
}

module.exports = {
  // errors
  StaleActionError, NotFoundError, ConflictError,
  // constants
  DEFAULT_WINDOW_DAYS,
  // status helpers (pure)
  computeStatus, isExpiredUnarchived, linkPath, toView,
  // issue / find
  issue, addReviewerAndIssue, getById, findUsableBySecret, copyLink,
  // lifecycle
  extend, replace, revoke, archive, reissue, revokeForLostAccess,
  // listing
  listForPrototype, listForOrg, expiredCountForOrg, archiveExpired,
  // activity
  markOpened, markActivity,
};
