// tests/admin-review-brief.test.js
// HTTP tests for the admin Review-brief editor routes (task B2). Cover viewer
// denial, draft save → publish → read, optimistic conflict, and version scope.
const os = require('os');
process.env.UPLOADS_PATH = os.tmpdir();

const hasDb = !!process.env.DATABASE_URL;
jest.setTimeout(15000);

const { initDb, getDb, closeDb } = require('../src/db');
const { nanoid } = require('nanoid');
const request = require('supertest');
const express = require('express');
const session = require('express-session');
const adminRouter = require('../src/routes/admin');

const password = 'test-account-passphrase-123';
let app;

async function signUpAdmin(email) {
  await request(app).post('/admin/signup').send(`email=${email}&password=${password}&confirm=${password}`);
  const { rows } = await getDb().query('SELECT id FROM users WHERE email = $1', [email]);
  const userId = rows[0].id;
  const orgId = nanoid(12);
  const now = new Date().toISOString();
  await getDb().query('INSERT INTO organizations (id,name,created_at) VALUES ($1,$2,$3)', [orgId, 'Org ' + email, now]);
  await getDb().query(`INSERT INTO org_memberships (id,org_id,user_id,role,created_at) VALUES ($1,$2,$3,'admin',$4)`,
    [nanoid(12), orgId, userId, now]);
  const agent = request.agent(app);
  await agent.post('/admin/login').send(`email=${email}&password=${password}`);
  return { agent, orgId, userId };
}

async function addViewer(email, orgId) {
  await request(app).post('/admin/signup').send(`email=${email}&password=${password}&confirm=${password}`);
  const { rows } = await getDb().query('SELECT id FROM users WHERE email = $1', [email]);
  await getDb().query(`INSERT INTO org_memberships (id,org_id,user_id,role,created_at) VALUES ($1,$2,$3,'viewer',$4)`,
    [nanoid(12), orgId, rows[0].id, new Date().toISOString()]);
  const agent = request.agent(app);
  await agent.post('/admin/login').send(`email=${email}&password=${password}`);
  return agent;
}

(hasDb ? describe : describe.skip)('admin review-brief editor', () => {
  let adminAgent, orgId, protoId, briefBase;

  beforeAll(async () => {
    await initDb();
    app = express();
    app.use(express.urlencoded({ extended: true }));
    app.use(express.json());
    app.use(session({ secret: 'test', resave: false, saveUninitialized: false }));
    app.use('/admin', adminRouter);

    const admin = await signUpAdmin(`brief-admin-${nanoid(6)}@sap.com`.toLowerCase());
    adminAgent = admin.agent; orgId = admin.orgId;
    const up = await adminAgent.post('/admin/prototypes').set('Accept', 'application/json')
      .field('name', 'Brief Proto').attach('file', Buffer.from('<html>v1</html>'), 'p.html');
    protoId = up.body.id;
    briefBase = `/admin/orgs/${orgId}/prototypes/${protoId}/versions/1/review-brief`;
  });
  afterAll(async () => { await closeDb(); });

  test('GET brief editor returns an empty draft initially', async () => {
    const res = await adminAgent.get(briefBase);
    expect(res.status).toBe(200);
    expect(res.body.version).toBe(1);
    expect(res.body.draft).toEqual({ heading: null, body: null });
    expect(res.body.draftRevision).toBe(0);
    expect(res.body.published).toBeNull();
  });

  test('save draft → publish → GET shows rendered published brief', async () => {
    const save = await adminAgent.put(`${briefBase}/draft`).send({ heading: 'Welcome', body: 'Review **this**.', expectedDraftRevision: 0 });
    expect(save.status).toBe(200);
    expect(save.body.draftRevision).toBe(1);

    const pub = await adminAgent.put(`${briefBase}/publication`).send({ expectedDraftRevision: 1, expectedBindingRevision: 0 });
    expect(pub.status).toBe(200);
    expect(pub.body.bindingChanged).toBe(true);
    expect(pub.body.prepared).toBe(false); // v1 is published

    const read = await adminAgent.get(briefBase);
    expect(read.body.published.bodyHtml).toContain('<strong>this</strong>');
    expect(read.body.draft.body).toBeNull(); // draft consumed by publish
  });

  test('preview renders without saving', async () => {
    const res = await adminAgent.post(`${briefBase}/preview`).send({ heading: 'H', body: '# Hi\n\n<script>x</script>' });
    expect(res.status).toBe(200);
    expect(res.body.bodyHtml).toContain('Hi');
    expect(res.body.bodyHtml).not.toContain('<script>'); // sanitized by the brief profile
  });

  test('stale draft revision on save → 409', async () => {
    const res = await adminAgent.put(`${briefBase}/draft`).send({ body: 'x', expectedDraftRevision: 0 });
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('STALE_ACTION');
  });

  test('publishing an empty body → 422', async () => {
    // Work on v1's sibling: save a title-only draft then publish.
    await adminAgent.put(`${briefBase}/draft`).send({ heading: 'Title only', body: '' });
    const res = await adminAgent.put(`${briefBase}/publication`).send({});
    expect(res.status).toBe(422);
    expect(res.body.code).toBe('INVALID_BRIEF');
  });

  test('a viewer cannot read or write the editor (403)', async () => {
    const viewer = await addViewer(`brief-viewer-${nanoid(6)}@sap.com`.toLowerCase(), orgId);
    expect((await viewer.get(briefBase)).status).toBe(403);
    expect((await viewer.put(`${briefBase}/draft`).send({ body: 'x' })).status).toBe(403);
    expect((await viewer.put(`${briefBase}/publication`).send({})).status).toBe(403);
  });

  test('unknown version → 404', async () => {
    const res = await adminAgent.get(`/admin/orgs/${orgId}/prototypes/${protoId}/versions/999/review-brief`);
    expect(res.status).toBe(404);
  });

  test('remove published brief (unpublish) clears it', async () => {
    // Re-publish something first.
    await adminAgent.put(`${briefBase}/draft`).send({ heading: 'X', body: 'to remove' });
    const g1 = await adminAgent.get(briefBase);
    await adminAgent.put(`${briefBase}/publication`).send({ expectedDraftRevision: g1.body.draftRevision, expectedBindingRevision: g1.body.bindingRevision });
    const g2 = await adminAgent.get(briefBase);
    expect(g2.body.published).not.toBeNull();
    const rm = await adminAgent.delete(`${briefBase}/publication`).send({ expectedBindingRevision: g2.body.bindingRevision });
    expect(rm.status).toBe(200);
    const g3 = await adminAgent.get(briefBase);
    expect(g3.body.published).toBeNull();
  });
});
