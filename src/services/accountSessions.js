// src/services/accountSessions.js
// Authoritative account-session registry (2026-11-30 plan §5). The Express
// session cookie only carries an opaque sid; this registry is the source of
// truth for whether an account identity is still valid. A row survives a cookie
// or session-store that outlives it, and a credential-version bump or revocation
// invalidates a row at the NEXT authorization check without needing the cookie.
//
// Timers (both enforced; equality means EXPIRED):
//   idle:     now < last_activity + accountIdleMs   (extended by qualifying nav)
//   absolute: now < authenticated_at + accountAbsoluteMs  (NEVER extended)
// The registry is authoritative, so we never rely on cookie `rolling` for these.
const crypto = require('crypto');
const { nanoid } = require('nanoid');
const { getDb } = require('../db');
const config = require('../config');

// Hash the Express session id before storing it, so the registry never holds the
// live cookie value. SHA-256 is fine here: the sid is already high-entropy.
function hashSid(sid) {
  return crypto.createHash('sha256').update(String(sid || '')).digest('hex');
}

const nowIso = () => new Date().toISOString();
const plus = (ms) => new Date(Date.now() + ms).toISOString();

// Establish a NEW account session row after a successful authentication. The
// caller has already regenerated the Express session (new sid) and bumped
// nothing; we snapshot the user's CURRENT cred_version so a concurrent password
// change that bumps it will invalidate this freshly-minted session too (an
// in-flight old-password login cannot outrace a reset — plan §5).
async function establish(db, { userId, sid, credVersion, purpose = 'full', userAgent, ip }) {
  const id = nanoid(16);
  const authAt = nowIso();
  // A restricted pw_update session is deliberately short-lived (plan §4: 10 min,
  // update-or-sign-out only) — it can set a new password without re-proving the
  // current one, so it must not linger on a shared machine. A full session uses
  // the normal 14-day absolute cap. The idle deadline is enforced at validate
  // time; for pw_update we also cap the absolute lifetime to the same 10 min.
  const absoluteMs = purpose === 'pw_update' ? config.pwUpdateSessionMs : config.accountAbsoluteMs;
  await (db || getDb()).query(
    `INSERT INTO account_sessions
       (id, user_id, sid_hash, cred_version, purpose, authenticated_at, last_activity,
        absolute_expiry, reauth_at, user_agent, created_ip, created_at)
     VALUES ($1,$2,$3,$4,$5,$6,$6,$7,$6,$8,$9,$6)`,
    [id, userId, hashSid(sid), credVersion, purpose, authAt, plus(absoluteMs),
     truncate(userAgent, 300), truncate(ip, 64)]
  );
  return { id, authenticatedAt: authAt };
}

function truncate(s, n) { return s == null ? null : String(s).slice(0, n); }

// Validate the account context for a request. Returns a typed result the
// middleware acts on. Reads the registry row bound to THIS sid for THIS user and
// checks: account exists + not suspended; row not revoked; cred_version matches
// the user's current version; both timers in the future. On any failure the
// identity is rejected (fail-closed). A DB error throws (caller denies).
async function validate({ userId, sid }) {
  const db = getDb();
  const sidHash = hashSid(sid);
  const { rows } = await db.query(
    `SELECT s.id, s.purpose, s.cred_version, s.authenticated_at, s.last_activity,
            s.absolute_expiry, s.reauth_at, s.revoked_at,
            u.auth_version, u.disabled_at
       FROM account_sessions s
       JOIN users u ON u.id = s.user_id
      WHERE s.user_id = $1 AND s.sid_hash = $2`,
    [userId, sidHash]
  );
  const row = rows[0];
  if (!row) return { ok: false, reason: 'no_session' };
  if (row.disabled_at) return { ok: false, reason: 'suspended' };
  if (row.revoked_at) return { ok: false, reason: 'revoked' };
  if (row.cred_version !== row.auth_version) return { ok: false, reason: 'version' };
  const now = Date.now();
  if (now >= new Date(row.absolute_expiry).getTime()) return { ok: false, reason: 'absolute_expired' };
  if (now >= new Date(row.last_activity).getTime() + config.accountIdleMs) return { ok: false, reason: 'idle_expired' };
  const freshReauth = row.reauth_at && (now < new Date(row.reauth_at).getTime() + config.reauthWindowMs);
  return {
    ok: true,
    session: {
      id: row.id,
      purpose: row.purpose,
      authenticatedAt: row.authenticated_at,
      absoluteExpiry: row.absolute_expiry,
      lastActivity: row.last_activity,
      freshReauth: !!freshReauth,
    },
  };
}

// Extend the idle deadline on QUALIFYING activity only (caller decides what
// qualifies — static assets/health/polling must NOT call this). Writes at most
// once per throttle window to avoid a write per request, and NEVER revives an
// already-expired row: the UPDATE is conditional on the row still being live and
// within both deadlines, computed in JS and re-checked in the WHERE clause so a
// concurrent revoke/expiry wins.
const ACTIVITY_WRITE_THROTTLE_MS = 60 * 1000;
async function touch(sessionId) {
  try {
    const now = Date.now();
    const { rows } = await getDb().query(
      'SELECT last_activity, absolute_expiry, revoked_at FROM account_sessions WHERE id = $1',
      [sessionId]
    );
    const row = rows[0];
    if (!row || row.revoked_at) return;
    const last = new Date(row.last_activity).getTime();
    // Already idle-expired or absolute-expired → do NOT revive.
    if (now >= last + config.accountIdleMs) return;
    if (now >= new Date(row.absolute_expiry).getTime()) return;
    // Throttle: only write if enough time passed since the last activity stamp.
    if (now - last < ACTIVITY_WRITE_THROTTLE_MS) return;
    await getDb().query(
      `UPDATE account_sessions SET last_activity = $2
         WHERE id = $1 AND revoked_at IS NULL AND last_activity = $3`,
      [sessionId, new Date(now).toISOString(), row.last_activity]
    );
  } catch { /* best-effort; a failed activity write never blocks a request */ }
}

