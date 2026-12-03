// tests/security.test.js
// DB-free security-hardening tests. These cover config secret handling, helmet
// headers, targeted rate limiting, and the custom CSRF middleware. Where a real
// app path would touch Postgres we build a tiny express app instead, so this
// suite is safe to run in isolation via `npx jest tests/security.test.js`.
const express = require('express');
const session = require('express-session');
const request = require('supertest');

describe('config session secret (task 1)', () => {
  const OLD_ENV = process.env;
  beforeEach(() => {
    jest.resetModules();
    // Neutralise dotenv so a local .env can't repopulate SESSION_SECRET and make
    // these assertions non-deterministic — we control env explicitly here.
    jest.doMock('dotenv', () => ({ config: () => ({ parsed: {} }) }));
    process.env = { ...OLD_ENV };
  });
  afterEach(() => { jest.dontMock('dotenv'); });
  afterAll(() => { process.env = OLD_ENV; });

  test('throws in production when SESSION_SECRET is missing', () => {
    process.env.NODE_ENV = 'production';
    delete process.env.SESSION_SECRET;
    expect(() => require('../src/config')).toThrow(/SESSION_SECRET/);
  });

  test('falls back to a dev-only secret outside production', () => {
    process.env.NODE_ENV = 'test';
    delete process.env.SESSION_SECRET;
    const config = require('../src/config');
    expect(config.sessionSecret).toBe('dev-only-insecure-secret');
  });

  test('uses the provided SESSION_SECRET when set', () => {
    process.env.NODE_ENV = 'production';
    process.env.SESSION_SECRET = 'super-secret-value';
    process.env.STORAGE_BACKEND = 'supabase'; // production now requires an explicit backend
    const config = require('../src/config');
    expect(config.sessionSecret).toBe('super-secret-value');
  });
});

describe('helmet security headers (task 3)', () => {
  const helmet = require('helmet');
  const app = express();
  app.use(helmet({ contentSecurityPolicy: false }));
  app.get('/', (_req, res) => res.send('ok'));

  test('sets standard helmet headers on GET /', async () => {
    const res = await request(app).get('/');
    expect(res.status).toBe(200);
    expect(res.headers['x-content-type-options']).toBe('nosniff');
    expect(res.headers).toHaveProperty('x-dns-prefetch-control');
  });

  test('does NOT set a content-security-policy header (CSP disabled)', async () => {
    const res = await request(app).get('/');
    expect(res.headers['content-security-policy']).toBeUndefined();
  });
});

describe('entry-art public assets — shared auth/invitation decoration', () => {
  // The /entry-art mount decorates the public login/invitation/review screens.
  // It must serve anonymously (no auth guard), with a bounded public cache and
  // Helmet's DEFAULT same-origin resource policy — NOT the /sdk cross-origin
  // override. Build the mount exactly as src/server.js does, DB-free.
  const helmet = require('helmet');
  const path = require('path');
  const buildApp = () => {
    const app = express();
    app.use(helmet({ contentSecurityPolicy: false }));
    app.use('/entry-art', express.static(path.join(__dirname, '../public/entry-art'), {
      index: false,
      dotfiles: 'deny',
      maxAge: '1h',
    }));
    return app;
  };

  test('serves the stylesheet with the bounded public cache header', async () => {
    const res = await request(buildApp()).get('/entry-art/entry-background.css');
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toMatch(/text\/css/);
    expect(res.headers['cache-control']).toMatch(/public/);
    expect(res.headers['cache-control']).toMatch(/max-age=3600/);
    // Unversioned filenames: must not be immutable.
    expect(res.headers['cache-control']).not.toMatch(/immutable/);
  });

  test.each([
    'entry-left.svg', 'entry-right.svg', 'entry-compact.svg', 'entry-meadow.svg',
  ])('serves %s as image/svg+xml', async (file) => {
    const res = await request(buildApp()).get(`/entry-art/assets/${file}`);
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toMatch(/image\/svg\+xml/);
  });

  test('keeps Helmet default same-origin CORP (not the /sdk cross-origin override)', async () => {
    const res = await request(buildApp()).get('/entry-art/assets/entry-right.svg');
    expect(res.headers['cross-origin-resource-policy']).toBe('same-origin');
  });

  test('does not expose a directory index', async () => {
    const res = await request(buildApp()).get('/entry-art/');
    expect(res.status).toBe(404);
  });
});

