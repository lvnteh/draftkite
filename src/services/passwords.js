// src/services/passwords.js
// Versioned password service (2026-11-30 plan §4 "Password storage").
//
// FORMAT. The existing `users.password_hash` TEXT column stores one of:
//   * a legacy bcrypt hash: starts with "$2" (bcryptjs output). Verified, never
//     newly created. Successful bcrypt logins are UPGRADED to scrypt.
//   * a versioned scrypt hash: "scrypt$<N>$<r>$<p>$<keylen>$<saltB64>$<hashB64>".
//     All work parameters are embedded, so a later config change to the defaults
//     never breaks verification of an older hash. No plaintext is ever stored.
//
// LONG PASSWORDS. scrypt has no 72-byte limit, so a long Unicode passphrase is
// hashed in full — the plan's no-truncation guarantee. A legacy bcrypt hash of a
// >72-byte password cannot prove which suffix was originally chosen, so the
// route layer forces a new-password step for that case (see needsBcryptLongReset).
//
// BOUNDED WORK. scrypt with N=131072 uses ~128 MiB and tens of ms of CPU. To stop
// a flood of logins/signups from exhausting memory/CPU, every hash/verify runs
// through a small concurrency gate (one expensive op at a time by default) with a
// bounded admission queue. Over the limit we throw PASSWORD_BUSY (mapped to 429 +
// Retry-After) rather than queueing unboundedly or hashing synchronously.
const crypto = require('crypto');
const { promisify } = require('util');
const bcrypt = require('bcryptjs');
const config = require('../config');
const { codePointLength } = require('./authInput');
const COMMON_PASSWORDS = require('./commonPasswords');

const scryptAsync = promisify(crypto.scrypt);

class PasswordPolicyError extends Error {
  constructor(message) { super(message); this.name = 'PasswordPolicyError'; this.code = 'PASSWORD_POLICY'; this.status = 400; }
}
class PasswordBusyError extends Error {
  constructor() { super('The server is busy processing sign-ins. Please retry shortly.'); this.name = 'PasswordBusyError'; this.code = 'PASSWORD_BUSY'; this.status = 429; }
}

const COMMON_SET = new Set(COMMON_PASSWORDS.map((p) => p.toLowerCase()));

// --- Policy -----------------------------------------------------------------
// Validate a NEW password (signup, change). Length is in code points. We also
// reject a handful of exact common/weak strings and the app name, matched whole
// (case-insensitive) — never as a substring, so "my-draftkite-passphrase" is
// allowed while "draftkite123456" is not (plan §4 point 6).
function assertPolicy(password, { email } = {}) {
  if (typeof password !== 'string') throw new PasswordPolicyError('Password must be text.');
  const len = codePointLength(password);
  if (len < config.passwordMinLength) {
    throw new PasswordPolicyError(`Password must be at least ${config.passwordMinLength} characters.`);
  }
  if (len > config.passwordMaxLength) {
    throw new PasswordPolicyError(`Password must be at most ${config.passwordMaxLength} characters.`);
  }
  const lower = password.toLowerCase();
  if (COMMON_SET.has(lower)) {
    throw new PasswordPolicyError('That password is too common. Choose something less predictable.');
  }
  // Exact match against the account's own email or its local part is weak.
  if (email) {
    const e = String(email).toLowerCase();
    if (lower === e || lower === e.split('@')[0]) {
      throw new PasswordPolicyError('Password must not be your email address.');
    }
  }
  return true;
}

// --- Bounded expensive-work gate --------------------------------------------
const MAX_CONCURRENT = config.scryptParams.maxConcurrent || 1;
const MAX_QUEUE = Number(process.env.PASSWORD_MAX_QUEUE || 32);
let active = 0;
const waiters = [];

function acquire() {
  if (active < MAX_CONCURRENT) { active += 1; return Promise.resolve(); }
  if (waiters.length >= MAX_QUEUE) return Promise.reject(new PasswordBusyError());
  return new Promise((resolve, reject) => { waiters.push({ resolve, reject }); });
}
function release() {
  const next = waiters.shift();
  if (next) { next.resolve(); } else { active = Math.max(0, active - 1); }
}
async function withGate(fn) {
  await acquire();
  try { return await fn(); }
  finally { release(); }
}

// --- Hashing / verification --------------------------------------------------
function encodeScrypt({ N, r, p, keylen }, salt, derived) {
  return ['scrypt', N, r, p, keylen, salt.toString('base64'), derived.toString('base64')].join('$');
}