// Mark the 5-minute sensitive-action window fresh after a password re-check. Does
// NOT extend either lifetime timer (plan §5) — only reauth_at moves.
async function markReauth(sessionId) {
  await getDb().query('UPDATE account_sessions SET reauth_at = $2 WHERE id = $1 AND revoked_at IS NULL',
    [sessionId, nowIso()]);
}

// Revoke a single session by its management id, scoped to the owner so one
// account can never revoke another's row. Returns the number revoked (0/1).
async function revoke(db, { sessionId, userId }) {
  const { rowCount } = await (db || getDb()).query(
    'UPDATE account_sessions SET revoked_at = $3 WHERE id = $1 AND user_id = $2 AND revoked_at IS NULL',
    [sessionId, userId, nowIso()]
  );
  return rowCount;
}

// Revoke every OTHER full session for a user (keep the current one). Used by
// "sign out all other sessions" and (with exceptId=null) by a global bump.
async function revokeOthers(db, { userId, exceptSessionId }) {
  const { rowCount } = await (db || getDb()).query(
    `UPDATE account_sessions SET revoked_at = $2
       WHERE user_id = $1 AND revoked_at IS NULL AND id <> COALESCE($3, '')`,
    [userId, nowIso(), exceptSessionId || null]
  );
  return rowCount;
}

async function revokeAll(db, { userId }) {
  const { rowCount } = await (db || getDb()).query(
    'UPDATE account_sessions SET revoked_at = $2 WHERE user_id = $1 AND revoked_at IS NULL',
    [userId, nowIso()]
  );
  return rowCount;
}

// List a user's live FULL sessions for the security page (never exposes
// sid_hash). Restricted pw_update sessions are excluded — they are ephemeral
// (10-min, update-or-sign-out) and are not a "device" the owner manages here.
// Marks the current one by matching the sid hash.
async function listForUser(userId, currentSid) {
  const { rows } = await getDb().query(
    `SELECT id, purpose, authenticated_at, last_activity, absolute_expiry, user_agent, created_ip, sid_hash
       FROM account_sessions
      WHERE user_id = $1 AND revoked_at IS NULL AND purpose = 'full'
      ORDER BY last_activity DESC`,
    [userId]
  );
  const curHash = currentSid ? hashSid(currentSid) : null;
  const now = Date.now();
  return rows
    .filter((r) => now < new Date(r.absolute_expiry).getTime()
      && now < new Date(r.last_activity).getTime() + config.accountIdleMs)
    .map((r) => ({
      id: r.id,
      purpose: r.purpose,
      current: curHash != null && r.sid_hash === curHash,
      authenticatedAt: r.authenticated_at,
      lastActivity: r.last_activity,
      absoluteExpiry: r.absolute_expiry,
      userAgent: r.user_agent || '',
      ip: r.created_ip || '',
    }));
}

// Bounded cleanup of expired sessions + old security events. Called by the
// periodic runner. Deletes rows past their absolute expiry (idle-expired rows are
// rejected at validate time and swept here once absolute passes) and events past
// retention. Returns counts. Never throws into the runner.
async function cleanupExpired() {
  const out = { sessions: 0, events: 0 };
  try {
    const s = await getDb().query('DELETE FROM account_sessions WHERE absolute_expiry < $1', [nowIso()]);
    out.sessions = s.rowCount;
    const cutoff = new Date(Date.now() - config.securityEventRetentionMs).toISOString();
    const e = await getDb().query('DELETE FROM account_security_events WHERE created_at < $1', [cutoff]);
    out.events = e.rowCount;
  } catch { /* best-effort */ }
  return out;
}

// Append a security event (bounded metadata only — NEVER secrets).
async function logEvent(db, { userId, sessionId = null, event, result = null, ip = null, userAgent = null }) {
  await (db || getDb()).query(
    `INSERT INTO account_security_events (id, user_id, session_id, event, result, ip, user_agent, created_at)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
    [nanoid(16), userId, sessionId, event, result, truncate(ip, 64), truncate(userAgent, 300), nowIso()]
  ).catch(() => { /* audit write never blocks the operation it records */ });
}

async function listEvents(userId, limit = 50) {
  const { rows } = await getDb().query(
    `SELECT event, result, ip, user_agent, created_at FROM account_security_events
      WHERE user_id = $1 ORDER BY created_at DESC LIMIT $2`,
    [userId, Math.min(parseInt(limit, 10) || 50, 200)]
  );
  return rows;
}

module.exports = {
  hashSid,
  establish,
  validate,
  touch,
  markReauth,
  revoke,
  revokeOthers,
  revokeAll,
  listForUser,
  cleanupExpired,
  logEvent,
  listEvents,
};
