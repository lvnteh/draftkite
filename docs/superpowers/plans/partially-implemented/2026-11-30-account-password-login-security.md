# Draftkite — account, password, and login security

> **Status (2026-11-30): Partially implemented; core deployed.**
> **Evidence:** Commit `dabd7df`, merged as `f899487`; password/session/account services, security UI, operator commands, and tests.
> **Current scope:** Recovery was explicitly omitted in Task 0. Outstanding throttling, sensitive-action reauthentication, and auth-page protections are listed below; the historical Tasks 1–6 completion note is not full acceptance evidence.
> [Plan index](../README.md). The dated status note takes precedence over the original task list.

**Date:** 2026-11-30.
The implementation decision in Task 0 confirms the starting defaults and omits
password recovery from this phase. Core code is deployed; the remaining work is
listed here rather than reopening those settled choices.

## Remaining work from the status audit

- [ ] Implement the **account-wide cooldown across different IPs** required by
  section 8. [The current limiters](../../../../src/middleware/rateLimit.js)
  cover a broad IP ceiling and an account/IP pair, not the account across IPs.
- [ ] Apply **fresh password authentication** to API-token creation, admin
  grants/invitations, and organization deletion as required by section 6.
  [The admin handlers](../../../../src/routes/admin.js) currently enforce it
  for other-session revocation, but not these org actions. Cover canonical and
  retained legacy routes.
- [ ] Add **route-scoped CSP and complete no-store coverage** to login, signup,
  and security responses, including error paths. The global CSP remains disabled
  in [server.js](../../../../src/server.js); the auth handlers do not install
  the restrictive policy specified in section 8. Preserve HTML sandbox delivery.
- [ ] Reconcile **successful-login failure-counter reset** with section 8.
  `skipSuccessfulRequests` excludes a successful request from the rate count;
  it does not clear accumulated failures for that account/IP pair. Implement
  the specified reset or explicitly revise that requirement, with coverage.
- [ ] Record the deployed admin/viewer, expiry/revocation, and multi-org manual
  acceptance results. Deployment success is verified; these journeys were not
  exercised during the documentation audit.

The deployment guide was refreshed in `dabd7df`, and Railway reports release
`18e5e150-55f0-463b-a38a-6d1e36a00d47` (`f899487`) as `SUCCESS`. Neither is
evidence that the gaps above have been completed. Recovery routes/tokens are
deliberately outside this phase and must not be added to this unfinished list.

## 1. Outcome and agreed boundaries

Give every Draftkite account a secure password login, explicit session limits,
personal security settings, and a reliable way to revoke access. The same
account can belong to several organizations, so account security belongs to the
person, while organization administrators control membership and roles.

**Confirmed in this planning discussion:** account sessions expire after
**24 hours of inactivity**, with a **14-day maximum from authentication**.
Activity cannot extend a session past that maximum. Reviewer invitation sessions
retain their separate rules.

Preserve the existing direction:

- Password login remains available to both account roles, `admin` and `viewer`.
- One account can have zero, one, or many org memberships. No role redesign.
- Keep the existing domain-restricted self-serve signup and explicit org-invite
  acceptance. Registration never creates an implicit membership.
- Initial reviewer access uses manually shared personal invitations. It does
  not establish inbox ownership or authenticate an account. See the
  [reviewer plan](../implemented/2026-11-30-personal-reviewer-invitations.md).
- This account-security phase has no email-service or password-recovery
  dependency, per the recorded Task 0 decision.
- The GitHub-backed Docs application is separate and excluded.
- Storage, Google login, email verification, MFA/passkeys, email-address changes,
  and permanent account deletion are separate workstreams.

This replaces the immediate account-hardening direction in the
[older secure-auth plan](../archive/2026-08-02-future-secure-auth.md). That document's viewer
OTP and enterprise-SSO assumptions are not the current reviewer/account roadmap.

## 2. Pre-implementation code audit

This is the baseline inspected before implementation on 2026-11-30, retained
to explain the original requirements. It is not a description of the current
code; see the implementation record and remaining-work list above.

