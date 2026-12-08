// tests/apiv2.test.js
// HTTP-level tests for the read-only machine API. Mounts the real routes/apiV2
// router with a real bearer token against the dedicated test DB.
//
// Contract: an agent lists prototypes, fetches every comment thread (paged),
// thread detail/replies/context and screenshots. Nothing else is exposed —
// authoring, publishing, replies and reviewer management stay in the browser.
const os = require('os');
process.env.UPLOADS_PATH = os.tmpdir();
process.env.INVITATION_SECRET_KEY = require('crypto').randomBytes(32).toString('hex');

const hasDb = !!process.env.DATABASE_URL;
jest.setTimeout(20000);

const crypto = require('crypto');
const { initDb, getDb, closeDb } = require('../src/db');
const { nanoid } = require('nanoid');
const request = require('supertest');
const express = require('express');
const apiV2Router = require('../src/routes/apiV2');
const tokens = require('../src/services/tokens');
const annotations = require('../src/services/annotations');
const storage = require('../src/services/storage');

function sha256(s) { return crypto.createHash('sha256').update(s).digest('hex'); }

let app;

async function mkUser() {
  const id = nanoid(12);
  await getDb().query('INSERT INTO users (id,email,password_hash,created_at,auth_version) VALUES ($1,$2,$3,$4,1)',
    [id, `v2-${id}@sap.com`, 'x', new Date().toISOString()]);
  return id;
}
async function mkOrg() {
  const id = nanoid(12);
  await getDb().query('INSERT INTO organizations (id,name,created_at) VALUES ($1,$2,$3)',
    [id, 'V2 Org ' + id, new Date().toISOString()]);
  return id;
}
async function mkAdmin(orgId, userId) {
  await getDb().query("INSERT INTO org_memberships (id,org_id,user_id,role,created_at) VALUES ($1,$2,$3,'admin',$4)",
    [nanoid(12), orgId, userId, new Date().toISOString()]);
}
// Create an HTML prototype with a published v1 whose bytes are known, so source
// endpoints have a real hash. Returns { protoId, v1Id, v1Sha, filename }.
async function mkPublishedProto(orgId, userId, body = '<h1>v1</h1>') {
  const protoId = nanoid(12);
  const filename = `${protoId}.html`;
  await storage.putPrototype(filename, Buffer.from(body), 'text/html');
  await getDb().query(
    'INSERT INTO prototypes (id,name,filename,share_token,created_at,owner_id,org_id,content_type) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)',
    [protoId, 'Proto ' + protoId, filename, nanoid(12), new Date().toISOString(), userId, orgId, 'html']);
  const vId = nanoid(12);
  await getDb().query(
    "INSERT INTO prototype_versions (id,prototype_id,version,filename,status,created_at,content_type,source_sha256) VALUES ($1,$2,1,$3,'published',$4,'html',$5)",
    [vId, protoId, filename, new Date().toISOString(), sha256(body)]);
  await getDb().query('UPDATE prototypes SET published_version_id = $1 WHERE id = $2', [vId, protoId]);
  return { protoId, v1Id: vId, v1Sha: sha256(body), filename };
}

