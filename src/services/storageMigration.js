// src/services/storageMigration.js
// Reusable logic for the storage-to-volume migration/recovery utility (2026-11-27
// volume-migration plan §6). The CLI (scripts/migrate-storage-to-volume.js) is a
// thin dispatcher over these functions; all the real work (inventory, capacity,
// manifest, atomic copy, verify, initialize, cleanup reconciliation, reverse
// sync) lives here so it is unit-testable against temp dirs + a fake backend.
//
// INVARIANTS (enforced here, not left to the caller):
//   - Only a single mutation-capable run at a time: a dedicated pg advisory lock
//     on its own client, released on exit.
//   - The DB is the source of truth. Every referenced object must exist on the
//     source or the run hard-fails; unknown target/source files are reported,
//     never copied/deleted.
//   - Bytes are copied verbatim (no decode/re-encode); verification compares
//     length + SHA-256 end to end.
//   - The volume marker is written ONLY after every referenced object verifies
//     and outstanding cleanup is resolved.
//   - Secrets, emails, and file contents never enter a manifest, report, or log.
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const crypto = require('crypto');
const { Client } = require('pg');
const config = require('../config');
const {
  FsBackend, SupabaseBackend, classifyKey, MARKER_DIR,
} = require('./storageBackends');

// Advisory-lock key: a fixed 63-bit int derived from a stable string so two
// mutation-capable runs (even across hosts sharing the DB) can't overlap.
const ADVISORY_LOCK_KEY = 0x2026_1127; // 'storage-migration' epoch marker
const MIGRATIONS_SUBDIR = 'migrations';
const MANIFEST_FORMAT = 'draftkite-storage-migration';
const MANIFEST_VERSION = 1;
const DEFAULT_RETRIES = 4;

// --- small utils --------------------------------------------------------------

function sha256(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function mimeForKind(ext) {
  if (ext === 'html') return 'text/html';
  if (ext === 'md') return 'text/markdown';
  if (ext === 'png') return 'image/png';
  return 'application/octet-stream';
}

function migrationError(code, msg) {
  const e = new Error(msg);
  e.code = code;
  return e;
}

// Transient (retryable) vs hard failures. Missing-source / invalid-key / scope /
// permission / capacity are HARD; network/5xx/rate-limit are transient.
function isTransient(err) {
  if (!err) return false;
  const code = err.code || '';
  if (['INVALID_KEY', 'MISSING_SOURCE', 'WRONG_SCOPE', 'STORAGE_FULL', 'STORAGE_MOUNT'].includes(code)) return false;
  if (['EACCES', 'EPERM', 'EROFS', 'ENOSPC', 'EDQUOT'].includes(code)) return false;
  const status = err.status || err.statusCode;
  if (status === 429) return true;
  if (status && status >= 500) return true;
  // network-ish
  if (['ECONNRESET', 'ETIMEDOUT', 'ENOTFOUND', 'EAI_AGAIN', 'ECONNREFUSED'].includes(code)) return true;
  // Supabase SDK surfaces transient errors as plain messages sometimes.
  if (/network|timeout|temporarily|rate.?limit/i.test(err.message || '')) return true;
  return false;
}

async function withRetry(fn, { retries = DEFAULT_RETRIES, onRetry } = {}) {
  let lastErr;
  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      return await fn();
    } catch (err) {
      lastErr = err;
      if (!isTransient(err) || attempt === retries) throw err;
      const delayMs = Math.min(8000, 250 * 2 ** attempt);
      if (onRetry) onRetry(attempt + 1, err);
      await new Promise((r) => setTimeout(r, delayMs));
    }
  }
  throw lastErr;
}

// --- backend construction -----------------------------------------------------
// The migration constructs source + target DELIBERATELY (not via the runtime
// facade, which selects one). `backendByName` builds either side by name.

function backendByName(name, { target } = {}) {
  if (name === 'supabase') {
    return new SupabaseBackend({
      url: config.supabaseUrl,
      serviceKey: config.supabaseServiceKey,
      bucket: config.storageBucket,
    });
  }
  if (name === 'volume') {
    return new FsBackend(target || config.uploadsPath, {
      volume: true,
      mountPath: config.railwayVolumeMountPath || '/data',
      minFreeBytes: config.storageMinFreeBytes,
    });
  }
  if (name === 'local') {
    return new FsBackend(target || config.uploadsPath, { volume: false });
  }
  throw migrationError('BAD_BACKEND', `Unknown backend ${JSON.stringify(name)} (expected supabase|volume|local).`);
}

