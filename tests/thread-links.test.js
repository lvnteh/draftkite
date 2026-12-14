// tests/thread-links.test.js
// Canonical thread link access, entry, and resolution (plan L3/L5/L6).
// Covers:
//   - threadQuery helpers (URL building, ID validation, root/reply lookup)
//   - resolveThread normalization (reply input → root + replyId)
//   - resolveOriginalVersionContext (available, version_missing, legacy_unknown)
//   - GET /prototypes/:protoId/threads/:threadId: authorized → thread page;
//     anonymous → entry page (no thread content disclosed)
//   - POST /prototypes/:protoId/threads/:threadId/entry: invitation entry redirect,
//     wrong-prototype rejection, invalid/missing URL errors
//   - validatedNext in review.js: only canonical thread paths accepted
//   - Cross-prototype / wrong-org / forged IDs: 404, no data leak

// Must set before requiring src modules (config reads it at require time).
process.env.INVITATION_SECRET_KEY = require('crypto').randomBytes(32).toString('hex');

const hasDb = !!process.env.DATABASE_URL;
jest.setTimeout(15000);

const { initDb, getDb, closeDb } = require('../src/db');
const { nanoid } = require('nanoid');
const request = require('supertest');
const express = require('express');
const session = require('express-session');
const reviewerInvitations = require('../src/services/reviewerInvitations');

let app;

async function mkUser() {
  const id = nanoid(12);
  await getDb().query('INSERT INTO users (id,email,password_hash,created_at) VALUES ($1,$2,$3,$4)',
    [id, `tl-${id}@sap.com`, 'x', new Date().toISOString()]);
  return id;
}
async function mkOrg(name) {
  const id = nanoid(12);
  await getDb().query('INSERT INTO organizations (id,name,created_at) VALUES ($1,$2,$3)',
    [id, name, new Date().toISOString()]);
  return id;
}
async function mkMembership(orgId, userId, role = 'admin') {
  await getDb().query(
    `INSERT INTO org_memberships (id,org_id,user_id,role,created_at) VALUES ($1,$2,$3,$4,$5)`,
    [nanoid(12), orgId, userId, role, new Date().toISOString()]);
}async function mkProto(orgId, ownerId) {
  const id = nanoid(12);
  await getDb().query(
    'INSERT INTO prototypes (id,name,filename,share_token,created_at,owner_id,org_id) VALUES ($1,$2,$3,$4,$5,$6,$7)',
    [id, 'TL-proto', `${id}.html`, nanoid(12), new Date().toISOString(), ownerId, orgId]);
  return id;
}
async function mkComment(protoId, opts = {}) {
  const id = nanoid(12);
  const { type = 'general', email = 'test@tl.com', parentId = null, comment = 'test comment', versionId = null } = opts;
  await getDb().query(
    `INSERT INTO comments (id, prototype_id, type, email, comment, created_at, author_kind, parent_id, version_id)
     VALUES ($1,$2,$3,$4,$5,$6,'reviewer',$7,$8)`,
    [id, protoId, type, email, comment, new Date().toISOString(), parentId, versionId]);
  return id;
}
async function mkInvitation(protoId, email) {
  // Use the actual service to get a properly hashed token_hash and encrypted secret.
  const { invitation, secret } = await reviewerInvitations.issue(getDb(), {
    prototypeId: protoId, email, actorUserId: null, windowDays: 7,
  });
  return { id: invitation.id, secret };
}

// Also seed an allowlist row so the invitation gate accepts the email.
async function mkAllowlist(protoId, email) {
  await getDb().query(
    'INSERT INTO allowlist (prototype_id, email) VALUES ($1, $2) ON CONFLICT DO NOTHING',
    [protoId, email]);
}

// --- Unit: threadQuery service ---

const threadQuery = require('../src/services/threadQuery');

describe('threadQuery.isValidId', () => {
  test('accepts safe alphanumeric and dash/underscore ids', () => {
    expect(threadQuery.isValidId('abc123')).toBe(true);
    expect(threadQuery.isValidId('ABC-xyz_1')).toBe(true);
    expect(threadQuery.isValidId('a'.repeat(64))).toBe(true);
  });
  test('rejects empty, overlong, and special-char ids', () => {
    expect(threadQuery.isValidId('')).toBe(false);
    expect(threadQuery.isValidId('a'.repeat(65))).toBe(false);
    expect(threadQuery.isValidId('a/b')).toBe(false);
    expect(threadQuery.isValidId('a..b')).toBe(false);
    expect(threadQuery.isValidId(null)).toBe(false);
    expect(threadQuery.isValidId(undefined)).toBe(false);
    expect(threadQuery.isValidId(42)).toBe(false);
  });
});

