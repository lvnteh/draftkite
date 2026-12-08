// src/routes/admin/index.js — assembles the admin router from the route groups.
// Registration order is significant (Express matches in order) and mirrors the
// original single-file src/routes/admin.js exactly.
const express = require('express');
const orgs = require('../../services/orgs');
const storageErrors = require('../../middleware/storageErrors');
const { upload, getOrgPrototype, canonicalRedirect } = require('./shared');
const auth = require('./auth');
const account = require('./account');
const orgPages = require('./orgs');
const {
  createTokenHandler, listTokensHandler, revokeTokenHandler, tokensPageHandler,
  membersPageHandler, orgMembersJsonHandler, inviteCreateHandler, inviteRevokeHandler,
  inviteReissueHandler, setMemberRoleHandler, removeMemberHandler, renameOrgHandler,
  deleteOrgHandler,
} = orgPages;
const { listReviewerInvitationsHandler, createReviewerInvitationHandler, copyReviewerInvitationHandler, extendReviewerInvitationHandler, replaceReviewerInvitationHandler, revokeReviewerInvitationHandler, reissueReviewerInvitationHandler, orgReviewerInvitationsPageHandler, archiveExpiredReviewerInvitationsHandler } = require('./reviewerInvitations');
const { listPrototypesHandler, createPrototypeHandler, prototypeDetailHandler, prototypeSettingsHandler, createVersionHandler, publishVersionHandler, allowlistCountHandler, briefGetHandler, briefPreviewHandler, briefSaveHandler, briefDiscardHandler, briefPublishHandler, briefUnpublishHandler, deletePrototypeHandler, listCommentsHandler, replyCommentHandler, commentResolutionHandler, commentScreenshotHandler, clearCommentsHandler, deleteCommentHandler, accessLogHandler, previewHandler, listVersionsHandler, explanationsHandler, funnelsHandler, memberOpenHandler } = require('./prototypes');

const router = express.Router();

auth.register(router);
account.register(router);
orgPages.register(router);

// ====================================================================
// Org-scoped resources (prototypes, tokens, members, settings).
//
// Canonical URLs live under `/admin/orgs/:orgId/...` (Task 3). Each handler is
// defined ONCE and registered on BOTH:
//   * `orgRouter` — mounted at `/orgs/:orgId`, guarded by requireOrgParam /
//     requireAdminParam (org resolved from the URL — two tabs, two orgs).
//   * the legacy `router` under `/prototypes...`/`/tokens...`, guarded by the
//     session-based requireOrg / requireAdmin, kept for backward compatibility.
// Legacy READ links redirect to the canonical URL; legacy MUTATION routes still
// work but validate a rendered `expectedOrgId` and reject a mismatch (so a stale
// unscoped form can't post into the wrong org). Both guards set req.orgId /
// req.orgRole / req.userId, so the shared handlers never care which gate ran.
// ====================================================================

const orgRouter = express.Router({ mergeParams: true });

orgRouter.get('/prototypes/:id/open', orgs.requireOrgParam, memberOpenHandler);