| Area | Evidence and implication |
| --- | --- |
| [Signup/login](../../../../src/routes/admin.js) | Email/password login exists. Signup requires eight characters and hashes synchronously with bcrypt cost 10. Password policy, input validation, and hashing need a shared service. |
| Login identity | Unknown email returns before any password comparison; known email takes the bcrypt path. Remove this obvious difference without claiming perfectly constant network timing. |
| Input validation | Calls such as `.trim()` assume strings. Email-domain extraction alone does not validate an address. Malformed JSON/form input must produce a controlled error. |
| Session establishment | Login and signup assign `req.session.userId` without regenerating the session. A comment mentions regeneration, but the reviewed handlers do not do it. |
| [Account cookies/store](../../../../src/server.js) | Production uses Postgres with HttpOnly, Secure, SameSite=Lax cookies. No explicit account `maxAge`, idle timer, or absolute timer exists. |
| Store lifetime | Installed `connect-pg-simple` defaults to one day without a cookie expiry. Explicit account lifetime needs aligned cookie, store, and server authorization checks. |
| [Account/org guards](../../../../src/services/orgs.js) | Login guards trust the presence of `session.userId`; org guards recheck current membership. Add account/session validity before preserving those org checks. |
| [Feedback actor](../../../../src/routes/api.js) and [delivery](../../../../src/routes/delivery.js) | Account/member access also reaches prototype and feedback routes. Protecting only `/admin` leaves an expiry/revocation bypass. Account-seeded legacy reviewer fields need particular care. |
| [Rate limits](../../../../src/middleware/rateLimit.js) | Shared Postgres counters exist. Login currently allows five POSTs per 15 minutes per IP, including successful attempts, which can block colleagues behind one office network. |
| [CSRF](../../../../src/middleware/csrf.js) | Server-session-bound CSRF tokens protect admin mutations in production. Preserve this protection through session replacement and new account routes. |
| [API/MCP credentials](../../../../src/services/tokens.js) | Tokens belong to a user within an org; demotion/removal revokes them. Add account-state and password-recovery invalidation across that user's tokens. |
| [Users](../../../../src/db.js) | No account suspension, credential version, password-change history, or recovery-token state exists. |
| Account UI | No change-password, device/session management, or forgot-password workflow exists. Login still says “Admin dashboard” although viewers also sign in. |
| Landing page | A JavaScript password overlay is present in `src/views/landing.html`. It is bypassable and does not protect the application. Remove that false security control. |

The installed bcrypt library explicitly documents a **72-byte input limit** and
does not reject longer passwords automatically. Long Unicode passphrases can
exceed that limit with fewer than 72 characters. The new design must not silently
truncate them.

## 3. Product flows and proposed defaults

Create an account-level **Account security** page, proposed path
`/admin/account/security`, accessible without selecting an org. Both admins and
viewers can manage their own security there.

The page provides:

- Change password, with current-password confirmation.
- Active sessions: current browser, approximate browser/device description,
  last activity, and expiry. Session identifiers and credentials are never shown.
- Sign out a selected session, or sign out all other sessions.
- Recent security activity, including password changes, new sign-ins, recovery,
  and revocation. No other user's devices or account history are exposed.

| Item | Proposed default / status |
| --- | --- |
| Account idle timeout | **24 hours — confirmed.** |
| Account maximum lifetime | **14 days — confirmed.** |
| Fresh authentication for sensitive actions | Password checked within the previous 5 minutes; changing a password always asks for the current password. |
| New/changed password | 15–128 Unicode code points; allow spaces, paste, and password managers. |
| Password rules | Block common/trivially weak passwords; no mandatory symbol/uppercase recipe or periodic password expiry. |
| Password change | Rotate current session; revoke other account sessions and the user's API/MCP tokens across all orgs. Explain this before submission. |
| Other-session logout | Revoke browser/account sessions only. API/MCP tokens remain unless explicitly revoked. |
| Recovery link, if chosen | Operator-issued, single-use, valid for 60 minutes; manually delivered after identity confirmation. |
| Security event retention | 30 days initially, with bounded cleanup and no credential material in events. |

Expiry must be understandable: after 24 hours without qualifying activity, sign
in again; even with daily use, sign in again at day 14. Keep unsent feedback/form
text where practical and show a sign-in message. Do not automatically replay a
failed mutation after authentication. Password fields are never persisted.

## 4. Password and login contract

### Validation and user experience

1. Validate request bodies before database or hashing work. Email, password, and
   confirmation must be bounded strings; reject arrays, objects, malformed
   addresses, multiple `@` signs, and oversized payloads without a 500 error.
2. Normalize email consistently with current account identity: trim and lowercase,
   validate syntax, then apply the existing domain rule where signup/invitation
   policy requires it. Do not strip dots or `+` suffixes to guess an identity.
3. Preserve a unique canonical email constraint. Inspect legacy normalized
   collisions before adding an index; do not automatically merge accounts.