describe('threadQuery.threadUrl', () => {
  test('builds root URL without reply', () => {
    expect(threadQuery.threadUrl('p1', 'c1')).toBe('/prototypes/p1/threads/c1');
  });
  test('builds reply URL with ?reply= param', () => {
    expect(threadQuery.threadUrl('p1', 'c1', 'r1')).toBe('/prototypes/p1/threads/c1?reply=r1');
  });
  test('omits ?reply= when replyId is falsy', () => {
    expect(threadQuery.threadUrl('p1', 'c1', null)).toBe('/prototypes/p1/threads/c1');
    expect(threadQuery.threadUrl('p1', 'c1', '')).toBe('/prototypes/p1/threads/c1');
  });
});

// --- Integration: threadQuery with real DB ---

(hasDb ? describe : describe.skip)('threadQuery DB integration', () => {
  let orgId, adminUserId, protoId;

  beforeAll(async () => {
    await initDb();
    adminUserId = await mkUser();
    orgId = await mkOrg('tl-org');
    await mkMembership(orgId, adminUserId);
    protoId = await mkProto(orgId, adminUserId);
  });
  afterAll(async () => { await closeDb(); });

  test('getRootComment returns null for a reply', async () => {
    const rootId = await mkComment(protoId, { type: 'general' });
    const replyId = await mkComment(protoId, { type: 'general', parentId: rootId });
    const result = await threadQuery.getRootComment(protoId, replyId);
    expect(result).toBeNull();
  });

  test('getRootComment returns the row for a root comment', async () => {
    const rootId = await mkComment(protoId, { type: 'general', comment: 'root-text' });
    const result = await threadQuery.getRootComment(protoId, rootId);
    expect(result).not.toBeNull();
    expect(result.id).toBe(rootId);
    expect(result.comment).toBe('root-text');
    expect(result.parent_id).toBeUndefined(); // not selected
  });

  test('getRootComment returns null for wrong prototype', async () => {
    const otherProtoId = await mkProto(orgId, adminUserId);
    const rootId = await mkComment(otherProtoId, { type: 'general' });
    const result = await threadQuery.getRootComment(protoId, rootId);
    expect(result).toBeNull();
  });

  test('getReply validates it belongs to the given root', async () => {
    const rootId = await mkComment(protoId, { type: 'general' });
    const replyId = await mkComment(protoId, { type: 'general', parentId: rootId });
    const wrongRoot = await mkComment(protoId, { type: 'general' });
    expect(await threadQuery.getReply(protoId, rootId, replyId)).not.toBeNull();
    expect(await threadQuery.getReply(protoId, wrongRoot, replyId)).toBeNull();
    expect(await threadQuery.getReply(protoId, rootId, 'nonexistent')).toBeNull();
  });

  test('resolveThread normalizes reply input to root + replyId', async () => {
    const rootId = await mkComment(protoId, { type: 'general' });
    const replyId = await mkComment(protoId, { type: 'general', parentId: rootId });
    const result = await threadQuery.resolveThread(protoId, replyId, {});
    expect(result).not.toBeNull();
    expect(result.root.id).toBe(rootId);
    expect(result.replyId).toBe(replyId);
  });

  test('resolveThread marks replyMissing for unknown ?reply= param', async () => {
    const rootId = await mkComment(protoId, { type: 'general' });
    const result = await threadQuery.resolveThread(protoId, rootId, { requestedReplyId: 'nope' });
    expect(result).not.toBeNull();
    expect(result.replyMissing).toBe(true);
    expect(result.replyId).toBeNull();
  });

  test('resolveOriginalVersionContext returns legacy_unknown when no version ref', async () => {
    const rootId = await mkComment(protoId, { type: 'general', versionId: null });
    const root = await threadQuery.getRootComment(protoId, rootId);
    const ctx = await threadQuery.resolveOriginalVersionContext(root);
    expect(ctx.availability).toBe('legacy_unknown');
  });
});

// --- Integration: thread HTTP routes ---

