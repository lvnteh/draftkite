# Deployment

Operator runbook for the proto-share app (Node/Express, CommonJS). Keep this
factual — every env var below is read by `src/config.js` or the code paths noted.

## Required environment

| Variable | Required | Notes |
|----------|----------|-------|
| `DATABASE_URL` | Yes | Postgres connection string. Must be a **direct** session connection (see below), not a transaction pooler. |
| `SESSION_SECRET` | Yes in production | Signs session cookies. In `NODE_ENV=production` the app **throws on boot** if this is unset (`config.js` refuses to start with a default secret). Outside production it falls back to a dev-only value. |
| `STORAGE_BACKEND` | Yes in production | Explicit storage backend: `volume` \| `supabase` \| `local`. No longer inferred from Supabase creds. In `NODE_ENV=production` the app **throws on boot** if unset, and `local` is **forbidden**. Defaults to `local` in dev/test. Production today runs `volume` (see Storage below). |
| `UPLOADS_PATH` | For `volume`/`local` | Directory for `volume` and `local` files. Set under the Railway volume mount for prod (e.g. `/data/uploads`). Defaults to `./uploads`. |
| `RAILWAY_VOLUME_MOUNT_PATH` | For `volume` | Railway persistent-volume mount (prod: `/data`). `volume` mode validates that `UPLOADS_PATH` lives inside a real mount here. |
| `SUPABASE_URL` | For `supabase` | Supabase project URL. Required only when `STORAGE_BACKEND=supabase` (or during a transfer to/from it). |
| `SUPABASE_SERVICE_ROLE_KEY` | For `supabase` | Service-role key (server-side secret, never ship to the browser). Required only when `STORAGE_BACKEND=supabase`. |
| `SUPABASE_STORAGE_BUCKET` | No | Private bucket name (for `supabase`). Defaults to `prototypes`. |
| `STORAGE_MAINTENANCE` | No | Write-freeze switch: `0` normal, `1` freezes mutating `/admin`,`/api`,`/p`,`/review` requests with 503 (migration window). Invalid values fail on boot. |
| `MAX_PROTOTYPE_BYTES` | No | Max bytes for a **new** prototype/version upload. Default 20 MiB. Existing files stay readable regardless. |
| `STORAGE_MIN_FREE_BYTES` | No | Free-space reserve the volume preserves; new writes are rejected before consuming it. Default 50 MiB. May be `0`. |
| `BASE_URL` | Recommended | Public URL of the deployment (used to build share links). Defaults to `http://localhost:3000`. |
| `PORT` | No | Listen port. Defaults to `3000`. |
| `ADMIN_USER` / `ADMIN_EMAIL` / `ADMIN_PASSWORD_HASH` | Recommended | Seed admin account. On first boot, if the `users` table is empty and email+hash are set, the admin is inserted and any unowned prototypes are backfilled to it. `ADMIN_PASSWORD_HASH` is a **bcrypt** hash and stays supported: on the seeded admin's first login the hash is verified and transparently upgraded to scrypt — unless the seeded password is below the 15-char policy, in which case login is forced through a one-time password-upgrade step (see Account & session security). |
| `CSRF_ENABLED` | No | Set to `'1'` to enforce CSRF in non-production. CSRF is **auto-enabled** whenever `NODE_ENV=production`, so you rarely set this explicitly outside dev. |
| `NODE_ENV` | Recommended | Set to `production` in prod. Enables secure cookies (HTTPS-only), CSRF enforcement, requires `SESSION_SECRET`, requires an explicit `STORAGE_BACKEND` (and forbids `local`), and switches sessions + rate limiting to shared Postgres stores. |
| `PGSSLMODE` | No | Set to `disable` for a local/non-SSL Postgres. For localhost/127.0.0.1 the app already disables SSL automatically; managed Postgres uses SSL with `rejectUnauthorized: false`. |
| `SESSION_STORE` | No | Force the Postgres session store outside production with `pg` (it is automatic when `NODE_ENV=production`). |
| `RATE_LIMIT_STORE` | No | Force the shared Postgres rate-limit store outside production with `pg` (automatic when `NODE_ENV=production`). |
| Account/session tuning | No | All optional, safe defaults baked in. Main knobs: `SCRYPT_N`/`SCRYPT_R`/`SCRYPT_P`/`SCRYPT_KEYLEN`/`SCRYPT_MAXMEM` (hash cost for new scrypt hashes), `PASSWORD_MIN_LENGTH` (15) / `PASSWORD_MAX_LENGTH` (128), `ACCOUNT_IDLE_MS` (24h) / `ACCOUNT_ABSOLUTE_MS` (14d), `REAUTH_WINDOW_MS` (5m). See `.env.example` for the full set and defaults. |

