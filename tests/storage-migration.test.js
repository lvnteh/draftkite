// tests/storage-migration.test.js
// Task 4: storage migration/recovery utility. Exercises the §6 inventory +
// transfer/verify algorithm, cleanup reconciliation, reverse sync, and the
// resumability / integrity / concurrency guarantees — against temp dirs (real
// FsBackend), a fake in-memory Supabase-like source, and the dedicated test DB.
const os = require('os');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

// Isolated local storage for anything that touches the runtime facade; the
// migration itself constructs backends explicitly, so this is just hygiene.
process.env.STORAGE_BACKEND = 'local';
process.env.UPLOADS_PATH = fs.mkdtempSync(path.join(os.tmpdir(), 'dk-mig-uploads-'));

const hasDb = !!process.env.DATABASE_URL;
jest.setTimeout(20000);

const { initDb, getDb, closeDb } = require('../src/db');
const { nanoid } = require('nanoid');
const migration = require('../src/services/storageMigration');
const { FsBackend } = require('../src/services/storageBackends');

// ── A fake Supabase-like backend over a Map, with injectable faults ──────────
// Implements the byte interface the migration uses: getBytes/putBytes/
// deleteBytes/statBytes/freeBytes. `failOnce` makes the next getBytes for a key
// throw a transient error (to prove retry); `corrupt` returns wrong bytes once.
class FakeBackend {
  constructor() {
    this.map = new Map();           // key -> Buffer
    this._failOnce = new Set();
    this._corruptOnce = new Set();
  }
  set(key, buf) { this.map.set(key, Buffer.isBuffer(buf) ? buf : Buffer.from(buf)); }
  failOnce(key) { this._failOnce.add(key); }
  async getBytes(key) {
    if (this._failOnce.has(key)) {
      this._failOnce.delete(key);
      const e = new Error('simulated transient network error');
      e.code = 'ECONNRESET';
      throw e;
    }
    return this.map.has(key) ? Buffer.from(this.map.get(key)) : null;
  }
  async putBytes(key, buf) { this.map.set(key, Buffer.from(buf)); }
  async deleteBytes(key) { this.map.delete(key); }
  async statBytes(key) { return this.map.has(key) ? { size: this.map.get(key).length } : null; }
  async freeBytes() { return null; }
}

function freshTarget() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dk-mig-target-'));
  return new FsBackend(dir, { volume: false });
}

// Insert one org/prototype/version/comment fixture set. Returns the keys created.
async function seedFixture({ withScreenshot = true, withDraft = true } = {}) {
  const now = new Date().toISOString();
  const orgId = nanoid(12);
  const protoId = nanoid(12);
  const protoFile = `${protoId}.html`;
  await getDb().query('INSERT INTO organizations (id,name,created_at) VALUES ($1,$2,$3)', [orgId, 'O', now]);
  await getDb().query(
    'INSERT INTO prototypes (id,name,filename,share_token,created_at,org_id) VALUES ($1,$2,$3,$4,$5,$6)',
    [protoId, 'P', protoFile, nanoid(12), now, orgId]);
  // v1 published shares the prototype filename (the real backfill does this).
  await getDb().query(
    "INSERT INTO prototype_versions (id,prototype_id,version,filename,status,created_at,content_type) VALUES ($1,$2,1,$3,'published',$4,'html')",
    [nanoid(12), protoId, protoFile, now]);
  const keys = [protoFile];
  if (withDraft) {
    const draftFile = `${nanoid(12)}.md`;
    await getDb().query(
      "INSERT INTO prototype_versions (id,prototype_id,version,filename,status,created_at,content_type) VALUES ($1,$2,2,$3,'draft',$4,'markdown')",
      [nanoid(12), protoId, draftFile, now]);
    keys.push(draftFile);
  }
  if (withScreenshot) {
    const shotKey = `screenshots/${nanoid(12)}.png`;
    await getDb().query(
      "INSERT INTO comments (id,prototype_id,email,type,comment,created_at,screenshot_key) VALUES ($1,$2,$3,'element','c',$4,$5)",
      [nanoid(12), protoId, 'r@x.com', now, shotKey]);
    keys.push(shotKey);
  }
  return { orgId, protoId, keys };
}