4. Do not trim, lowercase, or silently truncate passwords. Define length in
   Unicode code points and cap request bytes separately. Proposed credential
   input cap is 1,024 bytes; auth endpoints have a small body limit, e.g. 16 KiB.
   Mount these limits/parsers before the server's general 12 MiB JSON parser.
5. Apply the new password policy at signup, change, and recovery. A login must
   still be able to verify an existing password before directing its owner
   through any required upgrade.
6. Use a bundled, appropriately licensed common-password list and a few exact
   account/app-name checks. Avoid rejecting every long passphrase containing an
   ordinary word such as “password”. No external password-checking service is
   required for this release.
7. Keep `autocomplete=current-password` / `new-password`, paste support, clear
   labels, and an accessible show-password control. Update the eight-character
   hints and role-specific “Admin Login” wording.

### Password storage

**Recommended:** a small versioned password service using Node's asynchronous
`crypto.scrypt` for new passwords, while verifying existing bcrypt hashes during
transition. This supports long passphrases without adding a native dependency.

- Store algorithm/version, explicit work parameters, a cryptographically random
  salt of at least 16 bytes, and the derived hash in the existing `password_hash`
  field. Never store or log plaintext. Parse only supported encodings/parameters.
- Initial candidate: `N=131072`, `r=8`, `p=1`, a 64-byte derived key, and an
  explicit `maxmem` large enough for the operation, e.g. 192 MiB. This uses about
  128 MiB of working memory; benchmark on the deployment resource budget before
  locking the release configuration. Do not silently downgrade under load.
- Start with one expensive password operation at a time per process and a small,
  bounded queue. Limit admission before hashing; overloaded requests get a
  controlled retry response. No unbounded queue or synchronous password hashing
  on signup. The same budget covers login, change, reauthentication, and recovery.
- Compare derived hashes using constant-time byte comparison. Unknown accounts
  use a fixed dummy verification with the current work factor; malformed input
  can fail before hashing. Legacy/new algorithms may still have different costs.
- On a successful unambiguous bcrypt login, upgrade with a conditional update
  against the hash/credential version originally verified. Concurrent password
  change/recovery wins; an old login cannot overwrite it.
- If a legacy password is below the new policy, require a password-update step
  after proving the old password. Grant only a short-lived, restricted session
  for that step, not normal org/API capabilities. This avoids an email-based
  mass reset while eliminating grandfathered weak passwords.
- A submitted legacy bcrypt password over 72 bytes needs an explicit new-password
  step: the old hash cannot prove which suffix was originally chosen. Do not
  silently make that submitted suffix the new credential.
- Restricted password-update sessions expire after 10 minutes and may only
  complete that update or sign out. They cannot satisfy normal account guards
  or the five-minute reauthentication requirement for other sensitive actions.
- Keep the existing seeded-account mechanism compatible with bcrypt; do not
  overwrite an established user's password from an environment variable on boot.

Hash work-factor selection is an implementation benchmark decision. The policy,
versioned format, bounded work, compatibility, and no-truncation guarantees are
required regardless of the final measured parameters.

### Authentication transition

After verifying credentials, recheck that the account is active and its
credential version/hash still matches the verification snapshot. Only then:

1. Preserve only a validated same-application continuation. Do not carry another
   account's user ID, org preference, CSRF token, or legacy reviewer fields.
2. Regenerate the Express session and create a new authoritative account-session
   record. Rotate the CSRF token.
3. Store the account ID/session reference and validated current-org preference.
   Save the session successfully before redirecting.
4. Return to a permitted local page or the zero-org home. Invite acceptance
   remains its separate confirmation POST; authentication never accepts it.

Use an explicit continuation allowlist that covers intended org/prototype/invite
paths. Reject off-site, protocol-relative, malformed/encoded escape, and
backslash variants. Consume continuations once; do not repeatedly replay them.

## 5. Authoritative account sessions

### Server rules

Keep server sessions in Postgres. Add an account-session registry with a
non-secret management ID and a binding to the actual Express session ID, e.g. a
SHA-256 digest. Store account ID, credential version, authentication time, last
qualifying activity, absolute expiry, revocation, and last password confirmation.

On every request that would use an account identity, require all of:

- The account still exists and is not suspended.
- The registry row belongs to this exact account and browser session.
- The record is not revoked; its credential version equals the current user's.
- Server time is before both `last_activity + 24 hours` and
  `authenticated_at + 14 days`. Equality means expired.

Only successful authenticated navigation or deliberate account actions extend
idle activity. Static assets, health checks, background polling, passive streams,
and failed authentication do not. A tab left open must not remain active merely
because the SDK polls. Use explicit route classification and test it.

