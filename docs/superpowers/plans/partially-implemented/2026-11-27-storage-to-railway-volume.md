# Implementation plan — Move Draftkite file storage to the Railway volume

> **Status (2026-11-30): Partially complete: code deployed; operational closeout unverified.**
> **Evidence:** Commit `d87726f` implements Tasks 1–5; `f899487` is deployed successfully. `docs/DEPLOYMENT.md` reports volume storage in production.
> **Current scope:** The read-only deployment check does not prove the copy manifest, byte verification, persistence checks, backup coverage, or recovery-retention closeout. Record that evidence before declaring the whole migration complete; do not assume the cutover must be repeated.
> [Plan index](../README.md). The dated status note takes precedence over the original task list.

**Originally drafted:** 2026-11-27. **Revision 3:** 2026-11-30.
**Status audit:** 2026-11-30. Tasks 1–5 are implemented in `d87726f`. The
[deployment guide](../../../DEPLOYMENT.md) reports `volume` as the production
backend, and Railway confirms deployed commit `f899487` is `SUCCESS`. The
connector redacts variable values, so this audit did not independently verify
the selected backend or the contents of the mounted volume.

Before marking Task 6 and the whole plan complete, locate or record:

- [ ] The cutover manifest, inventory totals, and copy/verification results.
- [ ] Representative prototype/version/screenshot reads and writes, including
  persistence after redeploy and reopening writes.
- [ ] The database/file backup checkpoint, backup policy, and recovery owner.
- [ ] The recovery-retention deadline and decision on retained Supabase objects
  and credentials.

These are unverified closeout items, not evidence that the cutover never
happened. Confirm the current state before running any migration commands.

This revision replaces revision 2 in this file and incorporates storage findings
R7/R8 from the [plan critique](../archive/2026-11-27-auth-storage-plan-critique.md).
The [personal reviewer invitation plan](../implemented/2026-11-30-personal-reviewer-invitations.md)
remains a separate release.

## 1. Outcome, scope, and decisions

Draftkite will read and write prototype HTML, Markdown, and stored comment
screenshots on its existing Railway volume. Existing prototype IDs, version
history, comments, organization ownership, and review URLs will keep working.
The switch changes where file bytes live; Postgres remains the metadata store.

### Accepted direction

- Use the existing volume mounted at `/data`, with one application replica.
- Current data is test data. Keep migration complexity proportionate to that
  situation; a continuous dual-write system is unnecessary.
- Railway storage cost is no longer a concern. Do not describe storage as free: it
  still contributes to metered usage and backups may contribute too.
- The GitHub-backed Docs application is excluded. No Docs storage, routes,
  configuration, or GitHub data are part of this migration.
- Database migration, email services, reviewer authentication policy, domain
  changes, and organization redesign are outside this workstream.

### Implementation defaults proposed by this plan

These fill in the previous plan's open implementation choices. They are proposed
defaults, rather than additional decisions already made by the user.

| Decision | Proposed implementation |
| --- | --- |
| Execution | One-shot operator command over SSH inside the running application service. |
| Target | `/data/uploads`, retaining the adapter's flat filename mapping. |
| Cutover | Enforced application write freeze; reads continue where existing sessions permit. |
| Backend selection | Explicit `STORAGE_BACKEND=volume`, with Supabase retained for recovery initially. |
| Migration policy | Preserve every DB-referenced file; fail on missing source data instead of silently dropping it. |
| New prototype upload limit | 20 MiB, configurable, on both admin and API uploads. Existing files remain readable regardless of this limit. |
| Free-space reserve | 50 MiB by default; reject new file writes before consuming the reserve. |
| Recovery retention | Keep the private Supabase source, credentials, and compatible release for at least 7 days after reopening writes. |
| Backups | Manual cutover snapshots and daily volume backups, with actual availability/retention checked during rollout. |

The immediate flag-only rollback window ends when application writes reopen.
Seven-day source retention does **not** imply seven days of flag-only rollback.

## 2. Evidence and current constraints

### Pre-implementation code audit on 2026-11-30

This table records the original baseline. Tasks 1–5 have since changed these
paths; use the status audit above and the current source when resuming.

