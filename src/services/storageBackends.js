// src/services/storageBackends.js
// Explicit storage backends behind a small byte-level interface (2026-11-27
// volume-migration plan §4). The runtime facade (storage.js) selects ONE backend
// from config; the migration utility constructs source + target deliberately.
//
// Interface every backend implements (all keys are the DB's existing keys —
// prototype basenames like "abc.html"/"abc.md", or "screenshots/<id>.png"):
//   putBytes(key, buffer, contentType) -> void
//   getBytes(key) -> Buffer | null        (null when absent)
//   deleteBytes(key) -> void              (absent object = success)
//   statBytes(key) -> { size } | null     (for migration verification)
//   freeBytes() -> number | null          (volume capacity; null if N/A)
//
// The interface deals in BYTES only, so a transfer never decodes/re-encodes HTML
// or Markdown. The text/Buffer public contract (UTF-8 vs Buffer) lives in the
// facade, not here.
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const crypto = require('crypto');

const SCREENSHOT_PREFIX = 'screenshots/';
const MARKER_DIR = '.draftkite-storage';
const MARKER_FILE = 'volume.json';
const MARKER_LAYOUT_VERSION = 1;

// --- Key validation ----------------------------------------------------------
// Accept ONLY: a prototype basename `<name>.html` / `<name>.md`, or a screenshot
// key `screenshots/<name>.png`. `<name>` is a nanoid-style token: letters,
// digits, `_`, `-`. Reject absolute paths, traversal, extra separators,
// backslashes, control chars, and unexpected extensions. We never silently
// basename() a bad key — a bad key is an error, not a different file.
const NAME_RE = /^[A-Za-z0-9_-]+$/;

function classifyKey(key) {
  if (typeof key !== 'string' || key.length === 0 || key.length > 256) return null;
  // No control chars, backslashes, or NULs anywhere.
  if (/[\u0000-\u001f\\]/.test(key)) return null;
  if (key.startsWith('/') || key.includes('..')) return null;

  if (key.startsWith(SCREENSHOT_PREFIX)) {
    const rest = key.slice(SCREENSHOT_PREFIX.length);
    if (!rest.endsWith('.png')) return null;
    const name = rest.slice(0, -'.png'.length);
    if (!NAME_RE.test(name)) return null;
    return { kind: 'screenshot', diskName: `${name}.png`, ext: 'png' };
  }
  if (key.includes('/')) return null; // prototype keys are flat basenames
  const dot = key.lastIndexOf('.');
  if (dot <= 0) return null;
  const name = key.slice(0, dot);
  const ext = key.slice(dot + 1).toLowerCase();
  if (!NAME_RE.test(name)) return null;
  if (ext !== 'html' && ext !== 'md') return null;
  return { kind: 'prototype', diskName: `${name}.${ext}`, ext };
}

function isValidKey(key) { return classifyKey(key) !== null; }

// Map a validated key to its on-disk basename (flat layout: screenshots/x.png →
// x.png). Throws on an invalid key so a caller can never reach a wrong file.
function diskNameFor(key) {
  const c = classifyKey(key);
  if (!c) { const e = new Error(`Invalid storage key: ${JSON.stringify(key)}`); e.code = 'INVALID_KEY'; throw e; }
  return c.diskName;
}

// --- Filesystem backend (shared by local + volume) ---------------------------
// `opts.volume` turns on the extra production-volume requirements: the target
// must be an absolute path inside RAILWAY_VOLUME_MOUNT_PATH, verified to be a
// real mount, free-space reserve enforced, writes serialized in-process.
class FsBackend {
  constructor(uploadsPath, opts = {}) {
    this.root = path.resolve(uploadsPath);
    this.isVolume = !!opts.volume;
    this.mountPath = opts.mountPath || null;      // RAILWAY_VOLUME_MOUNT_PATH
    this.minFreeBytes = opts.minFreeBytes || 0;
    // In-process write serialization so concurrent writes can't all reserve the
    // same free space. A simple promise chain is enough for one replica.
    this._writeChain = Promise.resolve();
  }

  _pathFor(key) {
    return path.join(this.root, diskNameFor(key));
  }

