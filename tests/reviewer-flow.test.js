// tests/reviewer-flow.test.js
// End-to-end HTTP acceptance tests for the personal reviewer invitation flow
// (plan §10). Drives the real server app: gate render + security headers,
// wrong-email denial, exact-email entry → grant → clean view, scanner safety,
// repeat visit / second browser, replace/revoke/expire effects, legacy-same-email
// cannot edit an invited reviewer's comment, CSRF enforcement, direct-raw bypass,
// and the invitation-key-missing failure.
//
// INVITATION_SECRET_KEY is provided by jest.setup-env.js. Set UPLOADS_PATH before
// requiring src so storage's fs fallback has a writable dir.
const os = require('os');
process.env.UPLOADS_PATH = os.tmpdir();
process.env.BASE_URL = 'http://localhost:3000';

const hasDb = !!process.env.DATABASE_URL;

const { initDb, getDb, closeDb } = require('../src/db');
const { nanoid } = require('nanoid');
const request = require('supertest');
const express = require('express');
const session = require('express-session');
const apiRouter = require('../src/routes/api');
const ri = require('../src/services/reviewerInvitations');
const storage = require('../src/services/storage');
const versions = require('../src/services/versions');
const config = require('../src/config');

let app;

// Seed an org + published HTML prototype; returns { orgId, protoId }.
async function seedPublishedProto() {
  const now = new Date().toISOString();
  const orgId = nanoid(12);
  await getDb().query('INSERT INTO organizations (id,name,created_at) VALUES ($1,$2,$3)', [orgId, 'Org', now]);
  const protoId = nanoid(12);
  const file = `${protoId}.html`;
  await storage.putPrototype(file, '<!DOCTYPE html><html><head></head><body><h1>REVIEW CONTENT</h1></body></html>');
  await getDb().query(
    'INSERT INTO prototypes (id,name,filename,share_token,created_at,org_id,content_type) VALUES ($1,$2,$3,$4,$5,$6,$7)',
    [protoId, 'Proto', file, nanoid(12), now, orgId, 'html']);
  const v = await versions.createDraft(protoId, file, 'v1');
  await versions.publish(protoId, v.version);
  return { orgId, protoId };
}

async function makeInvite(protoId, email) {
  return ri.addReviewerAndIssue({ prototypeId: protoId, email });
}

// Read the reviewer-session CSRF token stashed in the gate HTML hidden field.
function csrfFromGate(html) {
  const m = html.match(/name="_csrf" value="([^"]+)"/);
  return m ? m[1] : null;
}

