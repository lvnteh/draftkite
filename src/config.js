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

// --- Storage backend selection (2026-11-27 volume-migration plan §3) ----------
// STORAGE_BACKEND is an EXPLICIT choice — 'volume' | 'supabase' | 'local'. It is
// no longer inferred from whether Supabase credentials happen to be set (the old
// storage.js behavior). Production REQUIRES an explicit value and forbids 'local'
// (a container's ephemeral disk is never an acceptable stand-in for the volume).
// Unknown values fail everywhere. Dev/test default to 'local'.
const VALID_STORAGE_BACKENDS = ['volume', 'supabase', 'local'];
function resolveStorageBackend() {
  const isProd = process.env.NODE_ENV === 'production';
  const raw = (process.env.STORAGE_BACKEND || '').trim().toLowerCase();
  if (!raw) {
    if (isProd) {
      throw new Error('STORAGE_BACKEND must be set in production (one of: volume, supabase). Refusing to start without an explicit backend.');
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

// STORAGE_MAINTENANCE: '0' normal, '1' write-freeze + cleanup pause. Invalid fails.
function resolveStorageMaintenance() {
  const raw = (process.env.STORAGE_MAINTENANCE || '0').trim();
  if (raw !== '0' && raw !== '1') {
    throw new Error(`STORAGE_MAINTENANCE must be '0' or '1' (got ${JSON.stringify(raw)}).`);
  }
  return raw === '1';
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

module.exports = {
  port: parseInt(process.env.PORT || '3000', 10),
  sessionSecret: resolveSessionSecret(),
  adminUser: process.env.ADMIN_USER || 'admin',
  adminEmail: process.env.ADMIN_EMAIL || '',
  adminPasswordHash: process.env.ADMIN_PASSWORD_HASH || '',
  allowedEmailDomains: ['sap.com', 'emarsys.com'],
  baseUrl: process.env.BASE_URL || 'http://localhost:3000',
  uploadsPath: process.env.UPLOADS_PATH || './uploads',
  databaseUrl: process.env.DATABASE_URL || '',
  // Dedicated 32-byte key (hex or base64) for AES-256-GCM encryption of reviewer
  // invitation link secrets, so an admin can re-Copy a link without rotating it.
  // Kept OUT of the DB and the repo. Resolved lazily (see services/invitationCrypto)
  // so the app boots without it; only invitation issuance/copy require it.
  invitationSecretKey: process.env.INVITATION_SECRET_KEY || '',
  supabaseUrl: process.env.SUPABASE_URL || '',
  supabaseServiceKey: process.env.SUPABASE_SERVICE_ROLE_KEY || '',
  storageBucket: process.env.SUPABASE_STORAGE_BUCKET || 'prototypes',
  // Storage backend contract (see resolvers above).
  storageBackend: resolveStorageBackend(),
  storageMaintenance: resolveStorageMaintenance(),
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
};
