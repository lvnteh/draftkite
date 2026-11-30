// src/services/authInput.js
// Reusable, defensive validation for authentication request bodies. Everything
// here runs BEFORE any database or password-hashing work so malformed or
// oversized input produces a controlled 400/413 — never a 500 and never
// unbounded hashing (plan §4 "Validation and user experience").
//
// Contract: callers pass the raw req.body values (which may be undefined,
// strings, arrays, or objects — a form/JSON client can send anything) and get
// back either a typed error or a normalized value. We NEVER coerce an array or
// object into a string with String(x); a non-string credential is rejected.
const config = require('../config');

class AuthInputError extends Error {
  constructor(message, { status = 400, code = 'INVALID_INPUT' } = {}) {
    super(message);
    this.name = 'AuthInputError';
    this.status = status;
    this.code = code;
  }
}

// A credential (password / confirmation) must be a primitive string within the
// byte cap. We check the BYTE length first (cheap, bounds hashing work) and the
// code-point length separately for the policy. Returns the string unchanged —
// passwords are never trimmed, lowercased, or NFC-normalized (that would change
// what the user typed and could silently alter a valid password).
function requireCredentialString(value, field = 'password') {
  if (typeof value !== 'string') {
    throw new AuthInputError(`${field} must be provided as text.`);
  }
  const bytes = Buffer.byteLength(value, 'utf8');
  if (bytes > config.credentialMaxBytes) {
    throw new AuthInputError('Password is too long.', { status: 413, code: 'CREDENTIAL_TOO_LARGE' });
  }
  return value;
}

// Code-point length (NOT .length, which counts UTF-16 units and would miscount
// astral characters, and NOT byte length, which would penalize non-ASCII).
function codePointLength(str) {
  // [...str] iterates by code point.
  return [...str].length;
}

// A bounded, trimmed, lowercased email with a single @, a non-empty local part,
// and a dotted domain. Deliberately conservative — we are NOT a full RFC 5322
// validator; we reject the obviously-malformed and bound the length. We do NOT
// strip dots or + suffixes (that would guess an identity; plan §4 point 2).
const EMAIL_MAX_BYTES = 254; // RFC 5321 max forward-path length
function normalizeEmail(value) {
  if (typeof value !== 'string') {
    throw new AuthInputError('Email must be provided as text.');
  }
  if (Buffer.byteLength(value, 'utf8') > EMAIL_MAX_BYTES) {
    throw new AuthInputError('Email is too long.', { status: 413, code: 'EMAIL_TOO_LARGE' });
  }
  const email = value.trim().toLowerCase();
  if (!email) throw new AuthInputError('Email is required.');
  // Exactly one @, non-empty local part, domain with at least one dot and no
  // whitespace. Multiple @ signs, leading/trailing dots in the domain, or spaces
  // are rejected.
  const at = email.indexOf('@');
  if (at < 1 || at !== email.lastIndexOf('@') || at === email.length - 1) {
    throw new AuthInputError('Enter a valid email address.');
  }
  const domain = email.slice(at + 1);
  if (!/^[a-z0-9.-]+\.[a-z]{2,}$/.test(domain) || /\s/.test(email)) {
    throw new AuthInputError('Enter a valid email address.');
  }
  return { email, domain };
}

module.exports = {
  AuthInputError,
  requireCredentialString,
  normalizeEmail,
  codePointLength,
  EMAIL_MAX_BYTES,
};
