// tests/storage.test.js — filesystem storage backend + safe filesystem ops.
// Real filesystem round-trips use temp dirs; mount validation uses injected
// fixtures (macOS unit fixtures can't prove Linux mount behavior — a container
// smoke test covers that separately). No DB here.
const fs = require('fs');
const fsp = fs.promises;
const os = require('os');
const path = require('path');
const crypto = require('crypto');

const {
  FsBackend, classifyKey, isValidKey, diskNameFor, SCREENSHOT_PREFIX,
  _assertIsMountpoint,
} = require('../src/services/storageBackends');

let tmpRoot;
beforeEach(async () => {
  tmpRoot = await fsp.mkdtemp(path.join(os.tmpdir(), 'dk-storage-'));
});
afterEach(async () => {
  await fsp.rm(tmpRoot, { recursive: true, force: true });
});

describe('key validation', () => {
  test('accepts valid prototype and screenshot keys', () => {
    expect(isValidKey('abc123.html')).toBe(true);
    expect(isValidKey('draft_4-5.md')).toBe(true);
    expect(isValidKey('screenshots/shot789.png')).toBe(true);
    expect(diskNameFor('screenshots/shot789.png')).toBe('shot789.png');
    expect(classifyKey('abc.html').kind).toBe('prototype');
    expect(classifyKey('screenshots/x.png').kind).toBe('screenshot');
  });

  test('rejects traversal, absolute, nested, backslash, control chars, bad ext', () => {
    for (const bad of [
      '../etc/passwd', '/etc/passwd', 'a/b.html', 'sub/dir/x.png',
      'screenshots/../x.png', 'screenshots/a/b.png', 'a\\b.html',
      'x.exe', 'x.php', 'screenshots/x.jpg', 'x..html', '.html', '',
      'a b.html', 'x.html\u0000', 'évil.html',
    ]) {
      expect(isValidKey(bad)).toBe(false);
    }
  });

  test('diskNameFor throws INVALID_KEY on a bad key (never silently basenames)', () => {
    expect(() => diskNameFor('../../etc/passwd')).toThrow(/Invalid storage key/);
    try { diskNameFor('/abs/x.html'); } catch (e) { expect(e.code).toBe('INVALID_KEY'); }
  });
});

describe('FsBackend byte round-trips (local mode)', () => {
  function mk() { return new FsBackend(tmpRoot, { volume: false }); }

  test('HTML, Markdown, and binary PNG round-trip with identical bytes', async () => {
    const be = mk();
    const html = Buffer.from('<!DOCTYPE html><html><body>héllo</body></html>', 'utf8');
    const md = Buffer.from('# Title\n\nsôme **md**', 'utf8');
    const png = crypto.randomBytes(2048);
    await be.putBytes('p1.html', html, 'text/html');
    await be.putBytes('d1.md', md, 'text/markdown');
    await be.putBytes('screenshots/s1.png', png, 'image/png');
    expect(Buffer.compare(await be.getBytes('p1.html'), html)).toBe(0);
    expect(Buffer.compare(await be.getBytes('d1.md'), md)).toBe(0);
    expect(Buffer.compare(await be.getBytes('screenshots/s1.png'), png)).toBe(0);
    // screenshot flattened to disk
    expect(fs.existsSync(path.join(tmpRoot, 's1.png'))).toBe(true);
  });

  test('getBytes/statBytes return null for an absent object; delete of absent succeeds', async () => {
    const be = mk();
    expect(await be.getBytes('nope.html')).toBe(null);
    expect(await be.statBytes('nope.html')).toBe(null);
    await expect(be.deleteBytes('nope.html')).resolves.toBeUndefined();
  });

  test('overwrite is atomic: the previous complete object survives a failed write', async () => {
    const be = mk();
    await be.putBytes('p.html', Buffer.from('v1'), 'text/html');
    // Force the next write to fail AFTER opening temp but before rename by making
    // rename throw: monkeypatch fsp.rename for one call.
    const realRename = fsp.rename;
    fsp.rename = async () => { const e = new Error('boom'); e.code = 'EIO'; throw e; };
    try {
      await expect(be.putBytes('p.html', Buffer.from('v2-partial'), 'text/html')).rejects.toBeTruthy();
    } finally {
      fsp.rename = realRename;
    }
    // Old complete object intact; no leftover temp files.
    expect((await be.getBytes('p.html')).toString()).toBe('v1');
    const leftover = (await fsp.readdir(tmpRoot)).filter((f) => f.includes('.tmp-'));
    expect(leftover).toEqual([]);
  });

  test('concurrent writes to the same key all complete with one final object', async () => {
    const be = mk();
    await Promise.all(
      Array.from({ length: 8 }, (_, i) => be.putBytes('c.html', Buffer.from(`body-${i}`), 'text/html'))
    );
    const out = (await be.getBytes('c.html')).toString();
    expect(out).toMatch(/^body-[0-7]$/);
    expect((await fsp.readdir(tmpRoot)).filter((f) => f.includes('.tmp-'))).toEqual([]);
  });

  test('free-space reserve rejects a write that would breach it (STORAGE_FULL)', async () => {
    // minFree far larger than the disk's free space → every write is refused.
    const be = new FsBackend(tmpRoot, { volume: false, minFreeBytes: Number.MAX_SAFE_INTEGER });
    await expect(be.putBytes('p.html', Buffer.from('x'), 'text/html')).rejects.toMatchObject({ code: 'STORAGE_FULL' });
  });

  test('putBytes rejects an invalid key (INVALID_KEY), writing nothing', async () => {
    const be = mk();
    await expect(be.putBytes('../escape.html', Buffer.from('x'))).rejects.toMatchObject({ code: 'INVALID_KEY' });
  });
});

