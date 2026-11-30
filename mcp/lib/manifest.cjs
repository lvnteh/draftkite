// mcp/lib/manifest.cjs
// Reads and writes the local .draftkite.json manifest (schema v2).
// The token is NEVER stored here — it lives in the environment.
//
// Schema v2:
//   {
//     "schemaVersion": 2,
//     "remote": "https://...",
//     "orgId": "org-id",
//     "prototypes": {
//       "checkout.html": {
//         "id": "prototype-id",
//         "contentType": "html",
//         "sourceBase": { "version": 3, "sha256": "hex", "kind": "downloaded" },
//         "lastPush": { "version": 3, "sha256": "hex" },
//         "observed": { "latestVersion": 4, "publishedVersion": 2, "draftVersion": 4, "publicationRevision": "7" }
//       }
//     }
//   }
//
// Legacy v1 manifests are readable but converted on first save.
// NEVER store bearer tokens or personal invitation links in the manifest.
const fs = require('fs');
const path = require('path');

// Load and validate the manifest at `filePath`. Throws with a clear, actionable
// message on missing file / bad JSON / missing remote. Guarantees a
// `.prototypes` object so callers never need to null-check it.
function load(filePath) {
  let raw;
  try {
    raw = fs.readFileSync(filePath, 'utf8');
  } catch (e) {
    if (e.code === 'ENOENT') {
      throw new Error(`Manifest not found at ${filePath}. Copy .draftkite.example.json to .draftkite.json in your prototype repo and set DRAFTKITE_MANIFEST if it lives elsewhere.`);
    }
    throw e;
  }
  let m;
  try {
    m = JSON.parse(raw);
  } catch {
    throw new Error(`Manifest at ${filePath} is not valid JSON.`);
  }
  if (!m || typeof m.remote !== 'string' || !m.remote) {
    throw new Error(`Manifest at ${filePath} must have a non-empty "remote" URL.`);
  }
  if (!m.prototypes || typeof m.prototypes !== 'object') m.prototypes = {};
  // Normalize to v2 schema in-memory (not persisted until save() is called).
  return normalizeV2(m);
}

// Upgrade legacy v1 prototype entries to v2 shape.
// v1: { id, lastPulled, lastPushed }
// v2: { id, contentType, sourceBase, lastPush, observed }
// A legacy entry with lastPulled/lastPushed is migrated:
//   - sourceBase is left null (we cannot prove the basis from observation alone)
//   - observed.latestVersion = max(lastPulled, lastPushed)
// Unknown user fields are preserved.
function normalizeV2(m) {
  for (const [file, entry] of Object.entries(m.prototypes || {})) {
    if (!entry || typeof entry !== 'object') continue;
    // Already v2 if it has sourceBase or observed keys.
    if (!('sourceBase' in entry) && !('observed' in entry)) {
      // Legacy v1 entry. Migrate without overwriting the id.
      const { lastPulled, lastPushed, id, ...rest } = entry;
      const latestSeen = Math.max(typeof lastPulled === 'number' ? lastPulled : 0,
                                  typeof lastPushed === 'number' ? lastPushed : 0);
      m.prototypes[file] = {
        id: id || file,
        contentType: rest.contentType || 'html',
        sourceBase: null, // cannot prove basis from observed version numbers alone
        lastPush: (typeof lastPushed === 'number' && lastPushed > 0)
          ? { version: lastPushed, sha256: null } : null,
        observed: latestSeen > 0
          ? { latestVersion: latestSeen, publishedVersion: null, draftVersion: null, publicationRevision: null }
          : null,
        ...rest, // preserve any unknown user fields
      };
    }
  }
  if (!m.schemaVersion) m.schemaVersion = 2;
  return m;
}

// Find the file-key whose entry matches `fileOrId` either by key or by .id.
function fileKeyFor(m, fileOrId) {
  if (m.prototypes[fileOrId]) return fileOrId; // direct file-key hit
  for (const [file, entry] of Object.entries(m.prototypes)) {
    if (entry && entry.id === fileOrId) return file;
  }
  return null;
}

// Resolve a file-key OR a raw id to a prototype id.
function resolveId(m, fileOrId) {
  const key = fileKeyFor(m, fileOrId);
  if (key) return m.prototypes[key].id;
  return fileOrId;
}

