-- src/schema/baseline.sql
--
-- Baseline schema: the FINAL shape of every table/column/constraint/index that
-- the former ALTER-chain in src/db.js produced (verified identical via
-- pg_dump --schema-only against a DB built by the old chain). Every statement is
-- IF NOT EXISTS / existence-guarded, so applying it to an already-initialized DB
-- is a no-op. Column ORDER matters (it mirrors the historical attnum order so
-- old and new databases dump identically) — append new columns via a numbered
-- migration in src/db.js, never by editing this file.
--
-- Constraint names that are NOT Postgres auto-names (comments_prototype_fk,
-- comments_version_fk, explanations_version_fk, prototypes_pub_ver_fk,
-- prototypes_draft_ver_fk, access_log_prototype_fk, nav_events_prototype_fk) are
-- the names existing databases already carry; keep them.
--
-- FK delete semantics (why): a child that is meaningless without its prototype
-- CASCADEs (comments, versions, telemetry); pointers/stamps that must survive a
-- pruned version SET NULL (comments.version_id, explanations.version_id,
-- prototypes.published/draft_version_id). storage_cleanup_queue intentionally has
-- NO FK: its rows must outlive the prototype/org being torn down.

CREATE TABLE IF NOT EXISTS users (
  id                  TEXT PRIMARY KEY,
  email               TEXT UNIQUE NOT NULL,
  password_hash       TEXT NOT NULL,
  created_at          TEXT NOT NULL,
  -- Credential/security version, bumped on password change and suspension; every
  -- account session / API token records the version it was minted at.
  auth_version        INTEGER NOT NULL DEFAULT 1,
  password_changed_at TEXT,
  disabled_at         TEXT  -- set = suspended (no login, no machine access)
);

-- Org multi-tenancy. See
-- ../protolab-planning/docs/superpowers/specs/2026-07-29-org-multitenancy-design.md.
CREATE TABLE IF NOT EXISTS organizations (
  id          TEXT PRIMARY KEY,
  name        TEXT NOT NULL,
  created_at  TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS prototypes (
  id                   TEXT PRIMARY KEY,
  name                 TEXT NOT NULL,
  filename             TEXT NOT NULL,
  share_token          TEXT UNIQUE NOT NULL,
  created_at           TEXT NOT NULL,
  owner_id             TEXT REFERENCES users(id),
  -- Pointers into prototype_versions; FKs added below (circular reference).
  published_version_id TEXT,
  draft_version_id     TEXT,
  content_type         TEXT NOT NULL DEFAULT 'html',
  -- Bumped on every change of the live pointer (publish, rollback, go-live).
  publication_revision INTEGER NOT NULL DEFAULT 0,
  org_id               TEXT NOT NULL REFERENCES organizations(id)
);

CREATE TABLE IF NOT EXISTS prototype_versions (
  id            TEXT PRIMARY KEY,
  prototype_id  TEXT NOT NULL REFERENCES prototypes(id) ON DELETE CASCADE,
  version       INTEGER NOT NULL,
  filename      TEXT NOT NULL,
  status        TEXT NOT NULL CONSTRAINT prototype_versions_status_check
                  CHECK (status IN ('draft', 'published')),
  note          TEXT,
  created_at    TEXT NOT NULL,
  content_type  TEXT NOT NULL DEFAULT 'html',
  source_sha256 TEXT,  -- SHA-256 hex of the uploaded bytes (v2 basis verification)
  UNIQUE (prototype_id, version)
);

DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint
                  WHERE conname = 'prototypes_pub_ver_fk' AND conrelid = 'prototypes'::regclass) THEN
    ALTER TABLE prototypes ADD CONSTRAINT prototypes_pub_ver_fk
      FOREIGN KEY (published_version_id) REFERENCES prototype_versions(id) ON DELETE SET NULL;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint
                  WHERE conname = 'prototypes_draft_ver_fk' AND conrelid = 'prototypes'::regclass) THEN
    ALTER TABLE prototypes ADD CONSTRAINT prototypes_draft_ver_fk
      FOREIGN KEY (draft_version_id) REFERENCES prototype_versions(id) ON DELETE SET NULL;
  END IF;
