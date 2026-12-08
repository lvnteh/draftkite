// src/services/storage.js
// Backend-agnostic storage facade for prototype files (HTML/Markdown) and
// full-resolution comment screenshots. Preserves the SAME six verbs the routes
// already use (text for prototypes, Buffer for images, null when absent) and the
// SCREENSHOT_PREFIX export — the routes are unchanged by the backend move.
//
// Backend selection is EXPLICIT via config.storageBackend ('volume' | 'local';
// config rejects anything else at boot). The byte-level filesystem backend lives
// in storageBackends.js; this facade adds the text/Buffer contract and the
// one-time readiness init the server awaits before listening.
const config = require('../config');
const { FsBackend, SCREENSHOT_PREFIX } = require('./storageBackends');

// Construct the single runtime backend from config. Does NOT touch the disk —
// construction is cheap and side-effect-free; readiness is a separate explicit
// step (initStorage) so tests can control timing.
function buildRuntimeBackend() {
  switch (config.storageBackend) {
    case 'volume':
      return new FsBackend(config.uploadsPath, {
        volume: true,
        mountPath: config.railwayVolumeMountPath || '/data',
        minFreeBytes: config.storageMinFreeBytes,
      });
    case 'local':
      return new FsBackend(config.uploadsPath, { volume: false });
    default:
      // Unreachable via config (which validates at load); guard direct misuse.
      throw new Error(`Unsupported STORAGE_BACKEND ${JSON.stringify(config.storageBackend)} (expected volume or local).`);
  }
}

let _backend = buildRuntimeBackend();

// Await once at startup before app.listen. For volume mode this validates the
// mount, probes it is writable, writes the initialization marker on a fresh
// volume, and rejects an incompatible marker. For local it just ensures the dir
// is usable. Idempotent.
async function initStorage() {
  await _backend.ensureUsable();
  if (config.storageBackend === 'volume') {
    await _backend.initializeMarker();
    await _backend.assertInitialized();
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
  // exposed for readiness checks (/health)
  get backend() { return _backend; },
};
