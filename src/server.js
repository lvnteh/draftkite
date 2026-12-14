// src/server.js
const express = require('express');
const path = require('path');
const session = require('express-session');
const helmet = require('helmet');
const { initDb, getDb, closeDb, seedDevUser } = require('./db');
const config = require('./config');
const deliveryRouter = require('./routes/delivery');
const reviewRouter = require('./routes/review');
const threadsRouter = require('./routes/threads');
const apiRouter = require('./routes/api');
const adminRouter = require('./routes/admin');
const apiV2Router = require('./routes/apiV2');
const landingGateRouter = require('./routes/landingGate');
const contentRouter = require('./routes/content');
const contentUrls = require('./services/contentUrls');
const csrf = require('./middleware/csrf');
const accountContext = require('./middleware/accountContext');
const storageCleanup = require('./services/storageCleanup');
const storage = require('./services/storage');
const {
  postOnly, mutatingOnly, loginLimiters, reauthLimiter, signupLimiter, commentsLimiter,
  apiWriteLimiter, machineApiLimiter, reviewEntryLimiter,
} = require('./middleware/rateLimit');

const app = express();

// Behind Railway/any reverse proxy, the real client IP arrives in
// X-Forwarded-For and the original scheme in X-Forwarded-Proto. Without this,
// req.ip is the proxy's IP — which would make the rate limiters key every
// visitor to the same bucket, and the secure-cookie/HTTPS detection wrong.
// Trust the first proxy hop (Railway terminates TLS one hop in front).
app.set('trust proxy', 1);

// Security headers. CSP is intentionally DISABLED: prototypes are arbitrary
// user-uploaded HTML served at /p/:token/view with an injected SDK that uses
// inline styles/scripts — a strict CSP would break served prototypes. Future
// work: a route-scoped CSP that relaxes only the /p delivery paths.
app.use(helmet({ contentSecurityPolicy: false }));

// Separate content origin (CONTENT_ORIGIN). Requests addressed to that host get
// ONLY the signed prototype documents (/c/:token) and the public SDK scripts
// they load; none of the app (no sessions, admin, API, landing) is reachable
// there. See src/routes/content.js.
const sdkStatic = express.static(path.join(__dirname, '../public/sdk'), {
  setHeaders: (res) => {
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
  },
});
const contentApp = express.Router();
contentApp.use('/sdk', sdkStatic);
contentApp.use(contentRouter);
contentApp.use((_req, res) => res.status(404).type('text').send('Not found.'));
app.use((req, res, next) => (contentUrls.isContentHost(req) ? contentApp(req, res, next) : next()));

app.use(express.urlencoded({ extended: true }));
// Comment-screenshot dataUrls (base64 PNG) ride in the JSON body of POST
// /api/comments, so the default 100KB limit would 413 them before the route
// runs. Allow up to 12MB — base64 inflates the 8MB raw cap in handleScreenshot
// (~33%) plus JSON overhead, so the route's own MAX_SCREENSHOT_BYTES stays the
// effective boundary (oversized images are dropped there, the comment still posts).
app.use(express.json({ limit: '12mb' }));

// Session store. In-process MemoryStore does not survive redeploys and is not
// shared across instances (a user logged in on instance A is logged out when
// routed to B). In PRODUCTION we persist sessions in Postgres (connect-pg-simple),
// which survives restarts and works across N instances. In dev/test we use the
// default MemoryStore: no extra pool/handles (keeps the test runner clean) and
// a single process needs no sharing. Set SESSION_STORE=pg to force it elsewhere.
const sessionOptions = {
  secret: config.sessionSecret,
  resave: false,
  saveUninitialized: false,
  // secure:true means the cookie is only sent over HTTPS. Enabled in production
  // only, so local HTTP development/tests still work.
  cookie: { httpOnly: true, sameSite: 'lax', secure: config.isProduction },
};
const usePgSessions = (config.isProduction || process.env.SESSION_STORE === 'pg') && config.databaseUrl;

// buildSessionMiddleware is called after initDb() so connect-pg-simple receives
// the already-warmed pool rather than opening its own connection against a
// potentially still-waking Postgres (the root cause of cold-start ETIMEDOUT).
function buildSessionMiddleware(pool) {
  if (usePgSessions && pool) {
    const pgSession = require('connect-pg-simple')(session);
    sessionOptions.store = new pgSession({ pool, createTableIfMissing: true });
  }
  return session(sessionOptions);
}