(hasDb ? describe : describe.skip)('api v2 (read-only)', () => {
  let orgId, userId, token;

  beforeAll(async () => {
    await initDb();
    userId = await mkUser();
    orgId = await mkOrg();
    await mkAdmin(orgId, userId);
    token = (await tokens.createToken(userId, 'agent', orgId)).raw;
    app = express();
    app.use(express.json());
    app.use('/api/v2', apiV2Router);
  });
  afterAll(async () => { await closeDb(); });

  const auth = (tok) => ({ Authorization: `Bearer ${tok}` });
  const PNG = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';

  test('no bearer token → 401 AUTH_REQUIRED', async () => {
    const res = await request(app).get('/api/v2/context');
    expect(res.status).toBe(401);
    expect(res.body.code).toBe('AUTH_REQUIRED');
  });

  test('invalid bearer token → 401 AUTH_INVALID', async () => {
    const res = await request(app).get('/api/v2/context').set(auth('bogus.token'));
    expect(res.status).toBe(401);
    expect(res.body.code).toBe('AUTH_INVALID');
  });

  test('context returns identity, org and the fixed read scopes, no secret', async () => {
    const res = await request(app).get('/api/v2/context').set(auth(token));
    expect(res.status).toBe(200);
    expect(res.body.userId).toBe(userId);
    expect(res.body.org.id).toBe(orgId);
    expect(res.body.scopes.sort()).toEqual(['feedback:read', 'prototypes:read', 'screenshots:read']);
    expect(res.body.capabilities.readOnly).toBe(true);
    expect(JSON.stringify(res.body)).not.toContain('token_hash');
  });

  test('a token created with stored write scopes still only gets read scopes', async () => {
    await getDb().query(
      "UPDATE api_tokens SET scopes = $1 WHERE id = $2",
      [JSON.stringify(['prototypes:write', 'prototypes:publish']), token.split('.')[0]]);
    const res = await request(app).get('/api/v2/context').set(auth(token));
    expect(res.body.scopes).not.toContain('prototypes:write');
  });

  test('every former write route is gone (404)', async () => {
    const { protoId, v1Id } = await mkPublishedProto(orgId, userId);
    const { id: rootId } = await annotations.createComment(protoId, v1Id, {
      type: 'general', comment: 'r', email: 'rev@x.com', authorKind: 'reviewer' });
    const calls = [
      request(app).post('/api/v2/prototypes'),
      request(app).post(`/api/v2/prototypes/${protoId}/versions`),
      request(app).put(`/api/v2/prototypes/${protoId}/publication`),
      request(app).post(`/api/v2/prototypes/${protoId}/threads/${rootId}/replies`),
      request(app).put(`/api/v2/prototypes/${protoId}/threads/${rootId}/resolution`),
      request(app).get(`/api/v2/prototypes/${protoId}/source`),
      request(app).get(`/api/v2/prototypes/${protoId}/reviewer-invitations`),
      request(app).get('/api/v2/operations/abc'),
    ];
    for (const c of calls) expect((await c.set(auth(token))).status).toBe(404);
  });

  test('list + detail are org-scoped', async () => {
    const { protoId } = await mkPublishedProto(orgId, userId);
    const list = await request(app).get('/api/v2/prototypes').set(auth(token));
    expect(list.status).toBe(200);
    expect(list.body.prototypes.some(p => p.id === protoId)).toBe(true);
    const detail = await request(app).get(`/api/v2/prototypes/${protoId}`).set(auth(token));
    expect(detail.body.publishedVersion).toBe(1);

    const otherOrg = await mkOrg();
    const otherUser = await mkUser();
    await mkAdmin(otherOrg, otherUser);
    const other = await mkPublishedProto(otherOrg, otherUser);
    expect((await request(app).get(`/api/v2/prototypes/${other.protoId}`).set(auth(token))).status).toBe(404);
    expect((await request(app).get(`/api/v2/prototypes/${other.protoId}/threads`).set(auth(token))).status).toBe(404);
  });

  test('threads list + detail: ids, author, replies, context availability', async () => {
    const { protoId, v1Id } = await mkPublishedProto(orgId, userId);
    const { id: rootId } = await annotations.createComment(protoId, v1Id, {
      type: 'general', comment: 'root text', email: 'rev@x.com', authorKind: 'reviewer',
    });
    await annotations.createComment(protoId, v1Id, { parentId: rootId, comment: 'a reply', email: 'rev@x.com', authorKind: 'reviewer' });

    const list = await request(app).get(`/api/v2/prototypes/${protoId}/threads`).set(auth(token));
    expect(list.status).toBe(200);
    const t = list.body.threads.find(x => x.id === rootId);
    expect(t.text).toBe('root text');
    expect(t.replyCount).toBe(1);
    expect(t.contextAvailability).toBe('available');
    expect(t.links.thread).toBe(`/prototypes/${protoId}/threads/${rootId}`);

    const detail = await request(app).get(`/api/v2/prototypes/${protoId}/threads/${rootId}`).set(auth(token));
    expect(detail.status).toBe(200);
    expect(detail.body.replies.length).toBe(1);
  });

  test('thread pagination: every thread is reachable through nextCursor', async () => {
    const { protoId, v1Id } = await mkPublishedProto(orgId, userId);
    const ids = [];
    for (let i = 0; i < 5; i++) {
      ids.push((await annotations.createComment(protoId, v1Id, {
        type: 'general', comment: `c${i}`, email: 'rev@x.com', authorKind: 'reviewer' })).id);
    }
    const seen = [];
    let cursor = null;
    for (let page = 0; page < 10; page++) {
      const q = `state=all&limit=2${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`;
      const res = await request(app).get(`/api/v2/prototypes/${protoId}/threads?${q}`).set(auth(token));
      expect(res.status).toBe(200);
      seen.push(...res.body.threads.map(t => t.id));
      cursor = res.body.nextCursor;
      if (!cursor) break;
    }
    expect(seen.sort()).toEqual(ids.sort());
  });

  test('legacy comment with no version reference reports legacy_unknown', async () => {
    const { protoId } = await mkPublishedProto(orgId, userId);
    const { id: rootId } = await annotations.createComment(protoId, null, {
      type: 'general', comment: 'legacy', email: 'rev@x.com', authorKind: 'legacy',
    });
    const list = await request(app).get(`/api/v2/prototypes/${protoId}/threads`).set(auth(token));
    const t = list.body.threads.find(x => x.id === rootId);
    expect(t.originalVersion).toBeNull();
    expect(t.contextAvailability).toBe('legacy_unknown');
  });

  test('the "explanation" tag is filterable', async () => {
    const { protoId, v1Id } = await mkPublishedProto(orgId, userId);
    const { id: rootId } = await annotations.createComment(protoId, v1Id, {
      type: 'general', comment: 'why', email: 'rev@x.com', authorKind: 'reviewer', tag: 'explanation',
    });
    const list = await request(app).get(`/api/v2/prototypes/${protoId}/threads?tag=explanation`).set(auth(token));
    expect(list.body.threads.some(t => t.id === rootId && t.tag === 'explanation')).toBe(true);
  });

  test('screenshot: PNG bytes for a thread that has one; list never inlines image bytes', async () => {
    const { protoId, v1Id } = await mkPublishedProto(orgId, userId);
    const { id: rootId } = await annotations.createComment(protoId, v1Id, {
      type: 'general', comment: 'shot', email: 'rev@x.com', authorKind: 'reviewer',
      screenshotThumb: PNG, screenshotW: 1, screenshotH: 1,
    });
    const ok = await request(app).get(`/api/v2/prototypes/${protoId}/threads/${rootId}/screenshot`).set(auth(token));
    expect(ok.status).toBe(200);
    expect(ok.headers['content-type']).toMatch(/image\/png/);
    const list = await request(app).get(`/api/v2/prototypes/${protoId}/threads`).set(auth(token));
    expect(JSON.stringify(list.body)).not.toContain('data:image/png');
  });

  test('screenshot for a thread without one → 404 NO_SCREENSHOT', async () => {
    const { protoId, v1Id } = await mkPublishedProto(orgId, userId);
    const { id: rootId } = await annotations.createComment(protoId, v1Id, {
      type: 'general', comment: 'plain', email: 'rev@x.com', authorKind: 'reviewer' });
    const res = await request(app).get(`/api/v2/prototypes/${protoId}/threads/${rootId}/screenshot`).set(auth(token));
    expect(res.status).toBe(404);
    expect(res.body.code).toBe('NO_SCREENSHOT');
  });
});
