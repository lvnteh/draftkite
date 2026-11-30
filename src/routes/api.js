// src/routes/api.js
const express = require('express');
const { getDb } = require('../db');
const { nanoid } = require('nanoid');
const annotations = require('../services/annotations');
const storage = require('../services/storage');
const orgs = require('../services/orgs');
const versions = require('../services/versions');
const reviewBriefs = require('../services/reviewBriefs');
const reviewerSessions = require('../services/reviewerSessions');
const reviewerCsrf = require('../middleware/reviewerCsrf');
const accountContext = require('../middleware/accountContext');

const router = express.Router();

// Make the reviewer-session CSRF token available to the CSRF guard so a
// personal-invitation reviewer (who has NO account session) can authorize
// mutations with the token stamped into their review shell. Best-effort: absence
// just means the account-token branch decides. Runs before the guard.
router.use(async (req, res, next) => {
  try {
    const session = await reviewerSessions.getSession(req);
    if (session) req._reviewerCsrfToken = session.csrf_token;
  } catch { /* ignore — guard falls back to account token */ }
  next();
});

// CSRF + same-origin / opaque-origin guard for these cookie-authenticated
// reviewer mutations. Applied router-wide: it is a no-op for safe methods and
// (in test/dev) for token-less same-origin requests, but ALWAYS rejects a
// mutation carrying `Origin: null` (the sandboxed prototype's opaque origin) or
// a cross-origin Origin — so a sandboxed prototype can never ride the reviewer's
// session cookie into a state change, and a forged frame message can't make the
// shell issue an accepted authenticated request from a foreign context.
router.use(reviewerCsrf);

// Own-comment edit/delete window (server-enforced, Task 6). The SDK also shows a
// 5-minute window client-side, but the server is the authority.
const EDIT_WINDOW_MS = 5 * 60 * 1000;

// Max decoded screenshot size we accept (8MB). Larger payloads are dropped
// (comment still posts without a screenshot) so a reviewer can't push huge
// blobs into storage.
const MAX_SCREENSHOT_BYTES = 8 * 1024 * 1024;
// Inline-thumbnail budget. There is NO image library in this app (no sharp/jimp)
// and we must not add one, so we cannot downscale server-side. Instead we store
// the ORIGINAL data URL as the "thumbnail" ONLY when it is small enough to live
// on the row cheaply (~60KB of base64 text); otherwise the thumb is null and the
// admin UI fetches the full image on demand via the screenshot route. The check
// is on the base64 character length (what actually gets stored).
const MAX_THUMB_BASE64 = 60 * 1024;

// Decode + store a pin screenshot. Returns one of:
//   { cols }              — screenshot stored (or inlined); cols are the DB columns
//   { cols: null }        — no screenshot to store (absent/invalid/oversized data);
//                           NOT a failure — the comment simply has no image
//   { cols: null, failed: true } — a screenshot WAS provided and valid, but the
//                           object store write failed. The comment still saves
//                           (text preserved), and the route adds a response warning
//                           so the UI can say the screenshot could not be saved.
// Never throws: decode/validation problems degrade to {cols:null}; only a storage
// write failure sets failed:true. (2026-11-27 volume-migration plan §4.)
async function handleScreenshot(screenshot) {
  // Decode + validate first. Any problem here is "no screenshot", not a failure.
  let buffer, w, h, xPct, yPct, dataUrl;
  try {
    if (!screenshot || typeof screenshot !== 'object') return { cols: null };
    ({ dataUrl, w, h, xPct, yPct } = screenshot);
    if (typeof dataUrl !== 'string' || !/^data:image\/png;base64,/.test(dataUrl)) return { cols: null };
    const base64 = dataUrl.slice(dataUrl.indexOf(',') + 1);
    buffer = Buffer.from(base64, 'base64');
    if (!buffer.length || buffer.length > MAX_SCREENSHOT_BYTES) return { cols: null };

    const frac = (v) => (typeof v === 'number' && isFinite(v)) ? Math.min(1, Math.max(0, v)) : null;
    const dim = (v) => (Number.isInteger(v) && v > 0 && v <= 100000) ? v : null;

    // Small enough to inline as the thumb → store it in the DB row, no object
    // write (so an object-store outage can't lose a small capture).
    const fitsInline = base64.length <= MAX_THUMB_BASE64;
    if (fitsInline) {
      return { cols: {
        screenshotKey: null, screenshotThumb: dataUrl,
        screenshotW: dim(w), screenshotH: dim(h), screenshotXPct: frac(xPct), screenshotYPct: frac(yPct),
      } };
    }

    // Large capture → object store. THIS is the only write that can "fail" in the
    // warn-the-user sense.
    const key = `${storage.SCREENSHOT_PREFIX}${nanoid()}.png`;
    try {
      await storage.putImage(key, buffer);
    } catch (e) {
      console.error('screenshot storage failed (comment saved without image):', e && e.code ? e.code : e);
      return { cols: null, failed: true };
    }
    return { cols: {
      screenshotKey: key, screenshotThumb: null,
      screenshotW: dim(w), screenshotH: dim(h), screenshotXPct: frac(xPct), screenshotYPct: frac(yPct),
    } };
  } catch (e) {
    console.error('screenshot handling error (comment proceeds without it):', e);
    return { cols: null };
  }
}

