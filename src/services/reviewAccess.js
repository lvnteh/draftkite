// src/services/reviewAccess.js
// Shared actor/access resolver for all prototype-read paths: canonical thread
// pages, delivery routes, and the cookie comment API. Extracted from routes/api.js
// resolveActor so the same logic runs in every entry point without duplication.
//
// Resolution order (plan §4):
//   1. Valid account session → org membership in the prototype's owning org.
//   2. Valid personal-invitation reviewer grant for EXACTLY this prototype.
//   3. Legacy shared-session reviewer (compatibility period only).
//
// Never switches the account's active org, never modifies reviewer-grant state.
const { getDb } = require('../db');
const accountContext = require('../middleware/accountContext');
const reviewerSessions = require('./reviewerSessions');
const orgs = require('./orgs');

// Resolve a structured actor for a request against `prototypeId`. Returns one of:
//   { kind:'account',          userId, email, role }
//   { kind:'invited_reviewer', email, invitationId }
//   { kind:'reviewer',         email }   (legacy compatibility)
//   null                                 (not authorized)
//
// This function is PURE READ — it never establishes grants, opens invitations,
// modifies sessions, or touches the active-org field.
async function resolveActor(req, prototypeId) {
  if (!prototypeId || !req.session) return null;

  // 1. Account actor: a current member of the prototype's owning org. The account
  //    session must pass the full registry check (not idle/absolute-expired, not
  //    revoked, credential version current, account not suspended, purpose='full').
  if (req.session.userId) {
    const account = await accountContext.resolveAccount(req);
    if (account) {
      const { rows } = await getDb().query(
        `SELECT m.role, u.email
           FROM prototypes p
           JOIN org_memberships m ON m.org_id = p.org_id
           JOIN users u ON u.id = m.user_id
          WHERE p.id = $1 AND u.id = $2`,
        [prototypeId, account.userId]
      );
      if (rows[0]) {
        return {
          kind: 'account',
          userId: account.userId,
          email: (rows[0].email || '').toLowerCase(),
          role: rows[0].role,
        };
      }
    }
  }

  // 2. Personal-invitation reviewer: a separate reviewer-session grant for THIS
  //    prototype that still revalidates (credential version current, invitation
  //    active, effective access still holds).
  const grant = await reviewerSessions.resolveGrant(req, prototypeId);
  if (grant) {
    return {
      kind: 'invited_reviewer',
      email: (grant.email || '').toLowerCase(),
      invitationId: grant.invitation.id,
    };
  }

  // 3. Legacy shared-session reviewer: bound to THIS prototype, email still passes
  //    effective access. Retained for the existing compatibility period.
  if (req.session.prototypeId === prototypeId && req.session.customerEmail) {
    const { allowed } = await orgs.effectiveReviewerAccess(prototypeId, req.session.customerEmail);
    if (allowed) {
      return { kind: 'reviewer', email: (req.session.customerEmail || '').toLowerCase() };
    }
  }

  return null;
}

// Convenience predicates matching routes/api.js.
const isAdmin = (actor) => !!actor && actor.kind === 'account' && actor.role === 'admin';
const canRead  = (actor) => !!actor;

module.exports = { resolveActor, isAdmin, canRead };
