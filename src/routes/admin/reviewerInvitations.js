// src/routes/admin/reviewerInvitations.js — per-prototype + org-wide reviewer invitations.
const orgs = require('../../services/orgs');
const reviewerInvitations = require('../../services/reviewerInvitations');
const { renderAdmin, escapeHtml, getOrgPrototype, rejectOrgMismatch } = require('./shared');

// --- Reviewer invitations (personal-reviewer-invitations plan, Task 4) --------

// Build the absolute origin for turning a service-returned link PATH into a full
// shareable URL, honoring the reverse proxy's forwarded scheme/host.
function requestOrigin(req) {
  const proto = (req.headers['x-forwarded-proto'] || req.protocol || 'http').split(',')[0].trim();
  const host = req.headers['x-forwarded-host'] || req.headers.host;
  return `${proto}://${host}`;
}

// Map a reviewerInvitations service error to an HTTP response. Returns true if it
// handled (and sent) the error, false if the caller should rethrow/500.
function sendInvitationError(res, err) {
  switch (err && err.code) {
    case 'STALE_ACTION':
      res.status(409).json({ error: err.message || 'The invitation changed since you loaded it. Reload and try again.' });
      return true;
    case 'CONFLICT':
      res.status(409).json({ error: err.message || 'Conflict.' });
      return true;
    case 'NOT_FOUND':
      res.status(404).json({ error: err.message || 'Invitation not found.' });
      return true;
    case 'INVITATION_KEY':
      res.status(500).json({ error: 'Reviewer invitation link encryption is not configured. Set INVITATION_SECRET_KEY to enable invitations.' });
      return true;
    default:
      return false;
  }
}

// GET list (read; viewers may see status — the payload never carries secrets).
async function listReviewerInvitationsHandler(req, res) {
  if (!await getOrgPrototype(req.params.id, req.orgId, 'id')) return res.status(404).json({ error: 'Not found.' });
  const invitations = await reviewerInvitations.listForPrototype(req.params.id);
  res.setHeader('Cache-Control', 'no-store');
  res.json({ invitations });
}

// POST create/add reviewer (admin). Adds allowlist + issues in one tx; returns a
// link ONLY when a fresh secret was minted (created === true). An already-active
// reviewer returns created:false with no link (admin uses Copy).
async function createReviewerInvitationHandler(req, res) {
  if (rejectOrgMismatch(req, res)) return;
  if (!await getOrgPrototype(req.params.id, req.orgId, 'id')) return res.status(404).json({ error: 'Not found.' });
  const email = (req.body.email || '').trim();
  if (!email) return res.status(400).json({ error: 'Email is required.' });
  const windowDays = req.body.windowDays ? parseInt(req.body.windowDays, 10) : undefined;
  try {
    const { invitation, secret, created } = await reviewerInvitations.addReviewerAndIssue({
      prototypeId: req.params.id, email, actorUserId: req.userId, windowDays,
    });
    res.setHeader('Cache-Control', 'no-store');
    res.json({
      invitation: reviewerInvitations.toView(invitation),
      link: secret ? requestOrigin(req) + reviewerInvitations.linkPath(invitation.id, secret) : null,
      created: !!created,
    });
  } catch (err) {
    if (sendInvitationError(res, err)) return;
    console.error('createReviewerInvitation error:', err);
    res.status(500).json({ error: 'Internal server error.' });
  }
}

async function copyReviewerInvitationHandler(req, res) {
  if (rejectOrgMismatch(req, res)) return;
  if (!await getOrgPrototype(req.params.id, req.orgId, 'id')) return res.status(404).json({ error: 'Not found.' });
  try {
    const { path: linkPath } = await reviewerInvitations.copyLink(req.params.invitationId, req.params.id);
    res.setHeader('Cache-Control', 'no-store');
    res.json({ link: requestOrigin(req) + linkPath });
  } catch (err) {
    if (sendInvitationError(res, err)) return;
    console.error('copyReviewerInvitation error:', err);
    res.status(500).json({ error: 'Internal server error.' });
  }
}

async function extendReviewerInvitationHandler(req, res) {
  if (rejectOrgMismatch(req, res)) return;
  if (!await getOrgPrototype(req.params.id, req.orgId, 'id')) return res.status(404).json({ error: 'Not found.' });
  const expectedRevision = req.body.expectedRevision;
  let expiresAt = req.body.expiresAt;
  if (!expiresAt) {
    expiresAt = new Date(Date.now() + reviewerInvitations.DEFAULT_WINDOW_DAYS * 86400000).toISOString();
  }
  try {
    const row = await reviewerInvitations.extend({
      invitationId: req.params.invitationId, prototypeId: req.params.id,
      actorUserId: req.userId, expiresAt, expectedRevision,
    });
    res.json({ invitation: reviewerInvitations.toView(row) });
  } catch (err) {
    if (sendInvitationError(res, err)) return;
    console.error('extendReviewerInvitation error:', err);
    res.status(500).json({ error: 'Internal server error.' });
  }
}