// The source basis for a push: { version, sha256 } or null.
// A null basis means "never established" — the caller should require
// explicit source download before allowing a v2 push.
function sourceBasis(m, fileOrId) {
  const key = fileKeyFor(m, fileOrId);
  if (!key) return null;
  return m.prototypes[key].sourceBase || null;
}

// The last observed latest version (for status display only, not as push basis).
function observedLatest(m, fileOrId) {
  const key = fileKeyFor(m, fileOrId);
  if (!key) return null;
  const entry = m.prototypes[key];
  return entry.observed ? entry.observed.latestVersion : null;
}

function save(m, filePath) {
  // Back up a legacy (pre-v2) manifest once, before the first rewrite that would
  // migrate it in place. We detect "legacy on disk" by reading the current file
  // and checking for a missing/other schemaVersion; the backup preserves the
  // original mappings and any unknown user fields so a migration can be undone.
  try {
    const existing = fs.readFileSync(filePath, 'utf8');
    let parsed = null;
    try { parsed = JSON.parse(existing); } catch { /* unparseable: skip backup */ }
    const isLegacy = parsed && parsed.schemaVersion !== 2;
    const backupPath = filePath + '.v1.bak';
    if (isLegacy && !fs.existsSync(backupPath)) {
      fs.writeFileSync(backupPath, existing);
    }
  } catch (e) {
    // ENOENT (first-ever write, nothing to back up) or a read error: proceed to
    // write the new manifest regardless — a missing backup must not block saving.
    if (e.code !== 'ENOENT') { /* best-effort backup only */ }
  }
  const tmp = filePath + '.tmp.' + Date.now();
  try {
    fs.writeFileSync(tmp, JSON.stringify(m, null, 2) + '\n');
    fs.renameSync(tmp, filePath); // atomic replace on POSIX
  } catch (e) {
    try { fs.unlinkSync(tmp); } catch { /* ignore */ }
    throw e;
  }
}

function ensureEntry(m, fileOrId) {
  const key = fileKeyFor(m, fileOrId);
  if (key) return key;
  // Not a known file or id: create a bare v2 entry keyed by the given value.
  m.prototypes[fileOrId] = {
    id: fileOrId,
    contentType: 'html',
    sourceBase: null,
    lastPush: null,
    observed: null,
  };
  return fileOrId;
}

// Update observed metadata. Fields that are not supplied are PRESERVED (merge,
// not replace) so a partial observation — e.g. a source download that only knows
// the latest version — does not wipe a previously recorded publishedVersion or
// draftVersion. Does NOT advance sourceBase — that only happens after a
// successful write to the mapped local file or an explicit set-base declaration.
function recordObserved(m, fileOrId, fields = {}) {
  const key = ensureEntry(m, fileOrId);
  const prev = m.prototypes[key].observed || {};
  const next = { ...prev };
  for (const f of ['latestVersion', 'publishedVersion', 'draftVersion', 'publicationRevision']) {
    if (fields[f] != null) next[f] = fields[f];
  }
  m.prototypes[key].observed = next;
}

// Record a successful source download as the new basis for the mapped file.
// Should be called ONLY after the bytes have been written to disk and their
// sha256 verified.
function recordSourceBase(m, fileOrId, { version, sha256, kind = 'downloaded' }) {
  const key = ensureEntry(m, fileOrId);
  m.prototypes[key].sourceBase = { version, sha256, kind };
}

// Record a successful push — the uploaded buffer's version and sha256.
function recordPush(m, fileOrId, { version, sha256 }) {
  const key = ensureEntry(m, fileOrId);
  m.prototypes[key].lastPush = { version, sha256: sha256 || null };
  // A successful push also establishes the new source basis.
  m.prototypes[key].sourceBase = { version, sha256: sha256 || null, kind: 'pushed' };
}

// Legacy v1 compatibility: recordPull just updates observed.latestVersion.
// Pull NEVER advances the source basis.
function recordPull(m, fileOrId, version) {
  const key = ensureEntry(m, fileOrId);
  if (!m.prototypes[key].observed) m.prototypes[key].observed = {};
  m.prototypes[key].observed.latestVersion = version;
}

module.exports = {
  load, save, normalizeV2,
  fileKeyFor, resolveId, sourceBasis, observedLatest,
  ensureEntry, recordObserved, recordSourceBase, recordPush, recordPull,
};