END $$;

CREATE TABLE IF NOT EXISTS allowlist (
  prototype_id TEXT NOT NULL,
  email        TEXT NOT NULL,
  PRIMARY KEY (prototype_id, email),
  FOREIGN KEY (prototype_id) REFERENCES prototypes(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS access_log (
  id           SERIAL PRIMARY KEY,
  prototype_id TEXT NOT NULL CONSTRAINT access_log_prototype_fk
                 REFERENCES prototypes(id) ON DELETE CASCADE,
  email        TEXT NOT NULL,
  opened_at    TEXT NOT NULL,
  user_agent   TEXT
);

CREATE TABLE IF NOT EXISTS nav_events (
  id           SERIAL PRIMARY KEY,
  prototype_id TEXT NOT NULL CONSTRAINT nav_events_prototype_fk
                 REFERENCES prototypes(id) ON DELETE CASCADE,
  email        TEXT NOT NULL,
  page_url     TEXT NOT NULL,
  occurred_at  TEXT NOT NULL
);

-- Personal reviewer invitations: one reviewer email bound to one prototype. See
-- ../protolab-planning/docs/superpowers/plans/implemented/2026-11-30-personal-reviewer-invitations.md.
--   email              : normalized (trim+lowercase); immutable for the row's life.
--   credential_version : bumped by replace/reissue (old grants fail). Extend does not.
--   row_revision       : bumped by every lifecycle mutation (stale-admin-action guard).
--   token_hash         : SHA-256 of the raw secret; nulled on revoke/archive.
--   secret_enc         : AES-256-GCM ciphertext (iv:tag:ct hex) under
--                        INVITATION_SECRET_KEY so an admin can re-copy the link.
--   status             : 'active' while live; expiry is computed from expires_at.
--   first_opened_at    : first successful email-gate entry.
--   last_activity_at   : last authorized reviewer request via this invitation.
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
);

CREATE TABLE IF NOT EXISTS comments (
  id                      TEXT PRIMARY KEY,
  prototype_id            TEXT NOT NULL CONSTRAINT comments_prototype_fk
                            REFERENCES prototypes(id) ON DELETE CASCADE,
  email                   TEXT NOT NULL,
  type                    TEXT NOT NULL CONSTRAINT comments_type_check
                            CHECK (type IN ('general', 'element', 'reply', 'range')),
  element_selector        TEXT,
  element_label           TEXT,
  element_tag             TEXT,
  breadcrumb              TEXT,
  comment                 TEXT NOT NULL,
  page_url                TEXT,
  created_at              TEXT NOT NULL,
  tag                     TEXT,
  x_pct                   REAL,
  y_pct                   REAL,
  parent_id               TEXT REFERENCES comments(id) ON DELETE CASCADE,
  -- Version the feedback was made against (NULL = legacy/v1).
  version_id              TEXT CONSTRAINT comments_version_fk
                            REFERENCES prototype_versions(id) ON DELETE SET NULL,
  resolved_at             TEXT,
  resolved_in_version     INTEGER,
  -- Range (text-selection) anchors; only 'range' rows use them.
  anchor_quote            TEXT,
  anchor_prefix           TEXT,
  anchor_suffix           TEXT,
  anchor_start            INTEGER,
  anchor_end              INTEGER,
  -- Consented screenshot context. See
  -- ../protolab-planning/docs/superpowers/plans/implemented/comment-screenshot-context.md.
  --   screenshot_x_pct/y_pct: pin position WITHIN the captured image (0..1),
  --   distinct from x_pct/y_pct (pin position within the ELEMENT).
  screenshot_key          TEXT,
  screenshot_thumb        TEXT,
  screenshot_w            INTEGER,
  screenshot_h            INTEGER,
  screenshot_x_pct        REAL,
  screenshot_y_pct        REAL,
  -- Server-derived authorship: author_kind 'account' | 'reviewer' |
  -- 'invited_reviewer' | NULL (legacy). The request body never sets these.
  author_user_id          TEXT REFERENCES users(id) ON DELETE SET NULL,
  author_kind             TEXT,
  author_invitation_id    TEXT REFERENCES reviewer_invitations(id) ON DELETE SET NULL,
  -- Immutable original-version snapshot for root comments (NOT a live FK).
  original_version_id     TEXT,
  original_version_number INTEGER,
  page_context            JSONB,
  revision                INTEGER NOT NULL DEFAULT 0  -- root thread revision counter
);

CREATE TABLE IF NOT EXISTS explanations (
  id               TEXT PRIMARY KEY,
  prototype_id     TEXT NOT NULL,
  element_selector TEXT NOT NULL,
  x_pct            REAL,
  y_pct            REAL,
  page_url         TEXT,
  body             TEXT NOT NULL,
  created_at       TEXT NOT NULL,
  updated_at       TEXT NOT NULL,
  version_id       TEXT CONSTRAINT explanations_version_fk
                     REFERENCES prototype_versions(id) ON DELETE SET NULL,
  FOREIGN KEY (prototype_id) REFERENCES prototypes(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS api_tokens (
  id           TEXT PRIMARY KEY,
  user_id      TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  token_hash   TEXT NOT NULL,
  name         TEXT NOT NULL,
  created_at   TEXT NOT NULL,
  last_used_at TEXT,
  scopes       JSONB,    -- NULL = legacy token (default read/write/publish scopes)
  auth_version INTEGER,  -- bound to users.auth_version at issuance
  org_id       TEXT NOT NULL REFERENCES organizations(id)
);

CREATE TABLE IF NOT EXISTS schema_migrations (
  name       TEXT PRIMARY KEY,
  applied_at TEXT
);

CREATE TABLE IF NOT EXISTS org_memberships (
  id          TEXT PRIMARY KEY,
  org_id      TEXT NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  user_id     TEXT NOT NULL REFERENCES users(id)         ON DELETE CASCADE,
  role        TEXT NOT NULL CONSTRAINT org_memberships_role_check CHECK (role IN ('admin','viewer')),
  created_at  TEXT NOT NULL,
  UNIQUE (org_id, user_id)
);

-- Org invitations: 'pending' -> 'accepted' | 'revoked'. token = nanoid(24) link
-- handle; email stored lowercased. The terminal check pins accepted_at/revoked_at
-- to status. expires_at NULL = legacy invite without expiry.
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
  expires_at  TEXT,
  CONSTRAINT org_invitations_terminal_check CHECK (
    (status = 'pending'  AND accepted_at IS NULL AND revoked_at IS NULL) OR
    (status = 'accepted' AND accepted_at IS NOT NULL AND revoked_at IS NULL) OR
    (status = 'revoked'  AND revoked_at  IS NOT NULL AND accepted_at IS NULL)
  )
);

-- Durable queue of object-storage deletes (no FKs on purpose, see header).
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
);

-- Append-only invitation lifecycle audit. Never stores a raw secret.
CREATE TABLE IF NOT EXISTS reviewer_invitation_events (
  id            TEXT PRIMARY KEY,
  invitation_id TEXT NOT NULL REFERENCES reviewer_invitations(id) ON DELETE CASCADE,
  event         TEXT NOT NULL,
  actor_user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
  detail        TEXT,
  created_at    TEXT NOT NULL
);

-- Server-side reviewer session store (separate from express-session). Grants
-- have a FIXED expiry. ON UPDATE CASCADE carries grants through session-id
-- rotation (fixation defense).
CREATE TABLE IF NOT EXISTS reviewer_sessions (
  id          TEXT PRIMARY KEY,
  csrf_token  TEXT NOT NULL,
  created_at  TEXT NOT NULL,
  expires_at  TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS reviewer_grants (
  id                 TEXT PRIMARY KEY,
  session_id         TEXT NOT NULL REFERENCES reviewer_sessions(id) ON DELETE CASCADE ON UPDATE CASCADE,
  invitation_id      TEXT NOT NULL REFERENCES reviewer_invitations(id) ON DELETE CASCADE,
  prototype_id       TEXT NOT NULL REFERENCES prototypes(id) ON DELETE CASCADE,
  credential_version INTEGER NOT NULL,
  entered_at         TEXT NOT NULL,
  expires_at         TEXT NOT NULL,
  UNIQUE (session_id, prototype_id)
);

-- Draft version <-> root threads it proposes to address (distinct from resolved_at).
CREATE TABLE IF NOT EXISTS prototype_version_threads (
  id          TEXT PRIMARY KEY,
  version_id  TEXT NOT NULL REFERENCES prototype_versions(id) ON DELETE CASCADE,
  thread_id   TEXT NOT NULL REFERENCES comments(id)            ON DELETE CASCADE,
  created_at  TEXT NOT NULL,
  UNIQUE (version_id, thread_id)
);

-- Idempotency receipts, keyed (org, token, operation). Never holds secrets.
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
);

-- Review brief: immutable revisions, one per-version draft/binding row, and
-- per-actor dismissals (account XOR invitation).
CREATE TABLE IF NOT EXISTS review_brief_revisions (
  id             TEXT PRIMARY KEY,
  prototype_id   TEXT NOT NULL REFERENCES prototypes(id) ON DELETE CASCADE,
  heading        TEXT,
  body           TEXT NOT NULL,
  content_hash   TEXT NOT NULL,
  author_user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
  created_at     TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS prototype_version_briefs (
  version_id            TEXT PRIMARY KEY REFERENCES prototype_versions(id) ON DELETE CASCADE,
  prototype_id          TEXT NOT NULL REFERENCES prototypes(id) ON DELETE CASCADE,
  published_revision_id TEXT REFERENCES review_brief_revisions(id) ON DELETE RESTRICT,
  draft_heading         TEXT,
  draft_body            TEXT,
  draft_revision        INTEGER NOT NULL DEFAULT 0,
  binding_revision      INTEGER NOT NULL DEFAULT 0,
  updated_by            TEXT REFERENCES users(id) ON DELETE SET NULL,
  updated_at            TEXT
);

CREATE TABLE IF NOT EXISTS review_brief_dismissals (
  id                 TEXT PRIMARY KEY,
  prototype_id       TEXT NOT NULL REFERENCES prototypes(id) ON DELETE CASCADE,
  revision_id        TEXT NOT NULL REFERENCES review_brief_revisions(id) ON DELETE CASCADE,
  account_user_id    TEXT REFERENCES users(id) ON DELETE CASCADE,
  invitation_id      TEXT REFERENCES reviewer_invitations(id) ON DELETE CASCADE,
  first_dismissed_at TEXT NOT NULL,
  last_dismissed_at  TEXT NOT NULL,
  CONSTRAINT review_brief_dismissals_actor_chk
    CHECK ((account_user_id IS NOT NULL) <> (invitation_id IS NOT NULL))
);

-- Account-session registry. sid_hash = SHA-256 of the Express session id.
-- purpose 'full' | 'pw_update' (restricted legacy-password-upgrade session).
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
);

-- Bounded account audit. Never stores passwords, hashes, cookies or tokens.
CREATE TABLE IF NOT EXISTS account_security_events (
  id         TEXT PRIMARY KEY,
  user_id    TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  session_id TEXT,
  event      TEXT NOT NULL,
  result     TEXT,
  ip         TEXT,
  user_agent TEXT,
  created_at TEXT NOT NULL
);

-- Indexes --------------------------------------------------------------------
CREATE INDEX IF NOT EXISTS idx_prototypes_org        ON prototypes(org_id, created_at);
CREATE INDEX IF NOT EXISTS idx_prototypes_owner      ON prototypes(owner_id);
CREATE INDEX IF NOT EXISTS idx_comments_prototype    ON comments(prototype_id);
CREATE INDEX IF NOT EXISTS idx_access_log_proto      ON access_log(prototype_id);
CREATE INDEX IF NOT EXISTS idx_nav_events_proto      ON nav_events(prototype_id, email, occurred_at);
CREATE INDEX IF NOT EXISTS idx_api_tokens_user       ON api_tokens(user_id);
CREATE INDEX IF NOT EXISTS idx_memberships_user      ON org_memberships(user_id);
CREATE INDEX IF NOT EXISTS idx_memberships_org       ON org_memberships(org_id);
CREATE INDEX IF NOT EXISTS idx_invites_org           ON org_invitations(org_id, status);
CREATE INDEX IF NOT EXISTS idx_storage_cleanup_due   ON storage_cleanup_queue(status, next_attempt_at);
CREATE INDEX IF NOT EXISTS idx_reviewer_inv_proto    ON reviewer_invitations(prototype_id);
CREATE INDEX IF NOT EXISTS idx_reviewer_inv_expiry   ON reviewer_invitations(status, expires_at);
CREATE INDEX IF NOT EXISTS idx_reviewer_inv_events   ON reviewer_invitation_events(invitation_id, created_at);
CREATE INDEX IF NOT EXISTS idx_reviewer_grants_session ON reviewer_grants(session_id);
CREATE INDEX IF NOT EXISTS idx_reviewer_sessions_expiry ON reviewer_sessions(expires_at);
CREATE INDEX IF NOT EXISTS idx_pvt_version           ON prototype_version_threads(version_id);
CREATE INDEX IF NOT EXISTS idx_pvt_thread            ON prototype_version_threads(thread_id);
CREATE INDEX IF NOT EXISTS idx_api_ops_org           ON api_operations(org_id, expires_at);
CREATE INDEX IF NOT EXISTS idx_brief_rev_proto       ON review_brief_revisions(prototype_id);
CREATE INDEX IF NOT EXISTS idx_version_briefs_proto  ON prototype_version_briefs(prototype_id);
CREATE INDEX IF NOT EXISTS idx_account_sessions_user ON account_sessions(user_id, revoked_at);
CREATE INDEX IF NOT EXISTS idx_account_sessions_sid  ON account_sessions(sid_hash);
CREATE INDEX IF NOT EXISTS idx_account_sessions_expiry ON account_sessions(absolute_expiry);
CREATE INDEX IF NOT EXISTS idx_security_events_user  ON account_security_events(user_id, created_at);
CREATE INDEX IF NOT EXISTS idx_security_events_created ON account_security_events(created_at);
CREATE INDEX IF NOT EXISTS idx_explanations_version  ON explanations(prototype_id, version_id);

-- Explanation upsert guard, version-scoped. COALESCE (not NULL-distinct) so two
-- NULL-version rows on one selector still collide (23505 -> 409 contract).
CREATE UNIQUE INDEX IF NOT EXISTS idx_explanations_unique
  ON explanations(prototype_id, element_selector, COALESCE(page_url, ''), COALESCE(version_id, ''));
-- At most one PENDING invite per (org, email); terminal rows never block a re-invite.
CREATE UNIQUE INDEX IF NOT EXISTS uq_invites_pending
  ON org_invitations(org_id, email) WHERE status = 'pending';
-- At most one managed (non-archived) reviewer invitation per prototype + email.
CREATE UNIQUE INDEX IF NOT EXISTS uq_reviewer_inv_managed
  ON reviewer_invitations(prototype_id, LOWER(email)) WHERE status <> 'archived';
-- One dismissal per (revision, actor), separately for each actor kind.
CREATE UNIQUE INDEX IF NOT EXISTS uq_brief_dismiss_account
  ON review_brief_dismissals(revision_id, account_user_id) WHERE account_user_id IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS uq_brief_dismiss_invite
  ON review_brief_dismissals(revision_id, invitation_id) WHERE invitation_id IS NOT NULL;
