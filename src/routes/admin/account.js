// src/routes/admin/account.js — account security, sessions, password upgrade.
const { getDb } = require('../../db');
const orgs = require('../../services/orgs');
const config = require('../../config');
const passwords = require('../../services/passwords');
const accounts = require('../../services/accounts');
const accountSessions = require('../../services/accountSessions');
const authInput = require('../../services/authInput');
const { renderView, renderAdmin, escapeHtml, landingFor } = require('./shared');

// ====================================================================
// Account security (Task 3). Owner-only: password change, session management,
// fresh reauthentication, and the restricted legacy-password upgrade flow.
// Guarded by requireLogin (account identity validated by accountContext upstream),
// so they work for a zero-org account. Org admins cannot reach another person's.
// ====================================================================

// A restricted pw_update session may ONLY reach the password-upgrade flow and
// logout — requireLogin already rejects it everywhere else. These two routes use
// a dedicated guard that REQUIRES the restricted purpose (or a full session, so a
// normal user can also set a new password proactively is NOT allowed here; this
// is the forced-upgrade path only).
function requirePwUpdateSession(req, res, next) {
  if (req.session && req.session.userId && req.account && req.account.purpose === 'pw_update') {
    req.userId = req.session.userId;
    return next();
  }
  // A full session hitting this path just goes to the normal security page.
  if (req.session && req.session.userId) return res.redirect('/admin/account/security');
  return res.redirect('/admin/login');
}

