// tests/apiv2.test.js
// HTTP-level integration tests for the v2 machine API (plan §6, §8, §10, §11,
// §14 release gates). Mounts the real routes/apiV2 router with a real bearer
// token against the dedicated test DB and drives it with supertest.
//
// Coverage (per §14): auth/scope matrix, context, prototype create + source
// hashes, draft push with source-basis preconditions (regression + conflict),
// publication + revision conflict + rollback isCurrent, threads/replies/
// pagination + context availability, screenshot scope boundary, resolution
// correctness, invitation lifecycle without secret leakage, idempotency
// (replay + mismatch + in-progress + operations endpoint), and expected-org.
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
const versions = require('../src/services/versions');
const annotations = require('../src/services/annotations');
const storage = require('../src/services/storage');

function sha256(s) { return crypto.createHash('sha256').update(s).digest('hex'); }
function uuid() { return crypto.randomUUID(); }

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

(hasDb ? describe : describe.skip)('api v2 REST surface', () => {
  let orgId, userId, fullToken;      // token with the default broad scopes + publish + screenshots + reviewers:manage
  let readOnlyToken;                  // prototypes:read + feedback:read only

  beforeAll(async () => {
    await initDb();
    userId = await mkUser();
    orgId = await mkOrg();
    await mkAdmin(orgId, userId);
    fullToken = (await tokens.createToken(userId, 'full', orgId, [
      'prototypes:read', 'prototypes:write', 'prototypes:publish',
      'feedback:read', 'feedback:reply', 'feedback:resolve',
      'screenshots:read', 'reviewers:read', 'reviewers:manage',
    ])).raw;
    readOnlyToken = (await tokens.createToken(userId, 'ro', orgId, ['prototypes:read', 'feedback:read'])).raw;

    app = express();
    app.use(express.json());
    app.use('/api/v2', apiV2Router);
  });
  afterAll(async () => { await closeDb(); });

  const auth = (tok) => ({ Authorization: `Bearer ${tok}` });

  // --- Auth / scope matrix (§14 #5) ------------------------------------------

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

  test('context returns identity, org, scopes and capabilities, no secret', async () => {
    const res = await request(app).get('/api/v2/context').set(auth(fullToken));
    expect(res.status).toBe(200);
    expect(res.body.userId).toBe(userId);
    expect(res.body.org.id).toBe(orgId);
    expect(res.body.scopes).toContain('prototypes:write');
    expect(res.body.capabilities.idempotency).toBe(true);
    expect(res.body.capabilities.expectedOrg).toBe(true);
    expect(JSON.stringify(res.body)).not.toContain('token_hash');
  });

  test('insufficient scope → 403 INSUFFICIENT_SCOPE', async () => {
    // read-only token cannot create a prototype (needs prototypes:write).
    const res = await request(app).post('/api/v2/prototypes')
      .set(auth(readOnlyToken)).set('Idempotency-Key', uuid())
      .attach('file', Buffer.from('<h1>x</h1>'), 'x.html').field('name', 'X');
    expect(res.status).toBe(403);
    expect(res.body.code).toBe('INSUFFICIENT_SCOPE');
  });

  // --- Prototype create + source hashes (§14 #1) -----------------------------

  test('create prototype returns id, version, sourceSha256 and preview link', async () => {
    const body = '<h1>created</h1>';
    const res = await request(app).post('/api/v2/prototypes')
      .set(auth(fullToken)).set('Idempotency-Key', uuid())
      .attach('file', Buffer.from(body), 'new.html').field('name', 'Created');
    expect(res.status).toBe(201);
    expect(res.body.version).toBe(1);
    expect(res.body.sourceSha256).toBe(sha256(body));
    expect(res.body.previewLink).toContain(`/admin/orgs/${orgId}/prototypes/`);
  });

  test('GET prototype detail includes orgId (for preview link building)', async () => {
    const { protoId } = await mkPublishedProto(orgId, userId);
    const res = await request(app).get(`/api/v2/prototypes/${protoId}`).set(auth(fullToken));
    expect(res.status).toBe(200);
    expect(res.body.orgId).toBe(orgId);
    expect(res.body.publishedVersion).toBe(1);
  });

  test('cross-org prototype id → 404 (org-scoped lookup)', async () => {
    const otherOrg = await mkOrg();
    const otherUser = await mkUser();
    await mkAdmin(otherOrg, otherUser);
    const { protoId } = await mkPublishedProto(otherOrg, otherUser);
    const res = await request(app).get(`/api/v2/prototypes/${protoId}`).set(auth(fullToken));
    expect(res.status).toBe(404);
  });

  // --- Source download metadata (§7) -----------------------------------------

  test('source returns exact bytes + version/hash headers, nosniff, attachment', async () => {
    const { protoId, v1Sha } = await mkPublishedProto(orgId, userId, '<h1>src</h1>');
    const res = await request(app).get(`/api/v2/prototypes/${protoId}/source`).set(auth(fullToken));
    expect(res.status).toBe(200);
    expect(res.headers['x-draftkite-version']).toBe('1');
    expect(res.headers['x-draftkite-source-sha256']).toBe(v1Sha);
    expect(res.headers['x-content-type-options']).toBe('nosniff');
    expect(res.headers['content-disposition']).toContain('attachment');
    expect(res.text).toBe('<h1>src</h1>');
  });

  // --- Draft push: source-basis preconditions (§8, §14 #2) -------------------

  test('push without Idempotency-Key → 428 IDEMPOTENCY_KEY_REQUIRED', async () => {
    const { protoId } = await mkPublishedProto(orgId, userId);
    const res = await request(app).post(`/api/v2/prototypes/${protoId}/versions`)
      .set(auth(fullToken))
      .attach('file', Buffer.from('<h1>v2</h1>'), 'd.html')
      .field('sourceBaseVersion', '1').field('sourceBaseSha256', 'x');
    expect(res.status).toBe(428);
    expect(res.body.code).toBe('IDEMPOTENCY_KEY_REQUIRED');
  });

  test('push without source basis → 428 SOURCE_BASE_REQUIRED', async () => {
    const { protoId } = await mkPublishedProto(orgId, userId);
    const res = await request(app).post(`/api/v2/prototypes/${protoId}/versions`)
      .set(auth(fullToken)).set('Idempotency-Key', uuid())
      .attach('file', Buffer.from('<h1>v2</h1>'), 'd.html');
    expect(res.status).toBe(428);
    expect(res.body.code).toBe('SOURCE_BASE_REQUIRED');
  });

  test('push with a mismatched basis hash → 409 SOURCE_HASH_MISMATCH', async () => {
    const { protoId } = await mkPublishedProto(orgId, userId, '<h1>base</h1>');
    const res = await request(app).post(`/api/v2/prototypes/${protoId}/versions`)
      .set(auth(fullToken)).set('Idempotency-Key', uuid())
      .attach('file', Buffer.from('<h1>v2</h1>'), 'd.html')
      .field('sourceBaseVersion', '1').field('sourceBaseSha256', sha256('WRONG'));
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('SOURCE_HASH_MISMATCH');
  });

  test('push with a stale basis version → 409 VERSION_CONFLICT (basis non-advance)', async () => {
    const { protoId, v1Sha } = await mkPublishedProto(orgId, userId, '<h1>base</h1>');
    // Someone else pushes v2 first.
    await versions.createDraft(protoId, `${protoId}-v2.html`, 'theirs', 'html', { sourceSha256: sha256('theirs'), baseVersion: 1 });
    // Our push is still based on v1 → must conflict, not silently succeed.
    const res = await request(app).post(`/api/v2/prototypes/${protoId}/versions`)
      .set(auth(fullToken)).set('Idempotency-Key', uuid())
      .attach('file', Buffer.from('<h1>ours</h1>'), 'd.html')
      .field('sourceBaseVersion', '1').field('sourceBaseSha256', v1Sha);
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('VERSION_CONFLICT');
    expect(res.body.details.currentVersion).toBe(2);
  });

  test('valid push creates draft v2 with its uploaded hash', async () => {
    const { protoId, v1Sha } = await mkPublishedProto(orgId, userId, '<h1>base</h1>');
    const newBody = '<h1>v2 ok</h1>';
    const res = await request(app).post(`/api/v2/prototypes/${protoId}/versions`)
      .set(auth(fullToken)).set('Idempotency-Key', uuid())
      .attach('file', Buffer.from(newBody), 'd.html')
      .field('sourceBaseVersion', '1').field('sourceBaseSha256', v1Sha).field('note', 'v2');
    expect(res.status).toBe(201);
    expect(res.body.version).toBe(2);
    expect(res.body.status).toBe('draft');
    expect(res.body.sourceSha256).toBe(sha256(newBody));
  });

  // --- Publication + revision conflict + rollback (§8, §14 #3) ---------------

  test('publish requires a version; revision conflict → 409 PUBLICATION_CHANGED; rollback isCurrent', async () => {
    const { protoId, v1Sha } = await mkPublishedProto(orgId, userId, '<h1>p1</h1>');
    // Push + publish v2.
    await request(app).post(`/api/v2/prototypes/${protoId}/versions`)
      .set(auth(fullToken)).set('Idempotency-Key', uuid())
      .attach('file', Buffer.from('<h1>p2</h1>'), 'd.html')
      .field('sourceBaseVersion', '1').field('sourceBaseSha256', v1Sha);

    // Missing version → 400.
    const noVer = await request(app).put(`/api/v2/prototypes/${protoId}/publication`)
      .set(auth(fullToken)).set('Idempotency-Key', uuid()).send({});
    expect(noVer.status).toBe(400);
    expect(noVer.body.code).toBe('VERSION_REQUIRED');

    // Observe current publication revision.
    const detail = await request(app).get(`/api/v2/prototypes/${protoId}`).set(auth(fullToken));
    const rev = detail.body.publicationRevision;

    // Stale revision → 409 PUBLICATION_CHANGED.
    const stale = await request(app).put(`/api/v2/prototypes/${protoId}/publication`)
      .set(auth(fullToken)).set('Idempotency-Key', uuid())
      .send({ version: 2, publicationRevision: rev + 999 });
    expect(stale.status).toBe(409);
    expect(stale.body.code).toBe('PUBLICATION_CHANGED');

    // Correct revision publishes v2.
    const ok = await request(app).put(`/api/v2/prototypes/${protoId}/publication`)
      .set(auth(fullToken)).set('Idempotency-Key', uuid())
      .send({ version: 2, publicationRevision: rev });
    expect(ok.status).toBe(200);

    // Roll back to v1. The version list must report v1 as isCurrent, not v2.
    const back = await request(app).put(`/api/v2/prototypes/${protoId}/publication`)
      .set(auth(fullToken)).set('Idempotency-Key', uuid())
      .send({ version: 1 });
    expect(back.status).toBe(200);
    const vlist = await request(app).get(`/api/v2/prototypes/${protoId}/versions`).set(auth(fullToken));
    const current = vlist.body.find(v => v.isCurrent);
    expect(current.version).toBe(1);
  });

  // --- Threads / replies / context availability (§6, §14 #6) -----------------

  test('threads list + detail: ids, author, pagination, context availability', async () => {
    const { protoId, v1Id } = await mkPublishedProto(orgId, userId);
    // Seed a root + a reply (reviewer author).
    const { id: rootId } = await annotations.createComment(protoId, v1Id, {
      type: 'general', comment: 'root text', email: 'rev@x.com', authorKind: 'reviewer',
    });
    await annotations.createComment(protoId, v1Id, { parentId: rootId, comment: 'a reply', email: 'rev@x.com', authorKind: 'reviewer' });

    const list = await request(app).get(`/api/v2/prototypes/${protoId}/threads`).set(auth(fullToken));
    expect(list.status).toBe(200);
    const t = list.body.threads.find(x => x.id === rootId);
    expect(t).toBeTruthy();
    expect(t.text).toBe('root text');
    expect(t.replyCount).toBe(1);
    expect(t.contextAvailability).toBe('available'); // v1 exists + published
    expect(t.links.thread).toBe(`/prototypes/${protoId}/threads/${rootId}`);

    const detail = await request(app).get(`/api/v2/prototypes/${protoId}/threads/${rootId}`).set(auth(fullToken));
    expect(detail.status).toBe(200);
    expect(detail.body.replies.length).toBe(1);
    expect(detail.body.replies[0].links.reply).toContain(`?reply=`);
  });

  test('legacy comment with no version reference reports legacy_unknown', async () => {
    const { protoId } = await mkPublishedProto(orgId, userId);
    const { id: rootId } = await annotations.createComment(protoId, null, {
      type: 'general', comment: 'legacy', email: 'rev@x.com', authorKind: 'legacy',
    });
    const list = await request(app).get(`/api/v2/prototypes/${protoId}/threads`).set(auth(fullToken));
    const t = list.body.threads.find(x => x.id === rootId);
    expect(t.originalVersion).toBeNull();
    expect(t.contextAvailability).toBe('legacy_unknown');
  });

  test('the "explanation" tag persists (not dropped) and is filterable', async () => {
    const { protoId, v1Id } = await mkPublishedProto(orgId, userId);
    const { id: rootId } = await annotations.createComment(protoId, v1Id, {
      type: 'general', comment: 'why this exists', email: 'rev@x.com', authorKind: 'reviewer', tag: 'explanation',
    });
    const { rows } = await getDb().query('SELECT tag FROM comments WHERE id = $1', [rootId]);
    expect(rows[0].tag).toBe('explanation'); // must NOT be nulled
    const list = await request(app).get(`/api/v2/prototypes/${protoId}/threads?tag=explanation`).set(auth(fullToken));
    expect(list.body.threads.some(t => t.id === rootId && t.tag === 'explanation')).toBe(true);
  });

  test('API reply is attributed to the token owner (account), not a body-supplied identity', async () => {
    const { protoId, v1Id } = await mkPublishedProto(orgId, userId);
    const { id: rootId } = await annotations.createComment(protoId, v1Id, { type: 'general', comment: 'r', email: 'rev@x.com', authorKind: 'reviewer' });
    const res = await request(app).post(`/api/v2/prototypes/${protoId}/threads/${rootId}/replies`)
      .set(auth(fullToken)).set('Idempotency-Key', uuid())
      .send({ text: 'agent reply', email: 'spoof@evil.com' });
    expect(res.status).toBe(201);
    const { rows } = await getDb().query('SELECT author_kind, author_user_id, email FROM comments WHERE id = $1', [res.body.id]);
    expect(rows[0].author_kind).toBe('account');
    expect(rows[0].author_user_id).toBe(userId);
  });

  // --- Screenshot scope boundary (§14 #7) ------------------------------------

  test('screenshot endpoint requires screenshots:read scope', async () => {
    const { protoId, v1Id } = await mkPublishedProto(orgId, userId);
    const png = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
    const { id: rootId } = await annotations.createComment(protoId, v1Id, {
      type: 'general', comment: 'shot', email: 'rev@x.com', authorKind: 'reviewer',
      screenshotThumb: png, screenshotW: 1, screenshotH: 1,
    });
    // read-only token (no screenshots:read) → 403.
    const denied = await request(app).get(`/api/v2/prototypes/${protoId}/threads/${rootId}/screenshot`).set(auth(readOnlyToken));
    expect(denied.status).toBe(403);
    // full token → 200 PNG bytes.
    const ok = await request(app).get(`/api/v2/prototypes/${protoId}/threads/${rootId}/screenshot`).set(auth(fullToken));
    expect(ok.status).toBe(200);
    expect(ok.headers['content-type']).toMatch(/image\/png/);
  });

  test('thread list never leaks screenshot bytes to a no-scope token', async () => {
    const { protoId, v1Id } = await mkPublishedProto(orgId, userId);
    const png = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
    await annotations.createComment(protoId, v1Id, { type: 'general', comment: 's', email: 'rev@x.com', authorKind: 'reviewer', screenshotThumb: png, screenshotW: 1, screenshotH: 1 });
    const list = await request(app).get(`/api/v2/prototypes/${protoId}/threads`).set(auth(readOnlyToken));
    expect(JSON.stringify(list.body)).not.toContain('data:image/png');
  });

  // --- Resolution correctness (§9, §14 #4) -----------------------------------

  test('resolution rejects a draft/nonexistent addressed version; addresses a published one', async () => {
    const { protoId, v1Id, v1Sha } = await mkPublishedProto(orgId, userId);
    const { id: rootId } = await annotations.createComment(protoId, v1Id, { type: 'general', comment: 'fix me', email: 'rev@x.com', authorKind: 'reviewer' });
    // Create a DRAFT v2 (not published).
    await request(app).post(`/api/v2/prototypes/${protoId}/versions`)
      .set(auth(fullToken)).set('Idempotency-Key', uuid())
      .attach('file', Buffer.from('<h1>d</h1>'), 'd.html')
      .field('sourceBaseVersion', '1').field('sourceBaseSha256', v1Sha);

    // Addressing against the draft v2 → 422.
    const draftAddr = await request(app).put(`/api/v2/prototypes/${protoId}/threads/${rootId}/resolution`)
      .set(auth(fullToken)).set('Idempotency-Key', uuid())
      .send({ action: 'address', addressedVersion: 2 });
    expect(draftAddr.status).toBe(422);
    expect(draftAddr.body.code).toBe('INVALID_ADDRESSED_VERSION');

    // Addressing against published v1 → 200.
    const ok = await request(app).put(`/api/v2/prototypes/${protoId}/threads/${rootId}/resolution`)
      .set(auth(fullToken)).set('Idempotency-Key', uuid())
      .send({ action: 'address', addressedVersion: 1 });
    expect(ok.status).toBe(200);
    expect(ok.body.state).toBe('addressed');

    // Stale revision reopen → 409.
    const stale = await request(app).put(`/api/v2/prototypes/${protoId}/threads/${rootId}/resolution`)
      .set(auth(fullToken)).set('Idempotency-Key', uuid())
      .send({ action: 'reopen', expectedRevision: 0 });
    expect(stale.status).toBe(409);
    expect(stale.body.code).toBe('THREAD_REVISION_CONFLICT');
  });

  // --- Invitations (§10, §14 #8) ---------------------------------------------

  test('invitation lifecycle: issue → list (no secret) → link (secret) → revoke', async () => {
    const { protoId } = await mkPublishedProto(orgId, userId);
    const issue = await request(app).post(`/api/v2/prototypes/${protoId}/reviewer-invitations`)
      .set(auth(fullToken)).set('Idempotency-Key', uuid())
      .send({ email: 'inv@x.com', windowDays: 10 });
    expect(issue.status).toBe(201);
    const invId = issue.body.invitation.id;
    // The issue response carries NO secret.
    expect(JSON.stringify(issue.body)).not.toMatch(/\/review\/.+\/link\//);

    const list = await request(app).get(`/api/v2/prototypes/${protoId}/reviewer-invitations`).set(auth(fullToken));
    expect(list.status).toBe(200);
    expect(JSON.stringify(list.body)).not.toMatch(/\/review\/.+\/link\//); // no secret in list

    // Explicit link retrieval returns the credential (sensitive).
    const link = await request(app).post(`/api/v2/prototypes/${protoId}/reviewer-invitations/${invId}/link`)
      .set(auth(fullToken)).send({});
    expect(link.status).toBe(200);
    expect(link.body.link).toMatch(/\/review\/.+\/link\//);
    expect(link.body.sensitive).toBe(true);

    // windowDays out of range rejected.
    const bad = await request(app).post(`/api/v2/prototypes/${protoId}/reviewer-invitations`)
      .set(auth(fullToken)).set('Idempotency-Key', uuid())
      .send({ email: 'inv2@x.com', windowDays: 999 });
    expect(bad.status).toBe(400);
    expect(bad.body.code).toBe('INVALID_WINDOW');
  });

  test('invitation list requires reviewers:read scope', async () => {
    const { protoId } = await mkPublishedProto(orgId, userId);
    const res = await request(app).get(`/api/v2/prototypes/${protoId}/reviewer-invitations`).set(auth(readOnlyToken));
    expect(res.status).toBe(403);
  });

  // --- Idempotency + operations endpoint (§11, §14 #9) -----------------------

  test('idempotent replay: same key + payload returns the stored result once', async () => {
    const { protoId, v1Sha } = await mkPublishedProto(orgId, userId, '<h1>idem</h1>');
    const key = uuid();
    const send = () => request(app).post(`/api/v2/prototypes/${protoId}/versions`)
      .set(auth(fullToken)).set('Idempotency-Key', key)
      .attach('file', Buffer.from('<h1>only once</h1>'), 'd.html')
      .field('sourceBaseVersion', '1').field('sourceBaseSha256', v1Sha);
    const first = await send();
    expect(first.status).toBe(201);
    const second = await send();
    expect(second.status).toBe(201);
    expect(second.body.idempotentReplay).toBe(true);
    expect(second.body.version).toBe(first.body.version);
    // Exactly ONE new version was created (no duplicate v3).
    const { rows } = await getDb().query('SELECT COUNT(*)::int n FROM prototype_versions WHERE prototype_id = $1', [protoId]);
    expect(rows[0].n).toBe(2); // v1 published + the single new draft
  });

  test('idempotency key reused with a different payload → 409 IDEMPOTENCY_MISMATCH', async () => {
    const { protoId, v1Sha } = await mkPublishedProto(orgId, userId, '<h1>mm</h1>');
    const key = uuid();
    const first = await request(app).post(`/api/v2/prototypes/${protoId}/versions`)
      .set(auth(fullToken)).set('Idempotency-Key', key)
      .attach('file', Buffer.from('<h1>one</h1>'), 'd.html')
      .field('sourceBaseVersion', '1').field('sourceBaseSha256', v1Sha);
    expect(first.status).toBe(201);
    // Same key, different file bytes → mismatch.
    const second = await request(app).post(`/api/v2/prototypes/${protoId}/versions`)
      .set(auth(fullToken)).set('Idempotency-Key', key)
      .attach('file', Buffer.from('<h1>TWO</h1>'), 'd.html')
      .field('sourceBaseVersion', '1').field('sourceBaseSha256', v1Sha);
    expect(second.status).toBe(409);
    expect(second.body.code).toBe('IDEMPOTENCY_MISMATCH');
  });

  test('GET /operations/:id returns a completed receipt, scoped to the token', async () => {
    const { protoId } = await mkPublishedProto(orgId, userId);
    const key = uuid();
    const root = await annotations.createComment(protoId, null, { type: 'general', comment: 'x', email: 'rev@x.com', authorKind: 'reviewer' });
    const reply = await request(app).post(`/api/v2/prototypes/${protoId}/threads/${root.id}/replies`)
      .set(auth(fullToken)).set('Idempotency-Key', key).send({ text: 'hi' });
    expect(reply.status).toBe(201);
    const op = await request(app).get(`/api/v2/operations/${key}`).set(auth(fullToken));
    expect(op.status).toBe(200);
    expect(op.body.status).toBe('completed');
    expect(op.body.resultCode).toBe(201);
    // A DIFFERENT token in the same org cannot read this receipt.
    const otherTok = (await tokens.createToken(userId, 'other', orgId, ['feedback:reply'])).raw;
    const miss = await request(app).get(`/api/v2/operations/${key}`).set(auth(otherTok));
    expect(miss.status).toBe(404);
  });

  // --- Expected-org guard (§5) -----------------------------------------------

  test('X-Draftkite-Expected-Org mismatch → 409 ORG_MISMATCH', async () => {
    const { protoId, v1Sha } = await mkPublishedProto(orgId, userId);
    const res = await request(app).post(`/api/v2/prototypes/${protoId}/versions`)
      .set(auth(fullToken)).set('Idempotency-Key', uuid())
      .set('X-Draftkite-Expected-Org', 'some-other-org')
      .attach('file', Buffer.from('<h1>x</h1>'), 'd.html')
      .field('sourceBaseVersion', '1').field('sourceBaseSha256', v1Sha);
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('ORG_MISMATCH');
  });

  test('X-Draftkite-Expected-Org matching the token org is accepted', async () => {
    const { protoId, v1Sha } = await mkPublishedProto(orgId, userId, '<h1>eo</h1>');
    const res = await request(app).post(`/api/v2/prototypes/${protoId}/versions`)
      .set(auth(fullToken)).set('Idempotency-Key', uuid())
      .set('X-Draftkite-Expected-Org', orgId)
      .attach('file', Buffer.from('<h1>eo2</h1>'), 'd.html')
      .field('sourceBaseVersion', '1').field('sourceBaseSha256', v1Sha);
    expect(res.status).toBe(201);
  });

  // --- Review brief routes (review-brief plan §9) ----------------------------

  test('context advertises the reviewBrief capability', async () => {
    const res = await request(app).get('/api/v2/context').set(auth(fullToken));
    expect(res.body.capabilities.reviewBrief).toBe(true);
  });

  test('brief draft save → publish → read; reviewer GET returns rendered published brief', async () => {
    const { protoId } = await mkPublishedProto(orgId, userId);
    const base = `/api/v2/prototypes/${protoId}/versions/1/review-brief`;

    // Save a draft (write scope). Draft is NOT reviewer-visible yet.
    const save = await request(app).put(`${base}/draft`)
      .set(auth(fullToken)).set('Idempotency-Key', uuid())
      .send({ heading: 'Welcome', body: 'Please review **checkout**.', expectedDraftRevision: 0 });
    expect(save.status).toBe(200);
    expect(save.body.draftRevision).toBe(1);

    const unpublishedRead = await request(app).get(base).set(auth(fullToken));
    expect(unpublishedRead.status).toBe(200);
    expect(unpublishedRead.body.brief).toBeNull(); // draft not visible via the published read

    // Publish (publish scope).
    const pub = await request(app).put(`${base}/publication`)
      .set(auth(fullToken)).set('Idempotency-Key', uuid())
      .send({ expectedDraftRevision: 1, expectedBindingRevision: 0 });
    expect(pub.status).toBe(200);
    expect(pub.body.bindingChanged).toBe(true);

    // Now the published read returns rendered, sanitized HTML.
    const read = await request(app).get(base).set(auth(fullToken));
    expect(read.body.brief.revisionId).toBe(pub.body.revisionId);
    expect(read.body.brief.bodyHtml).toContain('<strong>checkout</strong>');
    expect(read.body.brief.bodyHtml).not.toContain('<script'); // sanitized
  });

  test('brief draft routes require write scope; publication requires publish scope', async () => {
    const { protoId } = await mkPublishedProto(orgId, userId);
    const base = `/api/v2/prototypes/${protoId}/versions/1/review-brief`;
    // read-only token lacks prototypes:write.
    const draftDenied = await request(app).put(`${base}/draft`)
      .set(auth(readOnlyToken)).set('Idempotency-Key', uuid()).send({ body: 'x' });
    expect(draftDenied.status).toBe(403);
    // A write-but-not-publish token cannot publish.
    const writeOnly = (await tokens.createToken(userId, 'w', orgId, ['prototypes:read', 'prototypes:write'])).raw;
    await request(app).put(`${base}/draft`).set(auth(writeOnly)).set('Idempotency-Key', uuid())
      .send({ heading: 'H', body: 'body', expectedDraftRevision: 0 });
    const pubDenied = await request(app).put(`${base}/publication`)
      .set(auth(writeOnly)).set('Idempotency-Key', uuid()).send({});
    expect(pubDenied.status).toBe(403);
  });

  test('publishing an empty body is rejected 422; stale draft revision is 409', async () => {
    const { protoId } = await mkPublishedProto(orgId, userId);
    const base = `/api/v2/prototypes/${protoId}/versions/1/review-brief`;
    // Title-only draft cannot publish.
    await request(app).put(`${base}/draft`).set(auth(fullToken)).set('Idempotency-Key', uuid())
      .send({ heading: 'Title only', body: '', expectedDraftRevision: 0 });
    const empty = await request(app).put(`${base}/publication`)
      .set(auth(fullToken)).set('Idempotency-Key', uuid()).send({});
    expect(empty.status).toBe(422);
    expect(empty.body.code).toBe('INVALID_BRIEF');
    // Stale expected draft revision → 409.
    const stale = await request(app).put(`${base}/draft`).set(auth(fullToken)).set('Idempotency-Key', uuid())
      .send({ body: 'new', expectedDraftRevision: 0 }); // current is 1
    expect(stale.status).toBe(409);
    expect(stale.body.code).toBe('STALE_ACTION');
  });

  test('there is NO bearer route to dismiss the welcome as a reviewer', async () => {
    const { protoId } = await mkPublishedProto(orgId, userId);
    const res = await request(app).post(`/api/v2/prototypes/${protoId}/versions/1/review-brief/dismiss`)
      .set(auth(fullToken)).set('Idempotency-Key', uuid()).send({});
    expect(res.status).toBe(404); // no such route — agents never suppress a human's panel
  });
});
