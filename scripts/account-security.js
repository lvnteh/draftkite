#!/usr/bin/env node
// scripts/account-security.js
// Narrow operator tooling for account security (2026-11-30 plan §6/§10 Task 5).
// RECOVERY IS OUT OF SCOPE this phase (operator decision) — this script ONLY
// suspends / re-enables an account and lists its security state. It performs no
// password edits, issues no reusable credentials, and never seeds/initialises
// the database. Every mutation is audited via accounts.* (which writes an
// account_security_events row).
//
// Usage (run inside the runtime artifact, e.g. `railway ssh node scripts/...`):
//   node scripts/account-security.js whoami                      # sanity: DB + schema
//   node scripts/account-security.js find <email>                # resolve a user id
//   node scripts/account-security.js status <userId|email>       # show account/session state
//   node scripts/account-security.js suspend <userId|email> --reason "..."   # disable login + machine access
//   node scripts/account-security.js reenable <userId|email>     # allow login again (no old sessions revived)
//
// Suspension bumps auth_version (killing all sessions + API tokens) and sets
// disabled_at. Re-enable clears disabled_at but does NOT revive old sessions or
// tokens — the user signs in fresh. A suspended sole org admin still needs a
// separately authorised membership repair; this tool never auto-promotes anyone.
const { initDb, getDb, closeDb } = require('../src/db');
const accounts = require('../src/services/accounts');
const accountSessions = require('../src/services/accountSessions');

function die(msg, code = 1) { console.error(msg); process.exitCode = code; }

function isEmail(s) { return typeof s === 'string' && s.includes('@'); }

async function resolveUser(ref) {
  const db = getDb();
  const col = isEmail(ref) ? 'LOWER(email) = LOWER($1)' : 'id = $1';
  const { rows } = await db.query(
    `SELECT id, email, auth_version, disabled_at, password_changed_at FROM users WHERE ${col}`, [ref]);
  return rows[0] || null;
}

function parseReason(argv) {
  const i = argv.indexOf('--reason');
  return i >= 0 && argv[i + 1] ? argv[i + 1] : null;
}

async function cmdWhoami() {
  // Verify we are pointed at a real, migrated database before any operator action.
  const { rows: u } = await getDb().query('SELECT COUNT(*)::int AS n FROM users');
  const { rows: s } = await getDb().query('SELECT COUNT(*)::int AS n FROM account_sessions');
  console.log(JSON.stringify({
    ok: true,
    env: process.env.NODE_ENV || 'development',
    users: u[0].n,
    accountSessions: s[0].n,
  }, null, 2));
}

async function cmdFind(ref) {
  if (!ref) return die('Usage: find <email>');
  const user = await resolveUser(ref);
  if (!user) return die('No account found.');
  console.log(JSON.stringify({ id: user.id, email: user.email, disabled: !!user.disabled_at }, null, 2));
}

async function cmdStatus(ref) {
  if (!ref) return die('Usage: status <userId|email>');
  const user = await resolveUser(ref);
  if (!user) return die('No account found.');
  const sessions = await accountSessions.listForUser(user.id, null);
  const events = await accountSessions.listEvents(user.id, 10);
  const { rows: tokens } = await getDb().query('SELECT COUNT(*)::int AS n FROM api_tokens WHERE user_id = $1', [user.id]);
  console.log(JSON.stringify({
    id: user.id,
    email: user.email,
    authVersion: user.auth_version,
    disabledAt: user.disabled_at,
    passwordChangedAt: user.password_changed_at,
    activeSessions: sessions.length,
    apiTokens: tokens[0].n,
    recentEvents: events.map((e) => ({ event: e.event, result: e.result, at: e.created_at })),
  }, null, 2));
}

async function cmdSuspend(ref, argv) {
  if (!ref) return die('Usage: suspend <userId|email> --reason "..."');
  const reason = parseReason(argv);
  if (!reason) return die('A --reason is required for suspension (recorded in the audit).');
  const user = await resolveUser(ref);
  if (!user) return die('No account found.');
  const { newVersion } = await accounts.suspend({ userId: user.id, actor: { ip: `operator:${reason}` } });
  console.log(JSON.stringify({ ok: true, action: 'suspend', id: user.id, email: user.email, newAuthVersion: newVersion, reason }, null, 2));
}

async function cmdReenable(ref, argv) {
  if (!ref) return die('Usage: reenable <userId|email>');
  const reason = parseReason(argv) || 'reenable';
  const user = await resolveUser(ref);
  if (!user) return die('No account found.');
  if (!user.disabled_at) { console.log(JSON.stringify({ ok: true, action: 'reenable', note: 'account was not suspended' }, null, 2)); return; }
  await accounts.reenable({ userId: user.id, actor: { ip: `operator:${reason}` } });
  console.log(JSON.stringify({ ok: true, action: 'reenable', id: user.id, email: user.email, note: 'old sessions/tokens are NOT revived; user signs in fresh' }, null, 2));
}

async function main() {
  const [cmd, ref, ...rest] = process.argv.slice(2);
  if (!cmd || ['help', '-h', '--help'].includes(cmd)) {
    console.log('Commands: whoami | find <email> | status <ref> | suspend <ref> --reason "..." | reenable <ref>');
    return;
  }
  await initDb();
  try {
    switch (cmd) {
      case 'whoami': await cmdWhoami(); break;
      case 'find': await cmdFind(ref); break;
      case 'status': await cmdStatus(ref); break;
      case 'suspend': await cmdSuspend(ref, rest); break;
      case 'reenable': await cmdReenable(ref, rest); break;
      default: die(`Unknown command: ${cmd}`);
    }
  } finally {
    await closeDb().catch(() => {});
  }
}

main().catch((e) => { console.error('account-security error:', e.message); process.exitCode = 1; });