// Resolve a STRUCTURED actor for a request against `prototypeId`. This is the one
// place authorization/identity for the reviewer-facing SDK API is decided, and
// it is re-run on EVERY read/write (so a removed member / revoked allowlist entry
// loses access on their next request). Returns one of:
//   { kind:'account', userId, email, role }  — an authenticated org MEMBER acting
//        with their account (role = 'admin' | 'viewer'); identity is the canonical
//        users.email, NEVER a request-body email.
//   { kind:'invited_reviewer', email, invitationId } — a PERSONAL-invitation
//        reviewer whose separate reviewer-session grant for EXACTLY this prototype
//        revalidates (credential version current, invitation active, effective
//        access still holds). invitationId is the STABLE author identity (survives
//        link replacement). The display email is the server-held invitation email.
//   { kind:'reviewer', email }               — a LEGACY share-link reviewer whose
//        shared-session is bound to this prototype AND whose session email still
//        passes effective access. (Retained for existing sessions; no new ones.)
//   null                                       — not authorized for this prototype.
// An account membership takes precedence (richer capabilities); then a personal
// invitation grant; then a legacy shared-session reviewer.
async function resolveActor(req, prototypeId) {
  if (!prototypeId || !req.session) return null;

  // Account actor: a current member of the prototype's owning org. The account
  // SESSION must still be valid in the registry (not idle/absolute-expired, not
  // revoked, credential version current, account not suspended) — an expired or
  // revoked account must NOT resolve as a member here (plan §5). resolveAccount
  // returns null for a restricted pw-update session too.
  if (req.session.userId) {
    const account = await accountContext.resolveAccount(req);
    if (account) {
      const { rows } = await getDb().query(
        `SELECT m.role, u.email FROM prototypes p
           JOIN org_memberships m ON m.org_id = p.org_id
           JOIN users u ON u.id = m.user_id
          WHERE p.id = $1 AND u.id = $2`,
        [prototypeId, account.userId]);
      if (rows[0]) {
        return { kind: 'account', userId: account.userId, email: (rows[0].email || '').toLowerCase(), role: rows[0].role };
      }
    }
  }

  // Personal-invitation reviewer: a separate reviewer-session grant for THIS
  // prototype that still revalidates (see reviewerSessions.resolveGrant).
  const grant = await reviewerSessions.resolveGrant(req, prototypeId);
  if (grant) {
    return { kind: 'invited_reviewer', email: (grant.email || '').toLowerCase(), invitationId: grant.invitation.id };
  }

  // Legacy shared-session reviewer: bound to THIS prototype, email still effective.
  if (req.session.prototypeId === prototypeId && req.session.customerEmail) {
    const { allowed } = await orgs.effectiveReviewerAccess(prototypeId, req.session.customerEmail);
    if (allowed) return { kind: 'reviewer', email: (req.session.customerEmail || '').toLowerCase() };
  }
  return null;
}

// Capability predicates over a resolved actor (the Task 6 matrix). Reviewers and
// viewers may read + comment; only admins may moderate others' comments and
// create/edit/delete explanations.
const canComment = (actor) => !!actor; // any resolved actor may create comments/replies
const canModerate = (actor) => !!actor && actor.kind === 'account' && actor.role === 'admin';
const canExplain = (actor) => !!actor && actor.kind === 'account' && actor.role === 'admin';