| Area | Current behavior and implication |
| --- | --- |
| [Storage service](../../../../src/services/storage.js) | Uses Supabase whenever both credentials exist; otherwise uses `UPLOADS_PATH`. Production currently refuses the filesystem path. Backend selection must change before the move. |
| File layout | Prototype keys are basenames. Screenshot keys are `screenshots/<id>.png`, flattened to `<id>.png` on disk. Changing that mapping would break migration compatibility. |
| [Schema](../../../../src/db.js) | Files are referenced by `prototypes.filename`, every `prototype_versions.filename`, and non-null `comments.screenshot_key`. Inline `screenshot_thumb` data stays in Postgres. |
| [Admin routes](../../../../src/routes/admin.js) and [API routes](../../../../src/routes/apiV1.js) | Use the storage service, including draft uploads. Their Multer memory uploads currently have no explicit file-size limit. |
| [Comment API](../../../../src/routes/api.js) | Large PNG captures use file storage; small captures remain inline in the DB. Storage errors currently allow the comment to succeed without its screenshot. |
| [Cleanup queue](../../../../src/services/storageCleanup.js) | Deletion jobs contain keys but no backend identity. Switching backend with old work outstanding can mark a source object deleted after only checking the destination. |
| Cleanup scheduling | The reviewed code invokes a best-effort drain after organization deletion. No periodic/startup drain is wired in `server.js`, despite the comments describing restart-safe draining. |
| [Server](../../../../src/server.js) | `/health` checks Postgres only. Storage readiness and an enforced write freeze need explicit integration. |
| [Dockerfile](../../../../Dockerfile) | Uses Node 22 and copies `src/` and `public/`, but not `scripts/`. A script existing locally does not make it available in this image. |
| Old migration script | `scripts/migrate-uploads-to-supabase.js` copies only `.html`, skips by size, and misses screenshots/Markdown. It is not a safe reverse-migration tool. |
| [Deployment guide](../../../DEPLOYMENT.md) | Contains stale Supabase-only, build, health-check, and testing guidance. Update relevant instructions with the implementation. |

Reviewer invitation work is already changing shared application files in the
working tree. Recheck those files before implementation and integrate storage
changes without replacing that work. File references above intentionally avoid
line numbers that would become stale during this development.

### Railway baseline checked before implementation on 2026-11-30

The deployment ID and variable list below are the planning-time snapshot. The
later status audit is recorded above; do not treat this older inventory as the
current cutover state.

| Resource | Verified value |
| --- | --- |
| Project | `ProtoLab` — `056b64cb-cbb6-42a7-9503-66616d77e640` |
| Environment | `production` — `34194afb-4e13-4714-bd56-129e124554a7` |
| Application service | `DraftKite` — `3ee3ef63-a6f4-46c7-aa77-37f9491628ab` |
| File volume | `protolab-volume` — `69409d07-b161-43b4-80e3-6f55bcf675f2` |
| Mount / size / region | `/data` / 500 MB / `sfo` |
| Replicas | One |
| Public address | `https://protolab-production.up.railway.app` |
| Deployment observed | `fb4d8d6f-9d27-4943-9831-e66acb52b105`, status `SUCCESS` |
| Relevant variables present | `SUPABASE_URL`, `SUPABASE_SERVICE_ROLE_KEY`, `SUPABASE_STORAGE_BUCKET`, `UPLOADS_PATH`; values were not inspected. |

Postgres has a **different** 500 MB volume. File-storage changes must target the
application volume, not the database volume. Inline screenshots and metadata
continue consuming database space.

The service configuration API reports `RAILPACK`, while the checked-in
`railway.toml` specifies the Dockerfile builder. This is a configuration
discrepancy to resolve against the selected deployment's effective build settings,
not evidence that a particular artifact already contains the migration command.
Verify the script in the actual running artifact whichever builder is used.

Object counts, byte totals, free space, bucket integrity, mount permissions, and
existing backup schedules have **not** been audited live. The rollout preflight
below must measure them rather than assuming the volume is empty or large enough.