## Multi-instance / horizontal scaling

The app is safe to run as **multiple instances** behind a load balancer, but the
shared state must live in Postgres, not process memory. This is automatic when
`NODE_ENV=production`:

- **Sessions** — persisted via `connect-pg-simple` in a `session` table
  (auto-created on first write). Survives redeploys and is shared across
  instances, so a user isn't logged out when the balancer routes them to a
  different instance. In dev/test the in-process MemoryStore is used (no extra
  DB handles; single process needs no sharing).
- **Rate limiting** — backed by a shared Postgres store
  (`@acpr/rate-limit-postgresql`), so login/signup/comment limits are enforced
  globally across instances rather than per-instance. In dev/test the
  synchronous in-memory store is used. (Login throttling is layered — see
  Account & session security.)
- **File storage** — MUST be `volume` or `supabase` in production (see below);
  `local` disk is per-instance ephemeral and is forbidden in production.
- **DB migrations** — `initDb()` is advisory-locked, so whichever instance wins
  the lock runs the one-time backfills; the others wait and find nothing to do.

No sticky sessions / session affinity are required once the above are in place.

## Storage — explicit backend (`volume` in production)

Uploaded prototype `.html`/`.md` files (and comment screenshots) are stored via
an **explicit** backend chosen by `STORAGE_BACKEND` — `volume`, `supabase`, or
`local`. This is **no longer inferred** from whether Supabase creds happen to be
set. In `NODE_ENV=production` an explicit value is **required** (the app refuses
to start without one) and `local` is **forbidden** (a container's ephemeral disk
loses uploads on redeploy and hides them from other instances). Unknown values
fail on boot everywhere. Dev/test default to `local`.

- **`volume`** (current production setting) — bytes live on a Railway persistent
  volume. `UPLOADS_PATH` must resolve **inside** `RAILWAY_VOLUME_MOUNT_PATH`
  (prod: `/data`), which is verified to be a real mount point. On boot (and in
  `/health`) it validates the mount and requires a one-time initialization
  **marker** written by the migration utility; a missing/incompatible marker
  fails readiness. Writes are atomic (temp → fsync → rename) and respect
  `STORAGE_MIN_FREE_BYTES`.
- **`supabase`** — uploads go to a private Supabase bucket. Requires
  `SUPABASE_URL` + `SUPABASE_SERVICE_ROLE_KEY` + `SUPABASE_STORAGE_BUCKET`
  (default `prototypes`).
- **`local`** — local disk at `UPLOADS_PATH` (default `./uploads`). Dev/test
  only; forbidden in production.

`STORAGE_MAINTENANCE=1` write-freezes mutating requests (503) for a migration
window; `MAX_PROTOTYPE_BYTES` (default 20 MiB) caps new uploads.

## Account & session security

Account login and sessions are hardened (branch `feat/account-login-security`,
2026-11-30 plan). No external hashing dependency is added.

- **Password hashing** — new/changed passwords are hashed with Node's built-in
  **scrypt**; each hash embeds its own work parameters. Existing **bcrypt**
  hashes are verified and transparently upgraded to scrypt on a correct login
  (including a seeded `ADMIN_PASSWORD_HASH`).
- **Password policy** — minimum **15** Unicode code points (max 128); a small
  bundled common-password list is rejected. Length is counted in code points,
  not bytes, so there is **no silent 72-byte truncation**. A verified bcrypt
  account whose password is below policy is sent through a one-time,
  restricted password-upgrade step.
- **Session registry** — account sessions are tracked in a Postgres
  `account_sessions` table with a **24-hour idle** timeout and a **14-day
  absolute** maximum. A credential-version bump or revocation invalidates a
  session at the next request. Login/signup regenerate the Express session and
  rotate the CSRF token.
- **Layered login throttling** — replaces the old single 5/IP limiter: a broad
  IP ceiling (100 / 15 min) plus a per-(IP, account) failure counter (10 / 15
  min, cleared on a successful login). Backed by the shared Postgres store in
  production.
- **Operator tooling** — `node scripts/account-security.js` with
  `suspend` / `reenable` / `status` / `find` / `whoami`. There is **no
  password-recovery flow** in this phase (intentional); suspend bumps
  `auth_version` (killing sessions + API tokens), re-enable lets the user sign
  in fresh without reviving old sessions.
- **Tuning env vars** — all optional with safe defaults (`SCRYPT_*`,
  `PASSWORD_MIN/MAX_LENGTH`, `ACCOUNT_IDLE_MS`, `ACCOUNT_ABSOLUTE_MS`,
  `REAUTH_WINDOW_MS`, …). See `.env.example` for the full list.

