// tests/storage-maintenance.test.js
//
// Task 3 (2026-11-27 volume-migration plan §5): the STORAGE_MAINTENANCE write-
// freeze middleware + the bounded cleanup runner lifecycle.
//
// Isolation: storage is forced to the local backend in a temp dir, and DB rows
// use unique nanoid ids deleted precisely in afterAll (never TRUNCATE — the test
// DB is shared across suites).
const os = require('os');
const path = require('path');
const fs = require('fs');

process.env.STORAGE_BACKEND = 'local';
process.env.UPLOADS_PATH = fs.mkdtempSync(path.join(os.tmpdir(), 'dk-maint-'));

const request = require('supertest');
const { nanoid } = require('nanoid');

// --- Maintenance middleware (no DB needed) -----------------------------------
// The middleware reads process.env.STORAGE_MAINTENANCE live per request, so we
// can flip it around each assertion against the one imported app.
describe('storageMaintenance middleware', () => {
  const app = require('../src/server');
  const ORIG = process.env.STORAGE_MAINTENANCE;
  afterEach(() => {
    if (ORIG === undefined) delete process.env.STORAGE_MAINTENANCE;
    else process.env.STORAGE_MAINTENANCE = ORIG;
  });

  const frozen = ['/admin/orgs/x/prototypes', '/api/comments', '/api/v1/anything', '/p/sometoken/enter', '/review/abc/link/xyz/enter'];

  test('with maintenance ON, mutating requests under frozen prefixes get 503 + Retry-After + no-store', async () => {
    process.env.STORAGE_MAINTENANCE = '1';
    for (const p of frozen) {
      const res = await request(app).post(p).send({});
      expect(res.status).toBe(503);
      expect(res.headers['retry-after']).toBeDefined();
      expect(res.headers['cache-control']).toBe('no-store');
    }
  });

  test('with maintenance ON, PATCH and DELETE are also frozen', async () => {
    process.env.STORAGE_MAINTENANCE = '1';
    const patch = await request(app).patch('/api/comments/abc').send({ comment: 'x' });
    expect(patch.status).toBe(503);
    const del = await request(app).delete('/api/comments/abc');
    expect(del.status).toBe(503);
  });

  test('with maintenance ON, JSON vs form callers get the right shape', async () => {
    process.env.STORAGE_MAINTENANCE = '1';
    const jsonRes = await request(app).post('/api/comments').set('Accept', 'application/json').send({});
    expect(jsonRes.body.code).toBe('STORAGE_MAINTENANCE');
    const formRes = await request(app).post('/admin/orgs/x/prototypes').set('Accept', 'text/html').send({});
    expect(formRes.status).toBe(503);
    expect(typeof formRes.text).toBe('string');
    expect(formRes.text).toMatch(/maintenance/i);
  });

  test('with maintenance ON, safe methods (GET/HEAD) under frozen prefixes pass through the freeze', async () => {
    process.env.STORAGE_MAINTENANCE = '1';
    // GET /p/:token resolves in the delivery router (404/200), NOT a 503 — the
    // freeze only blocks mutations. We assert it is not the maintenance 503.
    const res = await request(app).get('/p/some-nonexistent-token');
    expect(res.status).not.toBe(503);
  });

  test('with maintenance ON, /health and /sdk are never frozen', async () => {
    process.env.STORAGE_MAINTENANCE = '1';
    // /health does a DB probe; it returns 200 or 503-unhealthy, but NEVER the
    // maintenance body. Assert it is not the maintenance response.
    const health = await request(app).get('/health');
    expect(health.headers['retry-after']).toBeUndefined();
    // A POST to /health is not a frozen prefix either (method aside, path is out).
    const sdk = await request(app).get('/sdk/feedback.js');
    expect([200, 304, 404]).toContain(sdk.status); // served (or absent in test), never 503-maint
    expect(sdk.headers['retry-after']).toBeUndefined();
  });

  test('with maintenance OFF, mutating requests are NOT blocked by the freeze', async () => {
    process.env.STORAGE_MAINTENANCE = '0';
    // Reaches the real router → some non-503-maintenance status (e.g. 401/403/404
    // /400). The point: not the maintenance 503 with Retry-After.
    const res = await request(app).post('/api/comments').send({});
    expect(res.headers['retry-after']).toBeUndefined();
    expect(res.body.code).not.toBe('STORAGE_MAINTENANCE');
  });

  test('pathIsFrozen does exact-prefix matching (no sibling leak)', () => {
    const { pathIsFrozen } = require('../src/middleware/storageMaintenance');
    expect(pathIsFrozen('/api')).toBe(true);
    expect(pathIsFrozen('/api/v1/x')).toBe(true);
    expect(pathIsFrozen('/admin/foo')).toBe(true);
    expect(pathIsFrozen('/review/abc')).toBe(true);
    expect(pathIsFrozen('/p/tok')).toBe(true);
    // Siblings that merely start with the same letters must NOT match.
    expect(pathIsFrozen('/apikeys')).toBe(false);
    expect(pathIsFrozen('/administrator')).toBe(false);
    expect(pathIsFrozen('/health')).toBe(false);
    expect(pathIsFrozen('/sdk/x.js')).toBe(false);
    expect(pathIsFrozen('/docs/repo')).toBe(false);
  });
});

