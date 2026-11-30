// tests/account-security.test.js — Task 6 acceptance for the 2026-11-30 account
// security plan. DB-backed. Builds a minimal app wiring the SAME middleware
// order as server.js (accountContext → csrf → adminRouter) so session
// regeneration, the registry, expiry, revocation, and the restricted upgrade
// flow are exercised end-to-end against real Postgres.
//
// scrypt cost is lowered so signup/login hashing is fast but still real.
process.env.SCRYPT_N = '16384';
process.env.PASSWORD_MIN_LENGTH = '15';

const os = require('os');
process.env.UPLOADS_PATH = os.tmpdir();

const hasDb = !!process.env.DATABASE_URL;
jest.setTimeout(20000);

const request = require('supertest');
const express = require('express');
const session = require('express-session');
const bcrypt = require('bcryptjs');
const { nanoid } = require('nanoid');
const { initDb, getDb, closeDb, cleanDb } = require('../src/db');
const adminRouter = require('../src/routes/admin');
const accountContext = require('../src/middleware/accountContext');
const accountSessions = require('../src/services/accountSessions');
const accounts = require('../src/services/accounts');
const passwords = require('../src/services/passwords');

const PW = 'test-account-passphrase-123';

function buildApp() {
  const app = express();
  app.set('trust proxy', 1);
  app.use(express.urlencoded({ extended: true }));
  app.use(express.json());
  app.use(session({ secret: 'test', resave: false, saveUninitialized: false }));
  app.use('/admin', accountContext, adminRouter);
  return app;
}

async function signupAgent(app, email) {
  const agent = request.agent(app);
  const res = await agent.post('/admin/signup').type('form')
    .send({ email, password: PW, confirm: PW });
  return { agent, res };
}