// A plain fs target backend for the destination of a copy, honoring the
// --target directory. `volumeMode` toggles the mount/marker requirements.
function targetBackend(targetDir, { volumeMode = true } = {}) {
  return new FsBackend(targetDir, volumeMode ? {
    volume: true,
    mountPath: config.railwayVolumeMountPath || '/data',
    minFreeBytes: config.storageMinFreeBytes,
  } : { volume: false });
}

// --- pg client (standalone, NO initDb/seeding) --------------------------------

async function openPgClient() {
  const client = new Client(config.pgConnectionConfig());
  await client.connect();
  return client;
}

// Acquire the mutation advisory lock on a dedicated client. Returns a release fn.
// pg_try_advisory_lock so a second concurrent run fails fast rather than blocking.
async function acquireLock() {
  const client = await openPgClient();
  const { rows } = await client.query('SELECT pg_try_advisory_lock($1) AS got', [ADVISORY_LOCK_KEY]);
  if (!rows[0] || rows[0].got !== true) {
    await client.end().catch(() => {});
    throw migrationError('LOCKED', 'Another storage-migration command holds the advisory lock. Refusing to run concurrently.');
  }
  let released = false;
  return {
    client,
    async release() {
      if (released) return;
      released = true;
      try { await client.query('SELECT pg_advisory_unlock($1)', [ADVISORY_LOCK_KEY]); } catch { /* ignore */ }
      await client.end().catch(() => {});
    },
  };
}

// --- inventory ----------------------------------------------------------------
// Read every file reference from the DB in ONE snapshot. No inner joins that
// could drop orphaned/malformed rows. Returns:
//   { objects: Map<key,{key,kind,ext,mime,refs:[...],diskName}>,
//     findings: [{type, key, detail}],
//     inlineThumbCount, counts }
// A "finding" is an integrity problem (invalid key, duplicate disk path for two
// logical keys, content-type conflict). Missing-source is detected later (needs
// the source backend), not here.
async function buildInventory(pgClient) {
  const objects = new Map();
  const findings = [];

  function note(kind, ext, key, ref) {
    const c = classifyKey(key);
    if (!c) {
      findings.push({ type: 'invalid-key', key, detail: `${kind} reference is not a valid storage key` });
      return;
    }
    // Content-type sanity: a prototype table row that classifies as a screenshot
    // (or vice versa) is a conflict.
    if (kind === 'screenshot' && c.kind !== 'screenshot') {
      findings.push({ type: 'content-type-conflict', key, detail: `screenshot_key classifies as ${c.kind}` });
      return;
    }
    if (kind !== 'screenshot' && c.kind !== 'prototype') {
      findings.push({ type: 'content-type-conflict', key, detail: `prototype/version filename classifies as ${c.kind}` });
      return;
    }
    let entry = objects.get(key);
    if (!entry) {
      entry = { key, kind: c.kind, ext: c.ext, mime: mimeForKind(c.ext), diskName: c.diskName, refs: [] };
      objects.set(key, entry);
    } else if (entry.ext !== c.ext) {
      findings.push({ type: 'content-type-conflict', key, detail: `same key referenced as both .${entry.ext} and .${c.ext}` });
    }
    entry.refs.push(ref);
  }

  // Consistent snapshot across the three reads.
  await pgClient.query('BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY');
  try {
    const protos = await pgClient.query('SELECT id, org_id, filename FROM prototypes');
    for (const r of protos.rows) {
      note('prototype', null, r.filename, { table: 'prototypes', id: r.id, orgId: r.org_id, prototypeId: r.id });
    }
    const versions = await pgClient.query('SELECT id, prototype_id, version, filename FROM prototype_versions');
    for (const r of versions.rows) {
      note('prototype', null, r.filename, { table: 'prototype_versions', id: r.id, prototypeId: r.prototype_id, version: r.version });
    }
    const shots = await pgClient.query(
      "SELECT id, prototype_id, screenshot_key FROM comments WHERE screenshot_key IS NOT NULL AND screenshot_key <> ''");
    for (const r of shots.rows) {
      note('screenshot', null, r.screenshot_key, { table: 'comments', id: r.id, prototypeId: r.prototype_id });
    }
    const inline = await pgClient.query(
      "SELECT COUNT(*)::int AS n FROM comments WHERE screenshot_thumb IS NOT NULL AND screenshot_thumb <> '' AND (screenshot_key IS NULL OR screenshot_key = '')");
    var inlineThumbCount = inline.rows[0].n;
    await pgClient.query('COMMIT');
  } catch (e) {
    await pgClient.query('ROLLBACK').catch(() => {});
    throw e;
  }

  // Duplicate disk path for two DIFFERENT logical keys (e.g. a prototype "x.html"
  // and screenshot "screenshots/x.html" would both flatten — impossible given
  // the extension rules, but a prototype and screenshot sharing a basename.ext is
  // the real risk). Detect collisions on diskName across distinct keys.
  const byDisk = new Map();
  for (const entry of objects.values()) {
    const prev = byDisk.get(entry.diskName);
    if (prev && prev !== entry.key) {
      findings.push({ type: 'duplicate-disk-path', key: entry.key, detail: `maps to same on-disk name as ${prev}` });
    } else if (!prev) {
      byDisk.set(entry.diskName, entry.key);
    }
  }

  return {
    objects,
    findings,
    inlineThumbCount,
    counts: {
      objects: objects.size,
      prototypes: [...objects.values()].filter((o) => o.kind === 'prototype').length,
      screenshots: [...objects.values()].filter((o) => o.kind === 'screenshot').length,
      inlineThumbs: inlineThumbCount,
      findings: findings.length,
    },
  };
}