// May `actor` edit/delete THIS comment row? Admins may always (moderation).
// Otherwise only the ORIGINAL author, and only within the 5-minute window, keyed
// off the server-derived author identity — never the request-body email:
//   account          : author_user_id === actor.userId
//   invited_reviewer : author_invitation_id === actor.invitationId (STABLE across
//                      link replacement, so a reviewer keeps own-comment rights
//                      after confirming with a new link). An email match alone is
//                      NEVER sufficient — a legacy email-entry session supplying
//                      the same address cannot edit an invited reviewer's comment.
//   reviewer (legacy): author_kind==='reviewer' && email matches
// Legacy rows (author_kind NULL) have insufficient identity and are admin-only.
function canEditOwnComment(actor, row) {
  if (canModerate(actor)) return true;
  if (!actor || !row.author_kind) return false;
  const withinWindow = (Date.now() - new Date(row.created_at).getTime()) <= EDIT_WINDOW_MS;
  if (!withinWindow) return false;
  if (actor.kind === 'account') return row.author_kind === 'account' && row.author_user_id === actor.userId;
  if (actor.kind === 'invited_reviewer') return row.author_kind === 'invited_reviewer' && row.author_invitation_id === actor.invitationId;
  if (actor.kind === 'reviewer') return row.author_kind === 'reviewer' && (row.email || '').toLowerCase() === actor.email;
  return false;
}

router.post('/comments', async (req, res) => {
  try {
    const { prototypeId, type, comment, element, breadcrumb, pageUrl, tag, xPct, yPct, parentId, anchor, screenshot } = req.body;
    if (!comment || !comment.trim()) return res.status(400).json({ error: 'Comment is required.' });
    if (!prototypeId) return res.status(400).json({ error: 'prototypeId is required.' });
    const actor = await resolveActor(req, prototypeId);
    if (!canComment(actor)) return res.status(403).json({ error: 'Forbidden.' });

    // Author identity is derived SERVER-SIDE from the resolved actor — the body's
    // `email` can never set authorship or editing rights. The display email is
    // the account's canonical email (members) or the validated reviewer email.
    const commentEmail = actor.email;
    const authorUserId = actor.kind === 'account' ? actor.userId : null;
    const authorKind = actor.kind;
    const authorInvitationId = actor.kind === 'invited_reviewer' ? actor.invitationId : null;

    try {
      let versionId;
      if (parentId) {
        const { rows: parentRows } = await getDb().query(
          'SELECT id, parent_id, version_id FROM comments WHERE id = $1 AND prototype_id = $2',
          [parentId, prototypeId]);
        if (!parentRows.length) return res.status(404).json({ error: 'Parent comment not found.' });
        if (parentRows[0].parent_id) return res.status(400).json({ error: 'Cannot reply to a reply.' });
        versionId = parentRows[0].version_id;           // reply inherits the parent's version
      } else {
        if (!['general', 'element', 'range'].includes(type)) return res.status(400).json({ error: 'Invalid type.' });
        ({ versionId } = await annotations.resolveViewedVersion(prototypeId, req.body.version));
      }
      const shot = parentId ? { cols: null } : await handleScreenshot(screenshot);
      const { id } = await annotations.createComment(prototypeId, versionId,
        { email: commentEmail, type, comment, element, breadcrumb, pageUrl, tag, xPct, yPct, parentId, anchor, authorUserId, authorKind, authorInvitationId, ...(shot.cols || {}) });
      // Text is always saved. If a provided screenshot could not be stored, add an
      // additive warning so the UI can say so — a successful text save must never
      // imply the image was retained.
      const body = { ok: true, id };
      if (shot.failed) body.warning = 'screenshot_not_saved';
      return res.status(201).json(body);
    } catch (e) {
      if (e.code === 'ANCHOR_REQUIRED') return res.status(400).json({ error: 'Range comment requires an anchor quote.' });
      throw e;
    }
  } catch (err) {
    console.error('POST /comments error:', err);
    res.status(500).json({ error: 'Internal server error.' });
  }
});

router.get('/comments/:prototypeId', async (req, res) => {
  try {
    const actor = await resolveActor(req, req.params.prototypeId);
    if (!actor) return res.status(403).json({ error: 'Forbidden.' });
    const { versionId } = await annotations.resolveViewedVersion(req.params.prototypeId, req.query.version);
    const result = await annotations.listComments(req.params.prototypeId, versionId);
    res.json(result);
  } catch (err) {
    console.error('GET /comments error:', err);
    res.status(500).json({ error: 'Internal server error.' });
  }
});

