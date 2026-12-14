// src/middleware/rateLimit.js
// Targeted rate limiters for abuse-prone endpoints. We only want to throttle
// specific POST endpoints (login/signup brute force, public comment spam) and
// never GET traffic or the /p prototype view flow. Because we mount these in
// server.js on shared paths, `postOnly` wraps a limiter so it is a no-op for
// non-POST methods (e.g. GET /admin/login renders the form freely).
//
// MULTI-INSTANCE: by default express-rate-limit keeps counters in process
// memory — per instance, so N instances give an attacker N× the attempts. In
// PRODUCTION we back each limiter with a SHARED Postgres store
// (@acpr/rate-limit-postgresql) so limits are enforced globally across every
// instance. In dev/test we deliberately use the built-in memory store: it is
// synchronous (deterministic in tests), opens no extra pools/handles, and a
// single process needs no sharing. Set RATE_LIMIT_STORE=pg to force the shared
// store outside production (e.g. to test it).
const rateLimit = require('express-rate-limit');
const { ipKeyGenerator } = require('express-rate-limit');
const config = require('../config');

const useSharedStore = config.isProduction || process.env.RATE_LIMIT_STORE === 'pg';

// Build a shared Postgres-backed store for one limiter, or return undefined to
// let express-rate-limit use its default in-memory store. Each limiter needs a
// distinct `prefix` so their counters don't collide in the shared table. The
// store manages its own table + pool and applies its migrations on construction.
function sharedStore(prefix) {
  if (!useSharedStore || !config.databaseUrl) return undefined;
  // Lazy-require so the pg store (and its pool) is never even loaded in the
  // common dev/test path — keeps the memory-store path free of open handles.
  const { PostgresStore } = require('@acpr/rate-limit-postgresql');
  return new PostgresStore(config.pgConnectionConfig(), prefix);
}

function postOnly(limiter) {
  return (req, res, next) => {
    if (req.method !== 'POST') return next();
    return limiter(req, res, next);
  };
}

// POST /admin/login — LAYERED throttling (2026-11-30 plan §8) replacing the old
// single 5-per-IP bottleneck that could block a whole office behind one NAT.
// Two cooperating limiters, applied in order (loginLimiters):
//   1. Broad IP/network ceiling: 100 attempts / 15 min per IP (all attempts,
//      success or fail) — a backstop against a single host hammering the endpoint
//      without penalising many colleagues on a shared IP at normal volumes.
//   2. Account+IP failure counter: 10 FAILED credential checks / 15 min per
//      (IP, email) pair. skipSuccessfulRequests clears the streak on a success,
//      so a legitimate user who mistypes a few times then succeeds is not locked.
// Both use the IPv6-aware key helper. Denied requests return 429 + Retry-After
// (standardHeaders). The shared Postgres store makes the counters global across
// instances and survive redeploy; dev/test use the in-memory store.
const loginIpCeiling = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 100,
  standardHeaders: true,
  legacyHeaders: false,
  store: sharedStore('rl_login_ip'),
  message: { error: 'Too many login attempts from this network. Please try again later.' },
});

// Normalised (IP + email) key so one account's failures from one network are
// counted together, independent of other accounts on the same IP. ipKeyGenerator
// takes the IP STRING (not req) and returns an IPv6-subnet-normalised key; we
// append the lowercased email so (IP,account) pairs get independent budgets.
function accountIpKey(req) {
  const ipPart = ipKeyGenerator(req.ip || '');
  const email = (req.body && typeof req.body.email === 'string' ? req.body.email : '').trim().toLowerCase().slice(0, 254);
  return `${ipPart}|${email}`;
}

const loginAccountFailures = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 10,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: accountIpKey,
  skipSuccessfulRequests: true, // a successful login clears this pair's failure streak
  store: sharedStore('rl_login_acct'),
  message: { error: 'Too many failed attempts for this account. Please wait and try again.' },
});

