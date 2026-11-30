// src/services/reviewerSessions.js
// SEPARATE reviewer session + grant store (2026-11-30 plan §7). Independent of
// express-session / account auth: a reviewer carries an opaque session id in a
// dedicated HttpOnly cookie, and every prototype-scoped grant lives in Postgres.
//
// WHY separate (not req.session): account login lifetime must be untouched by
// reviewer entry/exit, a reviewer must be able to hold grants for SEVERAL
// prototypes at once (20-grant cap), and account logout/switch must be able to
// clear reviewer state on a shared browser without touching the account session.
//
// Grant model:
//   - One session row owns N grants, one per prototype (UNIQUE(session,proto)).
//   - A grant is bound to invitation_id + credential_version + prototype_id with a
//     FIXED expiry = min(now+14d, invitation.expires_at). Ordinary activity never
//     extends it (no sliding window).
//   - resolveGrant re-validates on EVERY request: the grant's credential_version
//     must still equal the invitation's (replace/reissue bumps it → old grant
//     dies), the invitation must still be 'active' and unexpired, and effective
//     reviewer access must still hold. So revoke/replace/membership-loss all take
//     effect on the reviewer's next request.
const crypto = require('crypto');
const { nanoid } = require('nanoid');
const { getDb } = require('../db');
const config = require('../config');
const reviewerInvitations = require('./reviewerInvitations');
const orgs = require('./orgs');

const COOKIE_NAME = 'dk_reviewer_sid';
const SESSION_TTL_DAYS = 14;
const GRANT_TTL_DAYS = 14;
const MAX_GRANTS = 20;

function nowIso() { return new Date().toISOString(); }
function newCsrf() { return crypto.randomBytes(32).toString('hex'); }

// Read our ONE reviewer-session cookie straight from the Cookie header — the app
// has no cookie-parser dependency and we only ever need this single name. Returns
// the decoded value or undefined. Tolerant of whitespace and other cookies.
function readSidCookie(req) {
  if (req.cookies && req.cookies[COOKIE_NAME]) return req.cookies[COOKIE_NAME];
  const header = req.headers && req.headers.cookie;
  if (!header) return undefined;
  for (const part of header.split(';')) {
    const eq = part.indexOf('=');
    if (eq === -1) continue;
    const name = part.slice(0, eq).trim();
    if (name === COOKIE_NAME) {
      try { return decodeURIComponent(part.slice(eq + 1).trim()); }
      catch { return part.slice(eq + 1).trim(); }
    }
  }
  return undefined;
}

function cookieOptions() {
  return {
    httpOnly: true,
    sameSite: 'lax',
    secure: config.isProduction,
    path: '/',
    maxAge: SESSION_TTL_DAYS * 86400000,
  };
}

// Read the reviewer session row named by the cookie, or null. Prunes nothing;
// resolveGrant does the per-request validation. Returns the row incl. csrf_token.
async function getSession(req) {
  const sid = readSidCookie(req);
  if (!sid) return null;
  const { rows } = await getDb().query(
    'SELECT * FROM reviewer_sessions WHERE id = $1', [sid]);
  const row = rows[0];
  if (!row) return null;
  if (new Date(row.expires_at).getTime() < Date.now()) return null;
  return row;
}

// Ensure a reviewer session exists for this browser and return its row. Creates
// one (and sets the cookie) when absent. Rotates the session id ONLY via
// rotateOnEntry (below), not here — this is the lazy "make sure we have one".
async function ensureSession(req, res) {
  let session = await getSession(req);
  if (session) return session;
  const id = nanoid(32);
  const now = nowIso();
  const expiresAt = new Date(Date.now() + SESSION_TTL_DAYS * 86400000).toISOString();
  const { rows } = await getDb().query(
    `INSERT INTO reviewer_sessions (id, csrf_token, created_at, expires_at)
     VALUES ($1,$2,$3,$4) RETURNING *`, [id, newCsrf(), now, expiresAt]);
  res.cookie(COOKIE_NAME, id, cookieOptions());
  return rows[0];
}

// The gate's CSRF token for this browser's reviewer session (double-submit, like
// the account csrf). Creates the session if needed so the GET gate can stamp it.
async function ensureGateCsrf(req, res) {
  const session = await ensureSession(req, res);
  return session.csrf_token;
}