(hasDb ? describe : describe.skip)('reviewer invitation HTTP flow', () => {
  beforeAll(async () => {
    await initDb();
    app = require('../src/server');
  });
  afterAll(async () => { await closeDb(); });

  describe('gate', () => {
    test('GET gate for a valid link renders the email gate with no-store + no-referrer', async () => {
      const { protoId } = await seedPublishedProto();
      const { invitation, secret } = await makeInvite(protoId, 'alice@sap.com');
      const res = await request(app).get(`/review/${invitation.id}/link/${secret}`);
      expect(res.status).toBe(200);
      expect(res.text).toMatch(/Confirm your email|invited to review/i);
      expect(res.headers['cache-control']).toBe('no-store');
      expect(res.headers['referrer-policy']).toBe('no-referrer');
      // the gate posts to the enter endpoint
      expect(res.text).toContain(`/review/${invitation.id}/link/`);
    });

    test('GET gate for a wrong secret shows the unavailable page (404), not the gate', async () => {
      const { protoId } = await seedPublishedProto();
      const { invitation } = await makeInvite(protoId, 'bob@sap.com');
      const res = await request(app).get(`/review/${invitation.id}/link/not-the-secret`);
      expect(res.status).toBe(404);
      expect(res.text).not.toMatch(/name="email"/);
      expect(res.text).toMatch(/isn't available|not available|expired|withdrawn/i);
    });

    test('GET gate for an unknown invitation id is 404', async () => {
      const res = await request(app).get(`/review/nonexistent/link/whatever`);
      expect(res.status).toBe(404);
    });
  });

  describe('scanner / preview safety', () => {
    test('a bare GET (and HEAD) does NOT set first_opened_at and leaves the link usable', async () => {
      const { protoId } = await seedPublishedProto();
      const { invitation, secret } = await makeInvite(protoId, 'scan@sap.com');
      await request(app).get(`/review/${invitation.id}/link/${secret}`);
      await request(app).head(`/review/${invitation.id}/link/${secret}`);
      const { rows } = await getDb().query('SELECT first_opened_at FROM reviewer_invitations WHERE id = $1', [invitation.id]);
      expect(rows[0].first_opened_at).toBeNull();
      // the link is still usable afterward
      expect(await ri.findUsableBySecret(invitation.id, secret)).toBeTruthy();
    });
  });

  describe('entry', () => {
    test('wrong email is denied (gate re-rendered, no redirect) and no grant is created', async () => {
      const { protoId } = await seedPublishedProto();
      const { invitation, secret } = await makeInvite(protoId, 'carol@sap.com');
      const agent = request.agent(app);
      // establish the reviewer session + grab csrf (not enforced in test, but harmless)
      await agent.get(`/review/${invitation.id}/link/${secret}`);
      const res = await agent.post(`/review/${invitation.id}/link/${secret}/enter`)
        .type('form').send({ email: 'someoneelse@sap.com' });
      expect(res.status).toBe(200); // gate re-rendered, not a 302
      expect(res.text).toMatch(/doesn't match|does not match/i);
      // no grant materialized
      const after = await agent.get(`/review/${invitation.id}/view`);
      expect(after.status).toBe(403);
    });

    test('exact email entry establishes a grant and redirects to a clean (secret-free) view', async () => {
      const { protoId } = await seedPublishedProto();
      const { invitation, secret } = await makeInvite(protoId, 'dave@sap.com');
      const agent = request.agent(app);
      await agent.get(`/review/${invitation.id}/link/${secret}`);
      const res = await agent.post(`/review/${invitation.id}/link/${secret}/enter`)
        .type('form').send({ email: 'dave@sap.com' }).redirects(0);
      expect(res.status).toBe(302);
      expect(res.headers.location).toBe(`/review/${invitation.id}/view`);
      expect(res.headers.location).not.toContain(secret);
      // first_opened_at set now
      const { rows } = await getDb().query('SELECT first_opened_at FROM reviewer_invitations WHERE id = $1', [invitation.id]);
      expect(rows[0].first_opened_at).not.toBeNull();
      // the clean view works and serves the content via the shell → /raw
      const view = await agent.get(`/review/${invitation.id}/view`);
      expect(view.status).toBe(200);
      expect(view.text).toContain(`/review/${invitation.id}/raw`);
      expect(view.text).not.toContain(secret);
      const raw = await agent.get(`/review/${invitation.id}/raw`);
      expect(raw.status).toBe(200);
      expect(raw.text).toContain('REVIEW CONTENT');
      expect(raw.headers['content-security-policy']).toBe('sandbox allow-scripts allow-forms');
    });

    test('email entry is case/space-insensitive (normalized) and matches the exact invitee', async () => {
      const { protoId } = await seedPublishedProto();
      const { invitation, secret } = await makeInvite(protoId, 'eve@sap.com');
      const agent = request.agent(app);
      await agent.get(`/review/${invitation.id}/link/${secret}`);
      const res = await agent.post(`/review/${invitation.id}/link/${secret}/enter`)
        .type('form').send({ email: '  EVE@SAP.com  ' }).redirects(0);
      expect(res.status).toBe(302);
    });
  });

  describe('reuse: repeat visit + second browser', () => {
    test('a valid session skips re-entry; a fresh browser re-enters with the same active link', async () => {
      const { protoId } = await seedPublishedProto();
      const { invitation, secret } = await makeInvite(protoId, 'frank@sap.com');

      const a = request.agent(app);
      await a.get(`/review/${invitation.id}/link/${secret}`);
      await a.post(`/review/${invitation.id}/link/${secret}/enter`).type('form').send({ email: 'frank@sap.com' });
      expect((await a.get(`/review/${invitation.id}/view`)).status).toBe(200); // repeat visit, still in
      expect((await a.get(`/review/${invitation.id}/view`)).status).toBe(200);

      const b = request.agent(app); // second browser
      await b.get(`/review/${invitation.id}/link/${secret}`);
      await b.post(`/review/${invitation.id}/link/${secret}/enter`).type('form').send({ email: 'frank@sap.com' });
      expect((await b.get(`/review/${invitation.id}/view`)).status).toBe(200);
      // both still valid
      expect((await a.get(`/review/${invitation.id}/view`)).status).toBe(200);
    });
  });

  describe('invited-reviewer comments', () => {
    test('an entered reviewer can comment; the comment is authored invited_reviewer with the stable id', async () => {
      const { protoId } = await seedPublishedProto();
      const { invitation, secret } = await makeInvite(protoId, 'grace@sap.com');
      const agent = request.agent(app);
      await agent.get(`/review/${invitation.id}/link/${secret}`);
      await agent.post(`/review/${invitation.id}/link/${secret}/enter`).type('form').send({ email: 'grace@sap.com' });
      const res = await agent.post('/api/comments').send({ prototypeId: protoId, type: 'general', comment: 'nice work' });
      expect(res.status).toBe(201);
      const { rows } = await getDb().query('SELECT author_kind, author_invitation_id, email FROM comments WHERE id = $1', [res.body.id]);
      expect(rows[0].author_kind).toBe('invited_reviewer');
      expect(rows[0].author_invitation_id).toBe(invitation.id);
      expect(rows[0].email).toBe('grace@sap.com');
    });

    test('a legacy email-entry session with the SAME email cannot edit the invited reviewer\'s comment', async () => {
      const { protoId } = await seedPublishedProto();
      const { invitation, secret } = await makeInvite(protoId, 'heidi@sap.com');
      // invited reviewer posts a comment
      const invited = request.agent(app);
      await invited.get(`/review/${invitation.id}/link/${secret}`);
      await invited.post(`/review/${invitation.id}/link/${secret}/enter`).type('form').send({ email: 'heidi@sap.com' });
      const c = await invited.post('/api/comments').send({ prototypeId: protoId, type: 'general', comment: 'owned by invited' });
      expect(c.status).toBe(201);
      const commentId = c.body.id;

      // The general /p/:token/enter email-entry route is RETIRED (Task 0 entry
      // policy) — it returns 410 and binds no session, so a logged-out legacy
      // email-entry can no longer even exist.
      const { rows: pr } = await getDb().query('SELECT share_token FROM prototypes WHERE id = $1', [protoId]);
      const retired = await request(app).post(`/p/${pr[0].share_token}/enter`).type('form').send({ email: 'heidi@sap.com' });
      expect(retired.status).toBe(410);

      // Core invariant regardless: a LEGACY reviewer-kind session (same email, the
      // pre-invitations author model) must NOT be able to edit an invited
      // reviewer's comment — author_kind differs ('reviewer' vs 'invited_reviewer').
      // Simulate that legacy session directly against the api router.
      const legacyApp = express();
      legacyApp.use(express.json());
      legacyApp.use(session({ secret: 'legacy', resave: false, saveUninitialized: false }));
      legacyApp.use((req, _res, next) => { req.session.customerEmail = 'heidi@sap.com'; req.session.prototypeId = protoId; next(); });
      legacyApp.use('/api', apiRouter);
      const edit = await request(legacyApp).patch(`/api/comments/${commentId}`).send({ comment: 'HACKED by legacy' });
      expect(edit.status).toBe(403);
      const { rows } = await getDb().query('SELECT comment FROM comments WHERE id = $1', [commentId]);
      expect(rows[0].comment).toBe('owned by invited');
    });

    test('own-comment edit rights survive a link replace (stable author id)', async () => {
      const { protoId } = await seedPublishedProto();
      const { invitation, secret } = await makeInvite(protoId, 'ivan@sap.com');
      const agent = request.agent(app);
      await agent.get(`/review/${invitation.id}/link/${secret}`);
      await agent.post(`/review/${invitation.id}/link/${secret}/enter`).type('form').send({ email: 'ivan@sap.com' });
      const c = await agent.post('/api/comments').send({ prototypeId: protoId, type: 'general', comment: 'first' });
      expect(c.status).toBe(201);

      // admin replaces the link; reviewer re-enters with the new link
      const cur = await ri.getById(invitation.id);
      const { path: newPath } = await ri.replace({ invitationId: invitation.id, prototypeId: protoId, actorUserId: null, expectedRevision: cur.row_revision });
      const newSecret = newPath.split('/').pop();
      await agent.get(`/review/${invitation.id}/link/${newSecret}`);
      await agent.post(`/review/${invitation.id}/link/${newSecret}/enter`).type('form').send({ email: 'ivan@sap.com' });
      // still the same stable author → can edit own recent comment
      const edit = await agent.patch(`/api/comments/${c.body.id}`).send({ comment: 'edited after replace' });
      expect(edit.status).toBe(200);
    });
  });

  describe('lifecycle effects on live sessions', () => {
    test('replace while a reviewer has it open: old grant denied next request, new link works', async () => {
      const { protoId } = await seedPublishedProto();
      const { invitation, secret } = await makeInvite(protoId, 'judy@sap.com');
      const agent = request.agent(app);
      await agent.get(`/review/${invitation.id}/link/${secret}`);
      await agent.post(`/review/${invitation.id}/link/${secret}/enter`).type('form').send({ email: 'judy@sap.com' });
      expect((await agent.get(`/review/${invitation.id}/view`)).status).toBe(200);

      const cur = await ri.getById(invitation.id);
      const { path: newPath } = await ri.replace({ invitationId: invitation.id, prototypeId: protoId, actorUserId: null, expectedRevision: cur.row_revision });
      // old grant denied on the next request
      expect((await agent.get(`/review/${invitation.id}/view`)).status).toBe(403);
      // old secret no longer renders a gate
      expect((await request(app).get(`/review/${invitation.id}/link/${secret}`)).status).toBe(404);
      // new link works
      const newSecret = newPath.split('/').pop();
      expect((await request(app).get(`/review/${invitation.id}/link/${newSecret}`)).status).toBe(200);
    });

    test('revoke stops both the live session and the link', async () => {
      const { protoId } = await seedPublishedProto();
      const { invitation, secret } = await makeInvite(protoId, 'ken@sap.com');
      const agent = request.agent(app);
      await agent.get(`/review/${invitation.id}/link/${secret}`);
      await agent.post(`/review/${invitation.id}/link/${secret}/enter`).type('form').send({ email: 'ken@sap.com' });
      expect((await agent.get(`/review/${invitation.id}/view`)).status).toBe(200);
      await ri.revoke({ invitationId: invitation.id, prototypeId: protoId, actorUserId: null });
      expect((await agent.get(`/review/${invitation.id}/view`)).status).toBe(403);
      expect((await agent.post('/api/comments').send({ prototypeId: protoId, type: 'general', comment: 'x' })).status).toBe(403);
      expect((await request(app).get(`/review/${invitation.id}/link/${secret}`)).status).toBe(404);
    });

    test('an expired invitation denies the view and the comment API; extend lets the SAME link enter again', async () => {
      const { protoId } = await seedPublishedProto();
      const { invitation, secret } = await makeInvite(protoId, 'lee@sap.com');
      const agent = request.agent(app);
      await agent.get(`/review/${invitation.id}/link/${secret}`);
      await agent.post(`/review/${invitation.id}/link/${secret}/enter`).type('form').send({ email: 'lee@sap.com' });
      // force the invitation into the past
      await getDb().query('UPDATE reviewer_invitations SET expires_at = $1 WHERE id = $2',
        [new Date(Date.now() - 60000).toISOString(), invitation.id]);
      expect((await agent.get(`/review/${invitation.id}/view`)).status).toBe(403);
      expect((await agent.post('/api/comments').send({ prototypeId: protoId, type: 'general', comment: 'x' })).status).toBe(403);
      // the expired link can't even render a gate
      expect((await request(app).get(`/review/${invitation.id}/link/${secret}`)).status).toBe(404);

      // extend → the same secret enters again (fresh session)
      const cur = await ri.getById(invitation.id);
      await ri.extend({ invitationId: invitation.id, prototypeId: protoId, actorUserId: null,
        expiresAt: new Date(Date.now() + 86400000).toISOString(), expectedRevision: cur.row_revision });
      const agent2 = request.agent(app);
      expect((await agent2.get(`/review/${invitation.id}/link/${secret}`)).status).toBe(200);
      const enter = await agent2.post(`/review/${invitation.id}/link/${secret}/enter`).type('form').send({ email: 'lee@sap.com' }).redirects(0);
      expect(enter.status).toBe(302);
    });
  });

  describe('bypass attempts', () => {
    test('direct /view or /raw without a grant is denied (not an alternate bearer)', async () => {
      const { protoId } = await seedPublishedProto();
      const { invitation } = await makeInvite(protoId, 'max@sap.com');
      // no entry at all
      expect((await request(app).get(`/review/${invitation.id}/view`)).status).toBe(403);
      expect((await request(app).get(`/review/${invitation.id}/raw`)).status).toBe(403);
      // content never leaked
      const raw = await request(app).get(`/review/${invitation.id}/raw`);
      expect(raw.text).not.toContain('REVIEW CONTENT');
    });

    test('a comment POST with no reviewer session is 403, and a forged author field is ignored', async () => {
      const { protoId } = await seedPublishedProto();
      await makeInvite(protoId, 'nina@sap.com');
      // no session → forbidden
      const res = await request(app).post('/api/comments')
        .send({ prototypeId: protoId, type: 'general', comment: 'anon', author_kind: 'account', author_invitation_id: 'forged' });
      expect(res.status).toBe(403);
    });

    test('an opaque-origin (sandboxed prototype) comment POST is rejected', async () => {
      const { protoId } = await seedPublishedProto();
      const { invitation, secret } = await makeInvite(protoId, 'opa@sap.com');
      const agent = request.agent(app);
      await agent.get(`/review/${invitation.id}/link/${secret}`);
      await agent.post(`/review/${invitation.id}/link/${secret}/enter`).type('form').send({ email: 'opa@sap.com' });
      const res = await agent.post('/api/comments').set('Origin', 'null')
        .send({ prototypeId: protoId, type: 'general', comment: 'from sandbox' });
      expect(res.status).toBe(403);
    });
  });

  describe('CSRF enforcement (focused)', () => {
    let prev;
    beforeAll(() => { prev = process.env.CSRF_ENABLED; process.env.CSRF_ENABLED = '1'; });
    afterAll(() => { if (prev === undefined) delete process.env.CSRF_ENABLED; else process.env.CSRF_ENABLED = prev; });

    test('POST enter without the reviewer CSRF token is 403; with it, it succeeds', async () => {
      const { protoId } = await seedPublishedProto();
      const { invitation, secret } = await makeInvite(protoId, 'otto@sap.com');
      const agent = request.agent(app);
      const gate = await agent.get(`/review/${invitation.id}/link/${secret}`);
      const token = csrfFromGate(gate.text);
      expect(token).toBeTruthy();

      // missing token → 403
      const bad = await agent.post(`/review/${invitation.id}/link/${secret}/enter`).type('form').send({ email: 'otto@sap.com' });
      expect(bad.status).toBe(403);

      // with token → 302
      const good = await agent.post(`/review/${invitation.id}/link/${secret}/enter`)
        .type('form').send({ email: 'otto@sap.com', _csrf: token }).redirects(0);
      expect(good.status).toBe(302);
    });

    test('POST comment without a CSRF token is 403; with the reviewer token it is accepted', async () => {
      const { protoId } = await seedPublishedProto();
      const { invitation, secret } = await makeInvite(protoId, 'pat@sap.com');
      const agent = request.agent(app);
      const gate = await agent.get(`/review/${invitation.id}/link/${secret}`);
      const token = csrfFromGate(gate.text);
      await agent.post(`/review/${invitation.id}/link/${secret}/enter`).type('form').send({ email: 'pat@sap.com', _csrf: token });

      const bad = await agent.post('/api/comments').send({ prototypeId: protoId, type: 'general', comment: 'no token' });
      expect(bad.status).toBe(403);

      const good = await agent.post('/api/comments').set('x-csrf-token', token)
        .send({ prototypeId: protoId, type: 'general', comment: 'with token' });
      expect(good.status).toBe(201);
    });
  });

  describe('invitation key missing', () => {
    test('issuance fails clearly (no silent rotation / secret exposure) when the key is unset', async () => {
      const { protoId } = await seedPublishedProto();
      // temporarily blank the key at the config object (config captured it at load)
      const saved = config.invitationSecretKey;
      config.invitationSecretKey = '';
      try {
        await expect(ri.addReviewerAndIssue({ prototypeId: protoId, email: 'quinn@sap.com' }))
          .rejects.toMatchObject({ code: 'INVITATION_KEY' });
        // no invitation row was created
        const { rows } = await getDb().query('SELECT 1 FROM reviewer_invitations WHERE prototype_id = $1 AND email = $2', [protoId, 'quinn@sap.com']);
        expect(rows.length).toBe(0);
      } finally {
        config.invitationSecretKey = saved;
      }
    });
  });
});