// --- Cleanup runner lifecycle (DB-backed) ------------------------------------
const hasDb = !!process.env.DATABASE_URL;
const { initDb, getDb, closeDb } = require('../src/db');
const storageCleanup = require('../src/services/storageCleanup');

(hasDb ? describe : describe.skip)('storageCleanup runner lifecycle', () => {
  const createdIds = [];
  beforeAll(async () => { await initDb(); });
  afterEach(async () => {
    process.env.STORAGE_MAINTENANCE = '0';
    await storageCleanup.stopCleanupRunner();
    if (createdIds.length) {
      await getDb().query('DELETE FROM storage_cleanup_queue WHERE id = ANY($1)', [createdIds]);
      createdIds.length = 0;
    }
  });
  afterAll(async () => { await closeDb(); });

  // Enqueue N pending jobs whose object_key is a screenshots/* key that does NOT
  // exist on disk — deleteObject treats a missing object as SUCCESS, so a drain
  // marks them done without any real storage.
  async function enqueue(n) {
    const ids = [];
    for (let i = 0; i < n; i++) {
      const id = nanoid(12);
      ids.push(id);
      createdIds.push(id);
      await getDb().query(
        `INSERT INTO storage_cleanup_queue (id, kind, object_key, status, attempts, next_attempt_at, created_at)
         VALUES ($1,'screenshot',$2,'pending',0,$3,$3)`,
        [id, `screenshots/${id}.png`, new Date().toISOString()]);
    }
    return ids;
  }
  async function statusOf(ids) {
    const { rows } = await getDb().query(
      'SELECT status FROM storage_cleanup_queue WHERE id = ANY($1)', [ids]);
    return rows.map((r) => r.status);
  }

  test('drainGuarded processes due pending jobs (missing object = done)', async () => {
    const ids = await enqueue(3);
    const res = await storageCleanup.drainGuarded();
    expect(res).not.toBeNull();
    expect(res.processed).toBe(3);
    expect(await statusOf(ids)).toEqual(['done', 'done', 'done']);
  });

  test('drainGuarded respects a batch limit', async () => {
    const ids = await enqueue(5);
    const res = await storageCleanup.drainGuarded(2);
    expect(res.processed).toBe(2);
    const statuses = await statusOf(ids);
    expect(statuses.filter((s) => s === 'done')).toHaveLength(2);
    expect(statuses.filter((s) => s === 'pending')).toHaveLength(3);
  });

  test('no-overlap guard: a second concurrent pass is skipped (returns null)', async () => {
    await enqueue(4);
    const [a, b] = await Promise.all([storageCleanup.drainGuarded(), storageCleanup.drainGuarded()]);
    // Exactly one pass runs; the other hits the in-flight latch and returns null.
    const results = [a, b];
    expect(results.filter((r) => r === null)).toHaveLength(1);
    expect(results.filter((r) => r !== null)).toHaveLength(1);
  });

  test('drains are SKIPPED while maintenance is active', async () => {
    const ids = await enqueue(2);
    process.env.STORAGE_MAINTENANCE = '1';
    const res = await storageCleanup.drainGuarded();
    expect(res).toBeNull();
    expect(await statusOf(ids)).toEqual(['pending', 'pending']); // untouched
    process.env.STORAGE_MAINTENANCE = '0';
  });

  test('jobs survive a "restart": a fresh runner drains what a stopped one left', async () => {
    const ids = await enqueue(3);
    // First runner stops before draining (simulate a shutdown with work pending).
    storageCleanup.startCleanupRunner({ intervalMs: 60000 });
    await storageCleanup.stopCleanupRunner();
    // The rows are still queued (durable) — a new runner's immediate pass drains.
    storageCleanup.startCleanupRunner({ intervalMs: 60000 });
    // Give the immediate guarded pass a moment to complete.
    for (let i = 0; i < 40; i++) {
      if ((await statusOf(ids)).every((s) => s === 'done')) break;
      await new Promise((r) => setTimeout(r, 25));
    }
    await storageCleanup.stopCleanupRunner();
    expect(await statusOf(ids)).toEqual(['done', 'done', 'done']);
  });
});
