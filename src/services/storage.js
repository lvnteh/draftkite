// src/services/storage.js
// Backend-agnostic storage facade for prototype files (HTML/Markdown) and
// full-resolution comment screenshots. Preserves the SAME six verbs the routes
// already use (text for prototypes, Buffer for images, null when absent) and the
// SCREENSHOT_PREFIX export — the routes are unchanged by the backend move.
//
// Backend selection is EXPLICIT via config.storageBackend ('volume'|'supabase'
// |'local'), no longer inferred from whether Supabase credentials exist
// (2026-11-27 volume-migration plan §3). The underlying byte-level backends live
// in storageBackends.js; this facade adds the text/Buffer contract and the
// one-time readiness init the server awaits before listening.
const config = require('../config');
const { FsBackend, SupabaseBackend, SCREENSHOT_PREFIX } = require('./storageBackends');

// Construct the single runtime backend from config. Does NOT touch the disk or
// network — construction is cheap and side-effect-free; readiness is a separate
// explicit step (initStorage) so tests and the migration can control timing.
function buildRuntimeBackend() {
  switch (config.storageBackend) {
    case 'volume':
      return new FsBackend(config.uploadsPath, {
        volume: true,
        mountPath: config.railwayVolumeMountPath || '/data',
        minFreeBytes: config.storageMinFreeBytes,
      });
    case 'supabase':
      return new SupabaseBackend({
        url: config.supabaseUrl,
        serviceKey: config.supabaseServiceKey,
        bucket: config.storageBucket,
      });
    case 'local':
    default:
      return new FsBackend(config.uploadsPath, { volume: false });
  }
}

let _backend = buildRuntimeBackend();

// Await once at startup before app.listen. For volume mode this validates the
// mount AND requires the initialization marker (fails readiness otherwise). For
// local it just ensures the dir is usable. For supabase it is a no-op (the
// bucket is validated lazily on first use). Idempotent.
async function initStorage() {
  if (config.storageBackend === 'volume') {
    await _backend.assertInitialized();
    await _backend.ensureUsable();
  } else if (config.storageBackend === 'local') {
    await _backend.ensureUsable();
  }
}

// Re-read config and rebuild (used by tests that flip env between cases).
function _reset() { _backend = buildRuntimeBackend(); }

// ── Prototype files (UTF-8 text) ──────────────────────────────────────────
async function putPrototype(filename, body, contentType = 'text/html') {
  await _backend.putBytes(filename, Buffer.isBuffer(body) ? body : Buffer.from(String(body)), contentType);
}
async function getPrototype(filename) {
  const buf = await _backend.getBytes(filename);
  return buf === null ? null : buf.toString('utf8');
}
async function deletePrototype(filename) {
  await _backend.deleteBytes(filename);
}

// ── Comment screenshots (binary Buffer) ────────────────────────────────────
async function putImage(key, body, contentType = 'image/png') {
  await _backend.putBytes(key, body, contentType);
}
async function getImage(key) {
  return await _backend.getBytes(key); // Buffer | null
}
async function deleteImage(key) {
  await _backend.deleteBytes(key);
}

module.exports = {
  putPrototype, getPrototype, deletePrototype,
  putImage, getImage, deleteImage, SCREENSHOT_PREFIX,
  initStorage, _reset,
  // exposed for readiness checks / migration
  get backend() { return _backend; },
};
