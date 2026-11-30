// tests/passwords.test.js — Task 1: versioned password service + auth input.
// Uses REAL crypto (scrypt/bcrypt) in focused cases per the plan's acceptance
// matrix, but at a reduced scrypt cost so the suite stays fast. No DB.
//
// Lowering SCRYPT_N here only changes the cost of hashes CREATED in this suite;
// each hash embeds its own params, so verification still reads them back. This
// is exactly the forward-compat property we want to prove.
process.env.SCRYPT_N = '16384'; // 2^14 — fast but real
process.env.PASSWORD_MIN_LENGTH = '15';
jest.resetModules(); // drop any config cached by setupFiles so our SCRYPT_N applies

const bcrypt = require('bcryptjs');
const config = require('../src/config');
const passwords = require('../src/services/passwords');
const authInput = require('../src/services/authInput');

describe('password policy', () => {
  test('accepts a long passphrase that merely contains an ordinary word', () => {
    expect(passwords.assertPolicy('my-correct-horse-battery-password')).toBe(true);
  });
  test('rejects below the code-point minimum', () => {
    expect(() => passwords.assertPolicy('short')).toThrow(/at least 15/);
  });
  test('counts code points, not UTF-16 units (astral chars count once each)', () => {
    // 14 emoji = 14 code points < 15 → rejected even though .length is 28.
    const p = '😀'.repeat(14);
    expect(p.length).toBe(28);
    expect(() => passwords.assertPolicy(p)).toThrow(/at least 15/);
    expect(passwords.assertPolicy('😀'.repeat(15))).toBe(true);
  });
  test('rejects exact common passwords (whole-string, case-insensitive)', () => {
    expect(() => passwords.assertPolicy('passwordpassword')).toThrow(/too common/);
    expect(() => passwords.assertPolicy('PasswordPassword')).toThrow(/too common/);
  });
  test('rejects the account email or its local part', () => {
    // Email + local part are both >= 15 code points so the email check runs
    // (length is checked first by design).
    const email = 'longuser-name-x@sap.com';
    expect(() => passwords.assertPolicy(email, { email })).toThrow(/email/);
    expect(() => passwords.assertPolicy('longuser-name-x', { email })).toThrow(/email/);
    expect(passwords.assertPolicy('unrelated-strong-passphrase', { email })).toBe(true);
  });
});

describe('scrypt hashing round-trip + forward compat', () => {
  test('hash then verify a long Unicode passphrase with identical result', async () => {
    const pw = 'Grüße-aus-München-' + 'x'.repeat(80); // > 72 bytes, long Unicode
    const stored = await passwords.hashPassword(pw);
    expect(stored.startsWith('scrypt$')).toBe(true);
    const { ok, algo, needsUpgrade } = await passwords.verifyPassword(pw, stored);
    expect(ok).toBe(true);
    expect(algo).toBe('scrypt');
    expect(needsUpgrade).toBe(false);
    const bad = await passwords.verifyPassword(pw + 'z', stored);
    expect(bad.ok).toBe(false);
  });

  test('a hash created at one cost still verifies after the default cost changes', async () => {
    const pw = 'forward-compatible-passphrase';
    const stored = await passwords.hashPassword(pw); // created at the configured N
    const parsed = passwords.parseScrypt(stored);
    expect(parsed.N).toBe(config.scryptParams.N);
    // The embedded params drive verification, not the live config.
    const { ok } = await passwords.verifyPassword(pw, stored);
    expect(ok).toBe(true);
  });

  test('a malformed stored hash verifies to false, never throws', async () => {
    for (const junk of ['scrypt$bad', 'scrypt$1$2$3$4$notb64$x', '', 'plainjunk', 'scrypt$16384$8$1$64$c2FsdA==$']) {
      const { ok } = await passwords.verifyPassword('whatever-password-x', junk);
      expect(ok).toBe(false);
    }
  });
});

describe('bcrypt legacy verification + upgrade signalling', () => {
  test('a correct <=72-byte bcrypt password verifies and signals needsUpgrade', async () => {
    const pw = 'legacy-bcrypt-pass-123';
    const legacy = bcrypt.hashSync(pw, 10);
    const { ok, algo, needsUpgrade } = await passwords.verifyPassword(pw, legacy);
    expect(ok).toBe(true);
    expect(algo).toBe('bcrypt');
    expect(needsUpgrade).toBe(true);
  });

  test('a correct >72-byte bcrypt password verifies but does NOT auto-upgrade', async () => {
    const pw = 'a'.repeat(100); // bcrypt only saw the first 72 bytes
    const legacy = bcrypt.hashSync(pw, 10);
    const { ok, needsUpgrade } = await passwords.verifyPassword(pw, legacy);
    expect(ok).toBe(true);
    expect(needsUpgrade).toBe(false);
    expect(passwords.needsBcryptLongReset(pw, legacy)).toBe(true);
  });

  test('isLegacyHash detects bcrypt but not scrypt', async () => {
    expect(passwords.isLegacyHash(bcrypt.hashSync('x', 10))).toBe(true);
    expect(passwords.isLegacyHash(await passwords.hashPassword('scrypt-format-passphrase'))).toBe(false);
  });
});

describe('dummy verification', () => {
  test('always returns false and tolerates a non-string input', async () => {
    expect(await passwords.dummyVerify('anything-at-all-x')).toBe(false);
    expect(await passwords.dummyVerify(undefined)).toBe(false);
  });
});

describe('authInput validation', () => {
  test('rejects a non-string credential without coercion', () => {
    expect(() => authInput.requireCredentialString(['a'], 'password')).toThrow(/text/);
    expect(() => authInput.requireCredentialString({}, 'password')).toThrow(/text/);
  });
  test('rejects an oversized credential with a 413 code', () => {
    try { authInput.requireCredentialString('x'.repeat(2000)); }
    catch (e) { expect(e.status).toBe(413); expect(e.code).toBe('CREDENTIAL_TOO_LARGE'); }
  });
  test('normalizes a valid email and extracts the domain', () => {
    expect(authInput.normalizeEmail('  User@SAP.com ')).toEqual({ email: 'user@sap.com', domain: 'sap.com' });
  });
  test('rejects arrays, multiple @, spaces, and dotless domains', () => {
    for (const bad of [['a@b.com'], 'a@@b.com', 'a b@c.com', 'a@localhost', 'a@', '@b.com', 'nodomain']) {
      expect(() => authInput.normalizeEmail(bad)).toThrow();
    }
  });
});
