// src/config.js
require('dotenv').config();

// In production a real SESSION_SECRET is mandatory: signing session cookies with
// a predictable secret would let anyone forge admin sessions. Outside production
// we fall back to a clearly dev-only secret so local/test runs work without setup.
function resolveSessionSecret() {
  if (process.env.SESSION_SECRET) return process.env.SESSION_SECRET;
  if (process.env.NODE_ENV === 'production') {
    throw new Error('SESSION_SECRET must be set in production (refusing to start with a default secret).');
  }
  return 'dev-only-insecure-secret';
}

// SSL rules for managed Postgres mirror db.js: off for localhost or when
// PGSSLMODE=disable, otherwise on with relaxed cert checking. Exposed as a
// reusable pg-client config so the session store and rate-limit store connect
// the same way the main pool does.
function pgConnectionConfig() {
  const url = process.env.DATABASE_URL || '';
  const isLocal = /@(localhost|127\.0\.0\.1)[:/]/.test(url) || process.env.PGSSLMODE === 'disable';
  return {
    connectionString: url,
    ssl: isLocal ? false : { rejectUnauthorized: false },
  };
}

// --- Storage backend selection ----------------------------------------------
// STORAGE_BACKEND is an EXPLICIT choice — 'volume' (Railway volume, production)
// or 'local' (dev/test disk). Production REQUIRES an explicit value and forbids
// 'local' (a container's ephemeral disk is never an acceptable stand-in for the
// volume). Unknown values (including the removed 'supabase') fail at boot
// everywhere. Dev/test default to 'local'.
const VALID_STORAGE_BACKENDS = ['volume', 'local'];
function resolveStorageBackend() {
  const isProd = process.env.NODE_ENV === 'production';
  const raw = (process.env.STORAGE_BACKEND || '').trim().toLowerCase();
  if (!raw) {
    if (isProd) {
      throw new Error("STORAGE_BACKEND must be set in production (use 'volume'). Refusing to start without an explicit backend.");
    }
    return 'local';
  }
  if (!VALID_STORAGE_BACKENDS.includes(raw)) {
    throw new Error(`STORAGE_BACKEND must be one of ${VALID_STORAGE_BACKENDS.join(', ')} (got ${JSON.stringify(raw)}).`);
  }
  if (isProd && raw === 'local') {
    throw new Error("STORAGE_BACKEND='local' is forbidden in production (ephemeral per-container disk; use 'volume').");
  }
  return raw;
}

// Positive-integer byte limit, with a default and a human name for errors.
function resolvePositiveInt(envName, def, { allowZero = false } = {}) {
  const raw = process.env[envName];
  if (raw == null || raw === '') return def;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 0 || (!allowZero && n === 0)) {
    throw new Error(`${envName} must be a ${allowZero ? 'nonnegative' : 'positive'} integer (got ${JSON.stringify(raw)}).`);
  }
  return n;
}

function resolveContentOrigin(raw) {
  if (!raw) return '';
  let u;
  try { u = new URL(raw); } catch { throw new Error('CONTENT_ORIGIN must be an absolute http(s) URL.'); }
  if (!/^https?:$/.test(u.protocol)) throw new Error('CONTENT_ORIGIN must be http(s).');
  return u.origin;
}

