// src/routes/delivery.js
const express = require('express');
const path = require('path');
const fs = require('fs');
const { getDb } = require('../db');
const contentUrls = require('../services/contentUrls');
const { injectSdk, injectBridge, shellSdkTag } = require('../services/inject');
const config = require('../config');
const storage = require('../services/storage');
const versions = require('../services/versions');
const markdown = require('../services/markdown');
const orgs = require('../services/orgs');
const reviewBriefs = require('../services/reviewBriefs');
const reviewerCsrf = require('../middleware/reviewerCsrf');
const accountContext = require('../middleware/accountContext');
const reviewAccess = require('../services/reviewAccess');

const router = express.Router();

function readView(name) {
  return fs.readFileSync(path.join(__dirname, '../views', name), 'utf8');
}

// Render the "invitation required" page with its "Sign in" button carrying a
// ?next= back to THIS share link, so a member who signs in returns to the
// prototype (in its own org) instead of their default-org landing. The share
// token is URL-encoded before interpolation so a malformed token can neither
// break out of the href attribute nor inject markup.
function invitationRequiredView(shareToken) {
  const safe = encodeURIComponent(String(shareToken || ''));
  return readView('review-invitation-required.html').split('{{shareToken}}').join(safe);
}

// A member-opened view (admin "open as member") seeds req.session.customerEmail/
// prototypeId AND marks memberView=true + memberViewUserId. Those seeded fields
// must NOT outlive the account that created them (plan §5): before trusting a
// memberView session we re-validate the account registry. If the account is
// expired/revoked/suspended, or the session no longer belongs to that user, we
// CLEAR the member-view fields (so it falls through to "invitation required")
// and return false. A non-memberView session (legacy reviewer) is unaffected and
// returns true. Returns true when the member-view session is still valid.
async function memberViewStillValid(req) {
  if (!req.session || !req.session.memberView) return true; // not a member view
  const account = await accountContext.resolveAccount(req);
  if (account && account.userId === req.session.memberViewUserId) return true;
  // Account gone/expired/revoked → strip the derived review credential.
  delete req.session.customerEmail;
  delete req.session.prototypeId;
  delete req.session.memberView;
  delete req.session.memberViewUserId;
  return false;
}

// The DraftKite app's own origin — the TRUSTED shell origin that the sandboxed
// prototype bridge must address when posting messages back to the parent, and
// the only origin the bridge accepts parent messages from. Derived from the
// request when available (so it is correct behind proxies / in tests) and falls
// back to the configured BASE_URL. The sandboxed prototype can't compute this
// itself (its own origin is the opaque string "null"), so delivery stamps it in.
function shellOriginFor(req) {
  try {
    const proto = (req.headers['x-forwarded-proto'] || req.protocol || 'http').split(',')[0].trim();
    const host = req.headers['x-forwarded-host'] || req.headers.host;
    if (host) return `${proto}://${host}`;
  } catch { /* fall through */ }
  try { return new URL(config.baseUrl).origin; } catch { return config.baseUrl; }
}

// General share-token entry is RETIRED for logged-out reviewers (2026-11-30 plan,
// Task 0 decision: logged-out review requires a PERSONAL invitation at
// /review/:invitationId/link/:secret). This route no longer presents an email
// form or accepts an email alone. It only:
//   - hands an already-authorized visitor straight to the review shell (a member
//     who used "open as member", which seeds req.session.customerEmail/prototypeId,
//     or a legacy reviewer whose session is still bound to this prototype and
//     whose email still has effective access), OR
//   - shows a page explaining a personal invitation (or org sign-in) is required.
// It never discloses reviewer emails and never accepts an email as a substitute.
router.get('/:shareToken', async (req, res) => {
  const { rows } = await getDb().query(
    'SELECT id FROM prototypes WHERE share_token = $1',
    [req.params.shareToken]
  );
  if (!rows[0]) return res.status(404).send('Prototype not found.');
  const protoId = rows[0].id;

  // Already-authorized visitor → straight to the shell; the /view guard re-checks
  // access. This covers:
  //   - a signed-in account member of the prototype's owning org (resolved from
  //     the account session, NOT a session-stored prototypeId, so following a
  //     share link for ANY org you belong to works without re-authenticating), and
  //   - a still-valid personal-invitation reviewer grant for this prototype.
  const actor = await reviewAccess.resolveActor(req, protoId);
  if (actor) return res.redirect(`/p/${req.params.shareToken}/view`);

  // Legacy member-view session (admin "Open as member" seeds customerEmail/
  // prototypeId) → same shell hand-off once the account is confirmed still alive.
  if (req.session && req.session.prototypeId === protoId && req.session.customerEmail) {
    if (await memberViewStillValid(req)) {
      const { allowed } = await orgs.effectiveReviewerAccess(protoId, req.session.customerEmail);
      if (allowed) return res.redirect(`/p/${req.params.shareToken}/view`);
    }
  }

  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.status(200).send(invitationRequiredView(req.params.shareToken));
});

