const fs = require('fs');
const os = require('os');
const path = require('path');
const manifest = require('../mcp/lib/manifest.cjs');

function tmpManifest(contents) {
  const p = path.join(os.tmpdir(), `mani-${Date.now()}-${Math.random().toString(36).slice(2)}.json`);
  if (contents !== undefined) fs.writeFileSync(p, contents);
  return p;
}

test('load returns parsed manifest with defaults for missing prototypes map', () => {
  const p = tmpManifest(JSON.stringify({ remote: 'https://x.example.com' }));
  const m = manifest.load(p);
  expect(m.remote).toBe('https://x.example.com');
  expect(m.prototypes).toEqual({});
});

test('load throws a clear error when the file is missing', () => {
  const p = tmpManifest(undefined);
  expect(() => manifest.load(p)).toThrow(/manifest not found/i);
});

test('load throws a clear error when remote is absent', () => {
  const p = tmpManifest(JSON.stringify({ prototypes: {} }));
  expect(() => manifest.load(p)).toThrow(/remote/i);
});

test('resolveId returns the id for a known file key', () => {
  const m = { remote: 'r', prototypes: { 'a.html': { id: 'ID_A' } } };
  expect(manifest.resolveId(m, 'a.html')).toBe('ID_A');
});

test('resolveId returns the input unchanged when it is not a known file (treated as an id)', () => {
  const m = { remote: 'r', prototypes: { 'a.html': { id: 'ID_A' } } };
  expect(manifest.resolveId(m, 'ID_A')).toBe('ID_A');
  expect(manifest.resolveId(m, 'unknown-id')).toBe('unknown-id');
});

test('sourceBasis returns null when no basis established', () => {
  const m = { remote: 'r', prototypes: { 'a.html': { id: 'ID_A', sourceBase: null, observed: null, lastPush: null } } };
  expect(manifest.sourceBasis(m, 'a.html')).toBeNull();
});

test('sourceBasis returns basis after recordSourceBase', () => {
  const m = { remote: 'r', prototypes: { 'a.html': { id: 'ID_A', sourceBase: null, observed: null, lastPush: null } } };
  manifest.recordSourceBase(m, 'a.html', { version: 3, sha256: 'abc123', kind: 'downloaded' });
  const basis = manifest.sourceBasis(m, 'a.html');
  expect(basis).toEqual({ version: 3, sha256: 'abc123', kind: 'downloaded' });
});

test('recordPush updates lastPush and sets sourceBase', () => {
  const p = tmpManifest(JSON.stringify({ remote: 'r', prototypes: { 'a.html': { id: 'ID_A', sourceBase: null, lastPush: null, observed: null } } }));
  let m = manifest.load(p);
  manifest.recordPush(m, 'a.html', { version: 3, sha256: 'hexhex' });
  manifest.save(m, p);
  const reloaded = manifest.load(p);
  expect(reloaded.prototypes['a.html'].lastPush).toEqual({ version: 3, sha256: 'hexhex' });
  expect(reloaded.prototypes['a.html'].sourceBase).toEqual({ version: 3, sha256: 'hexhex', kind: 'pushed' });
});

test('recordPull updates observed.latestVersion but does NOT touch sourceBase', () => {
  const m = { remote: 'r', prototypes: { 'a.html': { id: 'ID_A', sourceBase: null, observed: null, lastPush: null } } };
  manifest.recordPull(m, 'a.html', 7);
  expect(m.prototypes['a.html'].observed.latestVersion).toBe(7);
  expect(m.prototypes['a.html'].sourceBase).toBeNull();
});

test('recordPull resolves an id (not just a file key) via reverse lookup', () => {
  const m = { remote: 'r', prototypes: { 'a.html': { id: 'ID_A', sourceBase: null, observed: null, lastPush: null } } };
  manifest.recordPull(m, 'ID_A', 7);
  expect(m.prototypes['a.html'].observed.latestVersion).toBe(7);
});

test('recordObserved stores observed state without touching sourceBase', () => {
  const m = { remote: 'r', prototypes: { 'a.html': { id: 'ID_A', sourceBase: null, observed: null, lastPush: null } } };
  manifest.recordObserved(m, 'a.html', { latestVersion: 5, publishedVersion: 3, draftVersion: 5, publicationRevision: 2 });
  const obs = m.prototypes['a.html'].observed;
  expect(obs.latestVersion).toBe(5);
  expect(obs.publishedVersion).toBe(3);
  expect(obs.draftVersion).toBe(5);
  expect(obs.publicationRevision).toBe(2);
  expect(m.prototypes['a.html'].sourceBase).toBeNull();
});

