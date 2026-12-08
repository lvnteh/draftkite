// src/routes/admin/auth.js — login, logout, signup.
const { nanoid } = require('nanoid');
const { getDb } = require('../../db');
const config = require('../../config');
const passwords = require('../../services/passwords');
const accounts = require('../../services/accounts');
const accountSessions = require('../../services/accountSessions');
const authInput = require('../../services/authInput');
const reviewerSessions = require('../../services/reviewerSessions');
const { renderView, renderAdmin, escapeHtml, landingFor, validContinuation, finalizeSession } = require('./shared');

// Stash a validated same-application continuation (invite accept / deep link)
// onto the session so it survives signup/login and the session regeneration that
// follows. Called from the auth GET pages which carry ?next=<local path>.
function captureContinuation(req) {
  const cont = validContinuation(req.query.next);
  if (cont && req.session) req.session.continuation = cont;
}

function register(router) {
  router.get('/login', (req, res) => {
    captureContinuation(req);
    renderAdmin(res, 'admin-login.html', { error: '' });
  });

  router.post('/login', async (req, res) => {
    const errorHtml = '<div class="alert">Invalid credentials.</div>';
    const fail = () => res.status(401).send(renderView('admin-login.html', { error: errorHtml, csrfToken: res.locals.csrfToken || '' }));

    // Validate input shape BEFORE any DB/hash work. A malformed email or a
    // non-string / oversized password fails controlled (400/413), never 500.
    let email;
    let password;
    try {
      ({ email } = authInput.normalizeEmail(req.body.email));
      password = authInput.requireCredentialString(req.body.password, 'password');
    } catch (e) {
      if (e instanceof authInput.AuthInputError) {
        // Keep the message generic for login (no enumeration); 413 for oversize.
        return res.status(e.status === 413 ? 413 : 401)
          .send(renderView('admin-login.html', { error: errorHtml, csrfToken: res.locals.csrfToken || '' }));
      }
      throw e;
    }

    let user;
    try {
      const { rows } = await getDb().query(
        'SELECT id, password_hash, auth_version, disabled_at FROM users WHERE email = $1', [email]);
      user = rows[0];
    } catch (e) { throw e; }

    // Unknown account → dummy verify (comparable work, no fast short-circuit), fail.
    if (!user) { await passwords.dummyVerify(password); return fail(); }

    let verify;
    try {
      verify = await passwords.verifyPassword(password, user.password_hash);
    } catch (e) {
      if (e instanceof passwords.PasswordBusyError) {
        res.setHeader('Retry-After', '2');
        return res.status(429).send(renderView('admin-login.html', {
          error: '<div class="alert">The server is busy. Please try again in a moment.</div>',
          csrfToken: res.locals.csrfToken || '',
        }));
      }
      throw e;
    }
    if (!verify.ok) {
      await accountSessions.logEvent(null, { userId: user.id, event: 'login', result: 'bad_password', ip: req.ip, userAgent: req.headers['user-agent'] });
      return fail();
    }

    // Recheck account state with a FRESH read AFTER verifying (plan §4). scrypt
    // verification can take tens of ms (and is serialized behind the work gate), so
    // an operator may have suspended the account or bumped its version during the
    // check — re-read both now rather than trusting the pre-verification snapshot.
    const { rows: fresh } = await getDb().query(
      'SELECT auth_version, disabled_at FROM users WHERE id = $1', [user.id]);
    const current = fresh[0];
    if (!current || current.disabled_at) {
      await accountSessions.logEvent(null, { userId: user.id, event: 'login', result: 'suspended', ip: req.ip });
      return res.status(403).send(renderView('admin-login.html', {
        error: '<div class="alert">This account is not available. Contact the operator.</div>',
        csrfToken: res.locals.csrfToken || '',
      }));
    }
    // Use the freshly-read version so the new session is minted at the current
    // credential version (a concurrent change/suspend that bumped it invalidates
    // this session immediately at the next check).
    const credVersion = current.auth_version;

    // A legacy bcrypt password over 72 bytes, OR a legacy hash below the new policy,
    // forces an explicit new-password step in a RESTRICTED session (plan §4). We
    // grant only a pw_update session; it cannot pass ordinary guards.
    const legacy = verify.algo === 'bcrypt';
    let belowPolicy = false;
    if (legacy) {
      try { passwords.assertPolicy(password, { email }); } catch { belowPolicy = true; }
    }
    const forceReset = passwords.needsBcryptLongReset(password, user.password_hash) || belowPolicy;

    if (forceReset) {
      await finalizeSession(req, { userId: user.id, credVersion, purpose: 'pw_update' });
      await accountSessions.logEvent(null, { userId: user.id, sessionId: req.session.accountSessionId, event: 'login', result: 'pw_update_required', ip: req.ip });
      return res.redirect('/admin/account/password-upgrade');
    }

    await finalizeSession(req, { userId: user.id, credVersion, purpose: 'full' });
    await accountSessions.logEvent(null, { userId: user.id, sessionId: req.session.accountSessionId, event: 'login', result: 'ok', ip: req.ip, userAgent: req.headers['user-agent'] });

    // Transparent upgrade of a verified, policy-compliant legacy bcrypt hash to
    // scrypt (conditional on the hash still matching; a concurrent change wins).
    if (verify.needsUpgrade) {
      accounts.upgradeHashInPlace({ userId: user.id, verifiedHash: user.password_hash, newPassword: password }).catch(() => {});
    }

    res.redirect(await landingFor(req));
  });

  // POST (not GET) so it can't be triggered by a cross-site <img>/link, and it
  // flows through the CSRF guard like every other unsafe admin request. Destroys
  // the server-side session (removes the Postgres session row in prod) and clears
  // the cookie so a stale sid can't be replayed, then sends the user to login.
  router.post('/logout', (req, res) => {
    const finish = () => {
      res.clearCookie('connect.sid');
      res.redirect('/admin/login');
    };
    // Revoke the authoritative account-session row FIRST so the registry reflects
    // the sign-out even if the Express store row lingers (plan §5). Best-effort —
    // logout must never fail on it. Then clear the reviewer (personal-invitation)
    // session so logging out on a SHARED browser doesn't carry a prior user's
    // review grants forward, then destroy the Express session and clear the cookie.
    const userId = req.session && req.session.userId;
    const sessionId = req.session && req.session.accountSessionId;
    const revokeAccount = (userId && sessionId)
      ? accountSessions.revoke(null, { sessionId, userId }).catch(() => {})
      : Promise.resolve();
    revokeAccount
      .then(() => reviewerSessions.clearAll(req, res).catch(() => {}))
      .finally(() => {
        if (req.session) return req.session.destroy(finish);
        return finish();
      });
  });

  router.get('/signup', (req, res) => {
    captureContinuation(req);
    renderAdmin(res, 'admin-signup.html', { error: '' });
  });

  router.post('/signup', async (req, res) => {
    const err = (msg, status = 400) =>
      res.status(status).send(renderView('admin-signup.html', {
        error: `<div class="alert">${escapeHtml(msg)}</div>`,
        csrfToken: res.locals.csrfToken || '',
      }));

    // Validate input shape first (bounded strings; no coercion of arrays/objects).
    let email;
    let domain;
    let password;
    let confirm;
    try {
      ({ email, domain } = authInput.normalizeEmail(req.body.email));
      password = authInput.requireCredentialString(req.body.password, 'password');
      confirm = authInput.requireCredentialString(req.body.confirm, 'confirm');
    } catch (e) {
      if (e instanceof authInput.AuthInputError) return err(e.message, e.status);
      throw e;
    }

    if (password !== confirm) return err('Passwords do not match.');
    if (!config.allowedEmailDomains.includes(domain)) {
      return err('That email domain is not permitted.');
    }
    // Enforce the password policy (length in code points, common-password block).
    try {
      passwords.assertPolicy(password, { email });
    } catch (e) {
      if (e instanceof passwords.PasswordPolicyError) return err(e.message);
      throw e;
    }

    const { rows: existing } = await getDb().query('SELECT 1 FROM users WHERE email = $1', [email]);
    if (existing.length) return err('An account with that email already exists.', 409);

    const id = nanoid(12);
    let passwordHash;
    try {
      passwordHash = await passwords.hashPassword(password);
    } catch (e) {
      if (e instanceof passwords.PasswordBusyError) {
        res.setHeader('Retry-After', '2');
        return err('The server is busy. Please try again in a moment.', 429);
      }
      throw e;
    }
    try {
      await getDb().query(
        'INSERT INTO users (id, email, password_hash, created_at, auth_version, password_changed_at) VALUES ($1,$2,$3,$4,1,$4)',
        [id, email, passwordHash, new Date().toISOString()]
      );
    } catch (e) {
      // Unique-violation backstop in case of a race between the check and insert.
      if (e.code === '23505') return err('An account with that email already exists.', 409);
      throw e;
    }

    // Org provisioning is invite-driven / self-serve (Task 2): a brand-new signup
    // has no org membership and lands on /admin/home (the create-or-join screen)
    // unless an invitation continuation was preserved through signup, in which case
    // landingFor returns to that invite's confirmation page. Account creation and
    // accepting an invite are SEPARATE actions with their own transactions — we
    // never auto-accept here, so a bare account survives an expired invite. Finalize
    // establishes a fresh account session (new SID + CSRF) saved before redirect.
    await finalizeSession(req, { userId: id, credVersion: 1, purpose: 'full' });
    await accountSessions.logEvent(null, { userId: id, sessionId: req.session.accountSessionId, event: 'signup', result: 'ok', ip: req.ip, userAgent: req.headers['user-agent'] });
    res.redirect(await landingFor(req));
  });
}

module.exports = { register };
