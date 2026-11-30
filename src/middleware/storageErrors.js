// src/middleware/storageErrors.js
// Map storage + upload failures to stable user-facing HTTP responses
// (2026-11-27 volume-migration plan §4 "User-visible failures"):
//   - Multer LIMIT_FILE_SIZE        -> 413 PAYLOAD_TOO_LARGE
//   - exhausted capacity            -> 507 STORAGE_FULL
//   - temporary storage unavailable -> 503 STORAGE_UNAVAILABLE
//   - invalid storage key           -> 400 (programming/validation error)
// Internal paths and credentials never appear in the response body.
const config = require('../config');

// Classify an error into { status, code, message } or null when it is not a
// storage/upload error this maps (caller falls back to its generic 500).
function classify(err) {
  if (!err) return null;
  if (err.code === 'LIMIT_FILE_SIZE') {
    const mib = Math.round(config.maxPrototypeBytes / (1024 * 1024));
    return { status: 413, code: 'PAYLOAD_TOO_LARGE', message: `File is too large. The maximum upload size is ${mib} MiB.` };
  }
  const code = err.storageCode || err.code;
  if (code === 'STORAGE_FULL') {
    return { status: 507, code: 'STORAGE_FULL', message: 'Storage is full. Try again later or contact an administrator.' };
  }
  if (code === 'STORAGE_UNAVAILABLE' || code === 'STORAGE_MOUNT') {
    return { status: 503, code: 'STORAGE_UNAVAILABLE', message: 'Storage is temporarily unavailable. Please try again shortly.' };
  }
  if (code === 'INVALID_KEY') {
    return { status: 400, code: 'INVALID_KEY', message: 'Invalid file reference.' };
  }
  return null;
}

// Send a JSON/text response for a recognized storage error; returns true if it
// handled the error, false if the caller should fall through to its own 500.
function respond(err, req, res) {
  const c = classify(err);
  if (!c) return false;
  res.status(c.status);
  if (req && req.headers && req.headers.accept && req.headers.accept.includes('application/json')) {
    res.json({ error: c.message, code: c.code });
  } else if (req && req.path && req.path.startsWith('/api')) {
    res.json({ error: c.message, code: c.code });
  } else {
    res.send(c.message);
  }
  return true;
}

// Express error middleware form (for Multer, which surfaces LIMIT_FILE_SIZE as a
// next(err) after the route's upload.single()). Falls through when unrecognized.
function middleware(err, req, res, next) {
  if (respond(err, req, res)) return;
  return next(err);
}

module.exports = { classify, respond, middleware };
