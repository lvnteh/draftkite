// src/routes/review.js
// Personal reviewer invitation delivery (2026-11-30 plan §7 "Entry handling" +
// the suggested /review routes). This is the LOGGED-OUT reviewer path: a personal
// link secret → email gate → prototype-scoped grant → clean review shell.
//
// Mirrors routes/delivery.js for the actual prototype rendering (published-version
// resolution, markdown vs. HTML shell, sandbox CSP, screenshots), but authorizes
// via reviewerSessions.resolveGrant (NOT the shared account session). The old
// general /p/:shareToken email-entry route is retired for logged-out reviewers
// (Task 0 decision); members still open prototypes through their account.
//
// Route map:
//   GET  /review/:invitationId/link/:secret        → validate credential, show gate
//   POST /review/:invitationId/link/:secret/enter   → confirm email, establish grant
//   GET  /review/:invitationId/view                 → clean review shell (needs grant)
//   GET  /review/:invitationId/raw                   → sandboxed content (needs grant)
//   POST /review/:invitationId/signout               → drop this prototype's grant
const express = require('express');
const path = require('path');
const fs = require('fs');
const { getDb } = require('../db');
const { injectSdk, injectBridge, shellSdkTag } = require('../services/inject');
const config = require('../config');
const storage = require('../services/storage');
const versions = require('../services/versions');
const markdown = require('../services/markdown');
const reviewBriefs = require('../services/reviewBriefs');
const orgs = require('../services/orgs');
const reviewerInvitations = require('../services/reviewerInvitations');
const reviewerSessions = require('../services/reviewerSessions');

const router = express.Router();

function readView(name) {
  return fs.readFileSync(path.join(__dirname, '../views', name), 'utf8');
}

function shellOriginFor(req) {
  try {
    const proto = (req.headers['x-forwarded-proto'] || req.protocol || 'http').split(',')[0].trim();
    const host = req.headers['x-forwarded-host'] || req.headers.host;
    if (host) return `${proto}://${host}`;
  } catch { /* fall through */ }
  try { return new URL(config.baseUrl).origin; } catch { return config.baseUrl; }
}

// No-store + no-referrer + no third-party, for every gate/review response. The
// secret rides in the URL, so no-referrer keeps it out of outbound Referer
// headers, and no-store keeps the gate out of shared caches.
function setGateHeaders(res) {
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Referrer-Policy', 'no-referrer');
}

function setHtmlSandboxCsp(res) {
  res.setHeader('Content-Security-Policy', 'sandbox allow-scripts allow-forms');
}
function setMarkdownCsp(res) {
  res.setHeader('Content-Security-Policy', [
    "default-src 'none'", "script-src 'self'", "style-src 'self' 'unsafe-inline'",
    "img-src 'self' https: data:", "font-src 'self' data:", "connect-src 'self'",
    "base-uri 'none'", "form-action 'self'", "frame-ancestors 'self'",
  ].join('; '));
}

// Validate a `next` destination: only canonical thread paths are accepted.
// Returns the cleaned path or null. Used for both GET ?next= and POST body.next.
function validatedNext(raw) {
  if (!raw || typeof raw !== 'string') return null;
  const cleaned = raw.trim().slice(0, 256);
  if (/^\/prototypes\/[A-Za-z0-9_-]+\/threads\/[A-Za-z0-9_-]+(\?reply=[A-Za-z0-9_-]+)?$/.test(cleaned)) {
    return cleaned;
  }
  return null;
}

// Render the email gate for a VALID current credential. GET/HEAD only validate
// the URL + prepare CSRF; they never establish access, consume the link, or mark
// the prototype opened. An invalid/expired/revoked/archived link shows a generic
// recovery message with NO prototype content and NO list of eligible addresses.
// `next` is a validated local path the gate carries through to its success redirect.
async function showGate(req, res, { error, next: nextPath } = {}) {
  const invitation = await reviewerInvitations.findUsableBySecret(req.params.invitationId, req.params.secret);
  setGateHeaders(res);
  if (!invitation) {
    // Generic recovery — do not disclose whether it was wrong/expired/revoked.
    return res.status(404).send(readView('review-unavailable.html'));
  }
  const csrf = await reviewerSessions.ensureGateCsrf(req, res);
  const html = readView('review-gate.html')
    .split('{{invitationId}}').join(req.params.invitationId)
    .split('{{secret}}').join(encodeURIComponent(req.params.secret))
    .split('{{csrfToken}}').join(csrf)
    .split('{{next}}').join(nextPath ? String(nextPath).slice(0, 256) : '')
    .split('{{error}}').join(error ? `<div class="alert">${error}</div>` : '');
  res.status(200).send(html);
}

