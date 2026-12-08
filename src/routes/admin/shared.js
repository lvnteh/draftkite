// src/routes/admin/shared.js — helpers shared across the admin route groups.
const path = require('path');
const fs = require('fs');
const multer = require('multer');
const orgs = require('../../services/orgs');
const config = require('../../config');
const accountSessions = require('../../services/accountSessions');
const filetype = require('../../services/filetype');

const upload = multer({
  storage: multer.memoryStorage(),
  // Cap new prototype/version uploads at the configured limit (default 20 MiB).
  // Existing files remain readable regardless of this limit; it only gates new
  // writes. Multer aborts with a LIMIT_FILE_SIZE error, mapped to 413 by the
  // handlers below. (2026-11-27 volume-migration plan §4.)
  limits: { fileSize: config.maxPrototypeBytes },
  fileFilter: (_req, file, cb) => cb(null, filetype.isAccepted(file.originalname)),
});

function readView(name) {
  return fs.readFileSync(path.join(__dirname, '../../views', name), 'utf8');
}

function renderView(name, vars) {
  let html = readView(name);
  for (const [k, v] of Object.entries(vars)) {
    html = html.split(`{{${k}}}`).join(String(v));
  }
  return html;
}

// Render an admin HTML page with the per-session CSRF token always injected.
// The token is placed on res.locals by the csrf middleware; every admin view
// carries a `{{csrfToken}}` placeholder (hidden form input and/or <meta> tag),
// so routing all admin pages through here guarantees the browser can echo it
// back on unsafe requests. When enforcement is off the token is still injected
// but never required, so existing token-less suites are unaffected.
function renderAdmin(res, name, vars = {}) {
  return res.send(renderView(name, { csrfToken: res.locals.csrfToken || '', ...vars }));
}

