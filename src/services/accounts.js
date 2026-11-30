// src/services/accounts.js
// Account-level security operations (2026-11-30 plan §4/§5/§6). These mutate
// credentials and account state, so each runs in ONE transaction serialized
// against the user row with a transaction-scoped advisory lock keyed on the
// user id. That serialization is what guarantees an in-flight old-password login
// cannot establish a session that survives a concurrent password change/reset
// (plan §5 "Recheck account/version inside sensitive credential mutations").
const crypto = require('crypto');
const { getDb } = require('../db');
const passwords = require('./passwords');
const accountSessions = require('./accountSessions');

class AccountError extends Error {
  constructor(message, code = 'ACCOUNT_ERROR', status = 400) {
    super(message); this.name = 'AccountError'; this.code = code; this.status = status;
  }
}

// A stable 64-bit advisory-lock key for a user id (hash → signed bigint). Same
// derivation everywhere so all account mutations on one user serialize; chosen
// in a NAMESPACE distinct from any org-lock key so we never interleave with org
// transactions in an inconsistent order (plan §5 "Document lock order").
function userLockKey(userId) {
  const h = crypto.createHash('sha256').update(`account:${userId}`).digest();
  // Signed 64-bit from the first 8 bytes.
  return h.readBigInt64BE(0).toString();
}

async function withUserLock(userId, fn) {
  const client = await getDb().connect();
  try {
    await client.query('BEGIN');
    await client.query('SELECT pg_advisory_xact_lock($1)', [userLockKey(userId)]);
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (e) {
    await client.query('ROLLBACK').catch(() => {});
    throw e;
  } finally {
    client.release();
  }
}

// Change a user's own password. Requires the CURRENT password (verified by the
// caller via reauth OR verified here when `currentPassword` is supplied). In one
// transaction: verify current, enforce policy on the new one, write the scrypt
// hash, bump auth_version (invalidating all old sessions + machine tokens),
// revoke other account sessions, delete the user's API tokens across all orgs,
// and record the event. The CURRENT session is kept live by re-establishing it
// at the new version (caller passes keepSessionId to spare it).
//
// Returns { newVersion }. Throws AccountError on policy/verify failure.
async function changePassword({ userId, currentPassword, newPassword, keepSessionId = null, actor = {} }) {
  return withUserLock(userId, async (client) => {
    const { rows } = await client.query(
      'SELECT password_hash, email, auth_version FROM users WHERE id = $1 FOR UPDATE', [userId]);
    const u = rows[0];
    if (!u) throw new AccountError('Account not found.', 'NOT_FOUND', 404);

    // Verify current password when supplied (change-password always confirms it;
    // a prior reauth within the window can let the route skip re-passing it).
    if (currentPassword != null) {
      const { ok } = await passwords.verifyPassword(currentPassword, u.password_hash);
      if (!ok) throw new AccountError('Current password is incorrect.', 'BAD_CURRENT', 403);
    }

    passwords.assertPolicy(newPassword, { email: u.email });
    const newHash = await passwords.hashPassword(newPassword);
    const newVersion = u.auth_version + 1;
    await client.query(
      'UPDATE users SET password_hash = $2, auth_version = $3, password_changed_at = $4 WHERE id = $1',
      [userId, newHash, newVersion, new Date().toISOString()]);

    // Revoke OTHER account sessions (keep the current browser). The global
    // version bump already invalidates them at the next check; explicit
    // revocation makes the sessions list reflect it immediately.
    await accountSessions.revokeOthers(client, { userId, exceptSessionId: keepSessionId });
    // Re-stamp the kept session to the NEW version so it survives the bump.
    if (keepSessionId) {
      await client.query('UPDATE account_sessions SET cred_version = $2 WHERE id = $1 AND user_id = $3',
        [keepSessionId, newVersion, userId]);
    }
    // Revoke the user's API/MCP tokens across ALL orgs (plan §3/§6).
    await client.query('DELETE FROM api_tokens WHERE user_id = $1', [userId]);

    await accountSessions.logEvent(client, {
      userId, sessionId: keepSessionId, event: 'password_change', result: 'ok',
      ip: actor.ip, userAgent: actor.userAgent,
    });
    return { newVersion };
  });
}

// Upgrade a verified legacy bcrypt hash to scrypt IN PLACE, without changing the
// password or bumping the version — a transparent re-hash after a correct login
// (plan §4 "On a successful unambiguous bcrypt login, upgrade with a conditional
// update against the hash originally verified"). Conditional on the stored hash
// still equaling what we verified, so a concurrent password change wins.
async function upgradeHashInPlace({ userId, verifiedHash, newPassword }) {
  try {
    const newHash = await passwords.hashPassword(newPassword);
    await getDb().query(
      'UPDATE users SET password_hash = $2 WHERE id = $1 AND password_hash = $3',
      [userId, newHash, verifiedHash]);
  } catch { /* best-effort; a failed upgrade just leaves the legacy hash for next time */ }
}

// Suspend an account (operator action). Bumps auth_version (killing all sessions
// + tokens) and sets disabled_at. Idempotent-ish: re-suspending bumps again.
async function suspend({ userId, actor = {} }) {
  return withUserLock(userId, async (client) => {
    const { rows } = await client.query('SELECT auth_version FROM users WHERE id = $1 FOR UPDATE', [userId]);
    if (!rows[0]) throw new AccountError('Account not found.', 'NOT_FOUND', 404);
    const newVersion = rows[0].auth_version + 1;
    await client.query('UPDATE users SET disabled_at = $2, auth_version = $3 WHERE id = $1',
      [userId, new Date().toISOString(), newVersion]);
    await accountSessions.revokeAll(client, { userId });
    await client.query('DELETE FROM api_tokens WHERE user_id = $1', [userId]);
    await accountSessions.logEvent(client, { userId, event: 'suspend', result: 'ok', ip: actor.ip });
    return { newVersion };
  });
}

// Re-enable a suspended account. Does NOT revive old sessions/tokens (the
// version bumped on suspend stays); the user signs in fresh (plan §6).
async function reenable({ userId, actor = {} }) {
  return withUserLock(userId, async (client) => {
    const { rows } = await client.query('SELECT disabled_at FROM users WHERE id = $1 FOR UPDATE', [userId]);
    if (!rows[0]) throw new AccountError('Account not found.', 'NOT_FOUND', 404);
    await client.query('UPDATE users SET disabled_at = NULL WHERE id = $1', [userId]);
    await accountSessions.logEvent(client, { userId, event: 'reenable', result: 'ok', ip: actor.ip });
    return { ok: true };
  });
}

module.exports = {
  AccountError,
  userLockKey,
  withUserLock,
  changePassword,
  upgradeHashInPlace,
  suspend,
  reenable,
};