router.patch('/comments/:commentId', async (req, res) => {
  const { comment } = req.body;
  if (!comment || !comment.trim()) return res.status(400).json({ error: 'Comment is required.' });
  const { rows } = await getDb().query(
    'SELECT id, prototype_id, author_user_id, author_kind, author_invitation_id, email, created_at FROM comments WHERE id = $1',
    [req.params.commentId]);
  if (!rows.length) return res.status(404).json({ error: 'Not found.' });
  const row = rows[0];
  const actor = await resolveActor(req, row.prototype_id);
  if (!actor) return res.status(403).json({ error: 'Forbidden.' });
  // Editing is author-own (within the 5-min window) OR admin moderation. A viewer
  // / reviewer editing someone ELSE's comment (or past the window) is 403.
  if (!canEditOwnComment(actor, row)) return res.status(403).json({ error: 'You can only edit your own comment within five minutes of posting.' });
  await getDb().query('UPDATE comments SET comment = $1 WHERE id = $2', [comment.trim(), req.params.commentId]);
  res.json({ ok: true });
});

router.delete('/comments/:commentId', async (req, res) => {
  const { rows } = await getDb().query(
    'SELECT id, prototype_id, author_user_id, author_kind, author_invitation_id, email, created_at, screenshot_key FROM comments WHERE id = $1',
    [req.params.commentId]);
  if (!rows.length) return res.status(404).json({ error: 'Not found.' });
  const row = rows[0];
  const actor = await resolveActor(req, row.prototype_id);
  if (!actor) return res.status(403).json({ error: 'Forbidden.' });
  // Delete is author-own-within-window OR admin moderation (matrix: a viewer
  // cannot moderate others' comments; a reviewer cannot moderate at all).
  if (!canEditOwnComment(actor, row)) return res.status(403).json({ error: 'You can only delete your own comment within five minutes, unless you are an admin.' });
  const key = row.screenshot_key;
  await getDb().query('DELETE FROM comments WHERE id = $1', [req.params.commentId]);
  if (key) await storage.deleteImage(key).catch(() => {});
  res.json({ ok: true });
});

router.post('/nav', async (req, res) => {
  const { prototypeId, pageUrl } = req.body;
  if (!prototypeId || !pageUrl) return res.status(400).json({ error: 'prototypeId and pageUrl are required.' });
  const actor = await resolveActor(req, prototypeId);
  if (!actor) return res.status(403).json({ error: 'Forbidden.' });
  // Telemetry email is the server-derived actor identity, not a body field.
  await getDb().query(
    'INSERT INTO nav_events (prototype_id, email, page_url, occurred_at) VALUES ($1,$2,$3,$4)',
    [prototypeId, actor.email, String(pageUrl).slice(0, 500), new Date().toISOString()]
  );
  res.status(201).json({ ok: true });
});

router.get('/explanations/:prototypeId', async (req, res) => {
  const actor = await resolveActor(req, req.params.prototypeId);
  if (!actor) return res.status(403).json({ error: 'Forbidden.' });
  const { versionId } = await annotations.resolveViewedVersion(req.params.prototypeId, req.query.version);
  res.json(await annotations.listExplanations(req.params.prototypeId, versionId));
});

router.post('/explanations', async (req, res) => {
  const { prototypeId, elementSelector, xPct, yPct, pageUrl, body } = req.body;
  if (!prototypeId || !elementSelector || !body || !body.trim()) {
    return res.status(400).json({ error: 'prototypeId, elementSelector, and body are required.' });
  }
  const actor = await resolveActor(req, prototypeId);
  if (!actor) return res.status(403).json({ error: 'Forbidden.' });
  // Explanations are authored content — admin-only (matrix).
  if (!canExplain(actor)) return res.status(403).json({ error: 'Only admins can create explanations.' });
  try {
    const { versionId } = await annotations.resolveViewedVersion(prototypeId, req.body.version);
    const { id } = await annotations.createExplanation(prototypeId, versionId, { elementSelector, xPct, yPct, pageUrl, body });
    res.status(201).json({ ok: true, id });
  } catch (e) {
    if (e.code === '23505') return res.status(409).json({ error: 'Explanation already exists for this element.' });
    throw e;
  }
});