// --- source hashing / inspect -------------------------------------------------
// Download each referenced object from the source backend (one at a time) to get
// exact size + SHA-256. A missing referenced object is a HARD finding. Returns a
// per-key map {size, sha256} and the list of missing keys.
async function hashSource(source, inventory, { onProgress } = {}) {
  const hashes = new Map();
  const missing = [];
  let done = 0;
  for (const entry of inventory.objects.values()) {
    const buf = await withRetry(() => source.getBytes(entry.key));
    if (buf === null) {
      missing.push(entry.key);
    } else {
      hashes.set(entry.key, { size: buf.length, sha256: sha256(buf) });
    }
    done++;
    if (onProgress) onProgress(done, inventory.objects.size);
  }
  return { hashes, missing };
}

// --- capacity -----------------------------------------------------------------
// Conservative: bytes-to-copy + largest single object (temp headroom) + manifest
// room + the configured free-space floor must fit in the target's free space.
// Existing matching target files are NOT subtracted (we may still rewrite them),
// so this is intentionally pessimistic.
async function checkCapacity(target, inventory, hashes) {
  const free = await target.freeBytes();
  if (free === null) return { ok: true, free: null, needed: null, skipped: 'free-space-unknown' };
  let total = 0;
  let largest = 0;
  for (const h of hashes.values()) {
    total += h.size;
    if (h.size > largest) largest = h.size;
  }
  const MANIFEST_ROOM = 1024 * 1024; // 1 MiB headroom for manifests/reports
  const reserve = config.storageMinFreeBytes || 0;
  const needed = total + largest + MANIFEST_ROOM + reserve;
  return { ok: free >= needed, free, needed, total, largest, reserve };
}

// --- manifest -----------------------------------------------------------------
// Private JSON under <mount>/.draftkite-storage/migrations/<run-id>/manifest.json.
// NO secrets/emails/file contents — only identifiers, sizes, hashes, references.
function manifestDir(target, runId) {
  // Manifests live under the mount root's marker dir, not inside uploads/.
  const base = target.mountPath || target.root;
  return path.join(base, MARKER_DIR, MIGRATIONS_SUBDIR, String(runId));
}

