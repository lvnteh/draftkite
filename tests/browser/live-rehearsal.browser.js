// tests/browser/live-rehearsal.browser.js
/* global document, getComputedStyle, closeShot -- used inside page.evaluate / waitForFunction callbacks */
//
// FULL-UI rehearsal of the first live test, in a real Chrome:
//   admin signs up → creates org → uploads prototype A (v1), uploads + publishes
//   A v2, uploads prototype B → adds 5 reviewers to each via Settings → copies
//   each personal link. Each reviewer (own browser context) opens the link,
//   unlocks with their email, enables screenshots, comments on A v2 (live),
//   switches to A v1 and comments, then comments on B. Admin then sees every
//   comment with its version + screenshot (UI + screenshot endpoint) and an
//   agent reads them via /api/v2.
//
// HOW TO RUN (system Chrome + compose test Postgres):
//   PW_CORE=/path/to/node_modules/playwright-core node tests/browser/live-rehearsal.browser.js
const path = require('path');
const fs = require('fs');
const os = require('os');
const crypto = require('crypto');

const ROOT = path.resolve(__dirname, '..', '..');
const UPLOADS = fs.mkdtempSync(path.join(os.tmpdir(), 'rehearsal-uploads-'));
process.env.UPLOADS_PATH = UPLOADS;
process.env.NODE_ENV = 'test';
process.env.CSRF_ENABLED = '1';
process.env.PORT = '0';
process.env.INVITATION_SECRET_KEY = process.env.INVITATION_SECRET_KEY || crypto.randomBytes(32).toString('hex');
const { testUrl } = require(path.join(ROOT, 'tests/test-db'));
process.env.DATABASE_URL = testUrl;

const { chromium } = require(process.env.PW_CORE || 'playwright-core');
const HEADED = !!process.env.HEADED;
const rnd = () => crypto.randomBytes(3).toString('hex');

const results = [];
function check(name, pass, detail) {
  results.push({ name, pass: !!pass });
  console.log(`${pass ? 'PASS' : 'FAIL'}  ${name}${detail ? '  — ' + detail : ''}`);
}

const PROTO_HTML = (title, color) => `<!doctype html><html><head><title>${title}</title>
<style>body{font-family:sans-serif;margin:0;background:${color}} .hero{padding:80px 40px} button{font-size:20px;padding:12px 24px}</style></head>
<body><div class="hero"><h1 id="h">${title}</h1><p>Some copy to review.</p><button id="cta">Buy now</button></div></body></html>`;

