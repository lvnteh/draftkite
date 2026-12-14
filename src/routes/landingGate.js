// src/routes/landingGate.js
// Pre-launch holding gate for the public landing page (/).
//
// When LANDING_PASSWORD is set, GET / serves the landing page with a blurred,
// full-screen lock card on top (the page behind it is `inert`, so it can't be
// tabbed into). The card's form POSTs to /unlock; the password is compared
// SERVER-SIDE (constant time) and a correct one marks the browser session as
// unlocked, so it never appears in the page source. Unset = no gate.
//
// Scope: only the landing page. /admin, reviewer links (/review, /p) and the
// agent API are unaffected — reviewers must never hit this gate.
const express = require('express');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const config = require('../config');
const { landingGateLimiter } = require('../middleware/rateLimit');

const LANDING_PATH = path.join(__dirname, '..', 'views', 'landing.html');
let landingCache = null;
function landingHtml() {
  if (!landingCache || !config.isProduction) landingCache = fs.readFileSync(LANDING_PATH, 'utf8');
  return landingCache;
}

function passwordMatches(input) {
  const a = crypto.createHash('sha256').update(String(input || '')).digest();
  const b = crypto.createHash('sha256').update(config.landingPassword).digest();
  return crypto.timingSafeEqual(a, b);
}

function gateMarkup(wrong) {
  return `
  <div class="site-gate" role="dialog" aria-modal="true" aria-labelledby="site-gate-title">
    <form class="card card--entry site-gate__card" method="POST" action="/unlock">
      <svg class="site-gate__mark" aria-hidden="true"><use href="#brand-kite"/></svg>
      <h2 id="site-gate-title" class="site-gate__title">DraftKite</h2>
      <p class="site-gate__desc">Enter the password to continue</p>
      <label for="site-gate-password" class="visually-hidden">Password</label>
      <input class="input input-lg site-gate__input${wrong ? ' is-invalid' : ''}" id="site-gate-password" name="password"
        type="password" placeholder="Password" autocomplete="off" autofocus required${wrong ? ' aria-invalid="true" aria-describedby="site-gate-error"' : ''}>
      <button type="submit" class="btn btn-primary btn-block">Unlock</button>
      ${wrong ? '<p id="site-gate-error" class="site-gate__error" role="alert">Incorrect password</p>' : ''}
    </form>
  </div>`;
}

function lockedLanding(wrong) {
  return landingHtml()
    .replace('<html lang="en"', '<html class="is-gated" lang="en"')
    .replace('<a class="skip-link"', '<a inert class="skip-link"')
    .replace('<header class="site-header', '<header inert class="site-header')
    .replace('<main id="main"', '<main inert id="main"')
    .replace('</body>', `${gateMarkup(wrong)}\n</body>`);
}

const router = express.Router();

router.get('/', (req, res) => {
  if (!config.landingPassword || (req.session && req.session.landingUnlocked)) {
    return res.sendFile(LANDING_PATH);
  }
  res.setHeader('Cache-Control', 'no-store');
  res.type('html').send(lockedLanding(req.query.gate === 'wrong'));
});

router.post('/unlock', landingGateLimiter, (req, res) => {
  if (!config.landingPassword) return res.redirect(303, '/');
  if (!passwordMatches(req.body && req.body.password)) return res.redirect(303, '/?gate=wrong');
  req.session.landingUnlocked = true;
  req.session.save(() => res.redirect(303, '/'));
});

module.exports = router;
module.exports._lockedLanding = lockedLanding;