Do not implement both timers using `rolling: true` alone: that creates a moving
deadline. Cookie expiry and Postgres retention must be bounded by the smaller of
the idle and absolute deadlines. The registry remains authoritative if a cookie
or old session-store row survives longer. Limit activity-write frequency without
allowing an expired record to be revived.

Successful password reauthentication refreshes the five-minute sensitive-action
window; it does not extend the 14-day session cap. A full new login or a completed
password change establishes a new session and its own cap.

### Integration and revocation

- Resolve a validated account context before all Draftkite account-capable
  routes: admin/org routes, member prototype delivery, and feedback APIs. Remove
  direct trust in `session.userId` at those call sites.
- Keep org membership/role checks current after account authentication. A valid
  session never preserves a removed role or supplies a different org context.
- Member-view code currently seeds `customerEmail`/`prototypeId`. These derived
  fields cannot outlive an expired/revoked account and become an independent
  email-only reviewer credential. Clear them and require the valid account
  context; separately issued personal invitation grants stay distinct.
- Return `401` plus a stable sign-in-required code for account API requests and
  a safe sign-in continuation for pages. Never convert an expired admin/account
  action silently into feedback authored by some other reviewer grant.
- A global credential-version increment invalidates all old account sessions.
  Individual session logout uses registry revocation. A late Express session
  save cannot resurrect access because the registry/version check still fails.
- Recheck account/version inside sensitive credential/token mutations. Serialize
  login finalization, password changes, recovery, and session creation against
  the account row so an in-flight old-password login cannot survive a reset.
- Revocation applies at the next authorization check; already accepted ordinary
  requests can finish. Critical security mutations need the transactional recheck.
- On database/registry failure, deny account authorization. Never silently trust
  the cookie or switch to a production in-memory authority.

Current-browser logout remains a CSRF-protected POST and clears both the account
cookie and that browser's independent reviewer session, as the reviewer plan
requires for shared devices. Report failures of global revocation rather than
claiming all devices were signed out before the DB commit.

Use HttpOnly, Secure in production, SameSite=Lax, host-only cookies with path `/`.
A production `__Host-` account-cookie name is recommended, with an explicit local
development equivalent. Treat cookie-name/schema cutover as a one-time account
sign-in requirement; do not weaken registry checks for old cookies.

Require a strong randomly generated session secret in production and document
rotation. Keep secrets out of code/logs. Do not rotate secrets or invalidate
personal reviewer sessions incidentally just to deploy account-security code.

## 6. Who may do what

| Action | Authority and effect |
| --- | --- |
| View security settings/sessions | The account owner, including a zero-org account. Org admins cannot inspect another person's cross-org sessions. |
| Change own password | Current password + CSRF; rotate current session, revoke other account sessions, pending recovery tokens, and own API/MCP tokens in every org. |
| Sign out this browser | Current session + CSRF; no extra password needed to leave a device. Clear its reviewer state too. |
| Sign out selected other/all other sessions | Account owner + fresh password confirmation + CSRF. Recheck target-session ownership server-side. |
| Create an API token or grant admin privileges | Existing org-admin permission plus fresh account reauthentication. Machine token scope stays org-specific. |
| Delete an organization | Existing admin/last-admin/confirmation rules plus fresh account reauthentication. |
| Remove/demote a member | Existing org rules and transactional token revocation. This does not reset that person's password or sign them out of other orgs. |
| Suspend a compromised account | System operator through a narrowly scoped maintenance command; revoke account sessions/recovery credentials/API tokens globally and audit the action. No new global admin role in the ordinary UI. |
| Recover a forgotten password | Omitted in this phase per Task 0. Section 7 retains a possible future design; ordinary org admins receive no account-recovery authority. |

Suspension prevents account login and machine access but retains memberships and
authorship. Re-enabling the account must not revive old sessions/tokens. If a sole
org admin is suspended, the operator must handle their recovery or arrange a
separately authorized membership repair; never auto-promote someone else.

Account password changes and suspension do not automatically revoke independently
issued reviewer invitations by matching an unverified email. Those grants have
their own authority/lifecycle. A compromise investigation may require the owning
org to revoke affected reviewer links separately. Do not present account logout
as terminating every possible invitation-based route to a prototype.

## 7. Forgotten passwords — deferred from this phase

**Decision recorded in Task 0:** omit recovery in this phase. The operator
tooling provides suspension/re-enable operations, not password recovery. A
locked-out sole admin has no self-service recovery path in this release.

The operator-assisted design below is retained for a future planning round.
It is not an outstanding implementation task or an approved recovery mechanism.