function escapeHtml(str) {
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

// Fetch a prototype scoped to an ORG (the tenant boundary since P1). Returns
// null on miss OR cross-org access, so the existing `if (!proto) 404` branches
// turn another org's prototype into a 404 automatically. Thin wrapper over the
// orgs service so call sites read the same as before.
async function getOrgPrototype(id, orgId, columns = '*') {
  return orgs.getOrgPrototype(id, orgId, columns);
}

// Resolve where an authenticated user should land, honoring a validated
// same-application continuation (invite accept / prototype deep link) and the
// zero-org case. Returns a local path string. Never trusts an absolute/offsite
// `next` — only our own `/admin/...` or `/p/...` paths are followed.
async function landingFor(req) {
  const cont = validContinuation(req.session && req.session.continuation);
  if (cont) return cont;
  const userId = req.session.userId;
  const orgs0 = await orgs.listUserOrgs(userId);
  if (!orgs0.length) return '/admin/home';
  // Prefer a stored, still-valid org preference; else the most recent membership.
  let activeOrgId = req.session.activeOrgId;
  if (!activeOrgId || !orgs0.some(o => o.id === activeOrgId)) {
    activeOrgId = orgs0[0].id;
  }
  req.session.activeOrgId = activeOrgId;
  return `/admin/orgs/${activeOrgId}/prototypes`;
}

// A continuation is a validated LOCAL path we may return to after auth. Only our
// own invite-accept, prototype, and canonical thread paths are allowed (no open redirect).
// - No absolute URLs, protocol-relative, backslash, control char, or encoded bypasses.
// - No invitation-secret paths as return destinations (they are credentials, not pages).
// - Repeated parameters: normalized by the URL parser; non-URL paths are checked
//   as opaque strings with specific regexes that do not allow repeated params.
function validContinuation(cont) {
  if (typeof cont !== 'string' || !cont.startsWith('/')) return null;
  if (cont.startsWith('//')) return null; // protocol-relative -> offsite
  // Reject any control characters or non-printable ASCII in the path.
  if (/[\x00-\x1f\x7f]/.test(cont)) return null;
  // Reject backslash (potential path confusion on Windows/IIS proxies).
  if (cont.includes('\\')) return null;
  // Reject encoded bypasses: %2f (slash), %5c (backslash), %00 (null).
  if (/%2f|%5c|%00/i.test(cont)) return null;
  // Org-invite acceptance
  if (/^\/admin\/invite\/[A-Za-z0-9_-]+$/.test(cont)) return cont;
  // Share-link delivery (prototype viewer)
  if (/^\/p\/[A-Za-z0-9_-]+/.test(cont)) return cont;
  // Canonical thread page (plan §3): /prototypes/:prototypeId/threads/:threadId[?reply=:replyId]
  if (/^\/prototypes\/[A-Za-z0-9_-]+\/threads\/[A-Za-z0-9_-]+(\?reply=[A-Za-z0-9_-]+)?$/.test(cont)) return cont;
  return null;
}

// Regenerate the Express session and establish a fresh authoritative account
// session (plan §4 "Authentication transition"). Preserves ONLY a validated
// same-application continuation across the regenerate; drops any prior userId,
// org preference, CSRF token, and legacy reviewer fields. Rotates the CSRF token.
// `purpose` is 'full' normally or 'pw_update' for a restricted legacy-upgrade
// session. Returns a promise that resolves once the new session is saved.
function finalizeSession(req, { userId, credVersion, purpose = 'full' }) {
  const cont = validContinuation(req.session && req.session.continuation);
  return new Promise((resolve, reject) => {
    req.session.regenerate(async (err) => {
      if (err) return reject(err);
      try {
        if (cont) req.session.continuation = cont;
        req.session.userId = userId;
        // Fresh CSRF token for the new session (the csrf middleware will also
        // lazily create one, but rotate explicitly so a pre-auth token can't ride).
        req.session.csrfToken = require('crypto').randomBytes(32).toString('hex');
        const { id: sessionId } = await accountSessions.establish(null, {
          userId,
          sid: req.sessionID,
          credVersion,
          purpose,
          userAgent: req.headers['user-agent'],
          ip: req.ip,
        });
        req.session.accountSessionId = sessionId;
        req.account = { userId, sessionId, purpose };
        req.session.save((saveErr) => (saveErr ? reject(saveErr) : resolve({ sessionId })));
      } catch (e) {
        reject(e);
      }
    });
  });
}

// A legacy unscoped MUTATION must agree with its rendered org if one was carried.
// Absent expectedOrgId = pre-Task-3 session context (allowed); present-and-wrong
// = a stale/forged form targeting another org (409, before any side effect).
function expectedOrgOk(req) {
  const expected = (req.body && req.body.expectedOrgId) || req.get('x-expected-org');
  if (!expected) return true;
  return expected === req.orgId;
}
function rejectOrgMismatch(req, res) {
  if (expectedOrgOk(req)) return false;
  res.status(409).json({ error: 'This action targeted a different organization. Reload and try again.' });
  return true;
}

// Bounded paging for admin list endpoints: page size 1..100, offset >= 0.
// Garbage input falls back to the defaults instead of LIMIT NaN -> 500.
function paging(body, defSize = 25) {
  const size = parseInt(body && body.pageSize, 10);
  const off = parseInt(body && body.offset, 10);
  return {
    limit: Number.isInteger(size) && size > 0 ? Math.min(size, 100) : defSize,
    offset: Number.isInteger(off) && off > 0 ? off : 0,
  };
}

function canonicalRedirect(req, res, suffix) {
  const orgId = req.orgId;
  const qs = req.originalUrl.includes('?') ? req.originalUrl.slice(req.originalUrl.indexOf('?')) : '';
  res.redirect(`/admin/orgs/${orgId}${suffix}${qs}`);
}

module.exports = {
  upload, readView, renderView, renderAdmin, escapeHtml, getOrgPrototype,
  landingFor, validContinuation, finalizeSession,
  expectedOrgOk, rejectOrgMismatch, paging, canonicalRedirect,
};
