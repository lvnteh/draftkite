// tests/delivery.test.js
const path = require('path');
const os = require('os');
process.env.UPLOADS_PATH = os.tmpdir();
process.env.BASE_URL = 'http://localhost:3000';

const hasDb = !!process.env.DATABASE_URL;

const { initDb, getDb, closeDb } = require('../src/db');
const { nanoid } = require('nanoid');
const fs = require('fs');
const request = require('supertest');
const express = require('express');
const session = require('express-session');
const deliveryRouter = require('../src/routes/delivery');
const versions = require('../src/services/versions');
const storage = require('../src/services/storage');

let app, protoId, shareToken;

(hasDb ? describe : describe.skip)('delivery routes', () => {
  beforeAll(async () => {
    await initDb();
    const orgId = nanoid(12);
    await getDb().query(
      'INSERT INTO organizations (id, name, created_at) VALUES ($1,$2,$3)',
      [orgId, 'Test Org', new Date().toISOString()]);
    protoId = nanoid(12);
    shareToken = nanoid(12);

    const htmlPath = path.join(os.tmpdir(), `${protoId}.html`);
    fs.writeFileSync(htmlPath, '<!DOCTYPE html><html><head></head><body><h1>Test</h1></body></html>');

    await getDb().query(
      'INSERT INTO prototypes (id, name, filename, share_token, created_at, org_id) VALUES ($1,$2,$3,$4,$5,$6)',
      [protoId, 'Test Proto', `${protoId}.html`, shareToken, new Date().toISOString(), orgId]
    );
    await getDb().query(
      'INSERT INTO allowlist (prototype_id, email) VALUES ($1,$2)',
      [protoId, 'allowed@example.com']
    );

    app = express();
    app.use(express.urlencoded({ extended: true }));
    app.use(express.json());
    app.use(session({ secret: 'test', resave: false, saveUninitialized: false }));
    // Seed an authorized reviewer session directly. The general email-entry gate
    // (POST /p/:token/enter) was RETIRED when personal invitations shipped
    // (2026-11-30 plan, Task 0); a logged-out email can no longer open a
    // prototype. Delivery still serves /view + /raw to a session that is already
    // bound to the prototype (member "open as self", or a legacy reviewer
    // session) — this seed stands in for that session so these tests exercise the
    // delivery/version/sandbox behavior, not the retired gate.
    app.post('/__seed', (req, res) => { Object.assign(req.session, req.body); res.json({ ok: true }); });
    app.use('/p', deliveryRouter);
  });

  // Helper: an agent carrying an authorized reviewer session bound to the share
  // token's prototype (replaces the retired POST /enter flow).
  async function reviewerAgent() {
    const agent = request.agent(app);
    await agent.post('/__seed').send({ prototypeId: protoId, customerEmail: 'allowed@example.com' });
    return agent;
  }

  afterAll(async () => {
    await closeDb();
  });

  test('GET /p/:token shows the invitation-required page (general email gate retired)', async () => {
    const res = await request(app).get(`/p/${shareToken}`);
    expect(res.status).toBe(200);
    expect(res.text).toContain('personal invitation');
    // The retired email form must be gone.
    expect(res.text).not.toContain('name="email"');
    // The "Sign in" button carries a ?next back to THIS share link, so a member
    // who signs in returns to the prototype (its own org), not their default org.
    expect(res.text).toContain(`/admin/login?next=%2Fp%2F${shareToken}`);
  });

  test('GET /p/:token hands an already-bound (member-view) session straight to /view', async () => {
    // A legacy/member-view session bound to this prototype with an allowlisted
    // email is authorized: the landing route must redirect to the shell instead
    // of showing "invitation required".
    const agent = await reviewerAgent();
    const res = await agent.get(`/p/${shareToken}`).redirects(0);
    expect(res.status).toBe(302);
    expect(res.headers.location).toBe(`/p/${shareToken}/view`);
  });

  test('POST /p/:token/enter is retired (410, no email processing)', async () => {
    const res = await request(app).post(`/p/${shareToken}/enter`).send('email=allowed@example.com');
    expect(res.status).toBe(410);
  });

  test('GET /p/:token with unknown token responds 404', async () => {
    const res = await request(app).get('/p/unknowntoken123');
    expect(res.status).toBe(404);
  });

  test('GET /p/:token/view serves the published version file, not prototypes.filename', async () => {
    await initDb(); // no-op for backfill (beforeAll already ran it); kept as a guard in case this test runs standalone

    // Publish a v2 with distinct content via the real (fs-fallback) storage.
    const v2file = `${protoId}-v2.html`;
    await storage.putPrototype(v2file, '<!DOCTYPE html><html><head></head><body>PUBLISHED-V2</body></html>');
    const v = await versions.createDraft(protoId, v2file, 'v2');
    await versions.publish(protoId, v.version);

    // Establish an authorized reviewer session. HTML prototypes are served in a
    // shell iframe: /view returns the shell (pointing at /raw), and /raw returns
    // the actual published bytes. Verify the published version flows through /raw.
    const agent = await reviewerAgent();
    const viewRes = await agent.get(`/p/${shareToken}/view`);
    expect(viewRes.status).toBe(200);
    expect(viewRes.text).toContain(`/p/${shareToken}/raw`); // shell references the raw route
    expect(viewRes.text).toContain('/sdk/feedback.js');

    const rawRes = await agent.get(`/p/${shareToken}/raw`);
    expect(rawRes.status).toBe(200);
    expect(rawRes.text).toContain('PUBLISHED-V2');
    expect(rawRes.text).toContain('/sdk/frame-bridge.js'); // bridge injected, not the full SDK
  });

  test('GET /p/:token/view renders a Markdown version to sanitized, SDK-injected HTML', async () => {
    const mdFile = `${protoId}-md.md`;
    await storage.putPrototype(mdFile, '# Hello MD\n\nSome **bold** text.', 'text/markdown; charset=utf-8');
    const v = await versions.createDraft(protoId, mdFile, 'md', 'markdown');
    await versions.publish(protoId, v.version);

    const agent = await reviewerAgent();
    const res = await agent.get(`/p/${shareToken}/view`);

    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toMatch(/text\/html/);
    expect(res.text).toContain('<h1>Hello MD</h1>');
    expect(res.text).toContain('<strong>bold</strong>');
    expect(res.text).toContain('/sdk/feedback.js');
    // Markdown view is locked down with a CSP (scripts same-origin only). It must
    // still permit our injected SDK (script-src 'self') and its /api fetches
    // (connect-src 'self') — verified end-to-end in the browser.
    expect(res.headers['content-security-policy']).toBeDefined();
    expect(res.headers['content-security-policy']).toMatch(/script-src 'self'/);
  });

  test('GET /p/:token/view does NOT set the markdown CSP on an HTML prototype', async () => {
    // HTML prototypes may legitimately use inline scripts/handlers, so the strict
    // markdown CSP must not apply to them. Republish an HTML version.
    const htmlFile = `${protoId}-back-to-html.html`;
    await storage.putPrototype(htmlFile, '<!DOCTYPE html><html><head></head><body>HTML AGAIN</body></html>');
    const v = await versions.createDraft(protoId, htmlFile, 'html', 'html');
    await versions.publish(protoId, v.version);

    const agent = await reviewerAgent();
    // The shell (/view) is the TRUSTED app-origin page and carries no CSP of its
    // own. The prototype bytes live at /raw and are now isolated: they carry the
    // sandbox CSP (opaque-origin, scripts allowed) but NEVER the strict markdown
    // CSP (script-src 'self'), since HTML prototypes may run inline scripts.
    const res = await agent.get(`/p/${shareToken}/view`);
    expect(res.status).toBe(200);
    expect(res.headers['content-security-policy']).toBeUndefined();

    const rawRes = await agent.get(`/p/${shareToken}/raw`);
    expect(rawRes.status).toBe(200);
    expect(rawRes.text).toContain('HTML AGAIN');
    expect(rawRes.headers['content-security-policy']).toBe('sandbox allow-scripts allow-forms');
    expect(rawRes.headers['content-security-policy']).not.toMatch(/script-src 'self'/);
  });

  test('a draft or unknown ?version redirects to the live view (Review Focus #1)', async () => {
    // The suite has published v1 (html) earlier; v999 does not exist, so it
    // must 302 to the bare live view rather than leaking/serving anything.
    const agent = await reviewerAgent();
    const res = await agent.get(`/p/${shareToken}/view?version=999`).redirects(0);
    expect(res.status).toBe(302);
    expect(res.headers.location).toBe(`/p/${shareToken}/view`);
  });

  test('a valid published ?version serves that version', async () => {
    // Seed a dedicated published version through storage so its file is
    // guaranteed readable (the backfill v1's file was written via direct fs,
    // not storage, so it isn't a reliable target here).
    const vfile = `${protoId}-vx.html`;
    await storage.putPrototype(vfile, '<!DOCTYPE html><html><head></head><body>VERSIONED</body></html>');
    const v = await versions.createDraft(protoId, vfile, 'vx');
    await versions.setPublished(protoId, v.version);

    const agent = await reviewerAgent();
    const res = await agent.get(`/p/${shareToken}/view?version=${v.version}`);
    expect(res.status).toBe(200);
    expect(res.text).toContain(`data-version="${v.version}"`);
  });
});