// POST enter is retired: a logged-out email submission can no longer open a
// prototype. Personal invitations are the logged-out path; members sign in. We
// return 410 Gone with no email processing and no disclosure.
router.post('/:shareToken/enter', reviewerCsrf.reviewerCsrfFormNav, async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Referrer-Policy', 'no-referrer');
  return res.status(410).send(invitationRequiredView(req.params.shareToken));
});

// Resolve which prototype + version to serve for an authenticated view request.
// Returns { proto, documentHtml, contentType, servedVersion, actor } or sends an
// error response and returns null. Shared by the /view and /raw handlers so both
// agree on exactly which bytes are served.
//
// Authorization uses reviewAccess.resolveActor (plan §4): account members are
// validated by org membership against the REQUESTED prototype, not a session-stored
// prototypeId — so two member tabs can serve different prototypes independently.
// Legacy member-view sessions (member opened via admin "Open as member") continue
// to work through the existing prototypeId/customerEmail session fields.
async function resolveServed(req, res) {
  const { rows } = await getDb().query(
    'SELECT * FROM prototypes WHERE share_token = $1',
    [req.params.shareToken]
  );
  const proto = rows[0];
  if (!proto) { res.status(404).send('Prototype not found.'); return null; }

  // Try the shared actor resolver first (covers account members + personal-
  // invitation reviewers + legacy reviewers). This path does NOT use the session's
  // prototypeId so two account-member tabs remain independent (plan §2).
  let actor = await reviewAccess.resolveActor(req, proto.id);

  if (!actor) {
    // Fall back to member-view session (admin "Open as member" seeds
    // req.session.prototypeId / customerEmail). Validate the account is still alive.
    if (req.session && req.session.prototypeId === proto.id && req.session.customerEmail) {
      if (!await memberViewStillValid(req)) { res.status(403).send('Access denied.'); return null; }
      const { allowed } = await orgs.effectiveReviewerAccess(proto.id, req.session.customerEmail);
      if (allowed) actor = { kind: 'member_view', email: req.session.customerEmail };
    }
  }

  if (!actor) { res.status(403).send('Access denied.'); return null; }

  // Resolve which version to serve. An explicit ?version=N is honored only when
  // it names a PUBLISHED version of this prototype; a draft/unknown/non-integer
  // ?version 302-redirects to the bare live view (never leaks a draft). Absent
  // ?version keeps the current-published behavior.
  let served;
  if (req.query.version != null) {
    const n = parseInt(req.query.version, 10);
    served = Number.isNaN(n) ? null : await versions.resolvePublishedVersion(proto.id, n);
    if (!served) { res.redirect(302, `/p/${req.params.shareToken}/view`); return null; }
  } else {
    const pub = await versions.resolvePublished(proto.id);
    const num = pub ? await versions.publishedVersionNumber(proto.id) : null;
    // resolvePublished omits the version-row id; resolve it so the brief binding
    // (keyed on the immutable version id) can be looked up for this served version.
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
  return { proto, documentHtml, contentType, servedVersion, servedVersionId: served ? served.id : null, actor };
}

// Lock scripts to same-origin for the markdown view ONLY. We fully control that
// output (sanitized render + our own same-origin SDK). NOT applied to HTML
// prototypes, whose author markup may legitimately use inline scripts/handlers.
function setMarkdownCsp(res) {
  res.setHeader('Content-Security-Policy', [
    "default-src 'none'",
    "script-src 'self'",
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' https: data:",
    "font-src 'self' data:",
    "connect-src 'self'",
    "base-uri 'none'",
    "form-action 'self'",
    "frame-ancestors 'self'",
  ].join('; '));
}

// Sandbox every endpoint that returns EXECUTABLE uploaded HTML (the /raw bytes
// the iframe loads, and the same URL if opened directly in a tab). The CSP
// `sandbox` directive forces the document — and every descendant it spawns —
// into an OPAQUE origin while still allowing its own scripts to run. Without
// `allow-same-origin` the prototype is cut off from the DraftKite app origin:
//   - document.cookie is empty (no session cookie theft)
//   - same-origin fetch/XHR to /api/* is cross-origin + unauthenticated, and
//     such requests arrive with `Origin: null`, which the mutation guard rejects
//   - localStorage/sessionStorage access throws (no app storage)
//   - it cannot read the trusted shell parent's DOM
// This header is the authority even when /raw is opened directly (no iframe
// sandbox attribute in play), so a reviewer who pastes the raw URL into a tab
// still gets an opaque, de-privileged document. The iframe `sandbox` attribute
// in proto-shell.html is the defence-in-depth twin for the framed path — and it
// grants `allow-forms` too, so this header MUST match it (otherwise an in-proto
// form works framed but not when the raw URL is opened directly). `allow-forms`
// does NOT weaken isolation: the origin stays opaque (no allow-same-origin), so
// a submitted form still can't carry the reviewer's session cookie.
function setHtmlSandboxCsp(res) {
  res.setHeader('Content-Security-Policy', 'sandbox allow-scripts allow-forms');
}

// Authorization happens in resolveServed (account members, personal-invitation
// reviewers, legacy/member-view sessions); anyone else gets 403.
router.get('/:shareToken/view', async (req, res) => {
  const resolved = await resolveServed(req, res);
  if (!resolved) return;
  const { proto, documentHtml, contentType, servedVersion, servedVersionId, actor } = resolved;
  // Use the server-derived actor email for display/logging; never the session field.
  const displayEmail = actor.email || req.session.customerEmail || '';

  const publishedVersions = await versions.listPublishedVersions(proto.id);
  // Review brief bootstrap (review-brief plan §3). This IS a normal review entry,
  // so the panel auto-opens when a published brief exists and this actor has not
  // dismissed that exact revision. Resolved once here and carried in the trusted
  // shell so a slow client fetch can't surprise-open it mid-task.
  let reviewBrief = null;
  if (servedVersionId) {
    const snap = await reviewBriefs.briefSnapshotForVersion({ versionId: servedVersionId, actor });
    if (snap) reviewBrief = { ...snap, autoOpen: !snap.seen };
  }
  const versionCtx = {
    version: servedVersion,
    versions: publishedVersions, // [{version, note, createdAt, contentType, isCurrent}]
    viewBase: `/p/${req.params.shareToken}/view`,
    // Session-bound CSRF token stamped into the TRUSTED shell so the SDK can echo
    // it on its same-origin mutations. The sandboxed prototype never sees this —
    // it only exists in the shell document (app origin), not in /raw.
    csrfToken: reviewerCsrf.ensureToken(req),
    reviewBrief,
  };

  let output;
  if (contentType === 'markdown') {
    // Markdown is served in-document: the SDK anchors range comments into the
    // rendered body, so there is no iframe and the shell CSP applies.
    setMarkdownCsp(res);
    output = injectSdk(documentHtml, proto.id, displayEmail, contentType, versionCtx);
  } else {
    // HTML prototypes are served inside a shell iframe so the DraftKite sidebar is
    // a hard viewport boundary the prototype can never overlap. The shell hosts
    // the full SDK; the prototype itself (served at /raw) carries only the bridge.
    // Always stamp the resolved version into rawSrc (plan §6/§2): once the shell
    // is rendered, publishing a new version must not change the bytes under the
    // existing iframe — the raw URL is pinned to the version that was current when
    // the shell was served.
    const rawVersion = servedVersion != null ? servedVersion : req.query.version;
    const qs = rawVersion != null ? `?version=${encodeURIComponent(rawVersion)}` : '';
    const frame = contentUrls.shellFrame({
      prototypeId: proto.id, versionId: servedVersionId, shellOrigin: shellOriginFor(req),
      legacySrc: `/p/${req.params.shareToken}/raw${qs}`,
    });
    output = readView('proto-shell.html')
      .split('{{rawSrc}}').join(frame.src.replace(/&/g, '&amp;').replace(/"/g, '&quot;'))
      .split('{{frameSandbox}}').join(frame.sandbox)
      .split('{{sdkTag}}').join(shellSdkTag(proto.id, displayEmail, versionCtx));
  }

  await getDb().query(
    'INSERT INTO access_log (prototype_id, email, opened_at, user_agent) VALUES ($1,$2,$3,$4)',
    [proto.id, displayEmail, new Date().toISOString(), req.headers['user-agent'] || '']
  );

  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  res.send(output);
});

// Raw HTML-prototype content for the shell iframe. Carries only the lightweight
// frame-bridge (not the full SDK). Markdown is never served here — it has no
// iframe — so a markdown token 302s to its in-document /view.
router.get('/:shareToken/raw', async (req, res) => {
  const resolved = await resolveServed(req, res);
  if (!resolved) return;
  const { documentHtml, contentType } = resolved;
  if (contentType === 'markdown') {
    return res.redirect(302, `/p/${req.params.shareToken}/view`);
  }
  const output = injectBridge(documentHtml, shellOriginFor(req));
  setHtmlSandboxCsp(res);
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  res.send(output);
});

module.exports = router;