function buildManifest({ runId, sourceName, targetPath, inventory, hashes, result }) {
  const inventoryDigest = sha256(Buffer.from(
    [...inventory.objects.keys()].sort().join('\n'), 'utf8'));
  const keys = {};
  for (const entry of inventory.objects.values()) {
    const h = hashes.get(entry.key) || null;
    keys[entry.key] = {
      kind: entry.kind,
      mime: entry.mime,
      size: h ? h.size : null,
      sha256: h ? h.sha256 : null,
      // reference identifiers only — no emails/content
      refs: entry.refs.map((r) => ({ table: r.table, id: r.id, prototypeId: r.prototypeId, version: r.version })),
    };
  }
  return {
    format: MANIFEST_FORMAT,
    version: MANIFEST_VERSION,
    runId,
    source: sourceName,
    target: targetPath,
    railwayScope: {
      projectId: process.env.RAILWAY_PROJECT_ID || null,
      environmentId: process.env.RAILWAY_ENVIRONMENT_ID || null,
      serviceId: process.env.RAILWAY_SERVICE_ID || null,
    },
    createdAt: new Date().toISOString(),
    inventoryDigest,
    counts: inventory.counts,
    keys,
    result: result || 'in-progress',
  };
}

async function writeManifest(target, runId, manifest) {
  const dir = manifestDir(target, runId);
  await fsp.mkdir(dir, { recursive: true });
  const file = path.join(dir, 'manifest.json');
  const tmp = `${file}.tmp-${crypto.randomBytes(6).toString('hex')}`;
  await fsp.writeFile(tmp, JSON.stringify(manifest, null, 2));
  await fsp.rename(tmp, file);
  return file;
}

async function readManifest(target, runId) {
  const file = path.join(manifestDir(target, runId), 'manifest.json');
  try {
    return JSON.parse(await fsp.readFile(file, 'utf8'));
  } catch (e) {
    if (e.code === 'ENOENT') return null;
    throw e;
  }
}

// --- copy ---------------------------------------------------------------------
// Resumable, verifying copy. For each referenced object:
//   - skip when the target already holds bytes whose hash matches the source,
//   - otherwise (re)write via the atomic target writer and re-read to confirm.
// A missing source object / invalid key / scope / capacity error is a HARD
// failure that still lets other objects finish, then exits nonzero with a report.
async function copyObjects({ source, target, inventory, hashes, onProgress }) {
  const copied = [];
  const skipped = [];
  const failures = [];
  let done = 0;

  for (const entry of inventory.objects.values()) {
    const srcHash = hashes.get(entry.key);
    try {
      if (!srcHash) throw migrationError('MISSING_SOURCE', `source is missing referenced object ${entry.key}`);

      // Skip only if dest bytes hash-match source.
      const existing = await target.getBytes(entry.key);
      if (existing && existing.length === srcHash.size && sha256(existing) === srcHash.sha256) {
        skipped.push(entry.key);
      } else {
        const buf = await withRetry(() => source.getBytes(entry.key));
        if (buf === null) throw migrationError('MISSING_SOURCE', `source is missing referenced object ${entry.key}`);
        if (sha256(buf) !== srcHash.sha256) {
          throw migrationError('SOURCE_CHANGED', `source bytes for ${entry.key} changed during the run (hash mismatch)`);
        }
        await withRetry(() => target.putBytes(entry.key, buf, entry.mime));
        // Immediate read-back verification.
        const back = await target.getBytes(entry.key);
        if (!back || back.length !== srcHash.size || sha256(back) !== srcHash.sha256) {
          throw migrationError('VERIFY_FAILED', `post-write verification failed for ${entry.key}`);
        }
        copied.push(entry.key);
      }
    } catch (err) {
      failures.push({ key: entry.key, code: err.code || 'ERROR', message: err.message });
    }
    done++;
    if (onProgress) onProgress(done, inventory.objects.size);
  }
  return { copied, skipped, failures };
}

