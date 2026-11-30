// tests/scaling.test.js — P2 multi-instance readiness: /health, storage backend
// selection contract, and store-gating logic. These are unit-level (no DB
// required for most) so they run in the DB-free lane too.

describe('storage backend selection contract', () => {
  const ORIG = { ...process.env };
  afterEach(() => {
    process.env = { ...ORIG };
    jest.resetModules();
  });

  // Production now requires an EXPLICIT STORAGE_BACKEND (2026-11-27 volume
  // migration §3) — it is no longer inferred from Supabase creds. Config throws
  // at load when the contract is violated.
  test('throws in production when STORAGE_BACKEND is unset', () => {
    jest.resetModules();
    process.env.NODE_ENV = 'production';
    process.env.SESSION_SECRET = 'x';
    delete process.env.STORAGE_BACKEND;
    expect(() => require('../src/config')).toThrow(/STORAGE_BACKEND must be set in production/);
  });

  test("throws in production when STORAGE_BACKEND='local' (ephemeral disk forbidden)", () => {
    jest.resetModules();
    process.env.NODE_ENV = 'production';
    process.env.SESSION_SECRET = 'x';
    process.env.STORAGE_BACKEND = 'local';
    expect(() => require('../src/config')).toThrow(/forbidden in production/);
  });

  test('throws on an unknown STORAGE_BACKEND value in any environment', () => {
    jest.resetModules();
    process.env.NODE_ENV = 'test';
    process.env.STORAGE_BACKEND = 'bogus';
    expect(() => require('../src/config')).toThrow(/STORAGE_BACKEND must be one of/);
  });

  test('does NOT throw in production with STORAGE_BACKEND=volume (even with Supabase creds present)', () => {
    jest.resetModules();
    process.env.NODE_ENV = 'production';
    process.env.SESSION_SECRET = 'x';
    process.env.STORAGE_BACKEND = 'volume';
    process.env.SUPABASE_URL = 'https://example.supabase.co';
    process.env.SUPABASE_SERVICE_ROLE_KEY = 'service-key';
    expect(() => require('../src/config')).not.toThrow();
    expect(require('../src/config').storageBackend).toBe('volume');
  });

  test('does NOT throw in production with STORAGE_BACKEND=supabase', () => {
    jest.resetModules();
    process.env.NODE_ENV = 'production';
    process.env.SESSION_SECRET = 'x';
    process.env.STORAGE_BACKEND = 'supabase';
    expect(() => require('../src/config')).not.toThrow();
  });

  test("defaults to 'local' outside production when STORAGE_BACKEND is unset", () => {
    jest.resetModules();
    process.env.NODE_ENV = 'test';
    delete process.env.STORAGE_BACKEND;
    expect(() => require('../src/config')).not.toThrow();
    expect(require('../src/config').storageBackend).toBe('local');
  });
});

describe('config.pgConnectionConfig', () => {
  const ORIG = { ...process.env };
  afterEach(() => { process.env = { ...ORIG }; jest.resetModules(); });

  test('disables SSL for localhost', () => {
    jest.resetModules();
    process.env.DATABASE_URL = 'postgresql://u:p@localhost:5432/db';
    delete process.env.PGSSLMODE;
    const config = require('../src/config');
    expect(config.pgConnectionConfig().ssl).toBe(false);
  });

  test('enables relaxed SSL for a managed host', () => {
    jest.resetModules();
    process.env.DATABASE_URL = 'postgresql://u:p@db.example.com:5432/db';
    delete process.env.PGSSLMODE;
    const config = require('../src/config');
    expect(config.pgConnectionConfig().ssl).toEqual({ rejectUnauthorized: false });
  });

  test('PGSSLMODE=disable forces SSL off even for a remote host', () => {
    jest.resetModules();
    process.env.DATABASE_URL = 'postgresql://u:p@db.example.com:5432/db';
    process.env.PGSSLMODE = 'disable';
    const config = require('../src/config');
    expect(config.pgConnectionConfig().ssl).toBe(false);
  });
});

const hasDb = !!process.env.DATABASE_URL;

(hasDb ? describe : describe.skip)('GET /health', () => {
  let app, closeDb;
  beforeAll(async () => {
    const db = require('../src/db');
    closeDb = db.closeDb;
    await db.initDb();
    app = require('../src/server'); // exports the express app
  });
  afterAll(async () => { if (closeDb) await closeDb(); });

  test('returns 200 { status: ok } when the DB is reachable', async () => {
    const request = require('supertest');
    const res = await request(app).get('/health');
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ status: 'ok' });
  });
});
