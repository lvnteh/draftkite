// src/services/tokens.js
// API token lifecycle. A raw token has the form "<tokenId>.<secret>" — the id
// prefix is a non-secret lookup key (the row PK), the secret is what's hashed.
// This lets resolveToken do a single indexed row fetch + ONE bcrypt compare,
// instead of scanning every token in the table. The raw token is shown to the
// user ONCE at creation; only the bcrypt hash of the secret is stored.
const crypto = require('crypto');
const bcrypt = require('bcryptjs');
const { nanoid } = require('nanoid');
const { getDb } = require('../db');

// All valid scope strings for v2 tokens.
const ALL_SCOPES = [
  'prototypes:read', 'prototypes:write', 'prototypes:publish',
  'feedback:read', 'feedback:reply', 'feedback:resolve',
  'screenshots:read', 'reviewers:read', 'reviewers:manage',
];

// Default scopes for a "review and draft" token (the common case).
const DEFAULT_SCOPES = [
  'prototypes:read', 'prototypes:write',
  'feedback:read', 'feedback:reply', 'feedback:resolve',
  'reviewers:read',
];

// Scopes assigned to legacy tokens that pre-date the scope system.
// Equivalent to what they had before: read/write/publish + read/resolve feedback.
const LEGACY_SCOPES = [
  'prototypes:read', 'prototypes:write', 'prototypes:publish',
  'feedback:read', 'feedback:resolve',
];

function normalizeScopes(raw) {
  if (!Array.isArray(raw)) return DEFAULT_SCOPES;
  return raw.filter(s => ALL_SCOPES.includes(s));
}

// Create a token for a user, scoped to an org. Returns { id, raw } — raw is
// "<id>.<secret>", never re-derivable (only the secret's bcrypt hash is stored).
async function createToken(userId, name, orgId, scopes) {
  const id = nanoid(12);
  const secret = crypto.randomBytes(24).toString('base64url'); // 32-char url-safe secret
  const tokenHash = bcrypt.hashSync(secret, 10);
  const resolvedScopes = normalizeScopes(scopes);
  // Bind to the user's current auth_version so a password change invalidates it.
  const { rows: uRows } = await getDb().query('SELECT auth_version FROM users WHERE id = $1', [userId]);
  const authVersion = uRows[0] ? uRows[0].auth_version : 1;
  await getDb().query(
    'INSERT INTO api_tokens (id, user_id, token_hash, name, created_at, org_id, scopes, auth_version) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)',
    [id, userId, tokenHash, name || 'token', new Date().toISOString(), orgId || null, JSON.stringify(resolvedScopes), authVersion]
  );
  return { id, raw: `${id}.${secret}` };
}

// Resolve a presented raw token ("<id>.<secret>") to { userId, tokenId, orgId, scopes },
// or null if the id is unknown or the secret doesn't match. Single indexed
// lookup + one async bcrypt compare. Bumps last_used_at on success.
//
// MACHINE-ACCESS RECHECK: a token grants org-scoped machine access only while
// its owner is still an ADMIN member of the token's org. setRole/removeMember
// delete a user's tokens in the same transaction as the demotion/removal, so a
// revoked privilege kills the token immediately — but we ALSO recheck here as
// defence-in-depth (and to cover tokens whose membership changed out-of-band):
// if the user is no longer an admin member of the token's org, the token does
// not resolve. The secret must still verify first, so this reveals nothing to a
// caller holding a bad secret.
//
// AUTH_VERSION RECHECK: tokens are bound to the user's auth_version at issuance.
// A password change or suspension increments users.auth_version; a token with a
// stale version does not resolve. Re-enabling an account does not reactivate old
// tokens (auth_version is never decremented).
async function resolveToken(raw) {
  if (!raw || typeof raw !== 'string') return null;
  const dot = raw.indexOf('.');
  if (dot < 1) return null; // must have a non-empty id prefix
  const id = raw.slice(0, dot);
  const secret = raw.slice(dot + 1);
  if (!secret) return null;
  const { rows } = await getDb().query(
    'SELECT user_id, token_hash, org_id, scopes, auth_version FROM api_tokens WHERE id = $1', [id]);
  if (!rows[0]) return null;
  const ok = await bcrypt.compare(secret, rows[0].token_hash);
  if (!ok) return null;
  // Recheck current membership + admin role in the token's org. A token with no
  // org (should not happen post-consolidation, org_id is NOT NULL) is rejected.
  if (!rows[0].org_id) return null;
  const { rows: m } = await getDb().query(
    'SELECT role FROM org_memberships WHERE user_id = $1 AND org_id = $2',
    [rows[0].user_id, rows[0].org_id]);
  if (!m[0] || m[0].role !== 'admin') return null;
  // Recheck account state: disabled or stale auth_version both reject.
  const { rows: u } = await getDb().query(
    'SELECT disabled_at, auth_version FROM users WHERE id = $1', [rows[0].user_id]);
  if (!u[0] || u[0].disabled_at) return null;
  if (rows[0].auth_version != null && u[0].auth_version !== rows[0].auth_version) return null;
  await getDb().query('UPDATE api_tokens SET last_used_at = $1 WHERE id = $2',
    [new Date().toISOString(), id]);
  // Legacy tokens (null scopes) get LEGACY_SCOPES so callers can rely on the array.
  const scopes = rows[0].scopes ? rows[0].scopes : LEGACY_SCOPES;
  return { userId: rows[0].user_id, tokenId: id, orgId: rows[0].org_id, scopes };
}

// List an org's tokens (never returns the hash or raw secret).
async function listTokens(orgId) {
  const { rows } = await getDb().query(
    'SELECT id, name, created_at, last_used_at, scopes FROM api_tokens WHERE org_id = $1 ORDER BY created_at DESC',
    [orgId]
  );
  return rows.map(r => ({
    id: r.id, name: r.name, createdAt: r.created_at, lastUsedAt: r.last_used_at,
    scopes: r.scopes || LEGACY_SCOPES,
  }));
}

// Revoke = delete. Scoped by org so a token can only be revoked from within the
// org that owns it.
async function revokeToken(tokenId, orgId) {
  await getDb().query('DELETE FROM api_tokens WHERE id = $1 AND org_id = $2', [tokenId, orgId]);
}

module.exports = { createToken, resolveToken, listTokens, revokeToken, ALL_SCOPES, DEFAULT_SCOPES, LEGACY_SCOPES, normalizeScopes };