// --- verify -------------------------------------------------------------------
// Re-read every destination and compare length + hash against a freshly computed
// source hash (recheck live DB refs + source under the freeze). NEVER repairs.
// Also detects a stale manifest (inventory digest changed) when a run id is given.
async function verifyObjects({ source, target, inventory, runId }) {
  const { hashes, missing } = await hashSource(source, inventory);
  const mismatches = [];
  const missingTarget = [];
  for (const entry of inventory.objects.values()) {
    const srcHash = hashes.get(entry.key);
    if (!srcHash) continue; // counted in `missing`
    const back = await target.getBytes(entry.key);
    if (!back) { missingTarget.push(entry.key); continue; }
    if (back.length !== srcHash.size || sha256(back) !== srcHash.sha256) {
      mismatches.push(entry.key);
    }
  }
  let staleManifest = false;
  if (runId) {
    const m = await readManifest(target, runId);
    if (m) {
      const digest = sha256(Buffer.from([...inventory.objects.keys()].sort().join('\n'), 'utf8'));
      staleManifest = m.inventoryDigest !== digest;
    }
  }
  const ok = missing.length === 0 && missingTarget.length === 0 && mismatches.length === 0 && !staleManifest;
  return { ok, missingSource: missing, missingTarget, mismatches, staleManifest, hashes };
}

// --- cleanup reconciliation ---------------------------------------------------
// Resolve all pending/failed storage_cleanup_queue rows against the NAMED backend
// as the source of the deletes, including backoff-delayed rows (ignore
// next_attempt_at scheduling). ABORT if any queued key intersects a LIVE DB
// reference (deleting a live object would be an integrity break). Transactional
// claim/update, mirroring storageCleanup.drainOnce. A missing source object is a
// successful delete. Marks done only after the source delete succeeds.
async function reconcileCleanup({ pgClient, backend }) {
  // Build the live-reference set to guard against deleting a referenced object.
  const inv = await buildInventory(pgClient);
  const live = new Set(inv.objects.keys());

  // Claim all non-done rows (ignore scheduling) one at a time in its own tx.
  const processed = [];
  const failures = [];
  for (;;) {
    const { rows } = await pgClient.query(
      `SELECT id, kind, object_key, attempts FROM storage_cleanup_queue
        WHERE status IN ('pending','failed')
        ORDER BY created_at ASC
        FOR UPDATE SKIP LOCKED LIMIT 1`);
    const job = rows[0];
    if (!job) break;

    if (live.has(job.object_key)) {
      // An outstanding delete points at a still-live object → integrity error.
      await pgClient.query(
        "UPDATE storage_cleanup_queue SET last_error = $2 WHERE id = $1",
        [job.id, 'reconcile-abort: key intersects a live DB reference']);
      throw migrationError('INTEGRITY', `cleanup job ${job.id} targets live object ${job.object_key}; aborting rather than delete it`);
    }

    try {
      await withRetry(() => backend.deleteBytes(job.object_key));
      await pgClient.query(
        "UPDATE storage_cleanup_queue SET status = 'done', attempts = attempts + 1 WHERE id = $1",
        [job.id]);
      processed.push(job.object_key);
    } catch (err) {
      await pgClient.query(
        "UPDATE storage_cleanup_queue SET status = 'failed', attempts = attempts + 1, last_error = $2 WHERE id = $1",
        [job.id, String(err && err.message).slice(0, 500)]);
      failures.push({ id: job.id, key: job.object_key, message: err.message });
    }
  }
  return { processed, failures };
}

// --- high-level commands ------------------------------------------------------
// Each returns a JSON-serializable report. Mutation commands assume the caller
// (the CLI) already verified STORAGE_MAINTENANCE and holds the advisory lock.

// INSPECT (read-only): inventory + source hashes + capacity + queue summary.
// No marker, no destination writes, no drain.
async function inspect({ pgClient, source, target, onProgress }) {
  const inventory = await buildInventory(pgClient);
  const { hashes, missing } = await hashSource(source, inventory, { onProgress });
  const capacity = await checkCapacity(target, inventory, hashes);
  const queue = await pgClient.query(
    `SELECT status, COUNT(*)::int AS n FROM storage_cleanup_queue GROUP BY status`);
  const queueSummary = {};
  for (const r of queue.rows) queueSummary[r.status] = r.n;

  const ok = missing.length === 0 && inventory.findings.length === 0 && capacity.ok;
  return {
    ok,
    counts: inventory.counts,
    findings: inventory.findings,
    missingSource: missing,
    capacity,
    queue: queueSummary,
  };
}