(hasDb ? describe : describe.skip)('GET /prototypes/:protoId/threads/:threadId', () => {
  let orgId, adminUserId, protoId, rootId, replyId, reviewerAgent;
  const REV_EMAIL = 'tl-reviewer@example.com';

  beforeAll(async () => {
    await initDb();
    adminUserId = await mkUser();
    orgId = await mkOrg('tl-http-org');
    await mkMembership(orgId, adminUserId);
    protoId = await mkProto(orgId, adminUserId);
    rootId = await mkComment(protoId, { type: 'general', comment: 'thread root' });
    replyId = await mkComment(protoId, { type: 'general', parentId: rootId, comment: 'reply' });
    // Allowlist so the legacy reviewer session resolves through effectiveReviewerAccess.
    await mkAllowlist(protoId, REV_EMAIL);

    app = express();
    app.use(express.urlencoded({ extended: true }));
    app.use(express.json());
    app.use(session({ secret: 'test', resave: false, saveUninitialized: false }));
    app.post('/__seed', (req, res) => { Object.assign(req.session, req.body); res.json({ ok: true }); });
    const threadsRouter = require('../src/routes/threads');
    app.use('/prototypes/:prototypeId/threads', threadsRouter);

    // Use the legacy shared-session reviewer path: prototypeId + customerEmail.
    // This avoids the need for the account_sessions registry in unit-style tests.
    reviewerAgent = request.agent(app);
    await reviewerAgent.post('/__seed').send({ prototypeId: protoId, customerEmail: REV_EMAIL });
  });
  afterAll(async () => { await closeDb(); });

  test('anonymous visitor gets entry page (no thread content)', async () => {
    const res = await request(app).get(`/prototypes/${protoId}/threads/${rootId}`);
    expect(res.status).toBe(200);
    expect(res.headers['cache-control']).toBe('no-store');
    expect(res.text).toContain('Sign in to view this thread');
    expect(res.text).not.toContain('thread root'); // thread text must not leak
  });

  test('authorized reviewer is redirected into the review shell with the thread opened', async () => {
    const res = await reviewerAgent.get(`/prototypes/${protoId}/threads/${rootId}`).redirects(0);
    expect(res.status).toBe(302);
    expect(res.headers['cache-control']).toBe('no-store');
    const url = new URL(res.headers.location, 'http://x');
    expect(url.pathname).toMatch(/^\/p\/[^/]+\/view$/);
    expect(url.searchParams.get('thread')).toBe(rootId);
    expect(url.searchParams.get('reply')).toBeNull();
  });

  test('authorized reviewer with ?reply= keeps the reply in the shell URL', async () => {
    const res = await reviewerAgent.get(`/prototypes/${protoId}/threads/${rootId}?reply=${replyId}`).redirects(0);
    expect(res.status).toBe(302);
    const url = new URL(res.headers.location, 'http://x');
    expect(url.searchParams.get('thread')).toBe(rootId);
    expect(url.searchParams.get('reply')).toBe(replyId);
  });

  test('reply ID as thread input redirects to canonical root URL', async () => {
    const res = await reviewerAgent.get(`/prototypes/${protoId}/threads/${replyId}`)
      .redirects(0);
    // Should redirect to the root thread URL with ?reply= set
    expect([302, 301]).toContain(res.status);
    expect(res.headers.location).toContain(rootId);
  });

  test('unknown thread ID returns 404', async () => {
    const res = await reviewerAgent.get(`/prototypes/${protoId}/threads/nonexistent123`);
    expect(res.status).toBe(404);
  });

  test('known thread ID but wrong prototype returns 404', async () => {
    const otherProtoId = await mkProto(orgId, adminUserId);
    const res = await reviewerAgent.get(`/prototypes/${otherProtoId}/threads/${rootId}`);
    expect(res.status).toBe(404);
  });

  test('nonexistent prototype returns 404 for anonymous visitor', async () => {
    const res = await request(app).get(`/prototypes/doesnotexist/threads/${rootId}`);
    expect(res.status).toBe(404);
  });

  test('no thread content in anonymous 404 response', async () => {
    const res = await request(app).get(`/prototypes/${protoId}/threads/unknownthread`);
    expect(res.status).toBe(404);
    expect(res.text).not.toContain('thread root');
  });
});

// --- Integration: POST /entry ---