// Backwards-compatible export: the original single limiter name is kept so any
// older mount still resolves, but server.js now mounts the layered array below.
const loginLimiter = loginIpCeiling;
const loginLimiters = [loginIpCeiling, loginAccountFailures];

// POST /admin/signup — ~3 / hour per IP.
const signupLimiter = rateLimit({
  windowMs: 60 * 60 * 1000,
  max: 3,
  standardHeaders: true,
  legacyHeaders: false,
  store: sharedStore('rl_signup'),
  message: { error: 'Too many signup attempts. Please try again later.' },
});

// POST /api/comments — ~100 / hour per IP (public reviewer feedback stays open).
const commentsLimiter = rateLimit({
  windowMs: 60 * 60 * 1000,
  max: 100,
  standardHeaders: true,
  legacyHeaders: false,
  store: sharedStore('rl_comments'),
  message: { error: 'Too many comments submitted. Please slow down.' },
});

// POST /admin/orgs — self-serve org creation. ~10 / hour per IP to deter spam
// while leaving room for a user legitimately setting up a few orgs.
const orgCreateLimiter = rateLimit({
  windowMs: 60 * 60 * 1000,
  max: 10,
  standardHeaders: true,
  legacyHeaders: false,
  store: sharedStore('rl_orgcreate'),
  message: { error: 'Too many organizations created. Please try again later.' },
});

// POST /admin/account/reauthenticate + /account/password — separate budget for
// sensitive reauthentication/change (plan §8). Keyed on (IP + authenticated
// userId) and skipping SUCCESSFUL requests, so — like the login redesign — many
// colleagues behind one NAT each get their own budget and a legitimate password
// change never counts against it. A hijacked-session password-guessing probe is
// still bounded to 20 FAILURES / 15 min for that (IP,user) pair.
function reauthKey(req) {
  const ipPart = ipKeyGenerator(req.ip || '');
  const uid = (req.session && req.session.userId) ? String(req.session.userId) : 'anon';
  return `${ipPart}|${uid}`;
}
const reauthLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 20,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: reauthKey,
  skipSuccessfulRequests: true,
  store: sharedStore('rl_reauth'),
  message: { error: 'Too many attempts. Please wait and try again.' },
});

// Any non-GET/HEAD request (edits, deletes, nav events, explanations).
function mutatingOnly(limiter) {
  return (req, res, next) => {
    if (req.method === 'GET' || req.method === 'HEAD') return next();
    return limiter(req, res, next);
  };
}

// Broad per-IP ceiling for reviewer/member writes on /api (PATCH/DELETE comments,
// /api/nav, explanations). Generous for real use; bounds scripted abuse and
// unbounded nav_events growth.
const apiWriteLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 600,
  standardHeaders: true,
  legacyHeaders: false,
  store: sharedStore('rl_api_write'),
  message: { error: 'Too many requests. Please slow down.' },
});

// Machine API: every request runs a bcrypt compare on the bearer secret, so cap
// per IP. An agent paging all comments of a prototype stays far below this.
const machineApiLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 900,
  standardHeaders: true,
  legacyHeaders: false,
  store: sharedStore('rl_api_v2'),
  message: { code: 'RATE_LIMITED', message: 'Too many API requests. Please slow down.' },
});

// Personal-invitation entry (email gate POST): bounds guessing on a link.
const reviewEntryLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 30,
  standardHeaders: true,
  legacyHeaders: false,
  store: sharedStore('rl_review_entry'),
  message: 'Too many attempts. Please wait and try again.',
});

// Landing-page holding gate (POST /unlock): bounds guessing the shared password.
const landingGateLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 20,
  standardHeaders: true,
  legacyHeaders: false,
  store: sharedStore('rl_landing_gate'),
  message: 'Too many attempts. Please wait and try again.',
});

module.exports = {
  postOnly,
  landingGateLimiter,
  mutatingOnly,
  apiWriteLimiter,
  machineApiLimiter,
  reviewEntryLimiter,
  loginLimiter,
  loginLimiters,
  reauthLimiter,
  signupLimiter,
  commentsLimiter,
  orgCreateLimiter,
};