// Placeholder — replaced before the server starts accepting requests when
// running as main (see initDb().then below). In test/import mode this is
// registered immediately with MemoryStore so existing suites work unchanged.
let sessionMiddleware = session(sessionOptions);
app.use((req, res, next) => sessionMiddleware(req, res, next));

// Dev mode: auto-authenticate to bypass login (localhost only). OPT-IN only —
// set DEV_AUTH_BYPASS=1 to enable. It is OFF by default (even in dev) so the real
// signup/login/invite/zero-org journeys can be exercised locally; a blanket
// bypass would mask every one of them. Never active in production.
if (process.env.NODE_ENV !== 'production' && process.env.DEV_AUTH_BYPASS === '1') {
  app.use('/admin', (req, res, next) => {
    if (!req.session.userId) {
      req.session.userId = 'dev-user-12345';
      req.session.activeOrgId = 'dev-org-12345';
    }
    next();
  });
}

// Targeted rate limiters. Mounted on shared paths but guarded to POST so GET
// (form render, /p view flow) is never throttled. Login uses the layered set
// (broad IP ceiling + per-account failure counter); reauth/password-change get
// their own budget; signup and comments keep theirs.
app.use('/admin/login', loginLimiters.map(postOnly));
app.use('/admin/signup', postOnly(signupLimiter));
app.use('/admin/account/reauthenticate', postOnly(reauthLimiter));
app.use('/admin/account/password', postOnly(reauthLimiter));
app.use('/api/comments', postOnly(commentsLimiter));
app.use('/api/v2', machineApiLimiter);
app.use('/api', (req, res, next) => (req.path.startsWith('/v2/') ? next() : mutatingOnly(apiWriteLimiter)(req, res, next)));
app.use('/review', (req, res, next) => (/\/link\/[^/]+\/enter$/.test(req.path) ? postOnly(reviewEntryLimiter)(req, res, next) : next()));

app.use('/sdk', express.static(path.join(__dirname, '../public/sdk'), {
  setHeaders: (res) => {
    res.setHeader('Cache-Control', 'no-cache');
    // The sandboxed prototype iframe runs at an OPAQUE origin (CSP `sandbox
    // allow-scripts`), so loading /sdk/frame-bridge.js into it is a cross-origin
    // subresource fetch. Helmet's default Cross-Origin-Resource-Policy:
    // same-origin would block it (net::ERR_BLOCKED_BY_RESPONSE.NotSameOrigin),
    // leaving the bridge inert — no comment-mode clicks, no nav. These SDK files
    // are public, non-sensitive static assets, so marking them cross-origin is
    // safe and is required for the bridge to run inside the sandbox.
    res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
  },
}));
// Shared decoration for public authentication and invitation screens. Served
// outside any auth guard so the illustration loads before login. Bounded cache
// suits these unversioned filenames (no `immutable` until they are
// content-versioned). Keeps Helmet's default same-origin resource policy — the
// SDK's cross-origin override above is unrelated and must not be copied here.
app.use('/entry-art', express.static(path.join(__dirname, '../public/entry-art'), {
  index: false,
  dotfiles: 'deny',
  maxAge: '1h',
}));
// Admin page scripts (moved out of the view templates). Public static files —
// they contain no data; every action they call is authorized server-side.
app.use('/admin-assets', express.static(path.join(__dirname, '../public/admin'), {
  index: false, dotfiles: 'deny', setHeaders: (res) => res.setHeader('Cache-Control', 'no-cache'),
}));
app.use('/p', deliveryRouter);
app.use('/review', reviewRouter);
// Canonical thread pages (plan §3): /prototypes/:prototypeId/threads/:threadId
app.use('/prototypes/:prototypeId/threads', threadsRouter);
app.use('/api/v2', apiV2Router);
app.use('/api', apiRouter);
// CSRF guard is applied to the admin router only. Enforcement is prod-gated
// (see middleware/csrf.js) so existing token-less supertest suites still pass.
// accountContext runs FIRST so a stale/expired/revoked account session is
// stripped before any admin guard or CSRF token is trusted (plan §5).
app.use('/admin', accountContext, csrf, adminRouter);

// The GitHub-backed Docs app was split out of DraftKite on 2026-12-08
// (parked in ../docs). /docs is no longer served.

// Landing page, behind the optional pre-launch password gate (LANDING_PASSWORD).
app.use(landingGateRouter);