module.exports = {
  port: parseInt(process.env.PORT || '3000', 10),
  sessionSecret: resolveSessionSecret(),
  adminUser: process.env.ADMIN_USER || 'admin',
  adminEmail: process.env.ADMIN_EMAIL || '',
  adminPasswordHash: process.env.ADMIN_PASSWORD_HASH || '',
  allowedEmailDomains: ['sap.com', 'emarsys.com'],
  // Shared password for the pre-launch holding gate on the landing page (/).
  // Empty/unset = no gate. Checked server-side; never shipped to the browser.
  landingPassword: process.env.LANDING_PASSWORD || '',
  // Separate origin that serves uploaded prototype HTML (e.g.
  // https://draftkite-content.up.railway.app). When set, prototypes run there
  // with `allow-same-origin`, so their own nested frames and storage work, while
  // staying a different SITE from the app (no access to DraftKite sessions).
  // Unset = the legacy same-origin opaque sandbox.
  contentOrigin: resolveContentOrigin(process.env.CONTENT_ORIGIN),
  baseUrl: process.env.BASE_URL || 'http://localhost:3000',
  uploadsPath: process.env.UPLOADS_PATH || './uploads',
  databaseUrl: process.env.DATABASE_URL || '',
  // Dedicated 32-byte key (hex or base64) for AES-256-GCM encryption of reviewer
  // invitation link secrets, so an admin can re-Copy a link without rotating it.
  // Kept OUT of the DB and the repo. Resolved lazily (see services/invitationCrypto)
  // so the app boots without it; only invitation issuance/copy require it.
  invitationSecretKey: process.env.INVITATION_SECRET_KEY || '',
  // Storage backend contract (see resolvers above).
  storageBackend: resolveStorageBackend(),
  // Max bytes for a NEW prototype/version upload (HTML/Markdown). Default 20 MiB.
  maxPrototypeBytes: resolvePositiveInt('MAX_PROTOTYPE_BYTES', 20 * 1024 * 1024),
  // Free-space reserve the volume preserves — new writes are rejected before
  // consuming it. Default 50 MiB. May be 0.
  storageMinFreeBytes: resolvePositiveInt('STORAGE_MIN_FREE_BYTES', 50 * 1024 * 1024, { allowZero: true }),
  // The runtime volume mount path Railway provides; volume mode validates the
  // target lives inside it. '/data' for this deployment.
  railwayVolumeMountPath: process.env.RAILWAY_VOLUME_MOUNT_PATH || '',
  isProduction: process.env.NODE_ENV === 'production',
  pgConnectionConfig,
  // --- Account/password security (2026-11-30 plan) ----------------------------
  // scrypt work parameters for NEW password hashes. N must be a power of two.
  // N=131072,r=8,p=1 uses ~128 MiB working memory (128*N*r bytes); maxmem is set
  // above that so Node doesn't refuse the operation. Benchmark before locking in
  // production; verification of existing hashes always reads the stored params,
  // so raising these never breaks an older hash. (plan §4 "Password storage".)
  scryptParams: {
    N: resolvePositiveInt('SCRYPT_N', 131072),
    r: resolvePositiveInt('SCRYPT_R', 8),
    p: resolvePositiveInt('SCRYPT_P', 1),
    keylen: resolvePositiveInt('SCRYPT_KEYLEN', 64),
    maxmem: resolvePositiveInt('SCRYPT_MAXMEM', 192 * 1024 * 1024),
    // Max concurrent expensive hash/verify ops per process. Default 1 (one at a
    // time) with a bounded queue; raise on a multi-core host to absorb a login
    // burst without serialising into PASSWORD_BUSY 429s.
    maxConcurrent: resolvePositiveInt('SCRYPT_MAX_CONCURRENT', 1),
  },
  // Password policy, in Unicode code points (NOT bytes) — long passphrases and
  // password managers must work; never truncate at bcrypt's 72-byte limit.
  passwordMinLength: resolvePositiveInt('PASSWORD_MIN_LENGTH', 15),
  passwordMaxLength: resolvePositiveInt('PASSWORD_MAX_LENGTH', 128),
  // Hard byte cap on a credential field in a request body (defence against a
  // multi-megabyte "password" forcing huge hashing work). Separate from length.
  credentialMaxBytes: resolvePositiveInt('CREDENTIAL_MAX_BYTES', 1024),
  // Account session timers (plan §1/§5). Idle: extend on qualifying activity.
  // Absolute: hard cap from authentication, never extended.
  accountIdleMs: resolvePositiveInt('ACCOUNT_IDLE_MS', 24 * 60 * 60 * 1000),
  accountAbsoluteMs: resolvePositiveInt('ACCOUNT_ABSOLUTE_MS', 14 * 24 * 60 * 60 * 1000),
  // Fresh-authentication window for sensitive actions (plan §3): 5 minutes.
  reauthWindowMs: resolvePositiveInt('REAUTH_WINDOW_MS', 5 * 60 * 1000),
  // Restricted password-update session lifetime (legacy weak-password upgrade): 10 min.
  pwUpdateSessionMs: resolvePositiveInt('PW_UPDATE_SESSION_MS', 10 * 60 * 1000),
  // Security-event retention (plan §3): 30 days.
  securityEventRetentionMs: resolvePositiveInt('SECURITY_EVENT_RETENTION_MS', 30 * 24 * 60 * 60 * 1000),
};