describe('rate limiting (task 4) — layered login throttles', () => {
  // The old single 5-per-IP bottleneck was REPLACED (2026-11-30 security plan §8)
  // with layered limiters: a broad IP ceiling (100/15min, all attempts) plus a
  // per-(IP,account) FAILURE counter (10/15min, cleared on success). We mount the
  // real layered set and prove the account-failure counter trips at the 11th
  // failed attempt, while GET is never throttled and many DISTINCT accounts on
  // one IP are not locked by a single account's failures.
  const { postOnly, loginLimiters } = require('../src/middleware/rateLimit');

  function buildApp() {
    const app = express();
    app.set('trust proxy', 1); // honor X-Forwarded-For so each test uses a distinct IP
    app.use(express.urlencoded({ extended: true }));
    app.use('/admin/login', loginLimiters.map(postOnly));
    app.post('/admin/login', (_req, res) => res.status(401).send('nope'));
    app.get('/admin/login', (_req, res) => res.send('form'));
    return app;
  }

  test('returns 429 after 10 failed attempts for the SAME account from one IP', async () => {
    const app = buildApp();
    let last;
    // 10 allowed failures, the 11th for the same (ip,email) is throttled. A unique
    // source IP isolates this test's counters from the others in the shared store.
    // Send form-encoded (as a browser login does) so req.body.email is parsed and
    // the per-account key is built correctly.
    for (let i = 0; i < 11; i += 1) {
      last = await request(app).post('/admin/login').type('form')
        .set('X-Forwarded-For', '203.0.113.10').send({ email: 'victim@sap.com', password: 'wrong' });
    }
    expect(last.status).toBe(429);
  });

  test('a DIFFERENT account from the same IP is not locked by another account\'s failures', async () => {
    const app = buildApp();
    // Exhaust account A's failure budget on a dedicated IP.
    for (let i = 0; i < 11; i += 1) {
      await request(app).post('/admin/login').type('form')
        .set('X-Forwarded-For', '203.0.113.20').send({ email: 'a-user@sap.com', password: 'wrong' });
    }
    // Account B (same IP) still reaches the handler (401), not 429 — the
    // per-account counter is keyed on (IP,email); the broad IP ceiling is 100.
    const resB = await request(app).post('/admin/login').type('form')
      .set('X-Forwarded-For', '203.0.113.20').send({ email: 'b-user@sap.com', password: 'wrong' });
    expect(resB.status).toBe(401);
  });

  test('does not throttle GET traffic (postOnly guard)', async () => {
    const app = buildApp();
    let last;
    for (let i = 0; i < 10; i += 1) {
      last = await request(app).get('/admin/login');
    }
    expect(last.status).toBe(200);
  });
});

describe('CSRF middleware (task 7)', () => {
  const csrf = require('../src/middleware/csrf');

  function buildApp() {
    const app = express();
    app.use(express.json());
    app.use(express.urlencoded({ extended: true }));
    app.use(session({ secret: 'test', resave: false, saveUninitialized: true }));
    app.use(csrf);
    app.get('/token', (_req, res) => res.json({ token: res.locals.csrfToken }));
    app.post('/thing', (_req, res) => res.json({ ok: true }));
    return app;
  }

  const OLD_ENV = process.env;
  afterEach(() => { process.env = { ...OLD_ENV }; });

  test('exposes a csrf token on safe (GET) requests', async () => {
    const app = buildApp();
    const res = await request(app).get('/token');
    expect(res.status).toBe(200);
    expect(typeof res.body.token).toBe('string');
    expect(res.body.token.length).toBeGreaterThan(0);
  });

  test('rejects unsafe POST without a token when enforcement is forced on', async () => {
    process.env.CSRF_ENABLED = '1';
    const app = buildApp();
    const agent = request.agent(app);
    // Prime the session so a token exists, then POST without echoing it.
    await agent.get('/token');
    const res = await agent.post('/thing').send({ any: 'data' });
    expect(res.status).toBe(403);
  });

  test('accepts unsafe POST with the matching token when enforcement is on', async () => {
    process.env.CSRF_ENABLED = '1';
    const app = buildApp();
    const agent = request.agent(app);
    const tokenRes = await agent.get('/token');
    const token = tokenRes.body.token;
    const res = await agent.post('/thing').set('x-csrf-token', token).send({});
    expect(res.status).toBe(200);
  });

  test('does not enforce when disabled (default off in test/dev)', async () => {
    delete process.env.CSRF_ENABLED;
    process.env.NODE_ENV = 'test';
    const app = buildApp();
    const res = await request(app).post('/thing').send({});
    expect(res.status).toBe(200);
  });
});

// Additional CSRF coverage flagged by review: the `_csrf` body-field acceptance
// path (both urlencoded and JSON bodies) was previously untested, and a
// wrong-but-same-length token must still be rejected by the constant-time
// compare. Enforcement is forced on for the whole block and restored after.
describe('CSRF middleware — body-field + mismatch (delivery fix)', () => {
  const csrf = require('../src/middleware/csrf');

  function buildApp() {
    const app = express();
    app.use(express.json());
    app.use(express.urlencoded({ extended: true }));
    app.use(session({ secret: 'test', resave: false, saveUninitialized: true }));
    app.use(csrf);
    app.get('/token', (_req, res) => res.json({ token: res.locals.csrfToken }));
    app.post('/thing', (_req, res) => res.json({ ok: true }));
    return app;
  }

  const OLD_ENV = process.env;
  beforeEach(() => { process.env.CSRF_ENABLED = '1'; });
  afterEach(() => { process.env = { ...OLD_ENV }; });

  test('accepts unsafe POST with the token in the _csrf urlencoded body field', async () => {
    const app = buildApp();
    const agent = request.agent(app);
    const token = (await agent.get('/token')).body.token;
    const res = await agent
      .post('/thing')
      .type('form')
      .send({ _csrf: token, other: 'data' });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ ok: true });
  });

  test('accepts unsafe POST with the token in the _csrf JSON body field', async () => {
    const app = buildApp();
    const agent = request.agent(app);
    const token = (await agent.get('/token')).body.token;
    const res = await agent
      .post('/thing')
      .send({ _csrf: token, other: 'data' });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ ok: true });
  });

  test('rejects a wrong-but-same-length token (constant-time mismatch)', async () => {
    const app = buildApp();
    const agent = request.agent(app);
    const token = (await agent.get('/token')).body.token;
    // Flip the first hex char to a different value; length is preserved so this
    // exercises the timingSafeEqual mismatch branch, not the length short-circuit.
    const wrong = (token[0] === '0' ? '1' : '0') + token.slice(1);
    expect(wrong).toHaveLength(token.length);
    const res = await agent.post('/thing').set('x-csrf-token', wrong).send({});
    expect(res.status).toBe(403);
    expect(res.body).toEqual({ error: 'Invalid or missing CSRF token.' });
  });
});