function readCsrf(session, req) {
  if (!session) return false;
  const provided = req.get('x-csrf-token')
    || (req.body && typeof req.body === 'object' ? req.body._csrf : undefined);
  if (!provided) return false;
  const a = Buffer.from(String(provided));
  const b = Buffer.from(String(session.csrf_token));
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

// Establish (or replace) the grant for a prototype after a SUCCESSFUL email gate.
// Rotates the session id to defend against fixation while preserving the other
// grants, enforces the 20-grant cap (prune expired first, then oldest), and sets
// the fixed grant expiry. Returns { session, grant, evicted } (evicted = ids of
// grants dropped to make room, so the caller can explain re-entry).
async function establishGrant(req, res, { invitation }) {
  const client = await getDb().connect();
  try {
    await client.query('BEGIN');

    // Load or create the session row (locked) so concurrent tabs don't lose updates.
    let session = await getSession(req);
    let sid = session ? session.id : null;
    if (!sid) {
      sid = nanoid(32);
      const expiresAt = new Date(Date.now() + SESSION_TTL_DAYS * 86400000).toISOString();
      await client.query(
        `INSERT INTO reviewer_sessions (id, csrf_token, created_at, expires_at) VALUES ($1,$2,$3,$4)`,
        [sid, newCsrf(), nowIso(), expiresAt]);
    }
    await client.query('SELECT id FROM reviewer_sessions WHERE id = $1 FOR UPDATE', [sid]);

    // Fixed grant expiry = min(now+14d, invitation expiry).
    const grantCap = Date.now() + GRANT_TTL_DAYS * 86400000;
    const invExpiry = new Date(invitation.expires_at).getTime();
    const grantExpiry = new Date(Math.min(grantCap, invExpiry)).toISOString();

    // Replace this prototype's grant (entry as a different reviewer for the same
    // prototype swaps ONLY this prototype's grant).
    await client.query('DELETE FROM reviewer_grants WHERE session_id = $1 AND prototype_id = $2',
      [sid, invitation.prototype_id]);

    // Enforce cap: prune expired, then oldest, until < MAX_GRANTS remain (room for 1).
    const evicted = await pruneGrants(client, sid, MAX_GRANTS - 1);

    await client.query(
      `INSERT INTO reviewer_grants (id, session_id, invitation_id, prototype_id, credential_version, entered_at, expires_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7)`,
      [nanoid(16), sid, invitation.id, invitation.prototype_id, invitation.credential_version, nowIso(), grantExpiry]);

    // Session-fixation defense: rotate the session id on successful entry,
    // carrying all grants + csrf forward to the new id.
    const newSid = nanoid(32);
    await client.query('UPDATE reviewer_sessions SET id = $1 WHERE id = $2', [newSid, sid]);
    await client.query('COMMIT');

    res.cookie(COOKIE_NAME, newSid, cookieOptions());
    return { sessionId: newSid, grantExpiry, evicted };
  } catch (e) {
    try { await client.query('ROLLBACK'); } catch { /* ignore */ }
    throw e;
  } finally {
    client.release();
  }
}

// Prune expired grants first, then oldest, until at most `keep` remain. Returns
// the prototype_ids of grants that were evicted (not counting expired ones).
async function pruneGrants(client, sid, keep) {
  await client.query(
    'DELETE FROM reviewer_grants WHERE session_id = $1 AND expires_at < $2', [sid, nowIso()]);
  const { rows } = await client.query(
    'SELECT id, prototype_id FROM reviewer_grants WHERE session_id = $1 ORDER BY entered_at ASC', [sid]);
  const evicted = [];
  let excess = rows.length - keep;
  for (let i = 0; i < rows.length && excess > 0; i++, excess--) {
    await client.query('DELETE FROM reviewer_grants WHERE id = $1', [rows[i].id]);
    evicted.push(rows[i].prototype_id);
  }
  return evicted;
}

// Resolve + REVALIDATE the current grant for a prototype. The one place a reviewer
// request is authorized. Returns { grant, invitation, email } or null. Re-checks:
//   - a live, unexpired session + grant
//   - grant.credential_version === invitation.credential_version (replace/reissue kills it)
//   - invitation status computes to 'active' (not revoked/expired/archived)
//   - effectiveReviewerAccess still holds (membership/allowlist loss kills it)
// On success, stamps last_activity_at (best-effort). NEVER trusts a body email.
async function resolveGrant(req, prototypeId) {
  if (!prototypeId) return null;
  const session = await getSession(req);
  if (!session) return null;
  const { rows } = await getDb().query(
    'SELECT * FROM reviewer_grants WHERE session_id = $1 AND prototype_id = $2', [session.id, prototypeId]);
  const grant = rows[0];
  if (!grant) return null;
  if (new Date(grant.expires_at).getTime() < Date.now()) return null;

  const invitation = await reviewerInvitations.getById(grant.invitation_id);
  if (!invitation) return null;
  if (grant.credential_version !== invitation.credential_version) return null;
  if (reviewerInvitations.computeStatus(invitation) !== 'active') return null;

  const { allowed } = await orgs.effectiveReviewerAccess(prototypeId, invitation.email);
  if (!allowed) return null;

  reviewerInvitations.markActivity(invitation.id);
  return { grant, invitation, email: invitation.email, session };
}

// Remove a single prototype's grant (reviewer "sign out of this review").
async function clearGrant(req, res, prototypeId) {
  const session = await getSession(req);
  if (!session) return;
  await getDb().query('DELETE FROM reviewer_grants WHERE session_id = $1 AND prototype_id = $2',
    [session.id, prototypeId]);
}

// Clear ALL reviewer state for this browser (called on account logout/switch so a
// shared machine doesn't carry a prior user's review context forward). Deletes the
// session row (grants cascade) and expires the cookie.
async function clearAll(req, res) {
  const sid = readSidCookie(req);
  if (sid) {
    await getDb().query('DELETE FROM reviewer_sessions WHERE id = $1', [sid]).catch(() => {});
  }
  if (res) res.clearCookie(COOKIE_NAME, { path: '/' });
}

// Housekeeping: delete expired sessions (grants cascade). Safe to call anytime.
async function purgeExpired() {
  await getDb().query('DELETE FROM reviewer_sessions WHERE expires_at < $1', [nowIso()]).catch(() => {});
}

module.exports = {
  COOKIE_NAME, SESSION_TTL_DAYS, GRANT_TTL_DAYS, MAX_GRANTS,
  getSession, ensureSession, ensureGateCsrf, readCsrf,
  establishGrant, resolveGrant, clearGrant, clearAll, purgeExpired,
};