(async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rehearsal-files-'));
  const fileA1 = path.join(tmp, 'checkout-v1.html'); fs.writeFileSync(fileA1, PROTO_HTML('Checkout v1', '#fde68a'));
  const fileA2 = path.join(tmp, 'checkout-v2.html'); fs.writeFileSync(fileA2, PROTO_HTML('Checkout v2', '#bbf7d0'));
  const fileB = path.join(tmp, 'onboarding.html'); fs.writeFileSync(fileB, PROTO_HTML('Onboarding', '#bfdbfe'));

  const { closeDb, getDb, initDb } = require(path.join(ROOT, 'src/db'));
  await initDb();
  const app = require(path.join(ROOT, 'src/server'));
  const server = app.listen(0, '127.0.0.1');
  await new Promise(r => server.on('listening', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  console.log('app at', base, 'uploads', UPLOADS);

  const browser = await chromium.launch({
    channel: 'chrome', headless: !HEADED,
    args: ['--auto-accept-this-tab-capture', '--use-fake-ui-for-media-stream', '--auto-select-desktop-capture-source=Checkout'],
  });
  const consoleErrors = [];
  const watch = (page, who) => {
    page.on('pageerror', e => consoleErrors.push(`${who}: ${e.message}`));
    page.on('console', m => { if (m.type() === 'error') consoleErrors.push(`${who}: ${m.text()}`); });
  };

  const adminEmail = `owner-${rnd()}@sap.com`;
  const reviewers = [1, 2, 3, 4, 5].map(i => `reviewer${i}-${rnd()}@gmail.com`);
  const admin = await browser.newContext({ viewport: { width: 1400, height: 900 } });
  const ap = await admin.newPage(); watch(ap, 'admin');

  try {
    // ── Admin: sign up + org ────────────────────────────────────────────
    await ap.goto(`${base}/admin/signup`);
    await ap.fill('#e', adminEmail); await ap.fill('#p', 'Rehearsal-pass-123'); await ap.fill('#c', 'Rehearsal-pass-123');
    await Promise.all([ap.waitForNavigation(), ap.click('button[type=submit]')]);
    if (!/home/.test(ap.url())) await ap.goto(`${base}/admin/home`);
    await ap.fill('input[name=name]', 'Rehearsal Org');
    await Promise.all([ap.waitForNavigation(), ap.click('button:has-text("Create organization")')]);
    check('admin signed up and created org', /\/admin\/orgs\//.test(ap.url()), ap.url());
    const orgPath = ap.url().match(/\/admin\/orgs\/[^/]+/)[0];

    // ── Admin: upload a prototype through the dashboard panel ──────────
    async function uploadPrototype(name, file) {
      await ap.goto(`${base}${orgPath}/prototypes`);
      await ap.click('#upload-trigger');
      await ap.fill('#proto-name', name);
      await ap.setInputFiles('#proto-file', file);
      await ap.click('#submit-btn');
      await ap.waitForSelector('#add-reviewers-btn:not([hidden])', { timeout: 10000 });
      const href = await ap.getAttribute('#add-reviewers-btn', 'href');
      const id = href.match(/prototypes\/([^/?#]+)/)[1];
      check(`uploaded "${name}"`, !!id, href);
      return id;
    }
    async function openTab(id, tab) {
      await ap.goto(`${base}${orgPath}/prototypes/${id}`);
      await ap.click(`.tab[data-tab="${tab}"]`);
    }
    async function addReviewers(id) {
      await openTab(id, 'settings');
      const links = {};
      for (const email of reviewers) {
        const prev = await ap.inputValue('#ri-link-value');
        await ap.fill('#ri-email', email);
        await ap.click('button:has-text("Add reviewer")');
        await ap.waitForFunction(p => { const v = document.getElementById('ri-link-value').value; return v && v !== p; }, prev, { timeout: 8000 });
        links[email] = await ap.inputValue('#ri-link-value');
      }
      const uniq = new Set(Object.values(links)).size;
      check(`5 unique reviewer links for ${id}`, uniq === 5, Object.values(links)[0]);
      await ap.waitForTimeout(500);
      const rows = await ap.locator('#ri-body tr').count();
      check(`reviewer table lists 5 rows for ${id}`, rows === 5, `rows=${rows}`);
      return links;
    }

    const protoA = await uploadPrototype('Checkout', fileA1);
    // v2 via Versions tab, then publish it.
    await openTab(protoA, 'versions');
    await ap.setInputFiles('#version-file', fileA2);
    await ap.click('#version-upload-btn');
    await ap.waitForSelector('#versions-body button:has-text("Publish")', { timeout: 8000 });
    check('v2 upload lands as a draft with a Publish button', true);
    await ap.click('#versions-body button:has-text("Publish")');
    await ap.click('#modal-confirm');
    await ap.waitForTimeout(800);
    const { rows: vrows } = await getDb().query('SELECT version,status FROM prototype_versions WHERE prototype_id=$1 ORDER BY version', [protoA]);
    check('A has v1 + v2 published', vrows.length === 2 && vrows.every(v => v.status === 'published'), JSON.stringify(vrows));

    const protoB = await uploadPrototype('Onboarding', fileB);
    const linksA = await addReviewers(protoA);
    const linksB = await addReviewers(protoB);

    // ── Reviewers ──────────────────────────────────────────────────────
    async function ensureScreenshots(p) {
      const promptVisible = await p.isVisible('#__fb-shot-prompt-enable').catch(() => false);
      if (promptVisible) { await p.click('#__fb-shot-prompt-enable'); }
      else {
        const label = (await p.textContent('#__fb-shot-label').catch(() => '')) || '';
        if (/enable/i.test(label)) await p.click('#__fb-shot-btn');
      }
      await p.waitForFunction(() => !!document.getElementById('__fb-shot-video'), null, { timeout: 8000 });
      await p.waitForTimeout(600); // let frames arrive
    }
    async function placeComment(p, text, target) {
      const commentBtn = p.locator('.fb-mode-btn[data-mode="comment"]');
      if (!(await commentBtn.evaluate(b => b.classList.contains('active-comment') || document.body.classList.contains('__fb-comment-mode')))) {
        await commentBtn.click();
      }
      await ensureScreenshots(p);
      await p.frameLocator('#__fb-proto-frame').locator(target).click();
      await p.waitForSelector('#__fb-draft-textarea', { state: 'visible', timeout: 8000 });
      await p.fill('#__fb-draft-textarea', text);
      const resp = p.waitForResponse(r => r.url().endsWith('/api/comments') && r.request().method() === 'POST');
      await p.click('#__fb-draft-submit');
      const r = await resp;
      const pd = r.request().postDataJSON() || {};
      const vstate = await p.evaluate(() => { const v = document.getElementById('__fb-shot-video'); return v ? `${v.videoWidth}x${v.videoHeight} rs=${v.readyState}` : 'no-video'; });
      if (process.env.DEBUG) console.log(`   [debug] ${text.slice(0, 22)} sent screenshot=${!!pd.screenshot} video=${vstate} shotLabel=${await p.textContent('#__fb-shot-label').catch(() => '?')}`);
      const body = await r.json().catch(() => ({}));
      return { status: r.status(), body };
    }
    async function enter(p, link, email) {
      await p.goto(link);
      await p.fill('input[name="email"]', email);
      await Promise.all([p.waitForNavigation(), p.click('button[type="submit"]')]);
      await p.waitForSelector('#__fb-toolbar', { timeout: 10000 });
    }

    let posted = 0;
    for (const [i, email] of reviewers.entries()) {
      const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
      const p = await ctx.newPage(); watch(p, `reviewer${i + 1}`);

      // Wrong email first (only reviewer 1) — must not unlock.
      if (i === 0) {
        await p.goto(linksA[email]);
        await p.fill('input[name="email"]', reviewers[1]);
        await p.click('button[type="submit"]');
        await p.waitForLoadState('networkidle');
        check('wrong email does not unlock the link', !(await p.$('#__fb-toolbar')), p.url());
      }

      await enter(p, linksA[email], email);
      check(`reviewer${i + 1} unlocked Checkout`, /\/view/.test(p.url()), p.url());
      const hasSwitcher = await p.$('#__fb-version-switcher');
      check(`reviewer${i + 1} sees version switcher`, !!hasSwitcher);

      let r = await placeComment(p, `R${i + 1} on Checkout v2: CTA wording`, '#cta');
      check(`reviewer${i + 1} comment on A v2 saved with screenshot`, r.status === 201 && !r.body.warning, `${r.status} ${JSON.stringify(r.body).slice(0, 120)}`);
      posted += r.status === 201;

      await Promise.all([p.waitForNavigation(), p.selectOption('#__fb-version-switcher', '1')]);
      await p.waitForSelector('#__fb-toolbar');
      const h1 = await p.frameLocator('#__fb-proto-frame').locator('#h').textContent();
      check(`reviewer${i + 1} switched to v1`, h1 === 'Checkout v1', h1);
      r = await placeComment(p, `R${i + 1} on Checkout v1: heading`, '#h');
      check(`reviewer${i + 1} comment on A v1 saved with screenshot`, r.status === 201 && !r.body.warning, `${r.status}`);
      posted += r.status === 201;

      await enter(p, linksB[email], email);
      r = await placeComment(p, `R${i + 1} on Onboarding`, '#cta');
      check(`reviewer${i + 1} comment on B saved with screenshot`, r.status === 201 && !r.body.warning, `${r.status}`);
      posted += r.status === 201;

      // Reload: own comments persist in the sidebar.
      await p.reload(); await p.waitForSelector('#__fb-toolbar'); await p.waitForTimeout(800);
      const sideText = await p.textContent('#__fb-sidebar').catch(() => '');
      check(`reviewer${i + 1} sees their comment after reload`, sideText.includes(`R${i + 1} on Onboarding`));
      await ctx.close();
    }
    check('15 comments posted', posted === 15, `posted=${posted}`);

    // ── Admin: comments + screenshots ─────────────────────────────────
    const db = getDb();
    for (const [label, id, expect] of [['Checkout', protoA, 10], ['Onboarding', protoB, 5]]) {
      const { rows } = await db.query(
        `SELECT a.id, a.email, v.version, a.screenshot_key, a.screenshot_thumb
           FROM comments a LEFT JOIN prototype_versions v ON v.id = a.version_id
          WHERE a.prototype_id=$1`, [id]);
      check(`${label}: ${expect} comments stored`, rows.length === expect, `n=${rows.length}`);
      if (label === 'Checkout') {
        const per = rows.reduce((m, r) => (m[r.version] = (m[r.version] || 0) + 1, m), {});
        check('Checkout: 5 comments on each version', per[1] === 5 && per[2] === 5, JSON.stringify(per));
      }
      let okShots = 0;
      for (const row of rows) {
        if (!row.screenshot_key) { okShots++; continue; } // inline thumb: rendered from the row
        const res = await ap.request.get(`${base}${orgPath}/prototypes/${id}/comments/${row.id}/screenshot`)
          .catch(() => null);
        const res2 = res && res.ok() ? res : await ap.request.get(`${base}/admin/prototypes/${id}/comments/${row.id}/screenshot`);
        const ct = res2.headers()['content-type'] || '';
        const len = (await res2.body()).length;
        if (res2.ok() && /image/.test(ct) && len > 1000) okShots++;
      }
      check(`${label}: every comment has a stored screenshot`, rows.length && rows.every(r => r.screenshot_key || r.screenshot_thumb), rows.filter(r => r.screenshot_key || r.screenshot_thumb).length + '/' + rows.length);
      check(`${label}: admin can open every screenshot`, okShots === rows.length, `${okShots}/${rows.length}`);

      await openTab(id, 'comments');
      await ap.waitForTimeout(1200);
      const txt = await ap.textContent('#tab-comments').catch(() => '');
      const shown = reviewers.filter(e => txt.includes(e)).length;
      const btns = ap.locator('#tab-comments .shot-btn');
      const nBtn = await btns.count();
      let viewed = 0;
      for (let k = 0; k < nBtn; k++) {
        await btns.nth(k).click();
        const ok = await ap.waitForFunction(() => { const i = document.getElementById('shot-img'); return i && i.complete && i.naturalWidth > 0 && i.offsetParent !== null; }, null, { timeout: 5000 }).then(() => true, () => false);
        if (ok) viewed++;
        if (k === 0) await ap.screenshot({ path: path.join(tmp, `admin-${label}-shot.png`) });
        await ap.evaluate(() => closeShot());
        await ap.waitForTimeout(600);
        if (process.env.DEBUG) console.log(`   [debug] #${k} ok=${ok}`, await ap.evaluate(() => { const m = document.getElementById('shot-modal'); const cs = getComputedStyle(m); return `hidden=${m.hidden} cls=${m.className} op=${cs.opacity} disp=${cs.display}`; }));
      }
      check(`${label}: every 📷 button opens a loaded screenshot`, nBtn === rows.length && viewed === nBtn, `buttons=${nBtn} viewed=${viewed}`);
      check(`${label}: admin Comments tab shows all 5 reviewers`, shown === 5, `shown=${shown}`);
      await ap.screenshot({ path: path.join(tmp, `admin-${label}.png`), fullPage: true });
    }
    // ── Agent: read comments + screenshots through /api/v2 ─────────────
    const apiTokens = require(path.join(ROOT, 'src/services/tokens'));
    const { rows: [u] } = await db.query('SELECT id FROM users WHERE email=$1', [adminEmail]);
    const orgId = orgPath.split('/').pop();
    const { raw } = await apiTokens.createToken(u.id, 'rehearsal', orgId);
    const H = { Authorization: `Bearer ${raw}` };
    const tr = await fetch(`${base}/api/v2/prototypes/${protoA}/threads`, { headers: H });
    const tj = await tr.json();
    const threads = tj.threads || tj.data || tj.items || [];
    check('agent API lists Checkout threads', tr.ok && threads.length === 10, `${tr.status} n=${threads.length} keys=${Object.keys(tj)}`);
    let apiShots = 0;
    for (const t of threads) {
      const sr = await fetch(`${base}/api/v2/prototypes/${protoA}/threads/${t.id}/screenshot`, { headers: H });
      if (sr.ok && /image/.test(sr.headers.get('content-type') || '')) apiShots++;
    }
    check('agent API returns a screenshot for every thread', apiShots === threads.length, `${apiShots}/${threads.length}`);
    console.log('admin screenshots in', tmp);
  } catch (e) {
    console.error('STEP FAILED:', e.message);
    await ap.screenshot({ path: path.join(tmp, 'failure-admin.png') }).catch(() => {});
    results.push({ name: 'runner', pass: false });
  } finally {
    if (consoleErrors.length) console.log('Browser errors:\n  ' + [...new Set(consoleErrors)].slice(0, 20).join('\n  '));
    await browser.close();
    await new Promise(r => server.close(r));
    await closeDb();
  }
  const failed = results.filter(r => !r.pass);
  console.log(`\n${results.length - failed.length}/${results.length} checks passed`);
  process.exit(failed.length ? 1 : 0);
})().catch(e => { console.error('RUNNER ERROR', e); process.exit(3); });
