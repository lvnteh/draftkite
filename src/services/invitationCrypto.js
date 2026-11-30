// src/services/invitationCrypto.js
// AES-256-GCM authenticated encryption for reviewer-invitation link secrets.
//
// WHY: a personal invitation link must be re-Copyable by an admin WITHOUT
// rotating it (rotation would kill a reviewer's live sessions). We store only a
// SHA-256 hash of the secret for lookup/compare (never reversible), plus an
// AES-256-GCM ciphertext of the same secret that an authorized Copy action can
// decrypt on demand. The symmetric key lives in INVITATION_SECRET_KEY — outside
// the database and the repo — so a database dump alone cannot reconstruct a link.
//
// Ciphertext wire format: `${ivHex}:${tagHex}:${ctHex}` (all hex). The IV is a
// fresh 12 random bytes per encryption (GCM nonce); the 16-byte auth tag is
// stored alongside so decrypt() can verify integrity (a tampered ciphertext
// throws rather than returning garbage).
//
// KEY HANDLING: the key is resolved LAZILY on first crypto use, not at import —
// so the app boots and serves everything else even when the key is absent. Only
// issuance/replace/reissue (encrypt) and Copy (decrypt) require it; they surface
// a clear InvitationKeyError the routes turn into a configuration failure, never
// a silent credential rotation or secret exposure.
const crypto = require('crypto');
const config = require('../config');

const ALGO = 'aes-256-gcm';
const IV_BYTES = 12;

class InvitationKeyError extends Error {
  constructor(message) {
    super(message);
    this.name = 'InvitationKeyError';
    this.code = 'INVITATION_KEY';
  }
}

// Decode the configured key to exactly 32 bytes. Accepts 64-char hex or base64
// (standard or url-safe). Anything else is a misconfiguration we refuse to guess
// around — a short/garbage key would weaken or silently disable encryption.
function resolveKey() {
  const raw = (config.invitationSecretKey || '').trim();
  if (!raw) {
    throw new InvitationKeyError(
      'INVITATION_SECRET_KEY is not configured. Set a 32-byte key (hex or base64) to enable reviewer invitations.');
  }
  let buf = null;
  if (/^[0-9a-fA-F]{64}$/.test(raw)) {
    buf = Buffer.from(raw, 'hex');
  } else {
    try {
      buf = Buffer.from(raw, 'base64');
    } catch {
      buf = null;
    }
  }
  if (!buf || buf.length !== 32) {
    throw new InvitationKeyError(
      'INVITATION_SECRET_KEY must decode to exactly 32 bytes (64 hex chars or a 32-byte base64 value).');
  }
  return buf;
}

// Throw early (at issuance-enable time) if the key is missing/invalid, so the
// failure is a clear configuration error rather than surfacing mid-transaction.
function assertConfigured() {
  resolveKey();
}

function isConfigured() {
  try {
    resolveKey();
    return true;
  } catch {
    return false;
  }
}

function encrypt(plaintext) {
  const key = resolveKey();
  const iv = crypto.randomBytes(IV_BYTES);
  const cipher = crypto.createCipheriv(ALGO, key, iv);
  const ct = Buffer.concat([cipher.update(String(plaintext), 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `${iv.toString('hex')}:${tag.toString('hex')}:${ct.toString('hex')}`;
}

function decrypt(blob) {
  const key = resolveKey();
  const parts = String(blob || '').split(':');
  if (parts.length !== 3) throw new InvitationKeyError('Malformed invitation ciphertext.');
  const [ivHex, tagHex, ctHex] = parts;
  const iv = Buffer.from(ivHex, 'hex');
  const tag = Buffer.from(tagHex, 'hex');
  const ct = Buffer.from(ctHex, 'hex');
  const decipher = crypto.createDecipheriv(ALGO, key, iv);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(ct), decipher.final()]).toString('utf8');
}

module.exports = {
  InvitationKeyError,
  assertConfigured,
  isConfigured,
  encrypt,
  decrypt,
};