### Proposed operator-assisted flow

1. “Forgot password?” explains how to contact the Draftkite operator through the
   agreed existing channel. Do not claim an email was sent. No public endpoint
   issues recovery credentials just because someone types an address.
2. The operator confirms the person through an established trusted channel.
   Knowing an email, org name, or current org invite is insufficient proof of
   ownership of a cross-org account. Contested/unverified email claims need
   explicit investigation; do not automatically transfer the existing account.
3. An operator-only command identifies the exact user ID, records who performed
   the operation and why, and creates a 256-bit random recovery secret. Store
   its hash, user ID, current credential version, creation/expiry, used/revoked
   state, and audit metadata. Issuing a replacement revokes previous links.
4. Show the link once in the operator's authorized terminal for manual sharing.
   It is not repeat-copyable from a normal admin UI and is not encrypted for
   retrieval like a reusable reviewer invitation. If lost, issue another.
5. Prefer a URL with the secret in its fragment, e.g.
   `/admin/recover/<id>#<secret>`, to keep it out of ordinary server URL logs.
   Generate it from the configured canonical HTTPS application URL, never an
   untrusted incoming Host header.
   First-party page code reads it into memory and immediately removes it from
   the address bar. Never put it into localStorage, analytics, third-party
   resources, or application request-body logs.
6. GET/HEAD only render the form. Require an explicit, CSRF-protected POST with
   the secret and a valid new password to redeem. Preview/scanner requests do
   not consume anything. Set no-store/no-referrer headers on recovery pages.
7. Check the token before expensive hashing, then recheck token expiry/version/
   state under locks at commit. In one transaction, change the password, increment
   the credential version, consume/revoke recovery links, revoke all account
   sessions and the user's API/MCP tokens, and record the event.
8. Clear current-browser account/reviewer state and return to ordinary sign-in.
   Do not log the person in automatically or auto-accept an org invitation.

Expiry defaults to 60 minutes. Concurrent redemption must succeed at most once.
Expired/revoked/used links show a generic unavailable message and the contact
route, without disclosing account details. Recovery issuance alone does not
change the password or silently eject active users; emergency suspension is a
separate deliberate operator action.

Recovery must not silently lift an account suspension. If an operator issued a
recovery link for a suspended account, password replacement can complete, but
re-enabling requires a separate operator action after the incident is resolved.
Explain that state to the successful redeemer rather than sending them through
an unexplained sign-in failure. Re-enable invalidates old sessions/tokens; the
newly chosen password remains usable.

The operator command needs production schema/context checks and audit metadata;
it must not initialize/seed the application database or implement password
recovery by printing/writing a temporary plaintext password. Shipping its script
inside the actual runtime artifact is an implementation task.

## 8. Abuse controls, browser protection, and visibility

### Login/recovery throttling

Replace the five-attempt shared-IP bottleneck with layered, shared counters.
Proposed starting thresholds, to tune against actual use:

- Broad IP/network ceiling: 100 login attempts per 15 minutes. Use the rate-limit
  library's IPv6-aware key helper and validate the trusted-proxy configuration.
- Account plus IP: 10 credential failures per 15 minutes. Successful sign-in
  clears that pair's failure streak, not every IP's attack history.
- Account across IPs: escalating short cooldowns after repeated failures, capped
  at 60 seconds between allowed checks, with a fixed decay window. Denied
  requests cannot continually push an existing cooldown farther into the future.
  Avoid permanent account lockout that an attacker could trigger.
- Separate budgets for signup, password reauthentication/change, and recovery
  attempts. Apply counters to unknown and known identities alike.
- A bounded global hash-work queue limits resource consumption even when an
  attacker rotates both network and account identifiers.

Counter checks/updates must be atomic across processes and survive redeploy.
Reject before hashing when a budget is exceeded; return `429` and `Retry-After`.
Infrastructure/queue failure is not a wrong-password event. Do not fill the audit
table with one row for every discarded abusive request; retain useful summaries.
Initialize shared stores against a ready database and fail closed for new
authentication if their required state is unavailable; production must not
quietly fall back to independent in-memory counters.

Keep login and public recovery errors generic. Signup currently discloses
duplicates, and instant self-serve registration cannot completely hide whether
an address already has an account. Record that limitation honestly; generic
wording and throttling do not equal complete enumeration resistance.

### Browser and audit safeguards

- Retain CSRF on login, signup, logout, reauthentication, session revocation,
  password change, and recovery. Rotate tokens when sessions rotate.