router.patch('/explanations/:id', async (req, res) => {
  const { body } = req.body;
  if (!body || !body.trim()) return res.status(400).json({ error: 'body is required.' });
  const { rows } = await getDb().query('SELECT prototype_id FROM explanations WHERE id = $1', [req.params.id]);
  if (!rows.length) return res.status(404).json({ error: 'Not found.' });
  const actor = await resolveActor(req, rows[0].prototype_id);
  if (!actor) return res.status(403).json({ error: 'Forbidden.' });
  if (!canExplain(actor)) return res.status(403).json({ error: 'Only admins can edit explanations.' });
  await getDb().query(
    'UPDATE explanations SET body = $1, updated_at = $2 WHERE id = $3',
    [body.trim(), new Date().toISOString(), req.params.id]
  );
  res.json({ ok: true });
});

router.delete('/explanations/:id', async (req, res) => {
  const { rows } = await getDb().query('SELECT prototype_id FROM explanations WHERE id = $1', [req.params.id]);
  if (!rows.length) return res.status(404).json({ error: 'Not found.' });
  const actor = await resolveActor(req, rows[0].prototype_id);
  if (!actor) return res.status(403).json({ error: 'Forbidden.' });
  if (!canExplain(actor)) return res.status(403).json({ error: 'Only admins can delete explanations.' });
  await getDb().query('DELETE FROM explanations WHERE id = $1', [req.params.id]);
  res.json({ ok: true });
});

// --- Review brief (reviewer-facing, review-brief plan §9) --------------------
// GET the published brief bound to a version the actor can access, with the
// actor's seen/unseen state. The SDK uses this to decide auto-open (only on a
// normal entry when unseen; the SDK itself suppresses auto-open on thread entry).
router.get('/prototypes/:prototypeId/versions/:version/review-brief', async (req, res) => {
  try {
    const actor = await resolveActor(req, req.params.prototypeId);
    if (!actor) return res.status(403).json({ error: 'Forbidden.' });
    // Resolve the version NUMBER the reviewer is viewing to its published row.
    // Reviewers only see published versions, so an explicit ?version must name one;
    // otherwise use the current published pointer.
    const n = parseInt(req.params.version, 10);
    let served = null;
    if (!Number.isNaN(n)) served = await versions.resolvePublishedVersion(req.params.prototypeId, n);
    if (!served) {
      const pub = await versions.resolvePublished(req.params.prototypeId);
      if (pub) {
        const num = await versions.publishedVersionNumber(req.params.prototypeId);
        const row = num != null ? await reviewBriefs.versionRow(req.params.prototypeId, num) : null;
        served = row ? { id: row.id, version: row.version } : null;
      }
    }
    if (!served) return res.json({ brief: null });
    const snapshot = await reviewBriefs.briefSnapshotForVersion({ versionId: served.id, actor });
    res.json({ version: served.version, versionId: served.id, brief: snapshot });
  } catch (err) {
    console.error('GET review-brief error:', err);
    res.status(500).json({ error: 'Internal server error.' });
  }
});

// POST dismiss: record that THIS actor saw the EXACT displayed revision. The
// revision id is supplied by the client (what it showed); it is reauthorized and
// validated to belong to this prototype. A legacy/anonymous actor persists
// nothing server-side (the SDK keeps a session-scoped suppression instead).
router.post('/prototypes/:prototypeId/versions/:version/review-brief/dismiss', async (req, res) => {
  try {
    const actor = await resolveActor(req, req.params.prototypeId);
    if (!actor) return res.status(403).json({ error: 'Forbidden.' });
    const revisionId = typeof req.body.revisionId === 'string' ? req.body.revisionId : null;
    if (!revisionId) return res.status(400).json({ error: 'revisionId is required.' });
    try {
      const persisted = await reviewBriefs.recordDismissal({ prototypeId: req.params.prototypeId, revisionId, actor });
      res.json({ ok: true, persisted });
    } catch (e) {
      if (e.code === 'NOT_FOUND') return res.status(404).json({ error: e.message });
      throw e;
    }
  } catch (err) {
    console.error('POST review-brief/dismiss error:', err);
    res.status(500).json({ error: 'Internal server error.' });
  }
});

module.exports = router;