**Rollout note.** Deploying this forces a **one-time re-login for everyone** —
the new session registry does not grandfather old cookies. Once scrypt hashes
exist, any code rollback must keep a scrypt-capable verifier: **do not roll back
to bcrypt-only code**, or those accounts can no longer log in.

## Health check

`GET /health` verifies Postgres connectivity (`SELECT 1`) and — in `volume`
storage mode — that the volume mount is present with a valid initialization
marker. It returns `200 {status:"ok"}` only when all checks pass, `503`
otherwise, so a load balancer pulls a broken instance out of rotation. Output
stays generic (no internal paths/credentials). `railway.toml` uses `/health` as
its `healthcheckPath`. (`GET /` serves a static landing page and is not a
readiness signal.)

Allowed signup email domains are hardcoded in `config.js` (`sap.com`,
`emarsys.com`); change them there, not via env.

## Database connection — use the DIRECT connection

`initDb()` (in `src/db.js`) acquires a Postgres **advisory lock** (`pg_advisory_lock`)
to guard the one-time v1 version backfill so concurrent or multi-instance boots
are race-safe. Advisory locks are **session-scoped** — they require a real,
persistent session connection.

- On Supabase, use the **Direct connection** (port **5432**), not the transaction
  pooler (port **6543**). The transaction pooler multiplexes statements across
  backends and does not preserve a session, which breaks advisory locks.
- On an IPv4-only host, use Supabase's **Session pooler** string (also port 5432,
  session-scoped) — it is fine because it keeps a session; the *transaction*
  pooler is the one to avoid.

## Migrations

There is no separate migration step. `initDb()` runs automatically on boot and is
idempotent:

- Schema is created with `CREATE TABLE IF NOT EXISTS` and guarded `ALTER`s
  (`ADD COLUMN IF NOT EXISTS`, `DROP CONSTRAINT IF EXISTS` + re-add).
- The v1 prototype-version backfill runs **once**, protected by the advisory lock
  above plus an `ON CONFLICT DO NOTHING` insert and a `schema_migrations` marker
  row (`v1-version-backfill`). Once the marker exists and no unversioned
  prototypes remain, the expensive loop is skipped on subsequent boots.
- The server **blocks on `initDb()` before it starts listening**, so a booting
  instance never serves traffic against an unmigrated schema.

This makes rolling / multi-instance deploys safe: whichever instance wins the
advisory lock runs the backfill; the others wait, then find nothing to do.

## Deploy targets

`railway.toml` and `Dockerfile` already exist:

- `Dockerfile` — `node:20-alpine`, `npm ci --only=production`, copies `src/` and
  `public/`, runs `node src/server.js` on port 3000.
- `railway.toml` — dockerfile builder, `startCommand = "node src/server.js"`,
  health check on `/`.

Minimal host setup (Railway or any container host):

1. Set `DATABASE_URL` (direct/session connection, port 5432).
2. Set `SESSION_SECRET` to a long random string.
3. Set `NODE_ENV=production`.
4. Choose storage: for `STORAGE_BACKEND=volume` (current prod), attach a Railway
   volume, set `RAILWAY_VOLUME_MOUNT_PATH` (e.g. `/data`) and `UPLOADS_PATH`
   under it, and run the migration utility once so the init marker exists.
   For `STORAGE_BACKEND=supabase`, set `SUPABASE_URL`,
   `SUPABASE_SERVICE_ROLE_KEY`, optionally `SUPABASE_STORAGE_BUCKET`. `local` is
   not allowed in production.
5. Set `BASE_URL` to the public URL, and `ADMIN_EMAIL` / `ADMIN_PASSWORD_HASH`
   to seed the first admin.
6. Deploy. `initDb()` migrates on boot, then the server begins listening.

## Tests / CI

- `npm run test:serial` — runs Jest serially; **requires a Postgres** reachable
  via `DATABASE_URL`. DB-gated suites skip themselves when `DATABASE_URL` is
  unset; the MCP and inject unit suites run without a database.
- `npm test` — parallel Jest. Safe because `tests/setup.js` truncates all data
  tables per test file (`afterAll` → `cleanDb`), giving each file a clean slate.
- `npm run lint` — ESLint (flat config in `eslint.config.js`).
- `npm run check` — `lint` + `test`.

CI (`.github/workflows/ci.yml`) runs on push / PR to `main`: it spins up a
`postgres:16` service container, installs with `npm ci`, runs lint
(non-blocking initially), and runs `npm run test:serial` with
`DATABASE_URL=postgresql://postgres:postgres@localhost:5432/postgres`,
`PGSSLMODE=disable`, and a dummy `SESSION_SECRET`.