orgRouter.get('/prototypes', orgs.requireOrgParam, listPrototypesHandler);
orgRouter.post('/prototypes', orgs.requireAdminParam, upload.single('file'), createPrototypeHandler);
orgRouter.get('/prototypes/:id', orgs.requireOrgParam, prototypeDetailHandler);
orgRouter.post('/prototypes/:id/settings', orgs.requireAdminParam, prototypeSettingsHandler);
orgRouter.post('/prototypes/:id/versions', orgs.requireAdminParam, upload.single('file'), createVersionHandler);
orgRouter.post('/prototypes/:id/publish', orgs.requireAdminParam, publishVersionHandler);
// Review brief editor (admin-only; CSRF applied at the /admin mount).
orgRouter.get('/prototypes/:id/versions/:version/review-brief', orgs.requireAdminParam, briefGetHandler);
orgRouter.post('/prototypes/:id/versions/:version/review-brief/preview', orgs.requireAdminParam, briefPreviewHandler);
orgRouter.put('/prototypes/:id/versions/:version/review-brief/draft', orgs.requireAdminParam, briefSaveHandler);
orgRouter.delete('/prototypes/:id/versions/:version/review-brief/draft', orgs.requireAdminParam, briefDiscardHandler);
orgRouter.put('/prototypes/:id/versions/:version/review-brief/publication', orgs.requireAdminParam, briefPublishHandler);
orgRouter.delete('/prototypes/:id/versions/:version/review-brief/publication', orgs.requireAdminParam, briefUnpublishHandler);
orgRouter.get('/prototypes/:id/allowlist-count', orgs.requireOrgParam, allowlistCountHandler);
// Reviewer invitations (per-prototype). List is a read (viewers may see status);
// every mutation is admin-only.
orgRouter.get('/prototypes/:id/reviewer-invitations', orgs.requireOrgParam, listReviewerInvitationsHandler);
orgRouter.post('/prototypes/:id/reviewer-invitations', orgs.requireAdminParam, createReviewerInvitationHandler);
orgRouter.post('/prototypes/:id/reviewer-invitations/:invitationId/copy', orgs.requireAdminParam, copyReviewerInvitationHandler);
orgRouter.post('/prototypes/:id/reviewer-invitations/:invitationId/extend', orgs.requireAdminParam, extendReviewerInvitationHandler);
orgRouter.post('/prototypes/:id/reviewer-invitations/:invitationId/replace', orgs.requireAdminParam, replaceReviewerInvitationHandler);
orgRouter.post('/prototypes/:id/reviewer-invitations/:invitationId/revoke', orgs.requireAdminParam, revokeReviewerInvitationHandler);
orgRouter.post('/prototypes/:id/reviewer-invitations/:invitationId/reissue', orgs.requireAdminParam, reissueReviewerInvitationHandler);
orgRouter.delete('/prototypes/:id', orgs.requireAdminParam, deletePrototypeHandler);
orgRouter.post('/prototypes/:id/comments', orgs.requireOrgParam, listCommentsHandler);
orgRouter.get('/prototypes/:id/comments/:commentId/screenshot', orgs.requireAdminParam, commentScreenshotHandler);
orgRouter.post('/prototypes/:id/comments/:commentId/replies', orgs.requireOrgParam, replyCommentHandler);
orgRouter.put('/prototypes/:id/comments/:commentId/resolution', orgs.requireAdminParam, commentResolutionHandler);
orgRouter.delete('/prototypes/:id/comments', orgs.requireAdminParam, clearCommentsHandler);
orgRouter.delete('/prototypes/:id/comments/:commentId', orgs.requireAdminParam, deleteCommentHandler);
orgRouter.post('/prototypes/:id/access-log', orgs.requireOrgParam, accessLogHandler);
orgRouter.get('/prototypes/:id/preview', orgs.requireOrgParam, previewHandler);
orgRouter.get('/prototypes/:id/versions', orgs.requireOrgParam, listVersionsHandler);
orgRouter.get('/prototypes/:id/explanations', orgs.requireOrgParam, explanationsHandler);
orgRouter.get('/prototypes/:id/funnels', orgs.requireOrgParam, funnelsHandler);
orgRouter.post('/tokens', orgs.requireAdminParam, createTokenHandler);
orgRouter.get('/tokens', orgs.requireAdminParam, listTokensHandler);
orgRouter.delete('/tokens/:tokenId', orgs.requireAdminParam, revokeTokenHandler);
orgRouter.get('/tokens/page', orgs.requireAdminParam, tokensPageHandler);
// Members / invitations / org settings (Task 4 / 5)
orgRouter.get('/members', orgs.requireAdminParam, membersPageHandler);
orgRouter.get('/members.json', orgs.requireOrgParam, orgMembersJsonHandler);
orgRouter.post('/members/invite', orgs.requireAdminParam, inviteCreateHandler);
// Org-wide reviewer-invitation overview + bulk cleanup.
orgRouter.get('/reviewer-invitations', orgs.requireOrgParam, orgReviewerInvitationsPageHandler);
orgRouter.post('/reviewer-invitations/archive-expired', orgs.requireAdminParam, archiveExpiredReviewerInvitationsHandler);
orgRouter.post('/members/invite/:inviteId/revoke', orgs.requireAdminParam, inviteRevokeHandler);
orgRouter.post('/members/invite/:inviteId/reissue', orgs.requireAdminParam, inviteReissueHandler);
orgRouter.post('/members/:userId/role', orgs.requireAdminParam, setMemberRoleHandler);
orgRouter.post('/members/:userId/remove', orgs.requireAdminParam, removeMemberHandler);
orgRouter.post('/rename', orgs.requireAdminParam, renameOrgHandler);
orgRouter.delete('/', orgs.requireAdminParam, deleteOrgHandler);

