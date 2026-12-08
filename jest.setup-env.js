// jest.setup-env.js — jest `setupFiles` hook: runs in each worker BEFORE any
// test module (and so before src/config.js's dotenv) is required.
//
// Forcing DATABASE_URL here — rather than relying on .env — is what makes test
// isolation UN-BYPASSABLE: dotenv.config() never overrides an already-set var,
// so every suite reads the dedicated test database regardless of what .env says.
// This is the guard that stops `npm test` from truncating the dev database.
const { testUrl } = require('./tests/test-db');

process.env.DATABASE_URL = testUrl;
process.env.NODE_ENV = 'test';

// Reviewer-invitation link encryption (AES-256-GCM) needs a 32-byte key, or
// issuance throws. Set a deterministic dev-only key here — before src/config.js
// captures it — so every suite can exercise invitation issuance. Harmless for
// suites that don't use it. Tests that need the "key missing" path override
// config.invitationSecretKey at runtime instead of relying on env absence.
if (!process.env.INVITATION_SECRET_KEY) {
  process.env.INVITATION_SECRET_KEY = '0'.repeat(64); // 32 bytes of hex zeros, dev/test only
}

// Uploaded files written by suites that don't pick their own UPLOADS_PATH go to
// a temp dir — never the developer's ./uploads (which the dev app serves from).
if (!process.env.UPLOADS_PATH) {
  process.env.UPLOADS_PATH = require('path').join(require('os').tmpdir(), 'draftkite-test-uploads');
}