- Cover ordinary top-level forms and JSON separately. Legitimate no-referrer
  form navigation can produce `Origin: null`; do not break recovery forms or
  exempt opaque-origin iframe API mutations with a blanket special case. Use
  the existing reviewed form-navigation pattern with explicit tests.
- Use no-store for auth/security responses and a restrictive CSP on login, signup,
  recovery, and new security pages. Avoid a global CSP change that breaks
  sandboxed prototypes or unrelated views; remove inline-script dependencies
  from these auth pages or use per-response nonces.
- Remove the landing-page client-side password overlay. Do not call it account
  protection or treat its browser flag as authorization.
- Log security events with stable user/session/event identifiers, time, result,
  and minimal useful request metadata. Never include passwords, password hashes,
  recovery secrets, complete cookies, CSRF tokens, or raw authorization headers.
- Render browser/user-agent labels as untrusted text. Device labels are helpful
  descriptions, not proof of a particular physical device.

## 9. Proposed data, services, and routes

### Persistence

| Change | Required semantics |
| --- | --- |
| `users.auth_version` | Monotonic credential/security version, defaulted for current accounts. Increment on password replacement/suspension; never reset on re-enable. |
| `users.password_changed_at`, `disabled_at` | Server timestamps; password change recorded without storing password history. |
| `account_sessions` | User ID, management ID, actual SID binding, credential version, purpose (`full` or restricted password update), authentication/reauth/activity/absolute-expiry/revocation timestamps, limited display metadata. |
| `account_recovery_tokens` | Only if section 7 is selected: hashed single-use secret, exact user/version binding, expiry, consumption/revocation, operator audit reference. |
| Authentication throttle state | Atomic subject/network windows, failures, and bounded cooldowns; no new Redis dependency. |
| `account_security_events` | Bounded append-only application audit; owner-visible account events, operator actions, outcomes, and retention. It is not claimed to be tamper-proof against a DB operator. |

Use typed timestamps for new records and indexes for active user sessions, token
lookup, expiry cleanup, and throttle keys. Keep historical content ownership on
stable user IDs. No schema for Google identity or email-verification claims is
required in this release.

### Code boundaries

- `src/services/passwords.js`: policy, versioned hash/verify/upgrade, dummy
  verification, and bounded expensive work.
- `src/services/accounts.js`: password changes, suspension, credential-version
  rules, and cross-org revocation of this user's machine credentials.
- `src/services/accountSessions.js` plus account middleware: establish, validate,
  refresh eligible activity, list/revoke, and require fresh authentication.
- `src/services/accountRecovery.js` and `scripts/account-security.js`: optional
  recovery issuance/redemption and narrow operator operations with audit.
- Existing org/token/feedback/delivery services: consume validated account
  context and preserve their resource-specific authorization.

### Account routes

| Route | Purpose |
| --- | --- |
| Existing `/admin/login`, `/admin/signup`, `/admin/logout` | Harden existing flows and terminology; preserve intended continuations. |
| `GET /admin/account/security` | Own password/session/activity page. |
| `POST /admin/account/reauthenticate` | Confirm current password for this session's short sensitive-action window. |
| `POST /admin/account/password` | Change own password and perform the defined revocations. |
| `POST /admin/account/sessions/:id/revoke` | Revoke a session belonging to this account. |
| `POST /admin/account/sessions/revoke-others` | Revoke all other account sessions; keep machine-token behavior explicit. |
| Optional `GET /admin/forgot` | Honest operator-contact instructions, not a pretend email-send form. |
| Optional `GET /admin/recover/:id`, `POST /admin/recover/:id` | Scanner-safe rendering and atomic secret redemption. |

Keep recovery issuance and suspension out of ordinary org-admin endpoints.
Restricted password-update sessions may access only the update/sign-out flow;
they must not pass ordinary account, org, feedback, or token-creation guards.

## 10. Implementation sequence and acceptance

### Task 0 — Finish product choices and reconcile current work

**DECISIONS RECORDED 2026-11-30 (implementation authorized):**
- **Recovery delivery: NONE this phase.** §7 and all `account_recovery_tokens`
  schema, `/admin/forgot`, `/admin/recover` routes, and the recovery half of
  `scripts/account-security.js` / `src/services/accountRecovery.js` are DROPPED.
  Task 5 shrinks to operator suspend/re-enable tooling only. No email dependency.
  A locked-out sole admin has no self-service path this phase (accepted).
- **Session lifetime: 24-hour idle / 14-day absolute** — retained as confirmed.
- **Execution: all tasks 1–6 end-to-end, then review.**
- **Rollout: deploy to prod this session** after code + tests + lint + review,
  incl. the one-time re-login / credential-version bump. Keep a compatible
  verifier release available (no bcrypt-only rollback once scrypt hashes exist).