// Shared design-system stylesheet (single source of truth for chrome colors +
// components). Linked by the chrome views so palette changes are one-file edits.
app.get('/_base.css', (_req, res) => {
  res.setHeader('Content-Type', 'text/css; charset=utf-8');
  res.setHeader('Cache-Control', 'no-cache');
  res.sendFile(path.join(__dirname, 'views/_base.css'));
});

// Internal design scratch pages — dev only, never served in production.
if (!config.isProduction) {
  app.get('/style-guide', (_req, res) => res.sendFile(path.join(__dirname, 'views/style-guide.html')));
  app.get('/palette-compare', (_req, res) => res.sendFile(path.join(__dirname, 'views/palette-compare.html')));
}

// Readiness/health check. Verifies the app can reach Postgres AND, for volume
// storage, that the mount is present/writable with a valid initialization marker
// — the dependencies whose outage would otherwise surface only on the first
// upload. Returns 200 only when both are healthy; 503 otherwise so a load
// balancer pulls a broken instance out of rotation. Output stays generic (no
// internal paths/credentials).
app.get('/health', async (_req, res) => {
  try {
    await getDb().query('SELECT 1');
  } catch {
    return res.status(503).json({ status: 'unhealthy', error: 'database unreachable' });
  }
  if (config.storageBackend === 'volume') {
    try {
      await storage.backend.assertInitialized();
    } catch {
      return res.status(503).json({ status: 'unhealthy', error: 'storage unavailable' });
    }
  }
  res.json({ status: 'ok' });
});

process.on('unhandledRejection', (reason) => {
  console.error('Unhandled rejection:', reason);
});

if (require.main === module) {
  if (!config.databaseUrl) {
    console.error('DATABASE_URL environment variable is required');
    process.exit(1);
  }
  initDb().then(async (pool) => {
    await seedDevUser();

    // Validate storage before accepting traffic. For volume mode this asserts the
    // mount is present/writable and carries a valid initialization marker (fail
    // fast rather than 500 on the first upload); for local it ensures the dir is
    // usable. A failure here
    // rejects startup via the outer .catch, so a misconfigured volume never serves.
    await storage.initStorage();

    // Swap the session middleware to use the already-warmed pool so
    // connect-pg-simple never races against a slow-waking Postgres.
    sessionMiddleware = buildSessionMiddleware(pool);

    // '::' = dual-stack (IPv6 + IPv4): Railway's private network (used by the
    // content relay, see relay/) may reach us over IPv6.
    const server = app.listen(config.port, '::', () => {
      console.log(`DraftKite running on port ${config.port}`);
    });

    // Start the bounded storage-cleanup runner (every 60s, no overlapping
    // passes). This makes the restart-safe
    // queue actually drain without an external worker.
    storageCleanup.startCleanupRunner();

    // Bounded account-security cleanup: sweep absolute-expired account sessions
    // and security events past retention (plan §3/§5). Hourly is plenty — expiry
    // is enforced at validate time regardless, this just reclaims rows. unref so
    // it never holds the process open during shutdown.
    const accountSessions = require('./services/accountSessions');
    accountSessions.cleanupExpired().catch(() => {});
    const acctCleanupTimer = setInterval(() => {
      accountSessions.cleanupExpired().catch(() => {});
    }, 60 * 60 * 1000);
    acctCleanupTimer.unref();

    // Graceful shutdown. Railway (and most orchestrators) send SIGTERM on
    // redeploy/scale-down; without this the process is hard-killed mid-request.
    // Stop accepting new connections, let in-flight requests finish, then drain
    // the DB pool. Force-exit after a timeout so a stuck connection can't hang
    // the deploy indefinitely.
    const shutdown = (signal) => {
      console.log(`${signal} received — shutting down gracefully.`);
      const forced = setTimeout(() => {
        console.error('Forced exit after shutdown timeout.');
        process.exit(1);
      }, 10000);
      forced.unref();
      server.close(async () => {
        // Stop the cleanup runner and wait out any in-flight pass so we never
        // kill a drain mid-transaction (incomplete jobs stay queued for retry).
        try { await storageCleanup.stopCleanupRunner(); } catch { /* best-effort */ }
        try { await closeDb(); } catch { /* pool already gone */ }
        process.exit(0);
      });
    };
    process.on('SIGTERM', () => shutdown('SIGTERM'));
    process.on('SIGINT', () => shutdown('SIGINT'));
  }).catch((err) => {
    console.error('Failed to initialize database:', err);
    process.exit(1);
  });
}

module.exports = app;
