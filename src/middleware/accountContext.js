// src/middleware/accountContext.js
// Resolves and VALIDATES the authoritative account context for a request, before
// any Draftkite account-capable route trusts req.session.userId (2026-11-30 plan
// §5 "Integration and revocation"). It runs on the /admin router and is also
// consulted by the feedback API and member delivery via resolveAccount().
//
// Behavior: if the Express session carries a userId, we validate the registry
// row bound to this exact (user, sid). On success we set req.account = { userId,
// sessionId, role-agnostic } and extend the idle timer on qualifying activity.
// On failure we CLEAR the stale session identity so downstream guards see a
// logged-out request, and — for a page — redirect to sign-in with a continuation;
// for JSON/API we let the downstream guard emit its 401. We never 500 a user out
// over a transient check; a DB error denies (fail-closed) by clearing identity.
const accountSessions = require('../services/accountSessions');

// What counts as QUALIFYING activity for the 24h idle timer (plan §5: extend on
// "successful authenticated navigation or deliberate account actions"; NOT on
// "static assets, health checks, background polling, passive streams"). This
// middleware only runs on the /admin router — static assets live under /sdk,
// health is /health, and reviewer SDK polling hits /api (no accountContext) — so
// ANY validated /admin request (page GET or account action) is genuine account
// navigation and qualifies. The 60s write-throttle in touch() stops a burst of
// admin requests from amplifying into one write each.
async function resolve(req, _res, next) {
  try {
    if (req.session && req.session.userId && req.sessionID) {
      const result = await accountSessions.validate({ userId: req.session.userId, sid: req.sessionID });
      if (result.ok) {
        req.account = {
          userId: req.session.userId,
          sessionId: result.session.id,
          purpose: result.session.purpose,
          freshReauth: result.session.freshReauth,
        };
        // Extend idle on qualifying activity (any validated /admin request).
        accountSessions.touch(result.session.id);
      } else {
        // Stale/expired/revoked/version-mismatch/suspended → strip the identity so
        // downstream guards treat this as logged out. Keep the cookie row around;
        // a later successful login replaces it.
        req.accountInvalid = result.reason;
        delete req.session.userId;
      }
    }
  } catch {
    // Fail-closed: deny account authorization on a registry/DB error.
    if (req.session) delete req.session.userId;
    req.accountInvalid = 'error';
  }
  next();
}

// For the feedback API / member delivery: return a validated account context or
// null WITHOUT mutating the session (those routes may legitimately fall through
// to a reviewer grant). A failed validation returns null so the caller does not
// treat an expired account as a member.
async function resolveAccount(req) {
  try {
    if (!req.session || !req.session.userId || !req.sessionID) return null;
    const result = await accountSessions.validate({ userId: req.session.userId, sid: req.sessionID });
    if (!result.ok) return null;
    if (result.session.purpose !== 'full') return null; // restricted pw-update session is not a member
    return { userId: req.session.userId, sessionId: result.session.id };
  } catch {
    return null;
  }
}

module.exports = resolve;
module.exports.resolveAccount = resolveAccount;
