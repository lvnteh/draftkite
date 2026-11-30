// src/routes/threads.js
// Canonical thread page and invitation-entry endpoint (plan §3, §5).
//
// Routes:
//   GET  /prototypes/:prototypeId/threads/:threadId[?reply=:replyId]
//        → show the thread to an authorized visitor; entry page for anonymous ones.
//   POST /prototypes/:prototypeId/threads/:threadId/entry
//        → accept a personal-invitation URL from a reviewer, validate it, then
//          pass the visitor into the email gate with `next` pointing here.
//
// A thread link identifies a destination; it NEVER grants access on its own.
// Anonymous visitors see a generic entry page offering account sign-in and a
// field to paste their personal-invitation URL. No prototype name, thread text,
// version list, reviewer email, or screenshot is disclosed before authorization.
const express = require('express');
const rateLimit = require('express-rate-limit');
const { getDb } = require('../db');
const reviewAccess = require('../services/reviewAccess');
const threadQuery = require('../services/threadQuery');
const reviewBriefs = require('../services/reviewBriefs');
const reviewerInvitations = require('../services/reviewerInvitations');
const reviewerSessions = require('../services/reviewerSessions');
const orgs = require('../services/orgs');
const config = require('../config');

const router = express.Router({ mergeParams: true });

// No-store + no-referrer on all thread page and entry responses.
function setPrivateHeaders(res) {
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Referrer-Policy', 'no-referrer');
}

// Rate limiter for POST /entry — bounded entry attempts per IP.
const entryLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 20,
  standardHeaders: true,
  legacyHeaders: false,
  message: 'Too many entry attempts. Please try again later.',
});

// Canonical base URL (never trusts Host header for link construction).
function appOrigin() {
  try { return new URL(config.baseUrl).origin; } catch { return config.baseUrl; }
}

// The shape of a personal-invitation URL we accept in the POST /entry body.
// Must match the pattern /review/:invitationId/link/:secret exactly.
// Returns { invitationId, secret } or null.
function parseInvitationUrl(raw) {
  if (!raw || typeof raw !== 'string') return null;
  // Accept either relative paths or the full application origin.
  let pathname;
  try {
    const u = new URL(raw.startsWith('/') ? `http://localhost${raw}` : raw);
    // Reject non-application origins.
    if (!raw.startsWith('/') && u.origin !== appOrigin()) return null;
    pathname = u.pathname;
  } catch { return null; }
  const m = pathname.match(/^\/review\/([A-Za-z0-9_-]{1,64})\/link\/([A-Za-z0-9_=/-]{1,256})$/);
  if (!m) return null;
  return { invitationId: m[1], secret: m[2] };
}