  // Validate the mount + root WITHOUT creating a marker or copying. Separated
  // from runtime readiness (which also requires the marker). Throws on failure.
  async validateMount() {
    if (this.isVolume) {
      if (!this.mountPath || !path.isAbsolute(this.mountPath)) {
        throw mountError('RAILWAY_VOLUME_MOUNT_PATH is not an absolute path.');
      }
      const resolvedRoot = await realpathParent(this.root);
      // The uploads root must live inside the mount.
      const mountReal = fs.realpathSync(this.mountPath);
      if (resolvedRoot !== mountReal && !resolvedRoot.startsWith(mountReal + path.sep)) {
        throw mountError(`Uploads root ${this.root} is not inside the volume mount ${this.mountPath}.`);
      }
      // Confirm /data is a REAL mount point (not just an existing dir on the
      // container fs). Compare the device id of the mount path to its parent:
      // on a mount boundary they differ.
      await assertIsMountpoint(this.mountPath);
      // Reject a symlinked mount/root that could redirect outside.
      const lst = await fsp.lstat(this.mountPath).catch(() => null);
      if (lst && lst.isSymbolicLink()) throw mountError(`${this.mountPath} is a symlink.`);
    }
  }

  // Create uploads/ (only after mount validation) and run a create/write/read/
  // delete probe so missing-mount / permission / read-only errors surface early
  // and distinctly. Does NOT write the marker — that is the migration's job.
  async ensureUsable() {
    await this.validateMount();
    await fsp.mkdir(this.root, { recursive: true });
    const probe = path.join(this.root, `.probe-${crypto.randomBytes(6).toString('hex')}.tmp`);
    try {
      await fsp.writeFile(probe, 'probe');
      const back = await fsp.readFile(probe, 'utf8');
      if (back !== 'probe') throw new Error('probe readback mismatch');
      await fsp.unlink(probe);
    } catch (e) {
      await fsp.unlink(probe).catch(() => {});
      throw classifyFsError(e);
    }
  }

  async freeBytes() {
    try {
      const s = await fsp.statfs(this.root);
      return s.bavail * s.bsize;
    } catch { return null; }
  }

  async statBytes(key) {
    try {
      const s = await fsp.stat(this._pathFor(key));
      return { size: s.size };
    } catch (e) {
      if (e.code === 'ENOENT') return null;
      throw classifyFsError(e);
    }
  }

  async getBytes(key) {
    try {
      return await fsp.readFile(this._pathFor(key));
    } catch (e) {
      if (e.code === 'ENOENT') return null;
      throw classifyFsError(e);
    }
  }

  // Atomic write: temp file in the destination dir → fsync → rename (commit) →
  // best-effort dir flush. The previous complete object survives any failure
  // before rename; readers never see a partial file. Free-space reserve is
  // checked under the per-process write lock so concurrent writers can't all
  // pass the same check. Capacity checks are advisory — the ENOSPC/EDQUOT path
  // still handles the disk filling between check and write.
  async putBytes(key, body, _contentType) {
    const buf = Buffer.isBuffer(body) ? body : Buffer.from(String(body));
    const dest = this._pathFor(key);
    const run = this._writeChain.then(() => this._writeAtomic(dest, buf));
    // Keep the chain alive even if this write rejects (don't poison the chain).
    this._writeChain = run.catch(() => {});
    return run;
  }

  async _writeAtomic(dest, buf) {
    await fsp.mkdir(path.dirname(dest), { recursive: true });
    if (this.minFreeBytes > 0) {
      const free = await this.freeBytes();
      if (free != null && free - buf.length < this.minFreeBytes) {
        throw capacityError(`Refusing write: would drop free space below the ${this.minFreeBytes}-byte reserve.`);
      }
    }
    const tmp = `${dest}.tmp-${crypto.randomBytes(8).toString('hex')}`;
    let fh;
    try {
      fh = await fsp.open(tmp, 'wx');
      await fh.writeFile(buf);
      await fh.sync();
      await fh.close();
      fh = null;
      await fsp.rename(tmp, dest); // commit point
    } catch (e) {
      if (fh) await fh.close().catch(() => {});
      await fsp.unlink(tmp).catch(() => {}); // only this op's temp
      throw classifyFsError(e);
    }
    // Best-effort directory flush AFTER the commit. A failure here must NOT
    // delete the complete replacement — log-worthy but the data is committed.
    try {
      const dh = await fsp.open(path.dirname(dest), 'r');
      await dh.sync().catch(() => {});
      await dh.close();
    } catch { /* non-fatal: rename already committed */ }
  }

  // Delete: absent object is success. Other errors are real failures.
  async deleteBytes(key) {
    try {
      await fsp.unlink(this._pathFor(key));
    } catch (e) {
      if (e.code === 'ENOENT') return;
      throw classifyFsError(e);
    }
  }

  // --- Marker (volume initialization) ---------------------------------------
  markerPath() { return path.join(this.mountPath || this.root, MARKER_DIR, MARKER_FILE); }

  async readMarker() {
    try {
      const raw = await fsp.readFile(this.markerPath(), 'utf8');
      return JSON.parse(raw);
    } catch (e) {
      if (e.code === 'ENOENT') return null;
      throw classifyFsError(e);
    }
  }