Railway mounts volumes at runtime, not during build/pre-deploy. `railway run`
executes locally with service variables and cannot populate the deployed volume.
Volume-backed services require a single replica and can have a short interruption
during redeploy. Sources: [volume availability](https://docs.railway.com/volumes#volume-availability),
[volume caveats](https://docs.railway.com/volumes/reference#caveats), and
[volume backups](https://docs.railway.com/volumes/backups#how-it-works).

## 3. Configuration contract

Add and validate these settings in `src/config.js`:

| Variable | Contract |
| --- | --- |
| `STORAGE_BACKEND` | Exactly `volume`, `supabase`, or `local`. Required in production. Defaults to `local` in development/test, independent of Supabase credentials. Unknown values fail in every environment. |
| `UPLOADS_PATH` | Existing setting. Set explicitly to `/data/uploads` for this volume deployment. Development default stays `./uploads`. |
| `STORAGE_MAINTENANCE` | `0` normally; `1` enforces the write freeze and pauses automatic cleanup. Invalid values fail. |
| `MAX_PROTOTYPE_BYTES` | Positive integer; default `20971520` (20 MiB), enforced on new HTML/Markdown uploads. |
| `STORAGE_MIN_FREE_BYTES` | Nonnegative integer; default `52428800` (50 MiB). Production volume writes preserve this reserve. |
| `SUPABASE_*` | Required only when using Supabase or running an explicit transfer to/from it. Keep existing values during the recovery period. |

Production rules:

1. `local` is forbidden. A directory on the container's ephemeral filesystem is
   never an acceptable fallback for `volume`.
2. `volume` wins even if Supabase credentials are still present. Normal volume
   reads/writes make no Supabase requests. Errors do not trigger fallback.
3. `supabase` requires both credentials and the configured private bucket. A
   connection/authentication failure must not activate filesystem storage.
4. Configure `STORAGE_BACKEND=supabase` **before** deploying code that requires an
   explicit value. The currently deployed code can ignore that new variable.
5. Do not change `DATABASE_URL`, session secrets, invitation keys, or public URLs
   as part of backend selection.

Tests must explicitly use isolated local directories and `STORAGE_BACKEND=local`
unless they are testing another backend. Clear inherited maintenance/limit
overrides in the test setup; production-guard tests opt into their own settings.
Never run migration tests against production credentials or the real mount.

## 4. Storage implementation

### Preserve the application-facing API

Keep the existing six verbs and `SCREENSHOT_PREFIX` export:

- `putPrototype(filename, body, contentType)` / `getPrototype(filename)` /
  `deletePrototype(filename)`; reads return UTF-8 text or `null` when absent.
- `putImage(key, body, contentType)` / `getImage(key)` / `deleteImage(key)`; reads
  return a `Buffer` or `null` when absent.

Add explicit backend construction in a small internal module, proposed as
`src/services/storageBackends.js`. The runtime facade selects one configured
backend; the migration command constructs both source and target deliberately.
The internal interface reads/writes bytes so transfer never decodes and re-encodes
HTML or Markdown. Lazy-load the Supabase client only when that backend is used.
Do not select a backend by temporarily mutating `process.env` inside a transfer.

| Stored key | Destination path |
| --- | --- |
| `abc123.html` | `/data/uploads/abc123.html` |
| `draft456.md` | `/data/uploads/draft456.md` |
| `screenshots/shot789.png` | `/data/uploads/shot789.png` |

The DB keeps its existing keys. MIME types still come from the existing content
type handling; the filesystem does not need a metadata sidecar for each object.

### Validate paths and the real mount

- Accept only supported prototype basenames and `screenshots/<basename>.png`
  keys. Reject absolute paths, traversal, extra separators, backslashes, control
  characters, and unexpected extensions. Do not silently sanitize a bad key
  with `basename()` and access a different file.
- Detect duplicate destination paths for different logical objects before any
  migration copy. Identical references to the same object are deduplicated;
  conflicting metadata or mappings require resolution.
- For Railway volume mode, require an absolute target inside the runtime
  `RAILWAY_VOLUME_MOUNT_PATH`, which must be `/data` for this deployment. Confirm
  `/data` is an actual mount using Linux mount information, not just `exists()`.
- Check real paths and reject symlinks that could redirect the root or object
  outside it. Only create `uploads/` after validating the parent mount.
- Probe create/write/read/delete with a unique temporary file. Report missing
  mount, permission, and read-only-filesystem errors distinctly in server logs.
  Never attempt to repair a missing mount by creating `/data`.
- After a complete verified copy, write a small initialization marker under
  `/data/.draftkite-storage/volume.json`, with layout version, target path, and
  successful migration run ID. Volume startup requires a compatible marker.
  An empty DB can be initialized by the same utility after verifying zero
  references; startup must not fabricate the marker.

Separate mount validation from the runtime readiness check: the migration needs
to populate a validated target before its marker exists, while ordinary runtime
volume access requires successful initialization. Backend construction itself
should not start copying, create a marker, or select another backend.
Volume I/O must also reject a mount/root that becomes unavailable after startup;
do not rely solely on `/health`, or recreate a missing storage root on a request.

The marker records initialization, not an assertion that the original migration
manifest describes all future uploads. It does not replace mount verification.
Unit tests inject mount information; a Linux container test uses a real mount.

### Atomic writes and capacity errors

Use the same safe filesystem implementation for local and volume backends, with
the extra mount/marker requirements applying to production volume storage.

1. Validate the key and body; check free bytes with `fs.statfs` on the target.
2. For volume mode, serialize file mutations within the one server process so
   concurrent writes cannot all reserve the same free space. Require space for
   the incoming temporary file plus the configured reserve; existing files count
   toward current disk usage until replacement completes.
3. Write a unique temporary file in the destination directory, flush it, close
   it, then atomically rename it to the final name. Flush the directory where
   supported. Never truncate the current file in place.
4. Before rename, failure removes only this operation's temporary file and leaves
   the previous complete object intact. Rename is the commit point: a subsequent
   directory-flush error must be reported without blindly deleting the complete
   replacement. Readers may see the old or new complete object, never a partial
   one. Surface `ENOSPC`, `EDQUOT`, permissions, and I/O errors.
5. Deleting an absent object remains successful. Other delete failures remain
   failures and must be logged or queued; missing files and broken storage are
   not the same condition.

The migration uses the same writer, under maintenance with its own single-run
lock. Capacity checks are advisory; the error path must still handle the disk
filling between check and write. Only remove recognizable stale temporary files
after confirming no writer owns them, for example at startup or during frozen
migration. Do not sweep arbitrary files from `/data`.

### User-visible failures and readiness

- Apply the upload cap to both Multer configurations, returning `413` with a
  useful message. Do not insert a prototype/version row after a failed write.
- Map exhausted capacity to `507` with a stable code such as `STORAGE_FULL`; map
  temporary storage unavailability to `503`. Keep internal paths and credentials
  out of public responses. Existing DB-failure compensation still applies.
- Preserve comment text when its screenshot cannot be saved. Add an additive
  response warning, and show “Comment saved, but the screenshot could not be
  saved” in the feedback UI. A successful text save must not imply that the
  screenshot was retained. Avoid changing existing invalid-capture policy here.
- Await storage initialization before `app.listen`. For volume mode, extend
  readiness to detect a missing/unreadable mount or invalid marker as well as DB
  failure. Keep `/health` output generic.
- A low-space threshold alone should not make existing content inaccessible or
  stop admins deleting files. Log capacity warnings and reject new file writes
  while keeping healthy read/delete functionality available.

All file serving remains behind the existing organization/reviewer authorization
and sandboxed HTML delivery. Never expose `/data`, `/uploads`, or raw filenames
through `express.static`, public object URLs, or a new download bypass.

## 5. Enforced maintenance and cleanup handling

`STORAGE_MAINTENANCE=1` freezes application mutations that could change the file
inventory. It is a short operational mode, not a new admin product feature.

- Add a scoped middleware before body parsing/Multer and before the Draftkite
  routers. Reject non-GET/HEAD/OPTIONS requests under `/admin`, `/api` (including
  `/api/v1`), `/p`, and `/review` with `503`, `Retry-After`, and `Cache-Control:
  no-store`. Cover exact route prefixes so similarly named routes do not leak
  through. JSON callers get a stable maintenance code; form callers get a clear
  retry message.
- Reads for already-authenticated users continue. Signing in, entering a new
  reviewer session, commenting, upload, publish/rollback, and deletion are briefly
  unavailable. GET routes must not change file contents or inventory references.
  Session/access telemetry writes do not violate this narrowly defined freeze.
- Leave `/health`, static SDK assets, and the separately scoped Docs application
  outside this middleware. The shared container may still briefly restart during
  deployment; this plan does not change the Docs application.
- Pause automatic cleanup while maintenance is active. Deploy the freeze and
  wait for the previous process and any in-flight deletion/upload to finish
  before collecting the definitive inventory. Check for external jobs too.
- Mutation-capable migration commands require maintenance mode and the expected
  project/environment/service context. They must refuse an ordinary local shell
  that merely happens to have production variables.

### Resolve outstanding deletion work before switching

While Supabase is still the selected backend and writes are frozen, reconcile
all `pending`/`failed` cleanup rows, including rows delayed by backoff. Check that
none of their keys are referenced by live prototypes, versions, or comments.
An intersection is an integrity error: abort rather than delete a live object.

Use an explicit source adapter and the existing transactional claim/update
pattern. A missing source object counts as successful deletion. Mark the job
done only after that source deletion succeeds. Do not merely mark old jobs done
because their files are absent on the destination. Failures block cutover until
resolved, or until an explicitly reviewed data exception is chosen.

After cutover, newly enqueued jobs target the one active backend. No new queue
backend column is needed for this bounded transition because the old queue was
drained under the freeze. If multiple backends ever operate concurrently, that
assumption must be replaced with backend-specific jobs.

Wire the existing drainer at startup and on a bounded interval, proposed as every
60 seconds, with no overlapping passes, a batch limit, logged failure summaries,
and shutdown cleanup. Apply the same no-overlap control to the existing immediate
drain after org deletion. Skip all automatic drains during maintenance; only the
explicit migration reconciliation command may drain then. This makes the
existing restart/retry behavior effective without adding an external worker.

## 6. Inventory and migration algorithm

### Authoritative inventory

Read all of the following in a consistent DB snapshot, with no org, publication,
or current-pointer-only filter:

| Source | Include |
| --- | --- |
| `prototypes.filename` | Every current/legacy prototype file, including one also referenced by its first version. |
| `prototype_versions.filename` | Every historical published version and every draft, including versions that are not the current draft/published pointer. |
| `comments.screenshot_key` | Every non-null full-resolution image key, regardless of version or comment resolution status. |
| `comments.screenshot_thumb` | Record inline-only counts for the report; these bytes stay in Postgres and are not exported into files. |

Read each source table completely; do not silently drop malformed/orphaned rows
through an inner join. Record the referring row IDs and associated org/prototype
IDs when available. Validate content types and deduplicate by logical object
kind and key. A reference to a nonexistent parent or conflicting content type is
an explicit integrity finding.

Optional bucket listings are cross-checks for orphaned source files. Paginate
every prefix when used. Unreferenced source/target files are reported separately
and left untouched; they are not automatically copied, attached to an org, or
deleted. No automatic test-data reset is part of this migration.

### Transfer and verification

1. **Inspect:** validate both backends, bucket access, mount, path mapping, and
   all DB references. Download source bytes to determine exact sizes and SHA-256
   hashes. Use bounded concurrency, preferably one object at a time for this
   dataset; never load the whole bucket into memory.
2. **Check capacity:** measure real free space, existing target files, and bytes
   needing transfer. Reserve conservative room for incomplete copies, the
   largest temporary object, manifests/probes, and the configured free-space
   floor. Stop before copying if it cannot fit. Volume expansion, if needed, is
   an explicit rollout action with its size/cost recorded.
3. **Manifest:** store a private JSON manifest under
   `/data/.draftkite-storage/migrations/<run-id>/`. Include format/version,
   source bucket/project identifier, target path, Railway scope, timestamp,
   inventory digest, per-key kind/MIME/references/size/SHA-256, and result state.
   Do not include service keys, reviewer secrets, emails, or file contents.
4. **Copy:** use atomic target writes. Existing files are skipped only when their
   bytes and hash match the current source. Interrupted or same-size-corrupted
   copies are repaired. A valid DB key authorizes replacing its target with
   verified source bytes; unknown target artifacts are not touched.
5. **Retry:** bound retries for transient Supabase/network errors and honor
   rate-limit responses. Missing referenced objects, invalid keys, wrong scope,
   permissions, and capacity errors are hard failures. Exit nonzero with a
   machine-readable report, even if other objects copied successfully.
6. **Verify:** reread every destination and compare length/hash. Recheck the live
   DB reference inventory and source hashes under the freeze; detect a stale
   manifest or unexpected external writer. Use the actual adapter mapping.
7. **Initialize:** write the volume marker atomically only after all referenced
   objects verify and old cleanup work is complete. An empty inventory is valid
   only after the DB and source were genuinely inspected.

The manifest is audit/checkpoint data, not a reason to trust a previously written
file without revalidation. Resuming a run must verify scope and inventory again.
Use a dedicated Postgres advisory lock on one direct connection to prevent two
mutation-capable migration commands running simultaneously; release it on exit.
Do not invoke `initDb()` or application seeding from the transfer command: use a
standalone `pg` client against the already-deployed schema.

### Proposed command contract

Implement `scripts/migrate-storage-to-volume.js`, keeping reusable logic in
`src/services/storageMigration.js`. Commands print concise counts and a report
location (stdout for read-only inspection), with nonzero exit status on
incomplete work. Unknown/missing subcommands show help and perform no mutation.

| Subcommand | Behavior |
| --- | --- |
| `inspect --target /data/uploads` | Read-only inventory, source hashes, path/capacity check, queue summary. May run before the freeze; its results are provisional until then. |
| `reconcile-cleanup --backend <name>` | Frozen cleanup of outstanding jobs; `supabase` for forward cutover, `volume` before reverse cutover. Require the named backend to be the current active backend. Ignore retry scheduling but retain transactional safety. |
| `copy --target /data/uploads --run-id <id>` | Frozen, resumable copy, full verification, and successful initialization marker. |
| `verify --target /data/uploads --run-id <id>` | Frozen, compare all current references/source/destination with the run. Never repair as a side effect. |
| `probe --action <action> --run-id <id>` | Actions: `create`, `verify`, `remove`. Check active-adapter HTML/Markdown/PNG write/read/persistence. Only generated, manifest-recorded probe keys; no application DB rows. Creation/removal require the freeze. |
| `sync-back --source /data/uploads --run-id <id>` | Frozen emergency copy of the **current DB inventory** from volume to Supabase, followed by byte verification. Uses the same mapping, MIME, retry, and scope checks. |

`inspect` creates no marker or destination files and does not drain jobs. A
write/read/delete mount probe happens on a mutation-capable command or storage
initialization. Keep reports containing object identifiers private; export the
final manifest/report outside the volume for recovery records.

The probe command writes uniquely named valid keys through the active adapter
and records them before creation so interruption cleanup remains possible. They
must not match existing DB references. Keep them through one redeploy, verify
their hashes, then remove exactly those keys. Probe files never make Supabase
stale with respect to the application's DB inventory.

## 7. Implementation tasks and dependencies

### Task 0 — Establish the integration and deployment baseline

- Recheck shared files after the reviewer work settles; preserve its changes.
- Confirm effective Railway builder, config-file path, startup directory,
  health path, volume mount, and single replica. Confirm which revision is being
  released; do not deploy an arbitrary dirty working tree.
- Record existing non-secret storage settings and backup state. Do not dump
  production credentials into logs, the plan, or a ticket.

**Done when:** the build/entrypoint and scoped release method are unambiguous.

### Task 1 — Explicit backends and safe filesystem operations

**Files:** `src/config.js`, `src/services/storage.js`, new
`src/services/storageBackends.js`, new `tests/storage.test.js`,
`tests/scaling.test.js`, and test environment setup.

Implement sections 3–4, keeping the existing route API. Cover explicit selection,
path validation, real-mount validation, marker checks, atomic replacement,
capacity errors, exact byte preservation, and absent-object behavior.

**Done when:** volume selection works with Supabase credentials still set; a
missing/unwritable mount cannot silently become ephemeral storage.

### Task 2 — Startup/readiness and usable failure responses

**Files:** `src/server.js`, `src/routes/admin.js`, `src/routes/apiV1.js`,
`src/routes/api.js`, `public/sdk/feedback.js`, and relevant route tests.

Await initialization, extend health behavior, set both upload limits, map
storage/Multer errors consistently, and surface screenshot-save warnings. Keep
existing authorization, CSRF, version-conflict handling, and sandbox headers.

**Done when:** failed file writes cannot produce successful prototype/version
creation, and comment text survives screenshot failure with an honest UI result.

### Task 3 — Maintenance and cleanup lifecycle

**Files:** new `src/middleware/storageMaintenance.js`, `src/server.js`,
`src/services/storageCleanup.js`, new `tests/storage-maintenance.test.js`, and
cleanup coverage using the existing test DB.

Implement scoped mutation blocking, pause/drain controls, the bounded normal
cleanup runner, and explicit source reconciliation. Ensure shutdown waits for or
safely stops the runner and preserves incomplete jobs for retry.

**Done when:** neither HTTP mutations nor background deletes can change the
inventory during migration; failed/delayed old jobs cannot be silently lost at
backend switch.

### Task 4 — Migration/recovery utility

**Files:** new `scripts/migrate-storage-to-volume.js`, new
`src/services/storageMigration.js`, new `tests/storage-migration.test.js`.

Implement the command contract and inventory algorithm. Test with temporary
directories and a fake Supabase adapter, plus a dedicated test-DB fixture for
inventory/cleanup queries. Use real file bytes to test corruption and retry.
Reuse this utility for reverse copy; retire the old `.html`-only script as a
documented historical tool rather than recommending it for rollback.

**Done when:** a failed/interrupted run is safely resumable, reports incomplete
work, and a reverse copy includes a newly created Markdown file and screenshot.

### Task 5 — Ship the tool and operator documentation

**Files:** `Dockerfile`, `railway.toml` if needed, `.env.example`,
`docs/DEPLOYMENT.md`, `package.json`/`eslint.config.js` for script lint coverage.

- Include the new script and its modules in the runtime artifact; for Docker,
  add an explicit `COPY scripts/ ./scripts/`. Check effective Railpack packaging
  if it remains the selected builder.
- Keep Node 22, the current Supabase dependency/lockfile, and startup command.
  Do not put file transfer in Docker build, pre-deploy, or every server boot.
- Document backend modes, volume validation, maintenance, capacity, backup,
  restore, and recovery commands. Correct stale multi-replica claims for volume
  mode. Note that current `npm test` is serial and uses a dedicated test DB.
- Ensure new scripts are covered by Node/CommonJS lint rules; the existing lint
  command currently covers `src`, `tests`, and `mcp` only.

**Done when:** the running compatibility release can execute the tool's help and
read-only inspection successfully while normal storage still uses Supabase.

### Task 6 — Execute and record the rollout

Depends on Tasks 0–5 and the acceptance checks below. Execute section 8, recording
deployment IDs, manifest/results, snapshots, the precise time writes reopen, and
the recovery deadline in an operator record. No step is marked complete merely
because a deployment was queued or a copy command started.

## 8. Production rollout runbook

Commands in this section describe the **future implemented utility**; it does
not exist yet. Railway changes and migration execution happen during the later
implementation/rollout, not while reviewing this plan.

### A. Deploy a compatible release while retaining Supabase

1. Pass the tests in section 10 and build the exact reviewed revision. Stage
   `STORAGE_BACKEND=supabase`, `STORAGE_MAINTENANCE=0`, and
   `UPLOADS_PATH=/data/uploads` before the new production guard applies. Preserve
   credentials and other application settings.
2. Deploy the release with both backends and the operator utility. Observe
   `SUCCESS` for that deployment ID and check `/health` and an existing prototype.
   Verify single replica, mount, active backend, and actual script presence.
3. Open a shell in the running **application** service, using explicit scope:

```bash
railway ssh \
  --project 056b64cb-cbb6-42a7-9503-66616d77e640 \
  --environment 34194afb-4e13-4714-bd56-129e124554a7 \
  --service 3ee3ef63-a6f4-46c7-aa77-37f9491628ab
```

Confirm the application directory in that shell. The examples below use `/app`,
the Dockerfile's working directory; adjust the command path if the verified
Railpack artifact differs. Do not replace SSH with `railway run`.

```bash
node /app/scripts/migrate-storage-to-volume.js inspect --target /data/uploads
```

Resolve missing source files, invalid references, unexpected target contents,
or inadequate space before beginning the maintenance window. If test data is
irrecoverable, report the exact affected assets and choose an explicit repair or
discard decision; do not silently delete DB rows to make inspection pass.

### B. Freeze and create a recovery checkpoint

1. Set `STORAGE_MAINTENANCE=1`; deploy and verify that instance. Keep the selected
   backend as `supabase`. Wait for the previous instance/in-flight work to stop.
2. Prove a representative admin upload, API upload, comment, publish, and delete
   receive maintenance responses without changing files or inventory. Verify
   `/health` remains healthy and automatic cleanup is paused.
3. Reconcile old source jobs, then rerun inspection under the freeze:

```bash
node /app/scripts/migrate-storage-to-volume.js reconcile-cleanup --backend supabase
node /app/scripts/migrate-storage-to-volume.js inspect --target /data/uploads
```

4. Take and record a Postgres backup/checkpoint and a backup of the existing
   application volume if it already contains data. Retain the source bucket.
   Record the source release/configuration without secrets. Backup the two
   Railway volumes independently; one does not contain the other.
5. Choose a unique run ID, for example `volume-cutover-20261130-01`. The example
   below must be replaced for a different attempt/date; retries of the same
   interrupted run use its original ID.

### C. Copy and verify before switching reads

```bash
node /app/scripts/migrate-storage-to-volume.js copy --target /data/uploads --run-id volume-cutover-20261130-01
node /app/scripts/migrate-storage-to-volume.js verify --target /data/uploads --run-id volume-cutover-20261130-01
```

Require zero unresolved referenced objects, matching hashes, no unfinished source
cleanup, enough remaining capacity, and the successful initialization marker.
Export the report/manifest to a private operator location outside the volume.
If any condition fails, keep Supabase active and follow the pre-cutover recovery
path; partial local copies do not justify a backend switch.

### D. Switch backend, then prove persistence

1. Set `STORAGE_BACKEND=volume`, retaining `STORAGE_MAINTENANCE=1` and all recovery
   credentials. Deploy the same reviewed code and verify the specific deployment
   succeeds. Check `/health` and that logs identify `volume` as active.
2. Rerun full verification. With existing authorized sessions, exercise current
   HTML, Markdown, an older published version, a draft preview/API read, and a
   full-resolution screenshot through normal protected routes. Existing signed-in
   org users and reviewer grants must retain their previous authorization.
3. Create controlled probe files through the **active runtime adapter**:

```bash
node /app/scripts/migrate-storage-to-volume.js probe --action create --run-id volume-cutover-20261130-01
```

4. Redeploy without changing the backend, mount, or freeze. Check the deployment
   ID and verify all real-file hashes and generated probes after the new process
   is live. This proves persistence across redeploy, beyond a same-process read.

```bash
node /app/scripts/migrate-storage-to-volume.js verify --target /data/uploads --run-id volume-cutover-20261130-01
node /app/scripts/migrate-storage-to-volume.js probe --action verify --run-id volume-cutover-20261130-01
node /app/scripts/migrate-storage-to-volume.js probe --action remove --run-id volume-cutover-20261130-01
```

5. Take a post-copy application-volume snapshot and record the corresponding DB
   checkpoint. Confirm or enable the proposed daily volume backup schedule.

Until this phase finishes, a flag-only return to Supabase is still possible
because application inventory writes stayed frozen and probe keys have no DB
references.

### E. Reopen writes and close the flag-only rollback window

1. Record acceptance of copy/read/persistence results, then set
   `STORAGE_MAINTENANCE=0`. Deploy/verify the change and record the reopening time.
2. Create disposable HTML and Markdown prototypes using the normal UI/API.
   Create and publish a draft, view a previous version, add a comment with a PNG
   large enough to require file storage, and verify the full image is readable.
   A tiny inline screenshot alone does not test the volume.
3. Exercise current reviewer links and same-org admin/viewer access; check that
   another org still cannot retrieve the files. Test deletion and cleanup on
   the disposable assets.
4. Monitor storage failures, queue retries, and volume capacity. Capture the
   first post-reopen backup and update the release record. New live files now
   exist only on the volume; any return to Supabase must use synchronization.

### F. Finish the recovery-retention period

After at least seven days, successful usage, and a verified usable backup:

- Remove unused Supabase storage credentials from the application service in a
  controlled release; verify volume startup with them absent. Leave unrelated
  credentials and `DATABASE_URL` alone.
- Keep backend removal/dependency removal as a small follow-up change. Remove
  code, tests, migration dependencies, and configuration documentation together
  if choosing to stop supporting Supabase completely.
- Source-bucket/account deletion is a separate destructive cleanup decision,
  after retention and recovery requirements are satisfied. It is not automated
  by the migration command. Do not cancel or delete a Supabase project merely
  because file storage moved.

## 9. Rollback and disaster recovery

| State | Recovery |
| --- | --- |
| Copy failed, Supabase still active | Keep source active; repair/retry or reopen writes on Supabase. Retain partial target/checkpoint for a verified retry. |
| Volume selected, application writes still frozen | Keep the freeze; switch `STORAGE_BACKEND=supabase`, redeploy compatible code, verify protected reads/health, then reopen. |
| Application writes have reopened | Freeze again; inventory current DB references; reverse-copy and verify all current files into Supabase; only then switch backend and reopen. |
| Supabase support or credentials already removed | Restore a compatible release/credentials and synchronize, or repair/restore the volume. A backend flag by itself is not a recovery procedure. |
| Missing/corrupt volume data | Keep mutations frozen, restore a validated snapshot or recover exact objects, and reconcile the DB/file set before serving normally. Supabase may only hold older data. |

Emergency reverse copy, inside the mounted application container after the new
freeze and prerequisite checks:

```bash
node /app/scripts/migrate-storage-to-volume.js reconcile-cleanup --backend volume
node /app/scripts/migrate-storage-to-volume.js sync-back --source /data/uploads --run-id volume-recovery-20261130-01
```

This copies the current inventory, not just original migration keys. Use original
Supabase keys including `screenshots/`, correct MIME types, and byte verification.
Resolve pending cleanup against the backend that currently owns those jobs
before switching; perform a destination reference/cleanup consistency check too.
An aborted sync leaves the volume active. Never switch first and sync later.

Deleted DB assets remain deleted. Do not restore an old DB snapshot simply to make
old Supabase contents look complete. Unreferenced retained source objects stay
private and are not made accessible by the storage adapter.

Volume snapshots and Postgres backups are independent. Restoring only an older
file volume can leave newer DB rows referencing missing files; restoring only a
DB can reference files deleted since that snapshot. For a consistent checkpoint,
freeze file/reference mutations and record both backups together. Automated daily
snapshots reduce loss exposure but do not guarantee a coordinated application
recovery point.

Document a restore procedure that mounts the recovered files, validates the
layout/marker, checks all DB-referenced files, and runs protected route smoke
tests before reopening writes. A full restore rehearsal in an isolated
environment is follow-up work before relying on Draftkite for irreplaceable
customer data; do not restore over production merely to test this plan.

## 10. Verification and acceptance

### Automated checks during implementation

| Scenario | Required result |
| --- | --- |
| Production backend unset/unknown/`local` | Startup fails clearly; no file operation or fallback. |
| Explicit volume with Supabase variables present | Volume is used; no SDK/network call to Supabase. |
| Directory named `/data` without a real mount | Refused. Missing marker, symlink escape, permissions, and read-only mount are also covered. |
| HTML, Markdown, binary PNG round trips | Identical bytes on disk; public facade retains its text/Buffer/null behavior. |
| Interrupted overwrite / `ENOSPC` / capacity reserve | Before rename, the previous file survives. After rename, a complete replacement may exist. No partial file or successful DB reference to an incomplete upload; temporary artifacts handled. |
| New oversize admin/API upload | Both reject at the same limit with `413`; no object/version is created. |
| Screenshot storage failure | Text comment succeeds, image reference is absent, user sees the save warning. |
| Inventory completeness | Includes current files, all drafts/history, shared initial-version keys, and stored screenshots across all orgs. Inline-only captures require no file. |
| Invalid key, duplicate mapped path, missing source | Explicit failure; no silent skip or guessed replacement. |
| Existing target has same size but wrong bytes | Copy repairs it; verify detects it without mutating. |
| Interrupted copy and second migration process | Retry validates/repairs; concurrent mutation command cannot acquire the migration lock. |
| Maintenance across route aliases/API/reviewer paths | Mutations cannot change inventory; health and authorized reads work; normal mode works after disabling. |
| Cleanup retry across restart | Jobs survive and drain on the correct active backend; paused during migration; source pending/delayed jobs resolved before cutover. |
| Reverse copy after volume-only writes | New HTML/Markdown/version/screenshot objects reach their original Supabase key mapping before selection changes. |
| Authorization and sandbox regression | Existing org separation, reviewer access, CSRF, and sandboxed HTML delivery continue to pass. |

Use temporary directories for real filesystem tests, fake adapter failures for
deterministic corruption/full-disk cases, and a dedicated local test database for
inventory/route integration. Assert outcomes and data preservation, not just that
mock methods were called. The real mount check also needs a Linux container smoke
test because macOS unit fixtures cannot prove Linux mount behavior.

Run focused storage/maintenance/migration tests while developing, then the
repository's normal lint and serial suite once the changes are complete:

```bash
npm run lint
npm test
```

The suite creates/uses the dedicated `draftkite_test` database via the existing
test setup. Ensure test storage settings are isolated too. Do not use production
variables with the test runner. Update affected storage mocks for initialization
helpers without weakening their authorization assertions.

### Release completion checklist

- [ ] Exact deployment revision, effective builder, single replica, and mount verified.
- [ ] Supabase compatibility release healthy before any storage switch.
- [ ] Enforced freeze proven, outstanding source deletion jobs reconciled.
- [ ] All referenced files accounted for with byte hashes; no unresolved corruption/missing data.
- [ ] Volume capacity/probe/marker checks pass; manifests exported privately.
- [ ] Volume reads work through authorized application routes.
- [ ] Files created through the active adapter survive a real redeploy.
- [ ] Backup IDs, schedules, restore instructions, and recovery deadline recorded.
- [ ] Writes reopened intentionally; UI/API upload, versioning, screenshot, and delete flows pass.
- [ ] Current invitation links, member access, org isolation, and sandboxing remain valid.
- [ ] No production dependency on Supabase during normal volume reads/writes.
- [ ] Operator documentation reflects the actual backend and rollback boundary.

## 11. Remaining limitations and follow-up issues

- **One replica and regional availability:** accepted for this stage. A later
  horizontal-scaling or multi-region release must move file bytes to shared
  object storage again or adopt a deliberately different architecture.
- **Shared capacity across orgs:** the upload cap/reserve protect the service,
  but are not per-org quotas. Record per-org storage accounting/quotas as future
  work before unbounded self-serve usage. Do not add billing or a quota UI here.
- **Best-effort deletion gaps:** several individual prototype/comment cleanup
  paths still swallow some storage errors rather than queueing them. Track
  convergence on durable cleanup plus an orphan audit as follow-up; the migration
  must report stale files, not delete arbitrary data to recover space.
- **Backup rehearsal:** complete an isolated restore exercise before introducing
  valuable customer data. No claim of zero data loss or coordinated daily
  recovery is made by enabling volume snapshots alone.
- **Unknown live sizes/build details:** measured preflight and artifact checks
  are required rollout gates. They do not require a new product-design decision.

The proposed maintenance window, 20 MiB upload limit, 50 MiB reserve, seven-day
source retention, and daily backups are the reviewable defaults. With those
accepted or adjusted, Tasks 0–6 form the implementation sequence.
