// tests/admin-comment-workflow.test.js
// Dashboard comment workflow: status filter, resolve/reopen (admin-only),
// reply as the signed-in member, and bounded paging.
const os = require('os');
process.env.UPLOADS_PATH = os.tmpdir();

const hasDb = !!process.env.DATABASE_URL;
jest.setTimeout(20000);

jest.mock('../src/services/storage', () => {
  const files = new Map();
  return {
    putPrototype: jest.fn(async (f, b) => { files.set(f, Buffer.isBuffer(b) ? b.toString('utf8') : String(b)); }),
    getPrototype: jest.fn(async (f) => (files.has(f) ? files.get(f) : null)),
    deletePrototype: jest.fn(async (f) => { files.delete(f); }),
    deleteImage: jest.fn(async () => {}),
  };
});

const { initDb, getDb, closeDb } = require('../src/db');
const { nanoid } = require('nanoid');
const request = require('supertest');
const express = require('express');
const session = require('express-session');
const adminRouter = require('../src/routes/admin');
const annotations = require('../src/services/annotations');

const password = 'test-account-passphrase-123';
let app, orgId, protoId, adminAgent, viewerAgent, adminEmail;

async function signUp(email) {
  await request(app).post('/admin/signup').send(`email=${email}&password=${password}&confirm=${password}`);
  const { rows } = await getDb().query('SELECT id FROM users WHERE email = $1', [email]);
  return rows[0].id;
}
async function member(userId, role) {
  await getDb().query(
    'INSERT INTO org_memberships (id, org_id, user_id, role, created_at) VALUES ($1,$2,$3,$4,$5)',
    [nanoid(12), orgId, userId, role, new Date().toISOString()]);
}
async function login(email) {
  const agent = request.agent(app);
  await agent.post('/admin/login').send(`email=${email}&password=${password}`);
  return agent;
}

(hasDb ? describe : describe.skip)('admin comment workflow', () => {
  let base, rootId, versionId;

  beforeAll(async () => {
    await initDb();
    app = express();
    app.use(express.urlencoded({ extended: true }));
    app.use(express.json());
    app.use(session({ secret: 'test', resave: false, saveUninitialized: false }));
    app.use('/admin', adminRouter);

    orgId = nanoid(12);
    await getDb().query('INSERT INTO organizations (id, name, created_at) VALUES ($1,$2,$3)',
      [orgId, 'Workflow Org', new Date().toISOString()]);
    adminEmail = `wf-admin-${nanoid(6)}@sap.com`.toLowerCase();
    const viewerEmail = `wf-viewer-${nanoid(6)}@sap.com`.toLowerCase();
    await member(await signUp(adminEmail), 'admin');
    await member(await signUp(viewerEmail), 'viewer');
    adminAgent = await login(adminEmail);
    viewerAgent = await login(viewerEmail);

    const up = await adminAgent.post(`/admin/orgs/${orgId}/prototypes`).set('Accept', 'application/json')
      .field('name', 'WF').attach('file', Buffer.from('<html>v1</html>'), 'p.html');
    protoId = up.body.id;
    base = `/admin/orgs/${orgId}/prototypes/${protoId}`;
    ({ rows: [{ id: versionId }] } = await getDb().query(
      'SELECT published_version_id AS id FROM prototypes WHERE id = $1', [protoId]));
    ({ id: rootId } = await annotations.createComment(protoId, versionId, {
      type: 'general', comment: 'please fix', email: 'rev@x.com', authorKind: 'reviewer' }));
  });
  afterAll(async () => { await closeDb(); });

  const list = (agent, filterValues, extra = {}) =>
    agent.post(`${base}/comments`).send({ pageSize: 25, offset: 0, filterValues, ...extra });

  test('admin resolves a thread; it leaves Open and appears in Resolved with the live version', async () => {
    const r = await adminAgent.put(`${base}/comments/${rootId}/resolution`).send({ action: 'resolve' });
    expect(r.status).toBe(200);
    expect(r.body.resolvedInVersion).toBe(1);

    expect((await list(adminAgent, { state: 'open' })).body.data.map(c => c.id)).not.toContain(rootId);
    const resolved = (await list(adminAgent, { state: 'resolved' })).body.data;
    expect(resolved.find(c => c.id === rootId).resolved_in_version).toBe(1);
  });

  test('admin reopens it', async () => {
    const r = await adminAgent.put(`${base}/comments/${rootId}/resolution`).send({ action: 'reopen' });
    expect(r.status).toBe(200);
    expect((await list(adminAgent, { state: 'open' })).body.data.map(c => c.id)).toContain(rootId);
  });

  test('a viewer cannot resolve; bad action is 400; unknown thread is 404', async () => {
    expect((await viewerAgent.put(`${base}/comments/${rootId}/resolution`).send({ action: 'resolve' })).status).toBe(403);
    expect((await adminAgent.put(`${base}/comments/${rootId}/resolution`).send({ action: 'nope' })).status).toBe(400);
    expect((await adminAgent.put(`${base}/comments/missing/resolution`).send({ action: 'resolve' })).status).toBe(404);
  });

  test('a member replies from the dashboard, attributed to their account (not the body)', async () => {
    const r = await viewerAgent.post(`${base}/comments/${rootId}/replies`).send({ text: 'agreed', email: 'spoof@evil.com' });
    expect(r.status).toBe(201);
    const { rows } = await getDb().query('SELECT parent_id, author_kind, email FROM comments WHERE id = $1', [r.body.id]);
    expect(rows[0].parent_id).toBe(rootId);
    expect(rows[0].author_kind).toBe('account');
    expect(rows[0].email).not.toBe('spoof@evil.com');
  });

  test('reply validation: empty text 400, reply-to-reply 400', async () => {
    expect((await adminAgent.post(`${base}/comments/${rootId}/replies`).send({ text: '  ' })).status).toBe(400);
    const { rows } = await getDb().query('SELECT id FROM comments WHERE parent_id = $1 LIMIT 1', [rootId]);
    expect((await adminAgent.post(`${base}/comments/${rows[0].id}/replies`).send({ text: 'x' })).status).toBe(400);
  });

  test('paging is bounded: garbage → defaults, huge → capped (never a 500)', async () => {
    const bad = await list(adminAgent, {}, { pageSize: 'abc', offset: 'zz' });
    expect(bad.status).toBe(200);
    const huge = await list(adminAgent, {}, { pageSize: 100000 });
    expect(huge.status).toBe(200);
    const log = await adminAgent.post(`${base}/access-log`).send({ pageSize: 'NaN' });
    expect(log.status).toBe(200);
  });

  test('deleting a prototype removes its rows and queues its files for cleanup', async () => {
    const up = await adminAgent.post(`/admin/orgs/${orgId}/prototypes`).set('Accept', 'application/json')
      .field('name', 'Del').attach('file', Buffer.from('<html>d</html>'), 'd.html');
    const del = await adminAgent.delete(`/admin/orgs/${orgId}/prototypes/${up.body.id}`);
    expect(del.status).toBe(200);
    const { rows } = await getDb().query('SELECT 1 FROM prototypes WHERE id = $1', [up.body.id]);
    expect(rows).toHaveLength(0);
    const { rows: q } = await getDb().query(
      "SELECT status FROM storage_cleanup_queue WHERE object_key = $1", [`${up.body.id}.html`]);
    expect(q.length).toBeGreaterThan(0);
  });
});