// Parse a stored scrypt hash into its parameters + buffers. Returns null if the
// string is not a well-formed scrypt hash we support (caller then tries bcrypt).
function parseScrypt(stored) {
  if (typeof stored !== 'string' || !stored.startsWith('scrypt$')) return null;
  const parts = stored.split('$');
  if (parts.length !== 7) return null;
  const [, N, r, p, keylen, saltB64, hashB64] = parts;
  const nums = { N: Number(N), r: Number(r), p: Number(p), keylen: Number(keylen) };
  if (Object.values(nums).some((n) => !Number.isInteger(n) || n <= 0)) return null;
  let salt; let hash;
  try { salt = Buffer.from(saltB64, 'base64'); hash = Buffer.from(hashB64, 'base64'); }
  catch { return null; }
  if (hash.length !== nums.keylen) return null;
  return { ...nums, salt, hash };
}

function isBcrypt(stored) {
  return typeof stored === 'string' && /^\$2[aby]?\$/.test(stored);
}

// Create a new scrypt hash. Policy is NOT enforced here (callers that create a
// hash enforce assertPolicy first) so this stays a pure primitive.
async function hashPassword(password) {
  const { N, r, p, keylen, maxmem } = config.scryptParams;
  const salt = crypto.randomBytes(16);
  const derived = await withGate(() => scryptAsync(password, salt, keylen, { N, r, p, maxmem }));
  return encodeScrypt({ N, r, p, keylen }, salt, derived);
}

// Verify `password` against a stored hash (scrypt or bcrypt). Returns an object:
//   { ok, algo: 'scrypt'|'bcrypt'|null, needsUpgrade }
// needsUpgrade is true only for a correct bcrypt password that can be safely
// re-hashed to scrypt (i.e. it is <= 72 bytes so bcrypt saw the whole thing).
async function verifyPassword(password, stored) {
  if (typeof password !== 'string' || typeof stored !== 'string' || !stored) {
    return { ok: false, algo: null, needsUpgrade: false };
  }
  const parsed = parseScrypt(stored);
  if (parsed) {
    const { N, r, p, keylen, maxmem } = { ...config.scryptParams, N: parsed.N, r: parsed.r, p: parsed.p, keylen: parsed.keylen };
    const derived = await withGate(() => scryptAsync(password, parsed.salt, keylen, { N, r, p, maxmem }));
    const ok = derived.length === parsed.hash.length && crypto.timingSafeEqual(derived, parsed.hash);
    return { ok, algo: 'scrypt', needsUpgrade: false };
  }
  if (isBcrypt(stored)) {
    const ok = await withGate(() => bcrypt.compare(password, stored));
    // A correct bcrypt password over 72 bytes was silently truncated by bcrypt,
    // so we cannot trust it to seed a new scrypt hash — force an explicit reset.
    const over72 = Buffer.byteLength(password, 'utf8') > 72;
    return { ok, algo: 'bcrypt', needsUpgrade: ok && !over72 };
  }
  return { ok: false, algo: null, needsUpgrade: false };
}

// Dummy verification for an UNKNOWN account, so a login for a non-existent email
// takes a comparable amount of time/work as a real one (no obvious short-circuit;
// plan §2 "Login identity"). Uses the current scrypt cost against a fixed salt.
// We don't claim perfectly constant network timing — this removes the glaring
// "unknown email returns instantly" tell.
const DUMMY_SALT = crypto.createHash('sha256').update('draftkite-dummy-verify-salt').digest();
async function dummyVerify(password) {
  const { N, r, p, keylen, maxmem } = config.scryptParams;
  try { await withGate(() => scryptAsync(typeof password === 'string' ? password : '', DUMMY_SALT.subarray(0, 16), keylen, { N, r, p, maxmem })); }
  catch { /* a PASSWORD_BUSY here is surfaced by the real path; swallow for timing */ }
  return false;
}

// Would a submitted legacy bcrypt password need an explicit new-password step
// (because it is over 72 bytes and bcrypt truncated it)? True only when the
// stored hash is bcrypt AND the submitted password exceeds 72 bytes.
function needsBcryptLongReset(password, stored) {
  return isBcrypt(stored) && typeof password === 'string' && Buffer.byteLength(password, 'utf8') > 72;
}

// Does a stored hash meet the CURRENT policy format (scrypt)? Used to decide
// whether a verified legacy account must go through a restricted upgrade step.
function isLegacyHash(stored) { return isBcrypt(stored); }

module.exports = {
  assertPolicy,
  hashPassword,
  verifyPassword,
  dummyVerify,
  needsBcryptLongReset,
  isLegacyHash,
  isBcrypt,
  parseScrypt,
  PasswordPolicyError,
  PasswordBusyError,
  // test seams
  _withGate: withGate,
  _queueState: () => ({ active, queued: waiters.length, max: MAX_CONCURRENT, maxQueue: MAX_QUEUE }),
};