function register(router) {
  // GET the restricted new-password form (legacy >72-byte or below-policy upgrade).
  router.get('/account/password-upgrade', requirePwUpdateSession, (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Referrer-Policy', 'no-referrer');
    renderAdmin(res, 'admin-password-upgrade.html', { error: '' });
  });

  // POST the new password for the restricted upgrade. No current-password needed
  // (it was already proven at login to grant this restricted session). Sets the
  // new scrypt hash, bumps the version, upgrades THIS session to full, and lands.
  router.post('/account/password-upgrade', requirePwUpdateSession, async (req, res) => {
    const err = (msg, status = 400) => res.status(status).send(renderView('admin-password-upgrade.html', {
      error: `<div class="alert">${escapeHtml(msg)}</div>`, csrfToken: res.locals.csrfToken || '',
    }));
    let newPassword;
    let confirm;
    try {
      newPassword = authInput.requireCredentialString(req.body.password, 'password');
      confirm = authInput.requireCredentialString(req.body.confirm, 'confirm');
    } catch (e) {
      if (e instanceof authInput.AuthInputError) return err(e.message, e.status);
      throw e;
    }
    if (newPassword !== confirm) return err('Passwords do not match.');
    try {
      // currentPassword null: the restricted session IS the proof of the old one.
      const { newVersion } = await accounts.changePassword({
        userId: req.userId, currentPassword: null, newPassword,
        keepSessionId: req.session.accountSessionId,
        actor: { ip: req.ip, userAgent: req.headers['user-agent'] },
      });
      // Promote this restricted session to a full one at the new version, and
      // extend its absolute expiry from the 10-min upgrade cap to the normal
      // 14-day account lifetime (re-anchored to now, since the user just proved a
      // fresh credential by setting it).
      await getDb().query(
        'UPDATE account_sessions SET purpose = $2, cred_version = $3, authenticated_at = $4, last_activity = $4, absolute_expiry = $5 WHERE id = $1',
        [req.session.accountSessionId, 'full', newVersion, new Date().toISOString(),
         new Date(Date.now() + config.accountAbsoluteMs).toISOString()]);
      req.account.purpose = 'full';
      res.setHeader('Cache-Control', 'no-store');
      res.redirect(await landingFor(req));
    } catch (e) {
      if (e instanceof passwords.PasswordPolicyError) return err(e.message);
      if (e instanceof passwords.PasswordBusyError) { res.setHeader('Retry-After', '2'); return err('The server is busy. Please try again in a moment.', 429); }
      if (e instanceof accounts.AccountError) return err(e.message, e.status);
      throw e;
    }
  });

  // The account security page: password change, active sessions, recent events.
  router.get('/account/security', orgs.requireLogin, async (req, res) => {
    const { rows: u } = await getDb().query('SELECT email FROM users WHERE id = $1', [req.userId]);
    const sessions = await accountSessions.listForUser(req.userId, req.sessionID);
    const events = await accountSessions.listEvents(req.userId, 20);
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Referrer-Policy', 'no-referrer');
    renderAdmin(res, 'admin-account-security.html', {
      email: escapeHtml(u[0] ? u[0].email : ''),
      freshReauth: (req.account && req.account.freshReauth) ? '1' : '',
      sessionsJson: JSON.stringify(sessions).replace(/</g, '\\u003c'),
      eventsJson: JSON.stringify(events.map(e => ({
        event: e.event, result: e.result, at: e.created_at,
        ip: e.ip || '', ua: (e.user_agent || '').slice(0, 120),
      }))).replace(/</g, '\\u003c'),
    });
  });

  // Confirm the current password to open the 5-minute sensitive-action window.
  router.post('/account/reauthenticate', orgs.requireLogin, async (req, res) => {
    let password;
    try { password = authInput.requireCredentialString(req.body.password, 'password'); }
    catch (e) { if (e instanceof authInput.AuthInputError) return res.status(e.status).json({ error: 'Password required.' }); throw e; }
    const { rows } = await getDb().query('SELECT password_hash FROM users WHERE id = $1', [req.userId]);
    if (!rows[0]) return res.status(404).json({ error: 'Account not found.' });
    let verify;
    try { verify = await passwords.verifyPassword(password, rows[0].password_hash); }
    catch (e) { if (e instanceof passwords.PasswordBusyError) { res.setHeader('Retry-After', '2'); return res.status(429).json({ error: 'Server busy. Retry shortly.' }); } throw e; }
    if (!verify.ok) {
      await accountSessions.logEvent(null, { userId: req.userId, sessionId: req.session.accountSessionId, event: 'reauth', result: 'bad_password', ip: req.ip });
      return res.status(403).json({ error: 'Current password is incorrect.' });
    }
    await accountSessions.markReauth(req.session.accountSessionId);
    await accountSessions.logEvent(null, { userId: req.userId, sessionId: req.session.accountSessionId, event: 'reauth', result: 'ok', ip: req.ip });
    res.json({ ok: true });
  });

  // Change the current user's password. Always requires the current password.
  router.post('/account/password', orgs.requireLogin, async (req, res) => {
    let currentPassword;
    let newPassword;
    let confirm;
    try {
      currentPassword = authInput.requireCredentialString(req.body.currentPassword, 'currentPassword');
      newPassword = authInput.requireCredentialString(req.body.newPassword, 'newPassword');
      confirm = authInput.requireCredentialString(req.body.confirm, 'confirm');
    } catch (e) { if (e instanceof authInput.AuthInputError) return res.status(e.status).json({ error: e.message }); throw e; }
    if (newPassword !== confirm) return res.status(400).json({ error: 'New passwords do not match.' });
    try {
      await accounts.changePassword({
        userId: req.userId, currentPassword, newPassword,
        keepSessionId: req.session.accountSessionId,
        actor: { ip: req.ip, userAgent: req.headers['user-agent'] },
      });
      res.setHeader('Cache-Control', 'no-store');
      res.json({ ok: true });
    } catch (e) {
      if (e instanceof passwords.PasswordPolicyError) return res.status(400).json({ error: e.message });
      if (e instanceof passwords.PasswordBusyError) { res.setHeader('Retry-After', '2'); return res.status(429).json({ error: 'Server busy. Retry shortly.' }); }
      if (e instanceof accounts.AccountError) return res.status(e.status).json({ error: e.message });
      throw e;
    }
  });

  // Revoke one of the current user's sessions (a specific device). No extra
  // password for the CURRENT browser; signing out OTHERS needs fresh reauth.
  router.post('/account/sessions/:id/revoke', orgs.requireLogin, async (req, res) => {
    const target = req.params.id;
    const isCurrent = target === req.session.accountSessionId;
    // Signing out a DIFFERENT session requires a fresh password confirmation.
    if (!isCurrent && !(req.account && req.account.freshReauth)) {
      return res.status(403).json({ error: 'reauth_required' });
    }
    const n = await accountSessions.revoke(null, { sessionId: target, userId: req.userId });
    await accountSessions.logEvent(null, { userId: req.userId, sessionId: req.session.accountSessionId, event: 'session_revoke', result: n ? 'ok' : 'noop', ip: req.ip });
    if (isCurrent) {
      // Revoking the current browser = log out here too.
      return req.session.destroy(() => { res.clearCookie('connect.sid'); res.json({ ok: true, loggedOut: true }); });
    }
    res.json({ ok: true, revoked: n });
  });

  // Revoke all OTHER sessions (keep this browser). Requires fresh reauth.
  router.post('/account/sessions/revoke-others', orgs.requireLogin, async (req, res) => {
    if (!(req.account && req.account.freshReauth)) return res.status(403).json({ error: 'reauth_required' });
    const n = await accountSessions.revokeOthers(null, { userId: req.userId, exceptSessionId: req.session.accountSessionId });
    await accountSessions.logEvent(null, { userId: req.userId, sessionId: req.session.accountSessionId, event: 'session_revoke_others', result: 'ok', ip: req.ip });
    res.json({ ok: true, revoked: n });
  });
}

module.exports = { register };
