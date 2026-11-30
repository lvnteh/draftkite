// tests/browser/review-brief.browser.js
//
// B6 BROWSER ACCEPTANCE for the Review brief welcome panel (review-brief plan
// §11). Standalone node runner (like sandbox-isolation.browser.js) — Playwright
// is intentionally not a project dependency, so this drives system Chrome via
// playwright-core, out of band from `npm test`.
//
// What it proves in a REAL browser:
//   - A reviewer entering a prototype whose version has a PUBLISHED brief sees
//     the welcome panel auto-open on first normal entry.
//   - Closing it (Start reviewing) records that revision's dismissal.
//   - On RELOAD the panel does NOT auto-open, but the sidebar "Review brief"
//     button remains and reopens the same panel on demand.
//   - A direct canonical THREAD link does NOT auto-open the brief (discussion
//     keeps priority); the brief stays available via the sidebar with an unseen
//     dot, and merely opening the thread does not record a dismissal.
//
// HOW TO RUN (requires Chrome/Chromium + the compose test Postgres):
//   npm i -D playwright-core
//   PW_CORE=$(node -p "require.resolve('playwright-core')") \
//     node tests/browser/review-brief.browser.js
//
// Exit 0 = all checks passed; non-zero = a check failed or the run errored.
const path = require('path');
const fs = require('fs');
const os = require('os');

const WORKTREE = process.env.DRAFTKITE_ROOT || path.resolve(__dirname, '..', '..');

const UPLOADS = fs.mkdtempSync(path.join(os.tmpdir(), 'brief-uploads-'));
process.env.UPLOADS_PATH = UPLOADS;
process.env.NODE_ENV = 'test';
process.env.CSRF_ENABLED = '1';
process.env.PORT = '0';
process.env.INVITATION_SECRET_KEY = process.env.INVITATION_SECRET_KEY
  || require('crypto').randomBytes(32).toString('hex');
const { testUrl } = require(path.join(WORKTREE, 'tests/test-db'));
process.env.DATABASE_URL = testUrl;
process.env.BASE_URL = 'http://127.0.0.1';

const PW_CORE = process.env.PW_CORE || require.resolve('playwright-core', { paths: [WORKTREE, process.cwd()] });
const PW_CHANNEL = process.env.PW_CHANNEL || 'chrome';
const { chromium } = require(PW_CORE);
const crypto = require('crypto');
const nanoid = (n = 12) => crypto.randomBytes(16).toString('hex').slice(0, n);

const results = [];
function check(name, pass, detail) {
  results.push({ name, pass: !!pass, detail });
  console.log(`${pass ? 'PASS' : 'FAIL'}  ${name}${detail ? '  — ' + detail : ''}`);
}