(hasDb ? describe : describe.skip)('storage migration utility', () => {
  beforeAll(async () => { await initDb(); });
  afterAll(async () => { await closeDb(); });
  // Clean slate BEFORE each test too: initDb() may seed a dev prototype and the
  // shared test DB can carry rows from a prior suite, which would inflate the
  // inventory counts this suite asserts on.
  beforeEach(async () => {
    await getDb().query('TRUNCATE comments, prototype_versions, prototypes, storage_cleanup_queue, organizations RESTART IDENTITY CASCADE');
  });
  afterEach(async () => {
    await getDb().query('TRUNCATE comments, prototype_versions, prototypes, storage_cleanup_queue, organizations RESTART IDENTITY CASCADE');
  });

  describe('buildInventory', () => {
    test('includes prototypes, all versions (draft+published), shared initial-version keys, and screenshots across orgs', async () => {
      const a = await seedFixture();
      const b = await seedFixture();
      const pg = getDb();
      const inv = await migration.buildInventory(pg);
      // Shared initial-version key dedupes (prototype filename == v1 filename).
      for (const k of [...a.keys, ...b.keys]) expect(inv.objects.has(k)).toBe(true);
      expect(inv.findings).toHaveLength(0);
      // draft + published + screenshot across two orgs, deduped
      expect(inv.counts.objects).toBe(a.keys.length + b.keys.length);
      expect(inv.counts.screenshots).toBe(2);
    });

    test('flags an invalid key as an integrity finding (no silent drop)', async () => {
      const now = new Date().toISOString();
      const orgId = nanoid(12); const protoId = nanoid(12);
      await getDb().query('INSERT INTO organizations (id,name,created_at) VALUES ($1,$2,$3)', [orgId, 'O', now]);
      await getDb().query(
        'INSERT INTO prototypes (id,name,filename,share_token,created_at,org_id) VALUES ($1,$2,$3,$4,$5,$6)',
        [protoId, 'P', '../etc/passwd', nanoid(12), now, orgId]); // traversal key
      const inv = await migration.buildInventory(getDb());
      expect(inv.findings.some((f) => f.type === 'invalid-key')).toBe(true);
    });

    test('counts inline-only thumbnails separately (not exported as objects)', async () => {
      const now = new Date().toISOString();
      const orgId = nanoid(12); const protoId = nanoid(12);
      await getDb().query('INSERT INTO organizations (id,name,created_at) VALUES ($1,$2,$3)', [orgId, 'O', now]);
      await getDb().query(
        'INSERT INTO prototypes (id,name,filename,share_token,created_at,org_id) VALUES ($1,$2,$3,$4,$5,$6)',
        [protoId, 'P', `${protoId}.html`, nanoid(12), now, orgId]);
      await getDb().query(
        "INSERT INTO comments (id,prototype_id,email,type,comment,created_at,screenshot_thumb) VALUES ($1,$2,$3,'element','c',$4,$5)",
        [nanoid(12), protoId, 'r@x.com', now, 'data:image/png;base64,AAAA']);
      const inv = await migration.buildInventory(getDb());
      expect(inv.inlineThumbCount).toBe(1);
      // the inline-only comment contributes no file object
      expect(inv.counts.screenshots).toBe(0);
    });
  });

  describe('copy + verify + initialize', () => {
    test('copies bytes verbatim, hashes match, writes marker, reports complete', async () => {
      const { keys } = await seedFixture();
      const source = new FakeBackend();
      for (const k of keys) source.set(k, Buffer.from(`content-of-${k}-${crypto.randomBytes(4).toString('hex')}`));
      const target = freshTarget();
      const runId = 'run-ok-1';

      const report = await migration.copy({ pgClient: getDb(), source, target, runId });
      expect(report.ok).toBe(true);
      expect(report.copied).toBe(keys.length);
      // bytes present + identical on disk
      for (const k of keys) {
        const got = await target.getBytes(k);
        expect(got.equals(source.map.get(k))).toBe(true);
      }
      // marker written
      const marker = await target.readMarker();
      expect(marker).toBeTruthy();
      expect(marker.runId).toBe(runId);
      // manifest exists and has no secrets/content
      const manifest = await migration.readManifest(target, runId);
      expect(manifest.result).toBe('complete');
      expect(JSON.stringify(manifest)).not.toMatch(/content-of-/);
    });

    test('hard-fails and writes NO marker when a referenced source object is missing', async () => {
      const { keys } = await seedFixture();
      const source = new FakeBackend();
      // deliberately omit one key
      for (const k of keys.slice(1)) source.set(k, Buffer.from('x'));
      const target = freshTarget();
      const report = await migration.copy({ pgClient: getDb(), source, target, runId: 'run-missing' });
      expect(report.ok).toBe(false);
      expect(report.phase).toBe('source-hash');
      expect(report.missingSource).toContain(keys[0]);
      expect(await target.readMarker()).toBeNull();
    });

    test('resumes: an interrupted run with a partial/corrupt target is repaired on re-copy', async () => {
      const { keys } = await seedFixture();
      const source = new FakeBackend();
      for (const k of keys) source.set(k, Buffer.from(`good-${k}`));
      const target = freshTarget();
      // Simulate a prior interrupted copy: write ONE key with wrong (same-length-ish) bytes.
      await target.putBytes(keys[0], Buffer.from('CORRUPTED-DIFFERENT'));
      const report = await migration.copy({ pgClient: getDb(), source, target, runId: 'run-resume' });
      expect(report.ok).toBe(true);
      const got = await target.getBytes(keys[0]);
      expect(got.toString()).toBe(`good-${keys[0]}`);
    });

    test('retries a transient source error and still completes', async () => {
      const { keys } = await seedFixture({ withDraft: false, withScreenshot: false });
      const source = new FakeBackend();
      for (const k of keys) source.set(k, Buffer.from(`v-${k}`));
      source.failOnce(keys[0]); // first hashSource read throws ECONNRESET, retried
      const target = freshTarget();
      const report = await migration.copy({ pgClient: getDb(), source, target, runId: 'run-retry' });
      expect(report.ok).toBe(true);
    });

    test('verify detects a corrupted destination without mutating it', async () => {
      const { keys } = await seedFixture({ withDraft: false, withScreenshot: false });
      const source = new FakeBackend();
      for (const k of keys) source.set(k, Buffer.from(`orig-${k}`));
      const target = freshTarget();
      await migration.copy({ pgClient: getDb(), source, target, runId: 'run-v' });
      // Corrupt the destination out-of-band.
      await target.putBytes(keys[0], Buffer.from('tampered-bytes'));
      const report = await migration.verify({ pgClient: getDb(), source, target, runId: 'run-v' });
      expect(report.ok).toBe(false);
      expect(report.mismatches).toContain(keys[0]);
      // verify did not repair
      const got = await target.getBytes(keys[0]);
      expect(got.toString()).toBe('tampered-bytes');
    });
  });

  describe('advisory lock (concurrency)', () => {
    test('a second mutation-capable run cannot acquire the lock', async () => {
      const lock1 = await migration.acquireLock();
      try {
        await expect(migration.acquireLock()).rejects.toThrow(/concurrently|advisory lock/i);
      } finally {
        await lock1.release();
      }
      // after release, a new lock succeeds
      const lock2 = await migration.acquireLock();
      await lock2.release();
    });
  });

  describe('reconcile-cleanup', () => {
    test('deletes queued (non-live) objects via the named backend and marks them done', async () => {
      const now = new Date().toISOString();
      const backend = new FakeBackend();
      const deadKey = `${nanoid(12)}.html`;
      backend.set(deadKey, Buffer.from('dead'));
      await getDb().query(
        "INSERT INTO storage_cleanup_queue (id,kind,object_key,status,attempts,next_attempt_at,created_at) VALUES ($1,'prototype',$2,'pending',0,$3,$3)",
        [nanoid(12), deadKey, now]);
      const report = await migration.reconcileCleanup({ pgClient: getDb(), backend });
      expect(report.processed).toContain(deadKey);
      expect(backend.map.has(deadKey)).toBe(false);
      const { rows } = await getDb().query('SELECT status FROM storage_cleanup_queue');
      expect(rows[0].status).toBe('done');
    });

    test('ABORTS rather than delete a queued key that intersects a LIVE DB reference', async () => {
      const now = new Date().toISOString();
      const { keys } = await seedFixture({ withDraft: false, withScreenshot: false });
      const liveKey = keys[0]; // the prototype's live file
      const backend = new FakeBackend();
      backend.set(liveKey, Buffer.from('still-live'));
      await getDb().query(
        "INSERT INTO storage_cleanup_queue (id,kind,object_key,status,attempts,next_attempt_at,created_at) VALUES ($1,'prototype',$2,'pending',0,$3,$3)",
        [nanoid(12), liveKey, now]);
      await expect(migration.reconcileCleanup({ pgClient: getDb(), backend }))
        .rejects.toThrow(/live/i);
      // the live object was NOT deleted
      expect(backend.map.has(liveKey)).toBe(true);
    });

    test('a missing source object counts as a successful delete', async () => {
      const now = new Date().toISOString();
      const backend = new FakeBackend(); // empty — object already gone
      const goneKey = `${nanoid(12)}.html`;
      await getDb().query(
        "INSERT INTO storage_cleanup_queue (id,kind,object_key,status,attempts,next_attempt_at,created_at) VALUES ($1,'prototype',$2,'failed',2,$3,$3)",
        [nanoid(12), goneKey, now]);
      const report = await migration.reconcileCleanup({ pgClient: getDb(), backend });
      expect(report.processed).toContain(goneKey);
      const { rows } = await getDb().query('SELECT status FROM storage_cleanup_queue');
      expect(rows[0].status).toBe('done');
    });
  });

  describe('sync-back (reverse copy)', () => {
    test('copies the CURRENT inventory volume->supabase incl. a new markdown file and screenshot, with byte verification', async () => {
      const { keys } = await seedFixture({ withDraft: true, withScreenshot: true });
      // The volume (source) holds the current bytes; supabase (target) is empty.
      const volume = freshTarget();
      for (const k of keys) await volume.putBytes(k, Buffer.from(`vol-${k}`));
      const supabase = new FakeBackend();
      const report = await migration.syncBack({ pgClient: getDb(), source: volume, target: supabase, runId: 'run-sb' });
      expect(report.ok).toBe(true);
      expect(report.copied).toBe(keys.length);
      // the markdown draft + screenshot reached supabase with identical bytes
      const mdKey = keys.find((k) => k.endsWith('.md'));
      const shotKey = keys.find((k) => k.startsWith('screenshots/'));
      expect(mdKey && supabase.map.get(mdKey).toString()).toBe(`vol-${mdKey}`);
      expect(shotKey && supabase.map.get(shotKey).toString()).toBe(`vol-${shotKey}`);
    });
  });

  describe('probe', () => {
    test('create records keys then writes them; verify matches; remove deletes exactly those keys', async () => {
      const backend = new FakeBackend();
      const target = freshTarget();
      const runId = 'run-probe';
      const created = await migration.probe({ pgClient: getDb(), backend, target, action: 'create', runId });
      expect(created.ok).toBe(true);
      for (const k of created.keys) expect(backend.map.has(k)).toBe(true);
      const ver = await migration.probe({ pgClient: getDb(), backend, target, action: 'verify', runId });
      expect(ver.ok).toBe(true);
      const rem = await migration.probe({ pgClient: getDb(), backend, target, action: 'remove', runId });
      expect(rem.ok).toBe(true);
      for (const k of created.keys) expect(backend.map.has(k)).toBe(false);
    });
  });
});