- All other proposed numeric defaults in §3/§8 ACCEPTED as the starting config.

- Integrate against the finished reviewer changes, checking all account access
  paths and the member-view fields called out above. Do not implement the old
  viewer-OTP or enterprise-SSO sections by accident.

---

### Implementation record (branch `feat/account-login-security`, 2026-11-30)

The branch recorded Tasks 1–6 as implemented and tested (then reported 460
passing, lint clean). The source audit above identifies requirements that remain
incomplete; retain this as a historical implementation record, not a full
acceptance sign-off. Recovery (§7) was intentionally omitted. Key files:
- **Task 1:** `src/services/passwords.js` (scrypt new / bcrypt verify+upgrade,
  bounded work gate, dummy verify, policy), `src/services/authInput.js`
  (bounded-string + email validation), `src/services/commonPasswords.js`
  (exact-match weak list — NOTE: kept out of `src/services/data/` because the
  repo `.gitignore` ignores `data/`, which would have excluded it from the
  deploy and crashed boot), config additions in `src/config.js`.
- **Task 2:** `src/db.js` (users.auth_version/password_changed_at/disabled_at,
  account_sessions, account_security_events, indexes, cleanDb), 
  `src/services/accountSessions.js` (registry: establish/validate/touch/
  markReauth/revoke*/listForUser/cleanupExpired/logEvent, 24h idle + 14d
  absolute timers, SHA-256 sid binding), `src/services/accounts.js`
  (changePassword/suspend/reenable/upgradeHashInPlace under a per-user advisory
  lock), `src/middleware/accountContext.js` (validate on /admin + resolveAccount
  for /api and delivery). Wired: server.js, orgs.js guards (restricted-session
  reject), api.js resolveActor, delivery.js member-view revalidation, admin.js
  login/signup/logout (session regenerate + registry + CSRF rotation + legacy
  upgrade / restricted pw_update flow).
- **Task 3:** admin routes `/account/security`, `/account/reauthenticate`,
  `/account/password`, `/account/sessions/:id/revoke`,
  `/account/sessions/revoke-others`, `/account/password-upgrade` (restricted);
  views `admin-account-security.html`, `admin-password-upgrade.html`.
- **Task 4:** layered login throttles in `src/middleware/rateLimit.js` (broad IP
  ceiling 100/15m + per-(IP,account) failure counter 10/15m, reauth budget);
  removed the bypassable landing-page password overlay in `landing.html`.
- **Task 5:** `scripts/account-security.js` (operator suspend/reenable/status;
  NO recovery, no SQL password edits, no reusable temp passwords).
- **Task 6:** `tests/passwords.test.js`, `tests/account-security.test.js`,
  updated `tests/security.test.js` + fixtures (password123→compliant; scrypt
  assertion). The deployment guide refresh and production code rollout have
  since occurred; the remaining safeguards and manual checks are listed above.

### Task 1 — Password service and authentication input

Add the password service, config, and reusable auth input validation. Cover
policy/Unicode cases, legacy verification, conditional upgrade logic, dummy
verification, and bounded hashing. Prepare the auth-body limits and view hints.
Wire full authentication transitions after the registry/schema in Task 2 exists;
do not deploy an intermediate login flow that skips those checks.

### Task 2 — Registry, account state, expiry, and API integration

Add migrations in `src/db.js`, the account-session service/middleware, and wire
`src/server.js`, `src/services/orgs.js`, `src/routes/api.js`, member delivery,
and `src/services/tokens.js`. Guard every account-derived route. Recheck a token's
existence, active owner, and credential version after expensive verification so
an in-flight resolution cannot ignore password-reset revocation.
Connect login/signup in `src/routes/admin.js` to session regeneration, save before
redirect, safe continuation handling, and the restricted password-update flow.
Update the dedicated test database's cleanup/fixtures for the new tables so
security state cannot leak between suites.

Document lock order with existing org transactions. Security operations on one
user must not gain unrelated org locks in an inconsistent order. Test reset
against concurrent login, token creation, and session saves.

### Task 3 — Security settings, fresh authentication, and audit

Add owner-only security UI and routes; implement password change, per-session and
all-other-session revocation, five-minute reauthentication, and the authority
table. Add user-facing expiry/error handling and bounded security-event cleanup.

### Task 4 — Abuse controls and auth-page protections

