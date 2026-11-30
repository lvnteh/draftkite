// src/db.js
const { Pool } = require('pg');
const { nanoid } = require('nanoid');
const config = require('./config');

let _pool = null;

async function initDb() {
  if (!_pool) {
    // Managed Postgres (e.g. Railway) requires SSL; a local/dev server usually
    // doesn't. Disable SSL for localhost or when PGSSLMODE=disable is set.
    const url = config.databaseUrl || '';
    const isLocal = /@(localhost|127\.0\.0\.1)[:/]/.test(url) || process.env.PGSSLMODE === 'disable';
    _pool = new Pool({
      connectionString: config.databaseUrl,
      ssl: isLocal ? false : { rejectUnauthorized: false },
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

  await _pool.query(`
    CREATE TABLE IF NOT EXISTS prototypes (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      filename TEXT NOT NULL,
      share_token TEXT UNIQUE NOT NULL,
      created_at TEXT NOT NULL
    )
  `);

  await _pool.query(`
    CREATE TABLE IF NOT EXISTS allowlist (
      prototype_id TEXT NOT NULL,
      email TEXT NOT NULL,
      PRIMARY KEY (prototype_id, email),
      FOREIGN KEY (prototype_id) REFERENCES prototypes(id) ON DELETE CASCADE
    )
  `);

  await _pool.query(`
    CREATE TABLE IF NOT EXISTS access_log (
      id SERIAL PRIMARY KEY,
      prototype_id TEXT NOT NULL,
      email TEXT NOT NULL,
      opened_at TEXT NOT NULL,
      user_agent TEXT
    )
  `);

  await _pool.query(`
    CREATE TABLE IF NOT EXISTS comments (
      id TEXT PRIMARY KEY,
      prototype_id TEXT NOT NULL,
      email TEXT NOT NULL,
      type TEXT NOT NULL CONSTRAINT comments_type_check CHECK(type IN ('general', 'element')),
      element_selector TEXT,
      element_label TEXT,
      element_tag TEXT,
      breadcrumb TEXT,
      comment TEXT NOT NULL,
      page_url TEXT,
      created_at TEXT NOT NULL,
      tag TEXT,
      x_pct REAL,
      y_pct REAL
    )
  `);

  // Widen the type CHECK to allow 'reply' and 'range' rows (atomic drop + add)
  await _pool.query(`
    DO $$ BEGIN
      ALTER TABLE comments DROP CONSTRAINT IF EXISTS comments_type_check;
      ALTER TABLE comments ADD CONSTRAINT comments_type_check
        CHECK(type IN ('general', 'element', 'reply', 'range'));
    END $$
  `);

  // Add parent_id FK (idempotent)
  await _pool.query(`
    ALTER TABLE comments
      ADD COLUMN IF NOT EXISTS parent_id TEXT
      REFERENCES comments(id) ON DELETE CASCADE
  `);

  await _pool.query(`
    CREATE TABLE IF NOT EXISTS nav_events (
      id SERIAL PRIMARY KEY,
      prototype_id TEXT NOT NULL,
      email TEXT NOT NULL,
      page_url TEXT NOT NULL,
      occurred_at TEXT NOT NULL
    )
  `);

  await _pool.query(`
    CREATE INDEX IF NOT EXISTS idx_nav_events_proto
      ON nav_events(prototype_id, email, occurred_at)
  `);

  await _pool.query(`
    CREATE TABLE IF NOT EXISTS explanations (
      id TEXT PRIMARY KEY,
      prototype_id TEXT NOT NULL,
      element_selector TEXT NOT NULL,
      x_pct REAL,
      y_pct REAL,
      page_url TEXT,
      body TEXT NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      FOREIGN KEY (prototype_id) REFERENCES prototypes(id) ON DELETE CASCADE
    )
  `);

  // Version-scope explanations (mirrors comments.version_id). Nullable: a legacy
  // row carries NULL until the data migration clears it; a new row is stamped
  // with the viewed version by annotations.js.
  await _pool.query(`ALTER TABLE explanations ADD COLUMN IF NOT EXISTS version_id TEXT`);

  // Recreate the uniqueness guard with version in scope. COALESCE(version_id,'')
  // (not NULL-distinct) so two NULL-version rows on one selector still collide —
  // preserving the 23505 -> 409 edit-in-place upsert contract — while the SAME
  // selector/page on a DIFFERENT version is allowed.
  await _pool.query(`DROP INDEX IF EXISTS idx_explanations_unique`);
  await _pool.query(`
    CREATE UNIQUE INDEX IF NOT EXISTS idx_explanations_unique
      ON explanations(prototype_id, element_selector, COALESCE(page_url, ''), COALESCE(version_id, ''))
  `);
  await _pool.query(`
    CREATE INDEX IF NOT EXISTS idx_explanations_version
      ON explanations(prototype_id, version_id)
  `);

  // --- Multi-tenancy ---
  // Order matters: (A) users must exist before the owner_id FK references it and
  // before the admin is seeded; (D) backfill needs the seeded row to exist.

  // A. Users table (email/password accounts that own prototypes)
  await _pool.query(`
    CREATE TABLE IF NOT EXISTS users (
      id TEXT PRIMARY KEY,
      email TEXT UNIQUE NOT NULL,
      password_hash TEXT NOT NULL,
      created_at TEXT NOT NULL
    )
  `);

  // B. owner_id on prototypes (nullable — existing rows have no owner yet; a
  //    NOT NULL constraint would fail on a populated table). Ownership is
  //    enforced in code, not the schema. Mirrors the parent_id pattern above.
  await _pool.query(`
    ALTER TABLE prototypes
      ADD COLUMN IF NOT EXISTS owner_id TEXT
      REFERENCES users(id)
  `);

  // C. Seed the env admin as the first user (only when the users table is
  //    empty, so it fires once and is idempotent across reboots).
  if (config.adminEmail && config.adminPasswordHash) {
    const adminEmail = config.adminEmail.trim().toLowerCase();
    await _pool.query(
      `INSERT INTO users (id, email, password_hash, created_at)
       SELECT $1, $2, $3, $4
       WHERE NOT EXISTS (SELECT 1 FROM users)`,
      [nanoid(12), adminEmail, config.adminPasswordHash, new Date().toISOString()]
    );

    // Resolve the admin id whether or not this boot performed the insert.
    const { rows: adminRows } = await _pool.query(
      'SELECT id FROM users WHERE email = $1',
      [adminEmail]
    );

    // D. Backfill: assign any unowned prototypes to the seeded admin.
    if (adminRows[0]) {
      await _pool.query(
        'UPDATE prototypes SET owner_id = $1 WHERE owner_id IS NULL',
        [adminRows[0].id]
      );
    }
  }

  // --- Local-AI integration: API tokens + prototype versioning ---

  // E. API tokens (machine auth; one user_id per token, bcrypt-hashed secret)
  await _pool.query(`
    CREATE TABLE IF NOT EXISTS api_tokens (
      id           TEXT PRIMARY KEY,
      user_id      TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      token_hash   TEXT NOT NULL,
      name         TEXT NOT NULL,
      created_at   TEXT NOT NULL,
      last_used_at TEXT
    )
  `);
  await _pool.query(`CREATE INDEX IF NOT EXISTS idx_api_tokens_user ON api_tokens(user_id)`);

  // F. Prototype versions (linear history; one published + optional draft per proto)
  await _pool.query(`
    CREATE TABLE IF NOT EXISTS prototype_versions (
      id            TEXT PRIMARY KEY,
      prototype_id  TEXT NOT NULL REFERENCES prototypes(id) ON DELETE CASCADE,
      version       INTEGER NOT NULL,
      filename      TEXT NOT NULL,
      status        TEXT NOT NULL CONSTRAINT prototype_versions_status_check
                       CHECK (status IN ('draft', 'published')),
      note          TEXT,
      created_at    TEXT NOT NULL,
      UNIQUE (prototype_id, version)
    )
  `);
  // G. Pointers on prototypes (nullable; enforced in code, mirrors owner_id)
  await _pool.query(`ALTER TABLE prototypes ADD COLUMN IF NOT EXISTS published_version_id TEXT REFERENCES prototype_versions(id)`);
  await _pool.query(`ALTER TABLE prototypes ADD COLUMN IF NOT EXISTS draft_version_id     TEXT REFERENCES prototype_versions(id)`);

  // H. version_id stamp on comments (which version the feedback was made against)
  await _pool.query(`ALTER TABLE comments ADD COLUMN IF NOT EXISTS version_id TEXT REFERENCES prototype_versions(id)`);

  // J. Comment resolution (Phase 3): when the agent addresses feedback it stamps
  //    resolved_at + the version that fixed it, so pulls can surface only open items.
  await _pool.query(`ALTER TABLE comments ADD COLUMN IF NOT EXISTS resolved_at TEXT`);
  await _pool.query(`ALTER TABLE comments ADD COLUMN IF NOT EXISTS resolved_in_version INTEGER`);

  // --- Markdown sharing: content_type on versions (authoritative) + prototypes (mirror) ---
  // Existing rows default to 'html' so every current prototype keeps rendering as HTML.
  await _pool.query(`ALTER TABLE prototype_versions ADD COLUMN IF NOT EXISTS content_type TEXT NOT NULL DEFAULT 'html'`);
  await _pool.query(`ALTER TABLE prototypes         ADD COLUMN IF NOT EXISTS content_type TEXT NOT NULL DEFAULT 'html'`);

  // Range (text-selection) comments: anchor columns. Nullable — only range rows use them.
  await _pool.query(`ALTER TABLE comments ADD COLUMN IF NOT EXISTS anchor_quote  TEXT`);
  await _pool.query(`ALTER TABLE comments ADD COLUMN IF NOT EXISTS anchor_prefix TEXT`);
  await _pool.query(`ALTER TABLE comments ADD COLUMN IF NOT EXISTS anchor_suffix TEXT`);
  await _pool.query(`ALTER TABLE comments ADD COLUMN IF NOT EXISTS anchor_start  INTEGER`);
  await _pool.query(`ALTER TABLE comments ADD COLUMN IF NOT EXISTS anchor_end    INTEGER`);

  // Screenshot context (consented screen-capture). All nullable — legacy comments
  // and comments placed without capture have none. See docs/superpowers/plans/implemented/comment-screenshot-context.md.
  //   screenshot_key   : object-storage key for the full-resolution image (null = no capture)
  //   screenshot_thumb : small inline thumbnail (data URL) for the owner/admin preview
  //   screenshot_w/h   : captured frame dimensions (px)
  //   screenshot_x_pct/y_pct : pin position WITHIN the captured image (0..1); distinct from
  //                            x_pct/y_pct which are the pin's position within the ELEMENT.
  await _pool.query(`ALTER TABLE comments ADD COLUMN IF NOT EXISTS screenshot_key   TEXT`);
  await _pool.query(`ALTER TABLE comments ADD COLUMN IF NOT EXISTS screenshot_thumb TEXT`);
  await _pool.query(`ALTER TABLE comments ADD COLUMN IF NOT EXISTS screenshot_w     INTEGER`);
  await _pool.query(`ALTER TABLE comments ADD COLUMN IF NOT EXISTS screenshot_h     INTEGER`);
  await _pool.query(`ALTER TABLE comments ADD COLUMN IF NOT EXISTS screenshot_x_pct REAL`);
  await _pool.query(`ALTER TABLE comments ADD COLUMN IF NOT EXISTS screenshot_y_pct REAL`);

  // Server-derived comment authorship (Task 6). The SDK still sends a display
  // `email`, but it can NEVER establish authorship or editing rights — identity
  // is derived server-side and stamped here:
  //   author_user_id : the authenticated account that wrote it (users.id), or
  //                     NULL for a share-link reviewer / legacy row.
  //   author_kind    : 'account' (a member writing with their login) |
  //                     'reviewer' (a share-link reviewer, identity = session's
  //                     validated reviewer email) | NULL (legacy, pre-Task-6).
  // The 5-minute own-comment edit window and ownership checks key off these, not
  // the request body. Legacy rows (NULL identity) are editable only by admins.
  await _pool.query(`ALTER TABLE comments ADD COLUMN IF NOT EXISTS author_user_id TEXT REFERENCES users(id) ON DELETE SET NULL`);
  await _pool.query(`ALTER TABLE comments ADD COLUMN IF NOT EXISTS author_kind TEXT`);

  // K. schema_migrations marker table. Lets us skip the expensive backfill scan on
  //    normal boots once it has run and no legacy (unversioned) prototypes remain.
  await _pool.query(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      name       TEXT PRIMARY KEY,
      applied_at TEXT
    )
  `);

  // --- Organizations (P1 multi-tenancy) ---
  // The tenant boundary moves from the individual user (owner_id) to an org.
  // Users belong to N orgs via org_memberships; a prototype belongs to an org;
  // access is decided by the caller's role in that org. See
  // docs/superpowers/specs/2026-07-29-org-multitenancy-design.md.

  await _pool.query(`
    CREATE TABLE IF NOT EXISTS organizations (
      id          TEXT PRIMARY KEY,
      name        TEXT NOT NULL,
      created_at  TEXT NOT NULL
    )
  `);

  await _pool.query(`
    CREATE TABLE IF NOT EXISTS docs_repos (
      id TEXT PRIMARY KEY,
      org_id TEXT NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
      owner TEXT NOT NULL,
      repo TEXT NOT NULL,
      html_url TEXT NOT NULL,
      default_branch TEXT,
      created_by TEXT,
      created_at TEXT NOT NULL,
      UNIQUE (org_id, owner, repo)
    )
  `);

  await _pool.query(`
    CREATE TABLE IF NOT EXISTS org_memberships (
      id          TEXT PRIMARY KEY,
      org_id      TEXT NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
      user_id     TEXT NOT NULL REFERENCES users(id)         ON DELETE CASCADE,
      role        TEXT NOT NULL CONSTRAINT org_memberships_role_check CHECK (role IN ('admin','viewer')),
      created_at  TEXT NOT NULL,
      UNIQUE (org_id, user_id)
    )
  `);
  await _pool.query(`CREATE INDEX IF NOT EXISTS idx_memberships_user ON org_memberships(user_id)`);
  await _pool.query(`CREATE INDEX IF NOT EXISTS idx_memberships_org  ON org_memberships(org_id)`);

  // org_invitations: a pending invite for an email to join an org at a role.
  //   status lifecycle: 'pending' -> terminal ('accepted' | 'revoked').
  //   token is nanoid(24), the opaque handle in the invite link (and the lookup
  //   key for acceptInvite). email is stored lowercased (match signup/login).
  //   Concurrency: only ONE pending invite may exist per (org_id, email) at a
  //   time — enforced by the partial unique index uq_invites_pending (which
  //   ignores terminal rows, so a revoked/accepted invite never blocks a
  //   re-invite). The terminal-state CHECK pins accepted_at/revoked_at to their
  //   status so a row can't claim it is 'accepted' with no accepted_at (and vice
  //   versa), and 'pending' rows carry neither timestamp.
  await _pool.query(`
    CREATE TABLE IF NOT EXISTS org_invitations (
      id          TEXT PRIMARY KEY,
      org_id      TEXT NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
      email       TEXT NOT NULL,
      role        TEXT NOT NULL CONSTRAINT org_invitations_role_check CHECK (role IN ('admin','viewer')),
      token       TEXT UNIQUE NOT NULL,
      status      TEXT NOT NULL DEFAULT 'pending'
                    CONSTRAINT org_invitations_status_check CHECK (status IN ('pending','accepted','revoked')),
      invited_by  TEXT REFERENCES users(id) ON DELETE SET NULL,
      created_at  TEXT NOT NULL,
      accepted_at TEXT,
      revoked_at  TEXT,
      CONSTRAINT org_invitations_terminal_check CHECK (
        (status = 'pending'  AND accepted_at IS NULL AND revoked_at IS NULL) OR
        (status = 'accepted' AND accepted_at IS NOT NULL AND revoked_at IS NULL) OR
        (status = 'revoked'  AND revoked_at  IS NOT NULL AND accepted_at IS NULL)
      )
    )
  `);
  // At most one PENDING invite per (org, email); terminal rows are excluded so a
  // fresh invite can always be issued after a prior one is accepted or revoked.
  await _pool.query(`
    CREATE UNIQUE INDEX IF NOT EXISTS uq_invites_pending
      ON org_invitations(org_id, email) WHERE status = 'pending'
  `);
  // Seven-day expiry (product decision #9), enforced server-side at acceptInvite.
  // Added idempotently so it applies to already-deployed invitation tables too.
  // A NULL expires_at means "legacy invite, no expiry" — we do NOT retroactively
  // invalidate invites that were issued before this column existed; every invite
  // created/reissued from now on carries a concrete expires_at.
  await _pool.query(`ALTER TABLE org_invitations ADD COLUMN IF NOT EXISTS expires_at TEXT`);
  await _pool.query(`CREATE INDEX IF NOT EXISTS idx_invites_org ON org_invitations(org_id, status)`);

  // storage_cleanup_queue: a durable work queue of object-storage objects that
  // must be deleted out-of-band (Task 5 drains it). Rows are created as the
  // owning org/prototype is torn down, and must OUTLIVE those rows — so there is
  // intentionally NO FK to prototypes/organizations here (a cascade would delete
  // the very cleanup record we need to keep). Fields:
  //   kind           : object class (e.g. 'prototype', 'screenshot')
  //   object_key     : the storage key to delete
  //   status         : 'pending' -> 'done' | 'failed' (retry bookkeeping)
  //   attempts       : how many delete attempts have run
  //   next_attempt_at: earliest ISO time the next attempt may run (backoff)
  //   last_error     : last failure message, for diagnosis
  await _pool.query(`
    CREATE TABLE IF NOT EXISTS storage_cleanup_queue (
      id              TEXT PRIMARY KEY,
      kind            TEXT NOT NULL,
      object_key      TEXT NOT NULL,
      status          TEXT NOT NULL DEFAULT 'pending'
                        CONSTRAINT storage_cleanup_status_check CHECK (status IN ('pending','done','failed')),
      attempts        INTEGER NOT NULL DEFAULT 0,
      next_attempt_at TEXT NOT NULL,
      last_error      TEXT,
      created_at      TEXT NOT NULL
    )
  `);
  await _pool.query(`
    CREATE INDEX IF NOT EXISTS idx_storage_cleanup_due
      ON storage_cleanup_queue(status, next_attempt_at)
  `);

  // --- Personal reviewer invitations (2026-11-30 plan) ---
  // A personal invitation binds ONE reviewer email to ONE prototype. The link
  // secret authorizes entry as that reviewer; the email gate confirms intent.
  // See docs/superpowers/plans/implemented/2026-11-30-personal-reviewer-invitations.md.
  //
  // Columns:
  //   email              : normalized (trim+lowercase) reviewer address. Immutable
  //                        for the row's life — correcting an email revokes this
  //                        row and creates a different one (never reassigns).
  //   credential_version : bumped by replace/reissue. A grant stamped with an old
  //                        version fails its next check. Extend does NOT bump it.
  //   row_revision       : bumped by EVERY lifecycle mutation (extend/replace/
  //                        revoke/archive/reissue). Stale-admin-action guard.
  //   token_hash         : SHA-256 of the raw secret, UNIQUE, for lookup/compare.
  //                        Nulled on revoke/archive so the secret can't be matched.
  //   secret_enc         : AES-256-GCM ciphertext of the raw secret (iv:tag:ct hex)
  //                        under INVITATION_SECRET_KEY, so an admin can re-Copy the
  //                        link without rotating it. Nulled on revoke/archive.
  //   status             : 'active' only while live. revoke/archive set the matching
  //                        timestamp; expiry is COMPUTED from expires_at + now, not
  //                        stored as a status (an active row past expires_at reads as
  //                        Expired). 'archived' hides from normal lists.
  //   first_opened_at    : first SUCCESSFUL email-gate entry (never set by GET/HEAD,
  //                        previews, bad-email attempts, or admin Copy).
  //   last_activity_at   : last authorized reviewer request through this invitation.
  // one managed (non-archived) row per (prototype_id, email): partial unique index.
  await _pool.query(`
    CREATE TABLE IF NOT EXISTS reviewer_invitations (
      id                 TEXT PRIMARY KEY,
      prototype_id       TEXT NOT NULL REFERENCES prototypes(id) ON DELETE CASCADE,
      email              TEXT NOT NULL,
      credential_version INTEGER NOT NULL DEFAULT 1,
      row_revision       INTEGER NOT NULL DEFAULT 1,
      token_hash         TEXT UNIQUE,
      secret_enc         TEXT,
      status             TEXT NOT NULL DEFAULT 'active'
                           CONSTRAINT reviewer_invitations_status_check
                           CHECK (status IN ('active','revoked','archived')),
      created_by         TEXT REFERENCES users(id) ON DELETE SET NULL,
      created_at         TEXT NOT NULL,
      issued_at          TEXT NOT NULL,
      expires_at         TEXT NOT NULL,
      revoked_at         TEXT,
      archived_at        TEXT,
      first_opened_at    TEXT,
      last_activity_at   TEXT
    )
  `);
  // At most one MANAGED (active/revoked but not archived) invitation per
  // prototype+email, so re-adding an existing reviewer can't silently mint a
  // second live credential. Archived rows are excluded so history can pile up and
  // a Reissue after archiving is always possible.
  await _pool.query(`
    CREATE UNIQUE INDEX IF NOT EXISTS uq_reviewer_inv_managed
      ON reviewer_invitations(prototype_id, LOWER(email))
      WHERE status <> 'archived'
  `);
  await _pool.query(`CREATE INDEX IF NOT EXISTS idx_reviewer_inv_proto ON reviewer_invitations(prototype_id)`);
  await _pool.query(`CREATE INDEX IF NOT EXISTS idx_reviewer_inv_expiry ON reviewer_invitations(status, expires_at)`);

  // Append-only lifecycle audit: issue/extend/replace/revoke/archive/reissue/
  // authorization-removal. Never stores a raw secret. actor_user_id is the admin
  // who performed it (NULL for a system-triggered authorization-removal event).
  await _pool.query(`
    CREATE TABLE IF NOT EXISTS reviewer_invitation_events (
      id            TEXT PRIMARY KEY,
      invitation_id TEXT NOT NULL REFERENCES reviewer_invitations(id) ON DELETE CASCADE,
      event         TEXT NOT NULL,
      actor_user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
      detail        TEXT,
      created_at    TEXT NOT NULL
    )
  `);
  await _pool.query(`CREATE INDEX IF NOT EXISTS idx_reviewer_inv_events ON reviewer_invitation_events(invitation_id, created_at)`);

  // Server-side reviewer session store. SEPARATE from express-session (account
  // auth) — a reviewer cookie carries only an opaque session id; every grant
  // lives here. One session row owns N prototype-scoped grants (the 20-grant cap
  // is enforced in the service). A grant is bound to an invitation + credential
  // version + prototype with a FIXED expiry; ordinary activity never extends it.
  await _pool.query(`
    CREATE TABLE IF NOT EXISTS reviewer_sessions (
      id          TEXT PRIMARY KEY,
      csrf_token  TEXT NOT NULL,
      created_at  TEXT NOT NULL,
      expires_at  TEXT NOT NULL
    )
  `);
  await _pool.query(`
    CREATE TABLE IF NOT EXISTS reviewer_grants (
      id                 TEXT PRIMARY KEY,
      session_id         TEXT NOT NULL REFERENCES reviewer_sessions(id) ON DELETE CASCADE ON UPDATE CASCADE,
      invitation_id      TEXT NOT NULL REFERENCES reviewer_invitations(id) ON DELETE CASCADE,
      prototype_id       TEXT NOT NULL REFERENCES prototypes(id) ON DELETE CASCADE,
      credential_version INTEGER NOT NULL,
      entered_at         TEXT NOT NULL,
      expires_at         TEXT NOT NULL,
      UNIQUE (session_id, prototype_id)
    )
  `);
  await _pool.query(`CREATE INDEX IF NOT EXISTS idx_reviewer_grants_session ON reviewer_grants(session_id)`);
  await _pool.query(`CREATE INDEX IF NOT EXISTS idx_reviewer_sessions_expiry ON reviewer_sessions(expires_at)`);

  // Ensure the session_id FK carries ON UPDATE CASCADE even on databases where
  // reviewer_grants was created before that clause was added — session-id rotation
  // (fixation defense) UPDATEs the reviewer_sessions PK and must carry grants along.
  await _pool.query(`
    DO $$ BEGIN
      ALTER TABLE reviewer_grants DROP CONSTRAINT IF EXISTS reviewer_grants_session_id_fkey;
      ALTER TABLE reviewer_grants ADD CONSTRAINT reviewer_grants_session_id_fkey
        FOREIGN KEY (session_id) REFERENCES reviewer_sessions(id) ON DELETE CASCADE ON UPDATE CASCADE;
    END $$
  `);

  // Stable invited-reviewer comment authorship. author_kind extends to
  // 'invited_reviewer'; author_invitation_id is the STABLE identity (survives link
  // replacement, so own-comment edit rights persist across a new link). The
  // display email is a server-derived snapshot written into comments.email.
  await _pool.query(`ALTER TABLE comments ADD COLUMN IF NOT EXISTS author_invitation_id TEXT REFERENCES reviewer_invitations(id) ON DELETE SET NULL`);

  // --- Reliable thread links (2026-11-30 plan §6) --------------------------------
  // Immutable original-version snapshot for root comments. Set at creation from the
  // validated version and never changed: a root keeps its historical context even
  // after version_id is nulled by a cascade delete.
  //   original_version_id     : prototype_versions.id snapshot (NOT a live FK —
  //                             intentionally no cascade, historical metadata).
  //   original_version_number : version INTEGER snapshot (survives version-row deletion).
  // Both are NULL for legacy rows and for replies (which derive context from root).
  // Backfill: where version_id is currently non-null, copy it to original_version_id
  // and join to get the version number. Idempotent — only fills still-null rows.
  await _pool.query(`ALTER TABLE comments ADD COLUMN IF NOT EXISTS original_version_id     TEXT`);
  await _pool.query(`ALTER TABLE comments ADD COLUMN IF NOT EXISTS original_version_number INTEGER`);
  // Normalized page-context: prototype-internal path/query/hash, Draftkite nav
  // params stripped. Derived from page_url at write time; NULL for legacy rows.
  await _pool.query(`ALTER TABLE comments ADD COLUMN IF NOT EXISTS page_context JSONB`);

  // --- API/MCP parity (2026-11-30 plan M2/M4/M5) --------------------------------

  // M4: source_sha256 on prototype_versions — exact SHA-256 hex digest of the
  // uploaded bytes, set at creation, used for basis verification in v2 uploads.
  await _pool.query(`ALTER TABLE prototype_versions ADD COLUMN IF NOT EXISTS source_sha256 TEXT`);

  // M4: publication_revision on prototypes — incremented on every change to the
  // live pointer (publish, rollback, admin go-live). Required for v2 publication.
  await _pool.query(`ALTER TABLE prototypes ADD COLUMN IF NOT EXISTS publication_revision INTEGER NOT NULL DEFAULT 0`);

  // M2: scopes on api_tokens — JSON array of granted scope strings. NULL means
  // "legacy token": gets equivalent of prototype:read/write/publish + feedback:read/resolve.
  await _pool.query(`ALTER TABLE api_tokens ADD COLUMN IF NOT EXISTS scopes JSONB`);

  // M2: auth_version on api_tokens — bound to users.auth_version at issuance.
  // A password-change/suspension bumps users.auth_version, invalidating old tokens.
  await _pool.query(`ALTER TABLE api_tokens ADD COLUMN IF NOT EXISTS auth_version INTEGER`);

  // M5: revision on comments (root thread revision counter). Incremented on
  // root status/tag changes and reply additions/deletions.
  await _pool.query(`ALTER TABLE comments ADD COLUMN IF NOT EXISTS revision INTEGER NOT NULL DEFAULT 0`);

  // M5: prototype_version_threads — associates a draft version with zero or more
  // root threads it proposes to address. Distinct from resolved_at.
  await _pool.query(`
    CREATE TABLE IF NOT EXISTS prototype_version_threads (
      id          TEXT PRIMARY KEY,
      version_id  TEXT NOT NULL REFERENCES prototype_versions(id) ON DELETE CASCADE,
      thread_id   TEXT NOT NULL REFERENCES comments(id)            ON DELETE CASCADE,
      created_at  TEXT NOT NULL,
      UNIQUE (version_id, thread_id)
    )
  `);
  await _pool.query(`CREATE INDEX IF NOT EXISTS idx_pvt_version ON prototype_version_threads(version_id)`);
  await _pool.query(`CREATE INDEX IF NOT EXISTS idx_pvt_thread  ON prototype_version_threads(thread_id)`);

  // M11/M4: api_operations — bounded operation receipt store for idempotency.
  // Keyed on (org_id, token_id, operation_id); retains safe result refs (never
  // invitation secrets). Cleaned up after ~24h by the maintenance runner.
  await _pool.query(`
    CREATE TABLE IF NOT EXISTS api_operations (
      id           TEXT PRIMARY KEY,
      org_id       TEXT NOT NULL,
      token_id     TEXT NOT NULL,
      operation_id TEXT NOT NULL,
      method       TEXT NOT NULL,
      route        TEXT NOT NULL,
      result_code  INTEGER,
      result_ref   JSONB,
      created_at   TEXT NOT NULL,
      expires_at   TEXT NOT NULL,
      UNIQUE (org_id, token_id, operation_id)
    )
  `);
  await _pool.query(`CREATE INDEX IF NOT EXISTS idx_api_ops_org ON api_operations(org_id, expires_at)`);

  // --- Review brief (2026-11-30 review-brief plan §6) -------------------------
  // An admin-authored "welcome panel" shown to reviewers, bound per source
  // version. Three tables:
  //
  //  review_brief_revisions  — IMMUTABLE published/ready content. A revision is
  //    never edited; publishing new wording creates a new row. content_hash is the
  //    normalized heading+body digest used for no-op detection (identical publish
  //    reuses the revision → no new welcome).
  //
  //  prototype_version_briefs — at most ONE row per exact version id. Holds the
  //    private draft (heading/body, admin-only) AND the bound published revision
  //    (nullable). Separate counters: draft_revision for optimistic draft writes,
  //    binding_revision for optimistic publish/remove. Binding references must
  //    stay within the same prototype (enforced in the service + FK).
  //
  //  review_brief_dismissals — idempotent per (prototype, brief revision, actor).
  //    Actor is the server-derived account user id OR stable invitation id; never
  //    an email. The partial-unique indexes below make exactly one of the two
  //    actor columns authoritative per row.
  await _pool.query(`
    CREATE TABLE IF NOT EXISTS review_brief_revisions (
      id            TEXT PRIMARY KEY,
      prototype_id  TEXT NOT NULL REFERENCES prototypes(id) ON DELETE CASCADE,
      heading       TEXT,
      body          TEXT NOT NULL,
      content_hash  TEXT NOT NULL,
      author_user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
      created_at    TEXT NOT NULL
    )
  `);
  await _pool.query(`CREATE INDEX IF NOT EXISTS idx_brief_rev_proto ON review_brief_revisions(prototype_id)`);

  await _pool.query(`
    CREATE TABLE IF NOT EXISTS prototype_version_briefs (
      version_id          TEXT PRIMARY KEY REFERENCES prototype_versions(id) ON DELETE CASCADE,
      prototype_id        TEXT NOT NULL REFERENCES prototypes(id) ON DELETE CASCADE,
      published_revision_id TEXT REFERENCES review_brief_revisions(id) ON DELETE RESTRICT,
      draft_heading       TEXT,
      draft_body          TEXT,
      draft_revision      INTEGER NOT NULL DEFAULT 0,
      binding_revision    INTEGER NOT NULL DEFAULT 0,
      updated_by          TEXT REFERENCES users(id) ON DELETE SET NULL,
      updated_at          TEXT
    )
  `);
  await _pool.query(`CREATE INDEX IF NOT EXISTS idx_version_briefs_proto ON prototype_version_briefs(prototype_id)`);

  await _pool.query(`
    CREATE TABLE IF NOT EXISTS review_brief_dismissals (
      id                TEXT PRIMARY KEY,
      prototype_id      TEXT NOT NULL REFERENCES prototypes(id) ON DELETE CASCADE,
      revision_id       TEXT NOT NULL REFERENCES review_brief_revisions(id) ON DELETE CASCADE,
      account_user_id   TEXT REFERENCES users(id) ON DELETE CASCADE,
      invitation_id     TEXT REFERENCES reviewer_invitations(id) ON DELETE CASCADE,
      first_dismissed_at TEXT NOT NULL,
      last_dismissed_at  TEXT NOT NULL,
      -- Exactly one actor identity must be set (account XOR invitation).
      CONSTRAINT review_brief_dismissals_actor_chk
        CHECK ((account_user_id IS NOT NULL) <> (invitation_id IS NOT NULL))
    )
  `);
  // One dismissal row per (revision, actor). Two partial-unique indexes enforce
  // idempotency separately for the two mutually-exclusive actor kinds.
  await _pool.query(`CREATE UNIQUE INDEX IF NOT EXISTS uq_brief_dismiss_account
    ON review_brief_dismissals(revision_id, account_user_id) WHERE account_user_id IS NOT NULL`);
  await _pool.query(`CREATE UNIQUE INDEX IF NOT EXISTS uq_brief_dismiss_invite
    ON review_brief_dismissals(revision_id, invitation_id) WHERE invitation_id IS NOT NULL`);

  // --- Account/password/login security (2026-11-30 plan §5/§9) ----------------
  // Credential/security version: a monotonic counter bumped on password change
  // and suspension. Every account session records the version it was minted at;
  // a global bump invalidates all old sessions (plan §5 "Integration and
  // revocation"). Defaulted to 1 for existing accounts (NOT reset on re-enable).
  await _pool.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS auth_version INTEGER NOT NULL DEFAULT 1`);
  await _pool.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS password_changed_at TEXT`);
  // disabled_at: when set, the account is suspended — no login, no machine access.
  await _pool.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS disabled_at TEXT`);

  // Authoritative account-session registry. The management id (PK) is non-secret
  // and shown to the owner in the sessions list; sid_hash binds the row to the
  // actual Express session id (SHA-256, so a leaked registry never reveals the
  // live cookie). purpose='full' is a normal session; 'pw_update' is the
  // restricted legacy-password-upgrade session (10 min, update/sign-out only).
  // Timers: last_activity drives the 24h idle deadline; authenticated_at drives
  // the 14d absolute deadline. reauth_at refreshes the 5-min sensitive window.
  await _pool.query(`
    CREATE TABLE IF NOT EXISTS account_sessions (
      id               TEXT PRIMARY KEY,
      user_id          TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      sid_hash         TEXT NOT NULL,
      cred_version     INTEGER NOT NULL,
      purpose          TEXT NOT NULL DEFAULT 'full',
      authenticated_at TEXT NOT NULL,
      last_activity    TEXT NOT NULL,
      absolute_expiry  TEXT NOT NULL,
      reauth_at        TEXT,
      revoked_at       TEXT,
      user_agent       TEXT,
      created_ip       TEXT,
      created_at       TEXT NOT NULL
    )
  `);
  await _pool.query(`CREATE INDEX IF NOT EXISTS idx_account_sessions_user ON account_sessions(user_id, revoked_at)`);
  await _pool.query(`CREATE INDEX IF NOT EXISTS idx_account_sessions_sid ON account_sessions(sid_hash)`);
  await _pool.query(`CREATE INDEX IF NOT EXISTS idx_account_sessions_expiry ON account_sessions(absolute_expiry)`);

  // Bounded, append-only application audit of owner-visible account events and
  // operator actions (plan §3/§8). NEVER stores passwords, hashes, cookies, CSRF
  // tokens, or recovery secrets — only an event type, result, and minimal
  // metadata. Retained ~30 days (cleaned by the account-session runner).
  await _pool.query(`
    CREATE TABLE IF NOT EXISTS account_security_events (
      id         TEXT PRIMARY KEY,
      user_id    TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      session_id TEXT,
      event      TEXT NOT NULL,
      result     TEXT,
      ip         TEXT,
      user_agent TEXT,
      created_at TEXT NOT NULL
    )
  `);
  await _pool.query(`CREATE INDEX IF NOT EXISTS idx_security_events_user ON account_security_events(user_id, created_at)`);
  await _pool.query(`CREATE INDEX IF NOT EXISTS idx_security_events_created ON account_security_events(created_at)`);


  // rows), backfilled by the migration below, then enforced NOT NULL (see the
  // EMS consolidation migration + the ALTER ... SET NOT NULL after it).
  await _pool.query(`ALTER TABLE prototypes ADD COLUMN IF NOT EXISTS org_id TEXT REFERENCES organizations(id)`);
  await _pool.query(`ALTER TABLE api_tokens ADD COLUMN IF NOT EXISTS org_id TEXT REFERENCES organizations(id)`);

  // Scale indexes. owner_id and these prototype_id FKs were unindexed — every
  // admin list / comment fetch / analytics query was a full table scan.
  await _pool.query(`CREATE INDEX IF NOT EXISTS idx_prototypes_org      ON prototypes(org_id, created_at)`);
  await _pool.query(`CREATE INDEX IF NOT EXISTS idx_prototypes_owner    ON prototypes(owner_id)`);
  await _pool.query(`CREATE INDEX IF NOT EXISTS idx_comments_prototype  ON comments(prototype_id)`);
  await _pool.query(`CREATE INDEX IF NOT EXISTS idx_access_log_proto    ON access_log(prototype_id)`);

  // L. Deletion FKs. These columns already exist from earlier phases but were
  //    created WITHOUT the ON DELETE behavior that makes `DELETE FROM prototypes`
  //    work in one shot. We add them idempotently via DROP IF EXISTS + ADD.
  //
  //    Cascade vs SET NULL, per column, and WHY:
  //      * comments.prototype_id  -> CASCADE:  a comment belongs to a prototype; if the
  //        prototype is gone the comment is meaningless, so it should be removed. (This
  //        column previously had NO FK at all, so orphaned comment rows could block or
  //        outlive a delete.)
  //      * comments.version_id    -> SET NULL: a comment should SURVIVE its version being
  //        pruned. version_id is nullable and NULL is already treated as "legacy/v1" by
  //        apiV1.js, so nulling it degrades gracefully instead of deleting feedback.
  //      * prototypes.published_version_id / draft_version_id -> SET NULL: these are
  //        pointers back into prototype_versions. Without ON DELETE they BLOCK deleting a
  //        prototype (deleting its versions violates the pointer FK). SET NULL lets the
  //        version cascade-delete fire and nulls the now-dangling pointer. The
  //        prototypes<->prototype_versions cycle is safe for SET NULL: when a prototype is
  //        deleted its versions cascade-delete, which fires SET NULL on the very rows being
  //        removed — Postgres handles concurrent set-null-on-deleting-row fine.
  //      * access_log.prototype_id / nav_events.prototype_id -> CASCADE: telemetry rows are
  //        only meaningful with their prototype; they had NO FK before, so they neither
  //        cascaded nor blocked, just leaked. CASCADE cleans them up on delete.
  //
  //    Each ADD CONSTRAINT would FAIL if existing data violates it, so we first NULL out
  //    (SET NULL cols) or delete (CASCADE cols) any dangling references before adding.
  await _pool.query(`
    DO $$ BEGIN
      -- Clean dangling refs so the constraints can be added on a dirty DB.
      DELETE FROM comments  c WHERE NOT EXISTS (SELECT 1 FROM prototypes p WHERE p.id = c.prototype_id);
      UPDATE comments SET version_id = NULL
        WHERE version_id IS NOT NULL
          AND version_id NOT IN (SELECT id FROM prototype_versions);
      UPDATE prototypes SET published_version_id = NULL
        WHERE published_version_id IS NOT NULL
          AND published_version_id NOT IN (SELECT id FROM prototype_versions);
      UPDATE prototypes SET draft_version_id = NULL
        WHERE draft_version_id IS NOT NULL
          AND draft_version_id NOT IN (SELECT id FROM prototype_versions);
      DELETE FROM access_log a WHERE NOT EXISTS (SELECT 1 FROM prototypes p WHERE p.id = a.prototype_id);
      DELETE FROM nav_events  n WHERE NOT EXISTS (SELECT 1 FROM prototypes p WHERE p.id = n.prototype_id);

      ALTER TABLE comments   DROP CONSTRAINT IF EXISTS comments_prototype_fk;
      ALTER TABLE comments   ADD  CONSTRAINT comments_prototype_fk
        FOREIGN KEY (prototype_id) REFERENCES prototypes(id) ON DELETE CASCADE;

      -- Drop the auto-generated FK from the original "ADD COLUMN ... REFERENCES"
      -- (default NO ACTION) as well as our named one, then re-add with SET NULL.
      ALTER TABLE comments   DROP CONSTRAINT IF EXISTS comments_version_id_fkey;
      ALTER TABLE comments   DROP CONSTRAINT IF EXISTS comments_version_fk;
      ALTER TABLE comments   ADD  CONSTRAINT comments_version_fk
        FOREIGN KEY (version_id) REFERENCES prototype_versions(id) ON DELETE SET NULL;

      UPDATE explanations SET version_id = NULL
        WHERE version_id IS NOT NULL
          AND version_id NOT IN (SELECT id FROM prototype_versions);
      ALTER TABLE explanations DROP CONSTRAINT IF EXISTS explanations_version_id_fkey;
      ALTER TABLE explanations DROP CONSTRAINT IF EXISTS explanations_version_fk;
      ALTER TABLE explanations ADD  CONSTRAINT explanations_version_fk
        FOREIGN KEY (version_id) REFERENCES prototype_versions(id) ON DELETE SET NULL;

      ALTER TABLE prototypes DROP CONSTRAINT IF EXISTS prototypes_published_version_id_fkey;
      ALTER TABLE prototypes DROP CONSTRAINT IF EXISTS prototypes_pub_ver_fk;
      ALTER TABLE prototypes ADD  CONSTRAINT prototypes_pub_ver_fk
        FOREIGN KEY (published_version_id) REFERENCES prototype_versions(id) ON DELETE SET NULL;

      ALTER TABLE prototypes DROP CONSTRAINT IF EXISTS prototypes_draft_version_id_fkey;
      ALTER TABLE prototypes DROP CONSTRAINT IF EXISTS prototypes_draft_ver_fk;
      ALTER TABLE prototypes ADD  CONSTRAINT prototypes_draft_ver_fk
        FOREIGN KEY (draft_version_id) REFERENCES prototype_versions(id) ON DELETE SET NULL;

      ALTER TABLE access_log DROP CONSTRAINT IF EXISTS access_log_prototype_fk;
      ALTER TABLE access_log ADD  CONSTRAINT access_log_prototype_fk
        FOREIGN KEY (prototype_id) REFERENCES prototypes(id) ON DELETE CASCADE;

      ALTER TABLE nav_events DROP CONSTRAINT IF EXISTS nav_events_prototype_fk;
      ALTER TABLE nav_events ADD  CONSTRAINT nav_events_prototype_fk
        FOREIGN KEY (prototype_id) REFERENCES prototypes(id) ON DELETE CASCADE;
    END $$
  `);

  // I. Backfill: every prototype with no versions becomes "v1, published" pointing
  //    at its existing filename. Idempotent — only fires for unversioned prototypes.
  //
  //    CONCURRENCY / DEPLOY SAFETY. This loop runs on EVERY boot. Under multi-instance
  //    startup or parallel Jest workers, two connections could both SELECT the same
  //    unversioned prototype and both INSERT "v1" -> UNIQUE(prototype_id, version)
  //    violation, crashing startup. We defend with BOTH layers:
  //      (a) a Postgres ADVISORY LOCK on a fixed key so only one connection runs the
  //          backfill section at a time. We take/release it on a DEDICATED client so the
  //          lock and unlock are guaranteed to be the same connection, released in finally.
  //      (b) ON CONFLICT (prototype_id, version) DO NOTHING on the INSERT so that even if
  //          a race slipped through, a lost insert is a no-op rather than a crash. When the
  //          insert did nothing we re-SELECT the existing v1 id so the pointer/version_id
  //          updates still target the correct row.
  //    Marker optimization: once 'v1-version-backfill' is recorded AND no unversioned
  //    prototypes remain, we skip the per-row work. The WHERE-NOT-EXISTS guard still runs
  //    (cheap) so a newly-appearing legacy prototype is never missed; the marker only lets
  //    us avoid the loop body when there is nothing to do.
  const BACKFILL_LOCK_KEY = 91537;
  const lockClient = await _pool.connect();
  try {
    await lockClient.query('SELECT pg_advisory_lock($1)', [BACKFILL_LOCK_KEY]);

    const { rows: markerRows } = await lockClient.query(
      'SELECT 1 FROM schema_migrations WHERE name = $1', ['v1-version-backfill']);
    const markerPresent = markerRows.length > 0;

    const { rows: unversioned } = await lockClient.query(`
      SELECT p.id, p.filename FROM prototypes p
      WHERE NOT EXISTS (SELECT 1 FROM prototype_versions v WHERE v.prototype_id = p.id)
    `);

    // Skip the expensive path only when the marker exists AND there is genuinely
    // nothing to backfill. Otherwise fall through and process the rows.
    if (!(markerPresent && unversioned.length === 0)) {
      for (const p of unversioned) {
        const client = await _pool.connect();
        try {
          await client.query('BEGIN');
          const vId = nanoid(12);
          const ins = await client.query(
            `INSERT INTO prototype_versions (id, prototype_id, version, filename, status, created_at)
             VALUES ($1, $2, 1, $3, 'published', $4)
             ON CONFLICT (prototype_id, version) DO NOTHING
             RETURNING id`,
            [vId, p.id, p.filename, new Date().toISOString()]
          );
          // If a concurrent worker beat us to it, the insert did nothing — re-select the
          // existing v1 id so the pointer/version_id updates target the right row.
          let effectiveVId = ins.rows[0] ? ins.rows[0].id : null;
          if (!effectiveVId) {
            const { rows } = await client.query(
              'SELECT id FROM prototype_versions WHERE prototype_id = $1 AND version = 1', [p.id]);
            effectiveVId = rows[0] ? rows[0].id : vId;
          }
          await client.query('UPDATE prototypes SET published_version_id = $1 WHERE id = $2', [effectiveVId, p.id]);
          await client.query(
            'UPDATE comments SET version_id = $1 WHERE prototype_id = $2 AND version_id IS NULL',
            [effectiveVId, p.id]
          );
          await client.query('COMMIT');
        } catch (e) {
          await client.query('ROLLBACK');
          throw e;
        } finally {
          client.release();
        }
      }

      // Record the marker (idempotent) now that the backfill has run to completion.
      await lockClient.query(
        `INSERT INTO schema_migrations (name, applied_at) VALUES ($1, $2)
         ON CONFLICT (name) DO NOTHING`,
        ['v1-version-backfill', new Date().toISOString()]
      );
    }

    // Explanations version-scope data migration (runs AFTER v1 backfill so
    // parent comments already carry version_id). Marker-guarded, same lock.
    const { rows: expMarker } = await lockClient.query(
      'SELECT 1 FROM schema_migrations WHERE name = $1', ['explanations-version-scope-v1']);
    if (!expMarker.length) {
      await runAnnotationVersionBackfill(lockClient);
      await lockClient.query(
        `INSERT INTO schema_migrations (name, applied_at) VALUES ($1, $2)
         ON CONFLICT (name) DO NOTHING`,
        ['explanations-version-scope-v1', new Date().toISOString()]);
    }

    // Original-version snapshot backfill for root comments (2026-11-30 thread-links
    // plan §6). Fill original_version_id + original_version_number on root rows that
    // have a live version_id but no snapshot yet. Replies are excluded (parent_id IS
    // NOT NULL). We deliberately do NOT bulk-assign unknown roots: a null version_id
    // root stays legacy_unknown. Marker-guarded so this only runs once.
    const { rows: ovMarker } = await lockClient.query(
      'SELECT 1 FROM schema_migrations WHERE name = $1', ['original-version-snapshot-v1']);
    if (!ovMarker.length) {
      await lockClient.query(`
        UPDATE comments c
           SET original_version_id     = c.version_id,
               original_version_number = pv.version
          FROM prototype_versions pv
         WHERE c.original_version_id IS NULL
           AND c.parent_id IS NULL
           AND c.version_id IS NOT NULL
           AND pv.id = c.version_id
      `);
      await lockClient.query(
        `INSERT INTO schema_migrations (name, applied_at) VALUES ($1, $2)
         ON CONFLICT (name) DO NOTHING`,
        ['original-version-snapshot-v1', new Date().toISOString()]);
    }

    // --- Org multi-tenancy migration: EMS consolidation (org-ems-consolidation-v1) ---
    // Decision: all existing data is confirmed TEST data owned by one team, so we
    // fold it into a SINGLE org named 'EMS' and make EVERY existing user an admin
    // of it (mass-granting admin is acceptable here). This REPLACES the earlier
    // 'org-multitenancy-v1' "Default Organization" fold; there is no per-boot
    // self-heal anymore — the migration is marker-guarded and one-time, and new
    // users join orgs via explicit invites (Task 1), not an auto-join.
    //
    // Under the same advisory lock as the v1 backfill, so concurrent/multi-
    // instance boots can't double-create the org. Idempotent: if the marker is
    // missing but an 'EMS' org already exists (e.g. a lost marker) we reuse it,
    // and all writes are ON CONFLICT / WHERE NULL guarded.
    const { rows: emsMarker } = await lockClient.query(
      'SELECT 1 FROM schema_migrations WHERE name = $1', ['org-ems-consolidation-v1']);
    const { rows: unassigned } = await lockClient.query(
      'SELECT 1 FROM prototypes WHERE org_id IS NULL LIMIT 1');
    const { rows: unassignedTokens } = await lockClient.query(
      'SELECT 1 FROM api_tokens WHERE org_id IS NULL LIMIT 1');

    if (emsMarker.length === 0 || unassigned.length > 0 || unassignedTokens.length > 0) {
      const nowIso = new Date().toISOString();
      // One atomic transaction for the whole fold: a crash mid-fold must not
      // leave a half-migrated DB (org created but prototypes unmoved, or the
      // marker recorded before the UPDATEs). Idempotent on re-run regardless.
      await lockClient.query('BEGIN');
      try {
        // Reuse an existing EMS org if present (idempotent even if the marker was
        // lost); otherwise create it with an opaque id.
        let { rows: emsOrg } = await lockClient.query(
          'SELECT id FROM organizations WHERE name = $1', ['EMS']);
        let emsOrgId = emsOrg[0] && emsOrg[0].id;
        if (!emsOrgId) {
          emsOrgId = nanoid(12);
          await lockClient.query(
            'INSERT INTO organizations (id, name, created_at) VALUES ($1,$2,$3)',
            [emsOrgId, 'EMS', nowIso]);
        }
        // Every existing user becomes an admin of EMS. The membership PK is a
        // fresh random id (NOT 'm_' || user_id): a deterministic PK collided on
        // org_memberships_pkey with legacy membership rows from the earlier
        // Default-Org fold / env-admin seed that used that same scheme, and
        // ON CONFLICT (org_id,user_id) does NOT cover the PK. WHERE NOT EXISTS
        // makes it idempotent on (org_id,user_id) without relying on a PK clash.
        await lockClient.query(
          `INSERT INTO org_memberships (id, org_id, user_id, role, created_at)
           SELECT 'm_' || replace(gen_random_uuid()::text, '-', ''), $1, u.id, 'admin', $2
             FROM users u
            WHERE NOT EXISTS (
              SELECT 1 FROM org_memberships m
               WHERE m.org_id = $1 AND m.user_id = u.id)`,
          [emsOrgId, nowIso]);
        // Move ALL existing prototypes + tokens into EMS.
        await lockClient.query('UPDATE prototypes SET org_id = $1 WHERE org_id IS NULL', [emsOrgId]);
        await lockClient.query('UPDATE api_tokens SET org_id = $1 WHERE org_id IS NULL', [emsOrgId]);
        await lockClient.query(
          `INSERT INTO schema_migrations (name, applied_at) VALUES ($1, $2)
           ON CONFLICT (name) DO NOTHING`,
          ['org-ems-consolidation-v1', nowIso]);
        await lockClient.query('COMMIT');
      } catch (e) {
        await lockClient.query('ROLLBACK');
        throw e;
      }
    }

    // After the backfill, org_id is mandatory on both tenant-scoped tables.
    // Enforced idempotently: ALTER ... SET NOT NULL is a no-op if already set and
    // only succeeds once every row has an org_id (guaranteed by the fold above).
    await lockClient.query(`
      DO $$ BEGIN
        IF EXISTS (SELECT 1 FROM information_schema.columns
                   WHERE table_name = 'prototypes' AND column_name = 'org_id' AND is_nullable = 'YES') THEN
          ALTER TABLE prototypes ALTER COLUMN org_id SET NOT NULL;
        END IF;
        IF EXISTS (SELECT 1 FROM information_schema.columns
                   WHERE table_name = 'api_tokens' AND column_name = 'org_id' AND is_nullable = 'YES') THEN
          ALTER TABLE api_tokens ALTER COLUMN org_id SET NOT NULL;
        END IF;
      END $$
    `);
  } finally {
    // Always release the advisory lock on the same connection that took it.
    await lockClient.query('SELECT pg_advisory_unlock($1)', [BACKFILL_LOCK_KEY]);
    lockClient.release();
  }

  return _pool;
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
                   docs_repos, org_invitations, storage_cleanup_queue,
                   reviewer_grants, reviewer_sessions,
                   reviewer_invitation_events, reviewer_invitations,
                   account_security_events, account_sessions,
                   api_operations,
                   review_brief_dismissals, prototype_version_briefs, review_brief_revisions,
                   org_memberships, organizations, users
    RESTART IDENTITY CASCADE
  `);
}

// One-time data migration for version-scoped annotations. Stamps every reply
// with its parent's version (new replies created by the pre-fix path carry
// NULL), then clears all legacy prototype-scoped explanations (Option A: no
// version reference survives). Idempotent; safe to re-run.
async function runAnnotationVersionBackfill(db) {
  await db.query(`
    UPDATE comments c SET version_id = p.version_id
    FROM comments p
    WHERE c.parent_id = p.id AND c.version_id IS NULL AND p.version_id IS NOT NULL
  `);
  await db.query(`DELETE FROM explanations WHERE version_id IS NULL`);
}

module.exports = { initDb, getDb, closeDb, cleanDb, seedDevUser, runAnnotationVersionBackfill };