router.get('/:invitationId/link/:secret', async (req, res) => {
  // Validate `?next` as a local thread path before carrying it into the gate form.
  const rawNext = req.query.next;
  let nextPath = null;
  if (rawNext && typeof rawNext === 'string') {
    const cleaned = rawNext.trim().slice(0, 256);
    // Only canonical thread paths are allowed as next destinations from this gate.
    if (/^\/prototypes\/[A-Za-z0-9_-]+\/threads\/[A-Za-z0-9_-]+(\?reply=[A-Za-z0-9_-]+)?$/.test(cleaned)) {
      nextPath = cleaned;
    }
  }
  await showGate(req, res, { next: nextPath });
});

// POST the typed email. Top-level form navigation, so use the reviewer-session
// CSRF (double-submit) rather than the opaque-origin reject. Confirm the EXACT
// assigned email (normalized), establish the grant, save, redirect to a clean URL.
router.post('/:invitationId/link/:secret/enter', async (req, res) => {
  const invitation = await reviewerInvitations.findUsableBySecret(req.params.invitationId, req.params.secret);
  if (!invitation) { setGateHeaders(res); return res.status(404).send(readView('review-unavailable.html')); }

  // CSRF: enforced when enabled (prod/CSRF_ENABLED), matching account csrf policy.
  const session = await reviewerSessions.getSession(req);
  const csrfOk = reviewerSessions.readCsrf(session, req);
  const enforce = process.env.CSRF_ENABLED === '1' || process.env.NODE_ENV === 'production';
  if (enforce && !csrfOk) { setGateHeaders(res); return res.status(403).send('Invalid or missing CSRF token.'); }
  // Cross-origin top-level form is still rejected (opaque 'null' is allowed here,
  // as with the legacy gate — same-origin forms can send Origin: null).
  const origin = req.get('origin');
  if (origin && origin !== 'null') {
    const proto = String(req.headers['x-forwarded-proto'] || req.protocol || 'http').split(',')[0].trim();
    const host = req.headers['x-forwarded-host'] || req.headers.host;
    const selfOrigin = host ? `${proto}://${host}` : null;
    if (selfOrigin && origin !== selfOrigin) { setGateHeaders(res); return res.status(403).send('Cross-origin requests are not allowed.'); }
  }

  const email = orgs.normalizeEmail(req.body.email);
  // The gate confirms the INVITATION's assigned email exactly. A different
  // otherwise-eligible email still fails THIS invitation (plan acceptance matrix).
  if (!email || email !== orgs.normalizeEmail(invitation.email)) {
    return showGate(req, res, { error: "That email doesn't match this invitation.", next: validatedNext(req.body.next) });
  }
  // Re-check effective access (the invitation is only valid while its email still
  // has effective reviewer access — allowlist row or current org membership).
  const { allowed } = await orgs.effectiveReviewerAccess(invitation.prototype_id, email);
  if (!allowed) {
    return showGate(req, res, { error: 'This invitation is no longer active. Please ask for a new one.', next: validatedNext(req.body.next) });
  }

  await reviewerSessions.establishGrant(req, res, { invitation });
  await reviewerInvitations.markOpened(invitation.id);
  setGateHeaders(res);
  // Redirect to a validated local `next` destination if one was carried, else the
  // clean review view. The `next` is re-validated here — a stale/forged form value
  // can only produce a canonical thread URL, never an open redirect.
  const destination = validatedNext(req.body.next) || `/review/${invitation.id}/view`;
  res.redirect(destination);
});