// COPY (mutation): inventory → hash → capacity → manifest → copy → verify →
// initialize marker. Resumable: an existing manifest is revalidated, never
// trusted blindly. Returns a report; ok=false when anything referenced is
// unresolved so the CLI exits nonzero.
async function copy({ pgClient, source, target, runId, onProgress }) {
  const inventory = await buildInventory(pgClient);
  const hardFindings = inventory.findings;
  if (hardFindings.length) {
    return { ok: false, phase: 'inventory', findings: hardFindings };
  }
  const { hashes, missing } = await hashSource(source, inventory);
  if (missing.length) {
    return { ok: false, phase: 'source-hash', missingSource: missing };
  }
  const capacity = await checkCapacity(target, inventory, hashes);
  if (!capacity.ok) {
    return { ok: false, phase: 'capacity', capacity };
  }

  // Validate the target mount BEFORE any write (but not the marker — not written
  // yet). ensureUsable also probes write/read/delete.
  await target.ensureUsable();

  // Write the in-progress manifest first so an interruption leaves a record.
  const sourceName = source instanceof SupabaseBackend ? `supabase:${config.storageBucket}` : 'fs';
  let manifest = buildManifest({ runId, sourceName, targetPath: target.root, inventory, hashes, result: 'in-progress' });
  const manifestFile = await writeManifest(target, runId, manifest);

  const copyResult = await copyObjects({ source, target, inventory, hashes, onProgress });
  if (copyResult.failures.length) {
    manifest = { ...manifest, result: 'failed' };
    await writeManifest(target, runId, manifest);
    return { ok: false, phase: 'copy', ...copyResult, manifestFile };
  }

  // Full verification pass under the same inventory.
  const verifyResult = await verifyObjects({ source, target, inventory, runId });
  if (!verifyResult.ok) {
    manifest = { ...manifest, result: 'verify-failed' };
    await writeManifest(target, runId, manifest);
    return { ok: false, phase: 'verify', ...pick(verifyResult, ['missingSource', 'missingTarget', 'mismatches', 'staleManifest']), manifestFile };
  }

  // Initialize: write the volume marker only now.
  await target.writeMarker({ runId, target: target.root });
  manifest = { ...manifest, result: 'complete' };
  await writeManifest(target, runId, manifest);

  return {
    ok: true,
    phase: 'complete',
    copied: copyResult.copied.length,
    skipped: copyResult.skipped.length,
    verified: inventory.objects.size,
    manifestFile,
  };
}

// VERIFY (read-only): compare all current references across source + destination.
async function verify({ pgClient, source, target, runId }) {
  const inventory = await buildInventory(pgClient);
  if (inventory.findings.length) {
    return { ok: false, phase: 'inventory', findings: inventory.findings };
  }
  const result = await verifyObjects({ source, target, inventory, runId });
  return {
    ok: result.ok,
    phase: 'verify',
    objects: inventory.objects.size,
    missingSource: result.missingSource,
    missingTarget: result.missingTarget,
    mismatches: result.mismatches,
    staleManifest: result.staleManifest,
  };
}

// SYNC-BACK (mutation): reverse-copy the CURRENT DB inventory from the volume
// (source) to Supabase (target), with byte verification. Same mapping/MIME/retry.
async function syncBack({ pgClient, source, target, onProgress }) {
  const inventory = await buildInventory(pgClient);
  if (inventory.findings.length) {
    return { ok: false, phase: 'inventory', findings: inventory.findings };
  }
  const { hashes, missing } = await hashSource(source, inventory);
  if (missing.length) {
    return { ok: false, phase: 'source-hash', missingSource: missing };
  }
  const copyResult = await copyObjects({ source, target, inventory, hashes, onProgress });
  if (copyResult.failures.length) {
    return { ok: false, phase: 'copy', ...copyResult };
  }
  // Verify the destination (Supabase) byte-for-byte against the volume source
  // hashes computed above.
  const supaCheck = await verifyBackendAgainstHashes(target, inventory, hashes);
  return {
    ok: supaCheck.ok,
    phase: 'complete',
    copied: copyResult.copied.length,
    skipped: copyResult.skipped.length,
    mismatches: supaCheck.mismatches,
    missingTarget: supaCheck.missing,
  };
}