test('recordObserved MERGES — a partial update preserves previously observed fields', () => {
  const m = { remote: 'r', prototypes: { 'a.html': { id: 'ID_A', sourceBase: null, lastPush: null,
    observed: { latestVersion: 4, publishedVersion: 2, draftVersion: 4, publicationRevision: 7 } } } };
  // A source download only knows the latest version; it must not wipe the rest.
  manifest.recordObserved(m, 'a.html', { latestVersion: 5 });
  const obs = m.prototypes['a.html'].observed;
  expect(obs.latestVersion).toBe(5);        // updated
  expect(obs.publishedVersion).toBe(2);     // preserved
  expect(obs.draftVersion).toBe(4);         // preserved
  expect(obs.publicationRevision).toBe(7);  // preserved
});

test('save backs up a legacy (pre-v2) manifest once before the first rewrite', () => {
  // A legacy on-disk manifest (no schemaVersion).
  const p = tmpManifest(JSON.stringify({ remote: 'r', prototypes: { 'a.html': { id: 'ID_A', lastPulled: 3, note: 'keep me' } } }));
  const m = manifest.load(p);               // migrates in memory
  manifest.save(m, p);                      // first rewrite → should back up
  const backup = p + '.v1.bak';
  expect(fs.existsSync(backup)).toBe(true);
  const backedUp = JSON.parse(fs.readFileSync(backup, 'utf8'));
  expect(backedUp.prototypes['a.html'].lastPulled).toBe(3); // original legacy shape preserved
  expect(backedUp.prototypes['a.html'].note).toBe('keep me'); // unknown field preserved
  // Saving again does NOT overwrite the existing backup.
  const firstBackupMtime = fs.statSync(backup).mtimeMs;
  manifest.save(m, p);
  expect(fs.statSync(backup).mtimeMs).toBe(firstBackupMtime);
  fs.unlinkSync(backup); fs.unlinkSync(p);
});

test('save does NOT create a backup for an already-v2 manifest', () => {
  const p = tmpManifest(JSON.stringify({ schemaVersion: 2, remote: 'r', prototypes: {} }));
  const m = manifest.load(p);
  manifest.save(m, p);
  expect(fs.existsSync(p + '.v1.bak')).toBe(false);
  fs.unlinkSync(p);
});

test('normalizeV2 migrates legacy v1 entries (lastPulled/lastPushed) to v2 shape', () => {
  const m = { remote: 'r', prototypes: {
    'a.html': { id: 'ID_A', lastPulled: 2, lastPushed: 3 },
    'b.html': { id: 'ID_B', lastPulled: 5 },
    'c.html': { id: 'ID_C' },
  } };
  manifest.normalizeV2(m);
  // a.html: max(2,3)=3 → observed.latestVersion = 3, sourceBase = null
  expect(m.prototypes['a.html'].observed.latestVersion).toBe(3);
  expect(m.prototypes['a.html'].sourceBase).toBeNull();
  expect(m.prototypes['a.html'].lastPush).toEqual({ version: 3, sha256: null });
  // b.html: only lastPulled = 5
  expect(m.prototypes['b.html'].observed.latestVersion).toBe(5);
  expect(m.prototypes['b.html'].sourceBase).toBeNull();
  // c.html: no version history → observed stays null
  expect(m.prototypes['c.html'].observed).toBeNull();
  // All entries must NOT retain the old lastPulled/lastPushed keys
  expect('lastPulled' in m.prototypes['a.html']).toBe(false);
  expect('lastPushed' in m.prototypes['a.html']).toBe(false);
});

test('save persists to disk and reload reads it back; schemaVersion is 2', () => {
  const p = tmpManifest(JSON.stringify({ remote: 'r', prototypes: { 'a.html': { id: 'ID_A', sourceBase: null, lastPush: null, observed: null } } }));
  let m = manifest.load(p);
  manifest.recordPush(m, 'a.html', { version: 4, sha256: 'sha' });
  manifest.save(m, p);
  const reloaded = manifest.load(p);
  expect(reloaded.schemaVersion).toBe(2);
  expect(reloaded.prototypes['a.html'].lastPush.version).toBe(4);
});
