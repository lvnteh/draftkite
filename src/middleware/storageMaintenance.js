// src/middleware/storageMaintenance.js
// Enforced write-freeze for the storage-migration window (2026-11-27 volume-
// migration plan §5). When STORAGE_MAINTENANCE=1, every request that could change
// the file inventory is rejected with 503 BEFORE it reaches a router or a body
// parser — so a frozen upload is refused without buffering its payload.
//
// WHAT IS FROZEN: any non-safe method (not GET/HEAD/OPTIONS) under the Draftkite
// route prefixes /admin, /api (which includes /api/v1), /p, and /review. That
// covers sign-in, new reviewer sessions, commenting, upload, publish/rollback,
// and deletion. Authorized READS (GET/HEAD) continue, so reviewers and admins can
// still look at content during the window.
//
// WHAT IS NOT FROZEN: /health (load-balancer probe), /sdk static assets, and the
// separately scoped /docs application are deliberately left outside this guard —
// they are mounted on other prefixes and this middleware only ever sees the four
// above (see server.js, which mounts it with an explicit prefix list).
//
// LIVE READ: the flag is read from process.env on EVERY request (not captured at
// module load) so flipping STORAGE_MAINTENANCE and redeploying — or a test
// toggling the env — takes effect immediately without a stale cached boolean.
const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

function maintenanceActive() {
  return process.env.STORAGE_MAINTENANCE === '1';
}

// The prefixes whose mutations are frozen. Exact prefix match: a path is covered
// when it equals the prefix or continues with a '/' (so "/api" and "/api/v1/x"
// match, but a hypothetical "/apikeys" would not — no sibling leaks through).
const FROZEN_PREFIXES = ['/admin', '/api', '/p', '/review', '/prototypes'];

function pathIsFrozen(p) {
  for (const prefix of FROZEN_PREFIXES) {
    if (p === prefix || p.startsWith(prefix + '/')) return true;
  }
  return false;
}

// Decide whether a JSON (machine) response is appropriate: an /api caller, or a
// client that asked for JSON. Mirrors how the routers themselves content-negotiate.
function wantsJson(req) {
  if (req.path.startsWith('/api')) return true;
  return req.accepts(['html', 'json']) === 'json';
}

function storageMaintenance(req, res, next) {
  if (!maintenanceActive()) return next();
  if (SAFE_METHODS.has(req.method)) return next();
  // req.path here is relative to the mount — when mounted with a prefix list the
  // originalUrl carries the real prefix, so check originalUrl's pathname.
  const fullPath = (req.originalUrl || req.url || '').split('?')[0];
  if (!pathIsFrozen(fullPath)) return next();

  res.setHeader('Retry-After', '120');
  res.setHeader('Cache-Control', 'no-store');
  res.status(503);
  if (wantsJson(req)) {
    return res.json({
      error: 'Storage is in maintenance; writes are temporarily frozen. Please retry shortly.',
      code: 'STORAGE_MAINTENANCE',
    });
  }
  return res.send('Draftkite is in brief storage maintenance — changes are paused. Please try again in a couple of minutes.');
}

module.exports = storageMaintenance;
module.exports.pathIsFrozen = pathIsFrozen;
module.exports.maintenanceActive = maintenanceActive;