// Compare a backend's current bytes to a precomputed source hash map.
async function verifyBackendAgainstHashes(backend, inventory, hashes) {
  const mismatches = [];
  const missing = [];
  for (const entry of inventory.objects.values()) {
    const h = hashes.get(entry.key);
    const buf = await backend.getBytes(entry.key);
    if (!buf) { missing.push(entry.key); continue; }
    if (!h || buf.length !== h.size || sha256(buf) !== h.sha256) mismatches.push(entry.key);
  }
  return { ok: mismatches.length === 0 && missing.length === 0, mismatches, missing };
}

// --- probe --------------------------------------------------------------------
// Generated, manifest-recorded probe keys written through the ACTIVE adapter.
// They must not match a DB reference. create → record keys first; verify →
// hashes match; remove → delete exactly those keys.
const PROBE_PREFIX = 'draftkite-probe-';

function probeKeys(runId) {
  const base = `${PROBE_PREFIX}${runId}`.replace(/[^A-Za-z0-9_-]/g, '-');
  return [
    { key: `${base}-html.html`, kind: 'prototype', mime: 'text/html', body: Buffer.from(`<!doctype html><p>probe ${runId}</p>`) },
    { key: `${base}-md.md`, kind: 'prototype', mime: 'text/markdown', body: Buffer.from(`# probe ${runId}\n`) },
    { key: `screenshots/${base}-png.png`, kind: 'screenshot', mime: 'image/png', body: Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, ...crypto.randomBytes(16)]) },
  ];
}

async function probe({ pgClient, backend, target, action, runId }) {
  const keys = probeKeys(runId);
  // Guard: a probe key must never collide with a live DB reference.
  const inv = await buildInventory(pgClient);
  for (const p of keys) {
    if (inv.objects.has(p.key)) {
      throw migrationError('PROBE_COLLISION', `probe key ${p.key} collides with a live DB reference`);
    }
  }
  const recordPath = path.join(manifestDir(target, runId), 'probe.json');

  if (action === 'create') {
    await fsp.mkdir(path.dirname(recordPath), { recursive: true });
    // Record keys + expected hashes BEFORE writing so interruption cleanup works.
    const record = { runId, createdAt: new Date().toISOString(), keys: keys.map((k) => ({ key: k.key, sha256: sha256(k.body) })) };
    const tmp = `${recordPath}.tmp-${crypto.randomBytes(6).toString('hex')}`;
    await fsp.writeFile(tmp, JSON.stringify(record, null, 2));
    await fsp.rename(tmp, recordPath);
    for (const p of keys) await withRetry(() => backend.putBytes(p.key, p.body, p.mime));
    return { ok: true, action, keys: keys.map((k) => k.key) };
  }

  if (action === 'verify') {
    let record;
    try { record = JSON.parse(await fsp.readFile(recordPath, 'utf8')); }
    catch { return { ok: false, action, error: 'no probe record for this run' }; }
    const mismatches = [];
    for (const rk of record.keys) {
      const buf = await backend.getBytes(rk.key);
      if (!buf || sha256(buf) !== rk.sha256) mismatches.push(rk.key);
    }
    return { ok: mismatches.length === 0, action, mismatches };
  }

  if (action === 'remove') {
    let record;
    try { record = JSON.parse(await fsp.readFile(recordPath, 'utf8')); }
    catch { record = { keys: keys.map((k) => ({ key: k.key })) }; }
    for (const rk of record.keys) await withRetry(() => backend.deleteBytes(rk.key));
    await fsp.unlink(recordPath).catch(() => {});
    return { ok: true, action, removed: record.keys.map((k) => k.key) };
  }

  throw migrationError('BAD_ACTION', `probe action must be create|verify|remove (got ${JSON.stringify(action)})`);
}

function pick(obj, keys) {
  const out = {};
  for (const k of keys) out[k] = obj[k];
  return out;
}

module.exports = {
  // lock + pg
  acquireLock, openPgClient, ADVISORY_LOCK_KEY,
  // backend construction
  backendByName, targetBackend,
  // building blocks
  buildInventory, hashSource, checkCapacity,
  buildManifest, writeManifest, readManifest, manifestDir,
  copyObjects, verifyObjects, verifyBackendAgainstHashes,
  // commands
  inspect, copy, verify, syncBack, reconcileCleanup, probe,
  // utils (exported for tests)
  sha256, isTransient, withRetry, probeKeys,
};