// Render the anonymous entry page. No prototype/thread content is disclosed.
function renderEntryPage(res, { prototypeId, threadId, replyId, error } = {}) {
  setPrivateHeaders(res);
  const nextParam = replyId
    ? `/prototypes/${prototypeId}/threads/${threadId}?reply=${encodeURIComponent(replyId)}`
    : `/prototypes/${prototypeId}/threads/${threadId}`;
  const loginUrl = `/admin/login?next=${encodeURIComponent(nextParam)}`;
  const signupUrl = `/admin/signup?next=${encodeURIComponent(nextParam)}`;
  const entryAction = `/prototypes/${prototypeId}/threads/${threadId}/entry`;
  const errorHtml = error ? `<div class="alert">${String(error).replace(/[<>&"]/g, c => ({'<':'&lt;','>':'&gt;','&':'&amp;','"':'&quot;'}[c]))}</div>` : '';
  // Minimal inline HTML — no prototype name, no thread content, no hints.
  const html = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Thread — Draftkite</title>
  <link rel="stylesheet" href="/sdk/style.css">
  <style>
    body { font-family: system-ui, sans-serif; max-width: 480px; margin: 60px auto; padding: 0 16px; }
    .card { background: #fff; border: 1px solid #e5e7eb; border-radius: 8px; padding: 24px; }
    h1 { font-size: 1.1rem; margin-bottom: 4px; }
    p.sub { color: #6b7280; font-size: 0.875rem; margin-bottom: 20px; }
    .divider { border: none; border-top: 1px solid #e5e7eb; margin: 20px 0; }
    .btn { display: inline-block; padding: 8px 16px; border-radius: 6px; font-size: 0.875rem; text-decoration: none; }
    .btn-primary { background: #2563eb; color: #fff; }
    .btn-secondary { background: #f3f4f6; color: #374151; }
    input[type=text] { width: 100%; box-sizing: border-box; padding: 8px 10px; border: 1px solid #d1d5db; border-radius: 6px; font-size: 0.875rem; margin-bottom: 8px; }
    .alert { background: #fef2f2; color: #b91c1c; border: 1px solid #fca5a5; border-radius: 6px; padding: 10px 12px; font-size: 0.875rem; margin-bottom: 12px; }
    .actions { display: flex; gap: 8px; flex-wrap: wrap; }
  </style>
</head>
<body>
<div class="card">
  <h1>Sign in to view this thread</h1>
  <p class="sub">This link opens a feedback thread. Access requires an org account or a personal review invitation.</p>
  ${errorHtml}
  <div class="actions">
    <a href="${loginUrl}" class="btn btn-primary">Sign in</a>
    <a href="${signupUrl}" class="btn btn-secondary">Create account</a>
  </div>
  <hr class="divider">
  <p class="sub">Already have a personal invitation link? Paste it below to continue.</p>
  <form method="POST" action="${entryAction}">
    <input type="hidden" name="next" value="${nextParam}">
    <input type="text" name="invitationUrl" placeholder="Paste your invitation link" autocomplete="off" spellcheck="false">
    <button type="submit" class="btn btn-secondary">Continue with invitation</button>
  </form>
</div>
</body>
</html>`;
  res.status(200).send(html);
}

// Render the thread page for an authorized actor.
// This is a minimal server-rendered page that tells the SDK which thread to open.
// The SDK's openThread() call handles loading and displaying the actual content.
function renderThreadPage(res, { prototypeId, threadId, replyId, actor, versionCtx, reviewBrief, proto }) {
  setPrivateHeaders(res);
  const threadJson = JSON.stringify({ prototypeId, threadId, replyId: replyId || null });
  const actorJson = JSON.stringify({
    kind: actor.kind,
    email: actor.email,
    role: actor.role || null,
  });
  const versionJson = JSON.stringify(versionCtx);
  const briefJson = reviewBrief ? JSON.stringify(reviewBrief) : null;
  // Decide the view URL to link to for "Open prototype":
  let viewUrl = null;
  if (proto && proto.share_token) {
    viewUrl = versionCtx.versionNumber != null
      ? `/p/${proto.share_token}/view?version=${versionCtx.versionNumber}`
      : `/p/${proto.share_token}/view`;
  }
  // escape single quotes for safe embedding in single-quoted body attributes.
  const attrEsc = (s) => String(s).replace(/&/g, '&amp;').replace(/'/g, '&#39;').replace(/</g, '&lt;');
  const html = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Thread — Draftkite</title>
  <link rel="stylesheet" href="/sdk/style.css">
</head>
<body
  data-thread='${attrEsc(threadJson)}'
  data-actor='${attrEsc(actorJson)}'
  data-version-ctx='${attrEsc(versionJson)}'
  ${briefJson ? `data-review-brief='${attrEsc(briefJson)}'` : ''}
  ${viewUrl ? `data-view-url="${attrEsc(viewUrl)}"` : ''}
>
<noscript><p>JavaScript is required to view this thread.</p></noscript>
<script>
  // The SDK openThread() call is wired from public/sdk/feedback.js when it
  // detects data-thread on the body.
</script>
<script src="/sdk/feedback.js"></script>
</body>
</html>`;
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  res.status(200).send(html);
}

// GET /prototypes/:prototypeId/threads/:threadId
router.get('/:threadId', async (req, res) => {
  const { prototypeId, threadId } = req.params;
  const requestedReplyId = req.query.reply || null;

  if (!threadQuery.isValidId(prototypeId) || !threadQuery.isValidId(threadId)) {
    setPrivateHeaders(res);
    return res.status(404).send('Thread not found.');
  }

  // Confirm the prototype exists (without disclosing its name to anonymous visitors).
  const { rows: protoRows } = await getDb().query(
    'SELECT id, share_token FROM prototypes WHERE id = $1', [prototypeId]);
  const proto = protoRows[0];
  if (!proto) {
    setPrivateHeaders(res);
    return res.status(404).send('Thread not found.');
  }

  // Resolve the thread (normalize reply/root, derive version context).
  const thread = await threadQuery.resolveThread(prototypeId, threadId, { requestedReplyId });
  if (!thread) {
    setPrivateHeaders(res);
    return res.status(404).send('Thread not found.');
  }

  // Authorize the visitor.
  const actor = await reviewAccess.resolveActor(req, prototypeId);
  if (!actor) {
    // Not authorized — show the entry page (no thread content disclosed).
    return renderEntryPage(res, {
      prototypeId,
      threadId: thread.root.id,
      replyId: thread.replyId,
    });
  }

  // Redirect to the canonical URL if the input was a reply-normalized root.
  // Only needed when the caller passed a reply ID as the threadId — resolveThread
  // normalizes it to the root and sets the replyId. The canonical URL has the
  // correct root ID with ?reply= appended.
  if (threadId !== thread.root.id) {
    setPrivateHeaders(res);
    return res.redirect(302, thread.canonicalUrl);
  }

  // Review brief for the thread's ORIGINAL version (review-brief plan §3). On a
  // thread entry the brief is made AVAILABLE with an unseen indicator but must
  // NOT auto-open (discussion keeps priority) and opening the thread must NOT
  // record a dismissal — so autoOpen is always false here. Resolved only when the
  // original version is known; an unknown/missing original gets no substituted brief.
  let reviewBrief = null;
  if (thread.versionCtx && thread.versionCtx.versionId) {
    const snap = await reviewBriefs.briefSnapshotForVersion({ versionId: thread.versionCtx.versionId, actor });
    if (snap) reviewBrief = { ...snap, autoOpen: false };
  }

  renderThreadPage(res, {
    prototypeId,
    threadId: thread.root.id,
    replyId: thread.replyId,
    actor,
    versionCtx: thread.versionCtx,
    reviewBrief,
    proto,
  });
});

// POST /prototypes/:prototypeId/threads/:threadId/entry
// Accept a personal-invitation URL pasted by the reviewer, validate it against
// this prototype, then redirect to the matching-email gate with `next` pointing
// back here. Never fetches the supplied URL; never establishes a grant; GET/HEAD
// alone never grant access.
router.post('/:threadId/entry', entryLimiter, async (req, res) => {
  const { prototypeId, threadId } = req.params;
  setPrivateHeaders(res);

  // Validate identifiers.
  if (!threadQuery.isValidId(prototypeId) || !threadQuery.isValidId(threadId)) {
    return res.status(404).send('Thread not found.');
  }

  // Bounded input.
  const rawUrl = typeof req.body.invitationUrl === 'string'
    ? req.body.invitationUrl.trim().slice(0, 512)
    : '';
  const nextParam = typeof req.body.next === 'string'
    ? req.body.next.trim().slice(0, 256)
    : `/prototypes/${prototypeId}/threads/${threadId}`;

  // Reject cross-origin form submissions (same-origin or null allowed for
  // top-level form navigation). Same check as review.js gate entry.
  const origin = req.get('origin');
  if (origin && origin !== 'null') {
    const proto2 = String(req.headers['x-forwarded-proto'] || req.protocol || 'http').split(',')[0].trim();
    const host = req.headers['x-forwarded-host'] || req.headers.host;
    const selfOrigin = host ? `${proto2}://${host}` : null;
    if (selfOrigin && origin !== selfOrigin) {
      return res.status(403).send('Cross-origin requests are not allowed.');
    }
  }

  if (!rawUrl) {
    return renderEntryPage(res, {
      prototypeId, threadId,
      error: 'Please paste your personal invitation link.',
    });
  }

  const parsed = parseInvitationUrl(rawUrl);
  if (!parsed) {
    return renderEntryPage(res, {
      prototypeId, threadId,
      error: 'That does not look like a valid invitation link.',
    });
  }

  // Validate the invitation: must be usable AND belong to this exact prototype.
  const invitation = await reviewerInvitations.findUsableBySecret(parsed.invitationId, parsed.secret);
  if (!invitation) {
    return renderEntryPage(res, {
      prototypeId, threadId,
      error: 'That invitation link is invalid, expired, or has been revoked.',
    });
  }
  if (invitation.prototype_id !== prototypeId) {
    return renderEntryPage(res, {
      prototypeId, threadId,
      error: 'That invitation is for a different prototype.',
    });
  }

  // Do NOT store/log the secret. Do NOT establish a grant here. Redirect to the
  // existing email gate with `next` carrying the thread destination. The gate will
  // establish the grant and redirect back after a successful email confirmation.
  //
  // The secret is NOT included in the `next` parameter — it stays only in the
  // redirect target path, never in a parameter that might be logged or forwarded.
  const gatePath = `/review/${parsed.invitationId}/link/${encodeURIComponent(parsed.secret)}`;
  const gateUrl = `${gatePath}?next=${encodeURIComponent(nextParam)}`;
  res.redirect(302, gateUrl);
});

module.exports = router;