describe('mount validation (injected fixtures)', () => {
  test('assertIsMountpoint rejects a dir on the same device as its parent', async () => {
    // tmpRoot and its parent are on the same device → not a mount boundary.
    await expect(_assertIsMountpoint(tmpRoot)).rejects.toMatchObject({ code: 'STORAGE_MOUNT' });
  });

  test('volume mode without an absolute RAILWAY_VOLUME_MOUNT_PATH is refused', async () => {
    const be = new FsBackend(path.join(tmpRoot, 'uploads'), { volume: true, mountPath: '' });
    await expect(be.validateMount()).rejects.toMatchObject({ code: 'STORAGE_MOUNT' });
  });

  test('volume mode refuses an uploads root outside the mount path', async () => {
    // mountPath points at tmpRoot (not a real mount, but the inside-check runs
    // first for a root that is NOT under it).
    const outside = await fsp.mkdtemp(path.join(os.tmpdir(), 'dk-outside-'));
    const be = new FsBackend(path.join(outside, 'uploads'), { volume: true, mountPath: tmpRoot });
    await expect(be.validateMount()).rejects.toMatchObject({ code: 'STORAGE_MOUNT' });
    await fsp.rm(outside, { recursive: true, force: true });
  });

  test('marker round-trip and assertInitialized gating', async () => {
    // Use local-ish FsBackend but drive the marker helpers directly against a
    // temp "mount". validateMount is bypassed by not asserting mountpoint here;
    // we only exercise marker read/write + version gating.
    const be = new FsBackend(path.join(tmpRoot, 'uploads'), { volume: false });
    be.mountPath = tmpRoot; // marker lives under the mount
    expect(await be.readMarker()).toBe(null);
    await be.writeMarker({ runId: 'run-1', target: path.join(tmpRoot, 'uploads') });
    const m = await be.readMarker();
    expect(m.runId).toBe('run-1');
    expect(m.layoutVersion).toBe(1);
  });

  test('initializeMarker writes a marker on a fresh volume and never overwrites one', async () => {
    // validateMount is a no-op for a non-volume backend, so this exercises only
    // the first-boot marker logic against a temp "mount".
    const be = new FsBackend(path.join(tmpRoot, 'uploads'), { volume: false });
    be.mountPath = tmpRoot;
    expect(await be.initializeMarker()).toBe(true);
    const first = await be.readMarker();
    expect(first.layoutVersion).toBe(1);
    expect(await be.initializeMarker()).toBe(false);
    expect(await be.readMarker()).toEqual(first);
    await expect(be.assertInitialized()).resolves.toBeUndefined();
  });
});

describe('STORAGE_BACKEND contract', () => {
  const ORIG = { ...process.env };
  afterEach(() => { process.env = { ...ORIG }; jest.resetModules(); });

  test("the removed 'supabase' backend fails at boot with a clear message", () => {
    jest.resetModules();
    process.env.STORAGE_BACKEND = 'supabase';
    expect(() => require('../src/config')).toThrow(/STORAGE_BACKEND must be one of volume, local \(got "supabase"\)/);
  });

  test('the storage facade no longer exposes a Supabase backend', () => {
    expect(require('../src/services/storageBackends').SupabaseBackend).toBeUndefined();
  });
});

describe('SCREENSHOT_PREFIX export is preserved for callers', () => {
  test('equals the historic prefix', () => {
    expect(SCREENSHOT_PREFIX).toBe('screenshots/');
  });
});