  // Write the init marker atomically (migration-only). Records layout version,
  // target path, and the migration run id. Startup requires a compatible marker.
  async writeMarker({ runId, target }) {
    const dir = path.dirname(this.markerPath());
    await fsp.mkdir(dir, { recursive: true });
    const payload = JSON.stringify({
      layoutVersion: MARKER_LAYOUT_VERSION,
      target: target || this.root,
      runId: runId || null,
      initializedAt: new Date().toISOString(),
    }, null, 2);
    const tmp = path.join(dir, `${MARKER_FILE}.tmp-${crypto.randomBytes(6).toString('hex')}`);
    await fsp.writeFile(tmp, payload);
    await fsp.rename(tmp, this.markerPath());
  }

  // Runtime readiness for volume mode: mount valid AND a compatible marker exists.
  async assertInitialized() {
    await this.validateMount();
    const marker = await this.readMarker();
    if (!marker) throw mountError('Volume storage is not initialized (missing marker). Run the migration utility.');
    if (marker.layoutVersion !== MARKER_LAYOUT_VERSION) {
      throw mountError(`Volume marker layout ${marker.layoutVersion} is incompatible (expected ${MARKER_LAYOUT_VERSION}).`);
    }
  }
}

// --- Supabase backend ---------------------------------------------------------
// Lazy-loads the SDK so volume/local modes never require it at import. Keys map
// 1:1 to bucket object names (including the screenshots/ prefix).
class SupabaseBackend {
  constructor({ url, serviceKey, bucket }) {
    if (!url || !serviceKey) throw new Error('Supabase backend requires SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY.');
    this._url = url; this._key = serviceKey; this.bucket = bucket;
    this._client = null;
  }
  _c() {
    if (!this._client) {
      const { createClient } = require('@supabase/supabase-js');
      this._client = createClient(this._url, this._key);
    }
    return this._client;
  }
  async putBytes(key, body, contentType = 'application/octet-stream') {
    if (!isValidKey(key)) { const e = new Error(`Invalid storage key: ${JSON.stringify(key)}`); e.code = 'INVALID_KEY'; throw e; }
    const { error } = await this._c().storage.from(this.bucket).upload(key, body, { contentType, upsert: true });
    if (error) throw error;
  }
  async getBytes(key) {
    if (!isValidKey(key)) return null;
    const { data, error } = await this._c().storage.from(this.bucket).download(key);
    if (error) { if (/not.?found/i.test(error.message || '')) return null; throw error; }
    return Buffer.from(await data.arrayBuffer());
  }
  async statBytes(key) {
    const b = await this.getBytes(key);
    return b ? { size: b.length } : null;
  }
  async deleteBytes(key) {
    if (!isValidKey(key)) return;
    const { error } = await this._c().storage.from(this.bucket).remove([key]);
    if (error && !/not.?found/i.test(error.message || '')) throw error;
  }
  async freeBytes() { return null; }
}

// --- Error helpers ------------------------------------------------------------
function mountError(msg) { const e = new Error(msg); e.code = 'STORAGE_MOUNT'; return e; }
function capacityError(msg) { const e = new Error(msg); e.code = 'STORAGE_FULL'; return e; }
function classifyFsError(e) {
  if (!e || !e.code) return e;
  if (e.code === 'ENOSPC' || e.code === 'EDQUOT') { e.storageCode = 'STORAGE_FULL'; }
  else if (e.code === 'EROFS' || e.code === 'EACCES' || e.code === 'EPERM') { e.storageCode = 'STORAGE_UNAVAILABLE'; }
  return e;
}

// Resolve the deepest existing ancestor's realpath (the root may not exist yet).
async function realpathParent(p) {
  let cur = p;
  for (;;) {
    try { return fs.realpathSync(cur); }
    catch (e) {
      if (e.code !== 'ENOENT') throw e;
      const parent = path.dirname(cur);
      if (parent === cur) return cur;
      cur = parent;
    }
  }
}

// A directory is a mountpoint when its device id differs from its parent's
// (crossing a mount boundary changes st_dev). Root (/) is always a mount.
async function assertIsMountpoint(dir) {
  const real = fs.realpathSync(dir);
  const parent = path.dirname(real);
  if (parent === real) return; // root
  const [a, b] = await Promise.all([fsp.stat(real), fsp.stat(parent)]);
  if (a.dev === b.dev) {
    throw mountError(`${dir} is not a real mount point (same device as parent); refusing to use ephemeral container disk as the volume.`);
  }
}

module.exports = {
  FsBackend, SupabaseBackend,
  classifyKey, isValidKey, diskNameFor,
  SCREENSHOT_PREFIX, MARKER_DIR, MARKER_FILE, MARKER_LAYOUT_VERSION,
  // test seams
  _assertIsMountpoint: assertIsMountpoint,
};