router.use('/orgs/:orgId', orgRouter);

// ---- Legacy unscoped routes (backward compatibility) ----
// READ links redirect to the canonical URL after resolving the active org; the
// JSON/data + mutation routes keep working under the session guard and validate
// an optional expectedOrgId (rejecting a mismatch) so a stale form can't cross
// org boundaries.


router.get('/prototypes', orgs.requireOrg, (req, res) => canonicalRedirect(req, res, '/prototypes'));
// Resource-scoped legacy reads redirect ONLY after confirming the prototype
// belongs to the caller's active org (plan: "after checking resource
// membership"); a cross-org / missing id is a 404, same as the canonical route.
router.get('/prototypes/:id', orgs.requireOrg, async (req, res) => {
  if (!await getOrgPrototype(req.params.id, req.orgId, 'id')) return res.status(404).send('Not found.');
  canonicalRedirect(req, res, `/prototypes/${req.params.id}`);
});
router.get('/prototypes/:id/preview', orgs.requireOrg, async (req, res) => {
  if (!await getOrgPrototype(req.params.id, req.orgId, 'id')) return res.status(404).send('Not found.');
  canonicalRedirect(req, res, `/prototypes/${req.params.id}/preview`);
});
router.get('/tokens/page', orgs.requireAdmin, (req, res) => canonicalRedirect(req, res, '/tokens/page'));

// Legacy JSON/data GETs stay in place (consumed by older cached pages / tests).
router.get('/prototypes/:id/allowlist-count', orgs.requireOrg, allowlistCountHandler);
router.get('/prototypes/:id/versions', orgs.requireOrg, listVersionsHandler);
router.get('/prototypes/:id/explanations', orgs.requireOrg, explanationsHandler);
router.get('/prototypes/:id/funnels', orgs.requireOrg, funnelsHandler);
router.get('/prototypes/:id/comments/:commentId/screenshot', orgs.requireAdmin, commentScreenshotHandler);
router.get('/tokens', orgs.requireAdmin, listTokensHandler);

// Legacy mutations (expectedOrgId-validated inside each handler).
router.post('/prototypes', orgs.requireAdmin, upload.single('file'), createPrototypeHandler);
router.post('/prototypes/:id/settings', orgs.requireAdmin, prototypeSettingsHandler);
router.post('/prototypes/:id/versions', orgs.requireAdmin, upload.single('file'), createVersionHandler);
router.post('/prototypes/:id/publish', orgs.requireAdmin, publishVersionHandler);
router.delete('/prototypes/:id', orgs.requireAdmin, deletePrototypeHandler);
router.post('/prototypes/:id/comments', orgs.requireOrg, listCommentsHandler);
router.delete('/prototypes/:id/comments', orgs.requireAdmin, clearCommentsHandler);
router.delete('/prototypes/:id/comments/:commentId', orgs.requireAdmin, deleteCommentHandler);
router.post('/prototypes/:id/access-log', orgs.requireOrg, accessLogHandler);
router.post('/tokens', orgs.requireAdmin, createTokenHandler);
router.delete('/tokens/:tokenId', orgs.requireAdmin, revokeTokenHandler);

// Router-level error middleware: Multer LIMIT_FILE_SIZE -> 413, and storage
// capacity/availability errors thrown by async upload handlers -> 507/503
// (Express 5 forwards async rejections here). Unrecognized errors fall through
// to the default handler. Placed last so it sees errors from every route above.
router.use(storageErrors.middleware);

module.exports = router;