// Resolve the served prototype bytes for a grant-authorized request. Returns
// { invitation, proto, documentHtml, contentType, servedVersion } or sends an
// error + returns null. The grant is revalidated here (credential version,
// invitation status, effective access).
async function resolveServed(req, res) {
  const resolved = await reviewerSessions.resolveGrant(req, await invitationPrototypeId(req.params.invitationId));
  if (!resolved) {
    setGateHeaders(res);
    res.status(403).send(readView('review-unavailable.html'));
    return null;
  }
  const { invitation } = resolved;
  const { rows } = await getDb().query('SELECT * FROM prototypes WHERE id = $1', [invitation.prototype_id]);
  const proto = rows[0];
  if (!proto) { res.status(404).send('Prototype not found.'); return null; }

  let served;
  if (req.query.version != null) {
    const n = parseInt(req.query.version, 10);
    served = Number.isNaN(n) ? null : await versions.resolvePublishedVersion(proto.id, n);
    if (!served) { res.redirect(302, `/review/${invitation.id}/view`); return null; }
  } else {
    const pub = await versions.resolvePublished(proto.id);
    const num = pub ? await versions.publishedVersionNumber(proto.id) : null;
    const row = num != null ? await reviewBriefs.versionRow(proto.id, num) : null;
    served = pub ? { ...pub, version: num, id: row ? row.id : null } : null;
  }
  const filename = served ? served.filename : proto.filename;
  const contentType = served ? served.contentType : (proto.content_type || 'html');
  const servedVersion = served ? served.version : null;
  const raw = await storage.getPrototype(filename);
  if (raw === null) { res.status(404).send('Prototype file not found.'); return null; }

  let documentHtml;
  if (contentType === 'markdown') {
    const { html } = markdown.render(raw);
    documentHtml = readView('markdown-shell.html').split('{{content}}').join(html);
  } else {
    documentHtml = raw;
  }
  return { invitation, proto, documentHtml, contentType, servedVersion, servedVersionId: served ? served.id : null };
}

// Tiny cache-free helper: map invitationId → its prototype_id (resolveGrant needs
// the prototype id, which is bound to the invitation).
async function invitationPrototypeId(invitationId) {
  const inv = await reviewerInvitations.getById(invitationId);
  return inv ? inv.prototype_id : null;
}

router.get('/:invitationId/view', async (req, res) => {
  const resolved = await resolveServed(req, res);
  if (!resolved) return;
  const { invitation, proto, documentHtml, contentType, servedVersion, servedVersionId } = resolved;

  const publishedVersions = await versions.listPublishedVersions(proto.id);
  const session = await reviewerSessions.getSession(req);
  // Review brief bootstrap for the invited reviewer (stable actor = invitation id).
  // Normal review entry → auto-open when unseen.
  let reviewBrief = null;
  if (servedVersionId) {
    const snap = await reviewBriefs.briefSnapshotForVersion({
      versionId: servedVersionId, actor: { kind: 'invited_reviewer', invitationId: invitation.id },
    });
    if (snap) reviewBrief = { ...snap, autoOpen: !snap.seen };
  }
  const versionCtx = {
    version: servedVersion,
    versions: publishedVersions,
    viewBase: `/review/${invitation.id}/view`,
    csrfToken: session ? session.csrf_token : '',
    reviewBrief,
  };

  // The SDK's data-email is the server-validated invitation email (display only);
  // authorship is derived server-side in the API from the resolved grant.
  let output;
  if (contentType === 'markdown') {
    setMarkdownCsp(res);
    output = injectSdk(documentHtml, proto.id, invitation.email, contentType, versionCtx);
  } else {
    // Always pin the resolved version into rawSrc (plan §6/§2): once the shell
    // is rendered, publishing a new version must not change the bytes under the
    // existing iframe.
    const rawVersion = servedVersion != null ? servedVersion : req.query.version;
    const qs = rawVersion != null ? `?version=${encodeURIComponent(rawVersion)}` : '';
    const rawSrc = `/review/${invitation.id}/raw${qs}`;
    output = readView('proto-shell.html')
      .split('{{rawSrc}}').join(rawSrc)
      .split('{{sdkTag}}').join(shellSdkTag(proto.id, invitation.email, versionCtx));
  }

  await getDb().query(
    'INSERT INTO access_log (prototype_id, email, opened_at, user_agent) VALUES ($1,$2,$3,$4)',
    [proto.id, invitation.email, new Date().toISOString(), req.headers['user-agent'] || '']);

  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  setGateHeaders(res);
  res.send(output);
});

router.get('/:invitationId/raw', async (req, res) => {
  const resolved = await resolveServed(req, res);
  if (!resolved) return;
  const { invitation, documentHtml, contentType } = resolved;
  if (contentType === 'markdown') return res.redirect(302, `/review/${invitation.id}/view`);
  const output = injectBridge(documentHtml, shellOriginFor(req));
  setHtmlSandboxCsp(res);
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  setGateHeaders(res);
  res.send(output);
});

router.post('/:invitationId/signout', async (req, res) => {
  const protoId = await invitationPrototypeId(req.params.invitationId);
  if (protoId) await reviewerSessions.clearGrant(req, res, protoId);
  res.redirect('/');
});

module.exports = router;