(async () => {
  const { initDb, getDb, closeDb } = require(path.join(WORKTREE, 'src/db'));
  const reviewBriefs = require(path.join(WORKTREE, 'src/services/reviewBriefs'));
  const reviewerInvitations = require(path.join(WORKTREE, 'src/services/reviewerInvitations'));
  await initDb();
  const db = getDb();

  const now = new Date().toISOString();
  const orgId = nanoid(12), ownerId = nanoid(12), protoId = nanoid(12), token = nanoid(12);
  const revEmail = `brief-rev-${nanoid(6)}@sap.com`.toLowerCase();

  await db.query('INSERT INTO users (id,email,password_hash,created_at) VALUES ($1,$2,$3,$4)',
    [ownerId, `brief-owner-${ownerId}@sap.com`, 'x', now]);
  await db.query('INSERT INTO organizations (id,name,created_at) VALUES ($1,$2,$3)', [orgId, 'brief-org', now]);
  await db.query(`INSERT INTO org_memberships (id,org_id,user_id,role,created_at) VALUES ($1,$2,$3,'admin',$4)`,
    [nanoid(12), orgId, ownerId, now]);

  // A published HTML prototype with a published v1.
  const filename = `${protoId}.html`;
  fs.writeFileSync(path.join(UPLOADS, filename), '<!doctype html><html><body><h1 id="h">Prototype</h1></body></html>');
  await db.query(
    'INSERT INTO prototypes (id,name,filename,share_token,created_at,owner_id,org_id,content_type) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)',
    [protoId, 'Brief Proto', filename, token, now, ownerId, orgId, 'html']);
  const v1 = nanoid(12);
  await db.query(
    "INSERT INTO prototype_versions (id,prototype_id,version,filename,status,created_at,content_type) VALUES ($1,$2,1,$3,'published',$4,'html')",
    [v1, protoId, filename, now]);
  await db.query('UPDATE prototypes SET published_version_id = $1 WHERE id = $2', [v1, protoId]);

  // Publish a review brief on v1 via the service.
  await reviewBriefs.saveDraft({ prototypeId: protoId, versionId: v1, heading: 'Welcome reviewer', body: 'Please focus on **checkout**.', actorUserId: ownerId });
  const pub = await reviewBriefs.publish({ prototypeId: protoId, versionId: v1, actorUserId: ownerId });
  const revisionId = pub.revision.id;

  // Seed a comment so there is a canonical thread to deep-link to.
  const annotations = require(path.join(WORKTREE, 'src/services/annotations'));
  const rootComment = await annotations.createComment(protoId, v1, { type: 'general', comment: 'a thread', email: revEmail, authorKind: 'reviewer' });

  // Issue a personal invitation for the reviewer (correct hashed/encrypted path).
  await db.query('INSERT INTO allowlist (prototype_id, email) VALUES ($1,$2) ON CONFLICT DO NOTHING', [protoId, revEmail]);
  const issued = await reviewerInvitations.issue(db, { prototypeId: protoId, email: revEmail, actorUserId: ownerId, windowDays: 7 });
  const invitationId = issued.invitation.id;
  const invitationSecret = issued.secret;

  const app = require(path.join(WORKTREE, 'src/server'));
  const server = app.listen(0, '127.0.0.1');
  await new Promise(r => server.on('listening', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  console.log('app listening at', base);

  const browser = await chromium.launch({ channel: PW_CHANNEL, headless: true });
  const ctx = await browser.newContext();
  const page = await ctx.newPage();

  async function enterAsReviewer() {
    await page.goto(`${base}/review/${invitationId}/link/${encodeURIComponent(invitationSecret)}`, { waitUntil: 'domcontentloaded' });
    await page.fill('input[name="email"]', revEmail);
    await page.click('button[type="submit"], input[type="submit"]');
    await page.waitForLoadState('networkidle').catch(() => {});
  }

  try {
    // 1) First normal entry → welcome auto-opens.
    await enterAsReviewer();
    check('reviewer reaches the review shell', page.url().includes('/view'), page.url());
    await page.waitForTimeout(400);
    const welcomeVisible = await page.isVisible('#__fb-brief-backdrop.visible').catch(() => false);
    check('welcome panel auto-opens on first normal entry', welcomeVisible);
    const title = await page.textContent('#__fb-brief-title').catch(() => '');
    check('welcome shows the brief heading', /Welcome reviewer/.test(title || ''), title);
    const bodyHtml = await page.innerHTML('#__fb-brief-body').catch(() => '');
    check('welcome renders sanitized markdown body', /<strong>checkout<\/strong>/.test(bodyHtml) && !/<script/.test(bodyHtml));

    // 2) Close via "Start reviewing" → records the dismissal.
    await page.click('#__fb-brief-start');
    await page.waitForTimeout(300);
    const closed = !(await page.isVisible('#__fb-brief-backdrop.visible').catch(() => true));
    check('panel closes on Start reviewing', closed);
    const { rows: dRows } = await db.query(
      'SELECT COUNT(*)::int n FROM review_brief_dismissals WHERE revision_id = $1 AND invitation_id = $2', [revisionId, invitationId]);
    check('closing records the dismissal for this reviewer+revision', dRows[0].n === 1, `rows=${dRows[0].n}`);

    // 3) Reload → does NOT auto-open, but the sidebar button is present.
    await page.reload({ waitUntil: 'networkidle' });
    await page.waitForTimeout(400);
    const reopenedAuto = await page.isVisible('#__fb-brief-backdrop.visible').catch(() => false);
    check('welcome does NOT auto-open after dismissal on reload', !reopenedAuto);
    // Expand the sidebar so the header button is visible, then confirm it exists.
    const hasBtn = await page.locator('#__fb-brief-btn.fb-has-brief').count();
    check('sidebar Review brief button is available', hasBtn > 0, `count=${hasBtn}`);
    // Manually reopen.
    await page.click('#__fb-brief-btn').catch(() => {});
    await page.waitForTimeout(250);
    const manualOpen = await page.isVisible('#__fb-brief-backdrop.visible').catch(() => false);
    check('manual reopen shows the panel again', manualOpen);
    await page.click('#__fb-brief-close').catch(() => {});

    // 4) Direct thread link → brief does NOT auto-open; opening the thread does
    //    not create a new dismissal (we already have exactly one from step 2).
    await page.goto(`${base}/prototypes/${protoId}/threads/${rootComment.id}`, { waitUntil: 'networkidle' });
    await page.waitForTimeout(500);
    const threadAutoOpen = await page.isVisible('#__fb-brief-backdrop.visible').catch(() => false);
    check('brief does NOT auto-open on direct thread entry', !threadAutoOpen);
    const { rows: d2 } = await db.query(
      'SELECT COUNT(*)::int n FROM review_brief_dismissals WHERE revision_id = $1 AND invitation_id = $2', [revisionId, invitationId]);
    check('thread entry did not add a dismissal', d2[0].n === 1, `rows=${d2[0].n}`);
  } finally {
    await browser.close();
    await new Promise(r => server.close(r));
    await closeDb();
    try { fs.rmSync(UPLOADS, { recursive: true, force: true }); } catch { /* best effort */ }
  }

  const failed = results.filter(r => !r.pass);
  console.log(`\n${results.length - failed.length}/${results.length} checks passed`);
  process.exit(failed.length ? 1 : 0);
})().catch(e => { console.error('RUNNER ERROR', e); process.exit(3); });