async function replaceReviewerInvitationHandler(req, res) {
  if (rejectOrgMismatch(req, res)) return;
  if (!await getOrgPrototype(req.params.id, req.orgId, 'id')) return res.status(404).json({ error: 'Not found.' });
  try {
    const { invitation, path: linkPath } = await reviewerInvitations.replace({
      invitationId: req.params.invitationId, prototypeId: req.params.id,
      actorUserId: req.userId, expectedRevision: req.body.expectedRevision,
    });
    res.setHeader('Cache-Control', 'no-store');
    res.json({ invitation: reviewerInvitations.toView(invitation), link: requestOrigin(req) + linkPath });
  } catch (err) {
    if (sendInvitationError(res, err)) return;
    console.error('replaceReviewerInvitation error:', err);
    res.status(500).json({ error: 'Internal server error.' });
  }
}

async function revokeReviewerInvitationHandler(req, res) {
  if (rejectOrgMismatch(req, res)) return;
  if (!await getOrgPrototype(req.params.id, req.orgId, 'id')) return res.status(404).json({ error: 'Not found.' });
  try {
    const row = await reviewerInvitations.revoke({
      invitationId: req.params.invitationId, prototypeId: req.params.id,
      actorUserId: req.userId, expectedRevision: req.body.expectedRevision,
    });
    res.json({ invitation: reviewerInvitations.toView(row) });
  } catch (err) {
    if (sendInvitationError(res, err)) return;
    console.error('revokeReviewerInvitation error:', err);
    res.status(500).json({ error: 'Internal server error.' });
  }
}

async function reissueReviewerInvitationHandler(req, res) {
  if (rejectOrgMismatch(req, res)) return;
  if (!await getOrgPrototype(req.params.id, req.orgId, 'id')) return res.status(404).json({ error: 'Not found.' });
  const windowDays = req.body.windowDays ? parseInt(req.body.windowDays, 10) : undefined;
  try {
    const { invitation, path: linkPath } = await reviewerInvitations.reissue({
      invitationId: req.params.invitationId, prototypeId: req.params.id,
      actorUserId: req.userId, windowDays, expectedRevision: req.body.expectedRevision,
    });
    res.setHeader('Cache-Control', 'no-store');
    res.json({ invitation: reviewerInvitations.toView(invitation), link: requestOrigin(req) + linkPath });
  } catch (err) {
    if (sendInvitationError(res, err)) return;
    console.error('reissueReviewerInvitation error:', err);
    res.status(500).json({ error: 'Internal server error.' });
  }
}

// Org-wide invitation overview page.
async function orgReviewerInvitationsPageHandler(req, res) {
  const filter = ['all', 'active', 'expired', 'revoked', 'archived'].includes(req.query.filter)
    ? req.query.filter : 'all';
  const search = (req.query.search || '').toString().trim();
  const org = await orgs.getOrg(req.orgId);
  const invitations = await reviewerInvitations.listForOrg(req.orgId, { filter, search });
  const expiredCount = await reviewerInvitations.expiredCountForOrg(req.orgId);
  // The Organization (Settings) tab is admin-only; only render its link for
  // admins so a viewer isn't offered a tab that would 403.
  const orgTab = req.orgRole === 'admin'
    ? `<a href="/admin/orgs/${encodeURIComponent(req.orgId)}/members">Organization</a>`
    : '';
  renderAdmin(res, 'admin-reviewer-invitations.html', {
    orgId: req.orgId,
    orgName: escapeHtml(org ? org.name : ''),
    orgRole: req.orgRole,
    orgTab,
    filter,
    search: escapeHtml(search),
    expiredCount,
    invitationsJson: JSON.stringify(invitations).replace(/</g, '\\u003c'),
  });
}

async function archiveExpiredReviewerInvitationsHandler(req, res) {
  if (rejectOrgMismatch(req, res)) return;
  const invitationIds = Array.isArray(req.body.invitationIds) ? req.body.invitationIds : [];
  const result = await reviewerInvitations.archiveExpired({
    orgId: req.orgId, invitationIds, actorUserId: req.userId,
  });
  res.json(result);
}

module.exports = {
  listReviewerInvitationsHandler, createReviewerInvitationHandler, copyReviewerInvitationHandler,
  extendReviewerInvitationHandler, replaceReviewerInvitationHandler, revokeReviewerInvitationHandler,
  reissueReviewerInvitationHandler, orgReviewerInvitationsPageHandler,
  archiveExpiredReviewerInvitationsHandler,
};