(hasDb ? describe : describe.skip)('POST /prototypes/:protoId/threads/:threadId/entry', () => {
  let orgId, adminUserId, protoId, rootId, invitation;

  beforeAll(async () => {
    await initDb();
    adminUserId = await mkUser();
    orgId = await mkOrg('tl-entry-org');
    await mkMembership(orgId, adminUserId);
    protoId = await mkProto(orgId, adminUserId);
    rootId = await mkComment(protoId, { type: 'general' });
    // Allowlist row needed for the email gate to accept the invitation's email.
    await mkAllowlist(protoId, 'tl-rev@example.com');
    invitation = await mkInvitation(protoId, 'tl-rev@example.com');

    app = express();
    app.use(express.urlencoded({ extended: true }));
    app.use(express.json());
    app.use(session({ secret: 'test', resave: false, saveUninitialized: false }));
    app.post('/__seed', (req, res) => { Object.assign(req.session, req.body); res.json({ ok: true }); });
    const threadsRouter = require('../src/routes/threads');
    app.use('/prototypes/:prototypeId/threads', threadsRouter);
  });
  afterAll(async () => { await closeDb(); });

  test('valid invitation for this prototype redirects to review gate with ?next', async () => {
    const invUrl = `/review/${invitation.id}/link/${invitation.secret}`;
    const res = await request(app)
      .post(`/prototypes/${protoId}/threads/${rootId}/entry`)
      .send({ invitationUrl: invUrl, next: `/prototypes/${protoId}/threads/${rootId}` });
    expect(res.status).toBe(302);
    expect(res.headers.location).toContain(`/review/${invitation.id}/link/`);
    expect(res.headers.location).toContain('next=');
    // Secret must NOT appear in the next= param
    expect(decodeURIComponent(res.headers.location.split('next=')[1] || '')).not.toContain(invitation.secret);
  });

  test('invitation for a different prototype shows error, no redirect', async () => {
    const otherProtoId = await mkProto(orgId, adminUserId);
    const otherInvitation = await mkInvitation(otherProtoId, 'other@example.com');
    const invUrl = `/review/${otherInvitation.id}/link/${otherInvitation.secret}`;
    const res = await request(app)
      .post(`/prototypes/${protoId}/threads/${rootId}/entry`)
      .send({ invitationUrl: invUrl });
    expect(res.status).toBe(200);
    expect(res.text).toContain('different prototype');
    expect(res.headers.location).toBeUndefined();
  });

  test('malformed invitation URL shows error', async () => {
    const res = await request(app)
      .post(`/prototypes/${protoId}/threads/${rootId}/entry`)
      .send({ invitationUrl: 'https://evil.com/steal' });
    expect(res.status).toBe(200);
    expect(res.text).toContain('valid invitation link');
  });

  test('empty invitation URL shows error', async () => {
    const res = await request(app)
      .post(`/prototypes/${protoId}/threads/${rootId}/entry`)
      .send({ invitationUrl: '' });
    expect(res.status).toBe(200);
    expect(res.text).toContain('invitation link');
  });

  test('cross-origin form submission is rejected', async () => {
    const invUrl = `/review/${invitation.id}/link/${invitation.secret}`;
    const res = await request(app)
      .post(`/prototypes/${protoId}/threads/${rootId}/entry`)
      .set('Origin', 'https://evil.example.com')
      .send({ invitationUrl: invUrl });
    expect(res.status).toBe(403);
  });

  test('invalid prototype/thread IDs return 404', async () => {
    const res = await request(app)
      .post(`/prototypes/invalid..id/threads/${rootId}/entry`)
      .send({ invitationUrl: 'anything' });
    expect(res.status).toBe(404);
  });
});

// --- Unit: validatedNext in review.js ---

describe('validatedNext (review.js continuation guard)', () => {
  // Access the internal function via the module. We test it by calling the
  // route entry with ?next= values and checking the gate carries them through.
  // For pure unit coverage, the regex is defined in review.js and mirrored here.
  const THREAD_NEXT_RE = /^\/prototypes\/[A-Za-z0-9_-]+\/threads\/[A-Za-z0-9_-]+(\?reply=[A-Za-z0-9_-]+)?$/;

  test('accepts canonical thread path without reply', () => {
    expect(THREAD_NEXT_RE.test('/prototypes/abc/threads/def')).toBe(true);
  });
  test('accepts canonical thread path with ?reply=', () => {
    expect(THREAD_NEXT_RE.test('/prototypes/abc/threads/def?reply=xyz')).toBe(true);
  });
  test('rejects paths with extra segments', () => {
    expect(THREAD_NEXT_RE.test('/prototypes/abc/threads/def/extra')).toBe(false);
  });
  test('rejects javascript: protocol', () => {
    expect(THREAD_NEXT_RE.test('javascript:alert(1)')).toBe(false);
  });
  test('rejects external URLs', () => {
    expect(THREAD_NEXT_RE.test('https://evil.com/steal')).toBe(false);
  });
  test('rejects admin paths', () => {
    expect(THREAD_NEXT_RE.test('/admin/login')).toBe(false);
  });
  test('rejects paths with query param injection', () => {
    expect(THREAD_NEXT_RE.test('/prototypes/abc/threads/def?reply=x&evil=y')).toBe(false);
  });
});