Replace the login bottleneck with layered shared throttles. Add payload/work
limits, CSP/no-store on the affected pages, and CSRF tests with enforcement on.
Remove the bypassable landing-page overlay. Preserve prototype sandboxing.

### Task 5 — Operator suspension/re-enable tooling

Provide narrowly scoped suspension/re-enable commands with audit, ship the
script in the runtime artifact, and document its usage. Password recovery was
dropped from this task by the Task 0 decision; section 7 is deferred reference
material. No manual SQL password edits or reusable temporary passwords belong
in the runbook.

### Task 6 — Validate and roll out

Use dedicated test DBs and controlled clocks; do not test password changes or
recovery against production accounts. Required scenarios:

| Scenario | Expected outcome |
| --- | --- |
| Malformed/oversized credential input | Controlled 400/413; no 500, unbounded hashing, or leaked secret. |
| Password policy/Unicode/long passphrase | Exact password preserved; no 72-byte truncation for new hashes. |
| Legacy bcrypt account | Correct password verifies; safe upgrade or restricted change step; failed/concurrent checks do not replace credentials. |
| Signup/login success | New SID and CSRF token; save before redirect; no auto-joined org; valid continuation survives once. |
| At/beyond 24-hour idle boundary | Account identity rejected on admin, prototype, and feedback routes. |
| Daily activity reaches day 14 | Absolute expiry wins; neither cookie rolling nor reauthentication extends it. |
| Open tab/background polling | Does not indefinitely renew idle activity. |
| Revoke session then late store save | Old cookie/session remains unusable. |
| Change/recover password while another login hashes | Old-password login cannot establish a surviving valid session. |
| Password change/recovery | Other sessions and own cross-org API tokens invalidated; other users unaffected. |
| Sign out other sessions | Own machine tokens retained; no cross-user targeting. |
| Org admin targets someone else's account | Cannot reset password, inspect devices, or globally suspend them. |
| Org removal/demotion | Current resource/role checks continue; unrelated org access preserved. |
| Account expires with member-view fields present | No fallback to email-only review permission or stale account authorship. |
| Independent reviewer invitation | Its existing lifecycle remains separate; current-browser logout clears it as specified. |
| Several colleagues share an IP | Legitimate separate accounts can sign in without the old five-login office-wide limit. |
| Distributed/parallel failures | Shared account/network limits hold; cooldowns bounded; no permanent lock from denied requests. |
| Recovery GET/HEAD or two POSTs | Deferred with section 7; not an acceptance requirement of this release. |
| Suspended account or DB outage | No account/machine authorization; no silent fallback or token revival. |
| Secret handling | No credentials in URLs sent to the server, audit records, error output, browser storage, or analytics for the proposed recovery flow. |

Run focused auth/session/security tests, then normal lint and the serial suite.
Update fixtures that currently rely on `password123`, eight-character policy,
raw `session.userId`, or five-per-IP behavior; do not bypass production checks
just to keep those tests green. Test new hash behavior with actual crypto in
focused cases and use bounded fixtures for broader route tests.

Rollout must record the chosen hash parameters, schema version, and expected
one-time account sign-in/password-upgrade experience. Verify with a disposable
admin and viewer across two orgs. Sessions without the new registry/version are
not grandfathered into full access. Personal reviewer grants are not part of
that account-session reset.

Once new password hashes exist, a code rollback must still understand them.
Keep a compatible verifier release available; do not roll back to bcrypt-only
code or restore an old password hash to make login work.

## 11. Recorded decision and deferred work

**Recorded in Task 0:** no initial recovery; 24-hour idle / 14-day maximum
sessions and the other starting defaults were accepted. Recovery delivery is
a future product decision, not a blocker to the already delivered core.

Deferred deliberately:

- **Inbox ownership:** password hardening and operator assistance do not verify
  signup emails. Keep that recorded limitation; never add a verified badge or
  infer ownership from an allowed domain.
- **Automated verification/recovery email:** use the separate provider plan when
  chosen. Manual recovery can later share the same secure token-redemption core.
- **Google login and safe account linking:** the new account foundation helps,
  but does not complete the email-ownership prerequisite in the
  [Google plan](../planned/2026-11-27-setup-google-oauth.md).
- **MFA/passkeys:** valuable follow-up, especially for admins. They need their
  own enrollment, loss/recovery, and rollout decisions; avoid adding a half-built
  second factor to this password/session phase.
- **Email-address change and account deletion:** require separate ownership and
  multi-org/last-admin behavior. Keep email read-only in these settings for now.

Resume with the remaining safeguards at the top of this file. Revisit the
deliberately deferred topics through separate scoped plans.