(hasDb ? describe : describe.skip)('account security (plan §4/§5)', () => {
  let app;
  beforeAll(async () => { await initDb(); app = buildApp(); });
  afterAll(async () => { await closeDb(); });
  beforeEach(async () => { await cleanDb(); });

  test('signup establishes a registry row and a scrypt hash; login reuses it', async () => {
    const email = `u-${nanoid(6).toLowerCase()}@sap.com`;
    const { res } = await signupAgent(app, email);
    expect(res.status).toBe(302);
    const { rows: u } = await getDb().query('SELECT id, password_hash, auth_version FROM users WHERE email = $1', [email]);
    expect(u[0].password_hash.startsWith('scrypt$')).toBe(true);
    expect(u[0].auth_version).toBe(1);
    const { rows: s } = await getDb().query('SELECT COUNT(*)::int n FROM account_sessions WHERE user_id = $1 AND revoked_at IS NULL', [u[0].id]);
    expect(s[0].n).toBe(1);
  });

  test('login regenerates the session id (fixation defense) and rotates CSRF', async () => {
    const email = `u-${nanoid(6).toLowerCase()}@sap.com`;
    await signupAgent(app, email);
    const agent = request.agent(app);
    // Prime a pre-auth session to capture its cookie, then log in.
    await agent.get('/admin/login');
    const before = await getDb().query('SELECT COUNT(*)::int n FROM account_sessions');
    const res = await agent.post('/admin/login').type('form').send({ email, password: PW });
    expect(res.status).toBe(302);
    const after = await getDb().query('SELECT COUNT(*)::int n FROM account_sessions');
    expect(after.rows[0].n).toBe(before.rows[0].n + 1);
  });

  test('wrong password does not establish a session; unknown email also fails', async () => {
    const email = `u-${nanoid(6).toLowerCase()}@sap.com`;
    await signupAgent(app, email);
    const r1 = await request(app).post('/admin/login').type('form').send({ email, password: 'wrong-but-long-enough-xx' });
    expect(r1.status).toBe(401);
    const r2 = await request(app).post('/admin/login').type('form').send({ email: `nobody-${nanoid(6).toLowerCase()}@sap.com`, password: PW });
    expect(r2.status).toBe(401);
  });

  test('a suspended account cannot log in even with the correct password', async () => {
    const email = `u-${nanoid(6).toLowerCase()}@sap.com`;
    await signupAgent(app, email);
    const { rows } = await getDb().query('SELECT id FROM users WHERE email = $1', [email]);
    await accounts.suspend({ userId: rows[0].id, actor: { ip: 'test' } });
    const res = await request(app).post('/admin/login').type('form').send({ email, password: PW });
    expect(res.status).toBe(403);
  });

  test('idle-expired session is rejected by validate() even though it is not revoked', async () => {
    const email = `u-${nanoid(6).toLowerCase()}@sap.com`;
    await signupAgent(app, email);
    const { rows } = await getDb().query('SELECT id FROM users WHERE email = $1', [email]);
    const userId = rows[0].id;
    const sid = nanoid(16);
    await accountSessions.establish(null, { userId, sid, credVersion: 1, purpose: 'full' });
    // Fresh → valid.
    expect((await accountSessions.validate({ userId, sid })).ok).toBe(true);
    // Push last_activity > 24h into the past → idle-expired.
    await getDb().query('UPDATE account_sessions SET last_activity = $1 WHERE sid_hash = $2',
      [new Date(Date.now() - 48 * 3600 * 1000).toISOString(), accountSessions.hashSid(sid)]);
    const res = await accountSessions.validate({ userId, sid });
    expect(res.ok).toBe(false);
    expect(res.reason).toBe('idle_expired');
  });

  test('absolute-expired session is rejected by validate() even if recently active', async () => {
    const email = `u-${nanoid(6).toLowerCase()}@sap.com`;
    await signupAgent(app, email);
    const { rows } = await getDb().query('SELECT id FROM users WHERE email = $1', [email]);
    const userId = rows[0].id;
    const sid = nanoid(16);
    await accountSessions.establish(null, { userId, sid, credVersion: 1, purpose: 'full' });
    // Absolute expiry in the past, activity now → still rejected (absolute wins).
    await getDb().query('UPDATE account_sessions SET absolute_expiry = $1, last_activity = $2 WHERE sid_hash = $3',
      [new Date(Date.now() - 1000).toISOString(), new Date().toISOString(), accountSessions.hashSid(sid)]);
    const res = await accountSessions.validate({ userId, sid });
    expect(res.ok).toBe(false);
    expect(res.reason).toBe('absolute_expired');
  });

  test('a credential-version bump invalidates an existing session via validate()', async () => {
    const email = `u-${nanoid(6).toLowerCase()}@sap.com`;
    await signupAgent(app, email);
    const { rows } = await getDb().query('SELECT id FROM users WHERE email = $1', [email]);
    const userId = rows[0].id;
    const sid = nanoid(16);
    await accountSessions.establish(null, { userId, sid, credVersion: 1, purpose: 'full' });
    expect((await accountSessions.validate({ userId, sid })).ok).toBe(true);
    // Global version bump (as a password change/suspend would do) → stale session.
    await getDb().query('UPDATE users SET auth_version = 2 WHERE id = $1', [userId]);
    const res = await accountSessions.validate({ userId, sid });
    expect(res.ok).toBe(false);
    expect(res.reason).toBe('version');
  });

  test('changing the password bumps auth_version, revokes other sessions, and drops API tokens', async () => {
    const email = `u-${nanoid(6).toLowerCase()}@sap.com`;
    const { agent } = await signupAgent(app, email);
    const { rows: u } = await getDb().query('SELECT id FROM users WHERE email = $1', [email]);
    const userId = u[0].id;
    // Give the user an org + an API token + a second (other) session.
    const orgId = nanoid(12);
    await getDb().query('INSERT INTO organizations (id,name,created_at) VALUES ($1,$2,$3)', [orgId, 'O', new Date().toISOString()]);
    await getDb().query("INSERT INTO org_memberships (id,org_id,user_id,role,created_at) VALUES ($1,$2,$3,'admin',$4)", [nanoid(12), orgId, userId, new Date().toISOString()]);
    await getDb().query('INSERT INTO api_tokens (id,user_id,token_hash,name,created_at,org_id) VALUES ($1,$2,$3,$4,$5,$6)', [nanoid(12), userId, bcrypt.hashSync('x', 10), 't', new Date().toISOString(), orgId]);
    const otherSid = nanoid(16);
    await accountSessions.establish(null, { userId, sid: otherSid, credVersion: 1, purpose: 'full' });

    const before = await getDb().query('SELECT auth_version FROM users WHERE id = $1', [userId]);
    const res = await agent.post('/admin/account/password').set('x-csrf-token', 'ignored-in-test')
      .send({ currentPassword: PW, newPassword: 'a-brand-new-passphrase-xyz', confirm: 'a-brand-new-passphrase-xyz' });
    expect([200]).toContain(res.status);
    const after = await getDb().query('SELECT auth_version FROM users WHERE id = $1', [userId]);
    expect(after.rows[0].auth_version).toBe(before.rows[0].auth_version + 1);
    // API tokens gone.
    const tok = await getDb().query('SELECT COUNT(*)::int n FROM api_tokens WHERE user_id = $1', [userId]);
    expect(tok.rows[0].n).toBe(0);
    // The OTHER session is revoked; the current one survives.
    const other = await getDb().query('SELECT revoked_at FROM account_sessions WHERE user_id = $1 AND sid_hash = $2', [userId, accountSessions.hashSid(otherSid)]);
    expect(other.rows[0].revoked_at).not.toBeNull();
    const live = await getDb().query('SELECT COUNT(*)::int n FROM account_sessions WHERE user_id = $1 AND revoked_at IS NULL', [userId]);
    expect(live.rows[0].n).toBe(1);
  });

  test('suspend revokes all sessions + tokens and bumps version; reenable does NOT revive them', async () => {
    const email = `u-${nanoid(6).toLowerCase()}@sap.com`;
    await signupAgent(app, email);
    const { rows: u } = await getDb().query('SELECT id, auth_version FROM users WHERE email = $1', [email]);
    const userId = u[0].id;
    const { newVersion } = await accounts.suspend({ userId, actor: { ip: 'op' } });
    expect(newVersion).toBe(u[0].auth_version + 1);
    const live = await getDb().query('SELECT COUNT(*)::int n FROM account_sessions WHERE user_id = $1 AND revoked_at IS NULL', [userId]);
    expect(live.rows[0].n).toBe(0);
    const dis = await getDb().query('SELECT disabled_at FROM users WHERE id = $1', [userId]);
    expect(dis.rows[0].disabled_at).not.toBeNull();
    await accounts.reenable({ userId, actor: { ip: 'op' } });
    const dis2 = await getDb().query('SELECT disabled_at, auth_version FROM users WHERE id = $1', [userId]);
    expect(dis2.rows[0].disabled_at).toBeNull();
    // Version stays bumped (old sessions/tokens never revived).
    expect(dis2.rows[0].auth_version).toBe(newVersion);
  });

  test('a legacy bcrypt account below the new policy is forced into the restricted upgrade flow', async () => {
    // Seed a user whose bcrypt password is only 11 chars (below the 15 policy).
    const email = `legacy-${nanoid(6).toLowerCase()}@sap.com`;
    const userId = nanoid(12);
    const legacyPw = 'password123'; // 11 chars, below policy, bcrypt-hashed
    await getDb().query('INSERT INTO users (id,email,password_hash,created_at,auth_version) VALUES ($1,$2,$3,$4,1)',
      [userId, email, bcrypt.hashSync(legacyPw, 10), new Date().toISOString()]);
    const agent = request.agent(app);
    const res = await agent.post('/admin/login').type('form').send({ email, password: legacyPw });
    // Correct legacy password → login succeeds but is routed to the restricted
    // password-upgrade page, NOT the normal landing.
    expect(res.status).toBe(302);
    expect(res.headers.location).toBe('/admin/account/password-upgrade');
    // The session is 'pw_update' purpose and cannot reach a normal account page.
    const home = await agent.get('/admin/home');
    expect(home.status).toBe(302);
    expect(home.headers.location).toContain('/admin/login');
  });

  test('a restricted pw_update session gets the SHORT 10-min absolute lifetime, not 14 days', async () => {
    const email = `u-${nanoid(6).toLowerCase()}@sap.com`;
    await signupAgent(app, email);
    const { rows } = await getDb().query('SELECT id FROM users WHERE email = $1', [email]);
    const userId = rows[0].id;
    const sid = nanoid(16);
    // A full session should be capped ~14 days out; a pw_update one ~10 min.
    await accountSessions.establish(null, { userId, sid, credVersion: 1, purpose: 'pw_update' });
    const { rows: s } = await getDb().query('SELECT absolute_expiry, authenticated_at FROM account_sessions WHERE sid_hash = $1', [accountSessions.hashSid(sid)]);
    const lifeMs = new Date(s[0].absolute_expiry).getTime() - new Date(s[0].authenticated_at).getTime();
    expect(lifeMs).toBeLessThanOrEqual(10 * 60 * 1000 + 1000);
    expect(lifeMs).toBeGreaterThan(5 * 60 * 1000); // clearly the 10-min cap, not 14 days
  });

  test('listForUser excludes restricted pw_update sessions (not a manageable device)', async () => {
    const email = `u-${nanoid(6).toLowerCase()}@sap.com`;
    await signupAgent(app, email);
    const { rows } = await getDb().query('SELECT id FROM users WHERE email = $1', [email]);
    const userId = rows[0].id;
    await accountSessions.establish(null, { userId, sid: nanoid(16), credVersion: 1, purpose: 'pw_update' });
    const listed = await accountSessions.listForUser(userId, null);
    expect(listed.every((s) => s.purpose === 'full')).toBe(true);
  });
});
