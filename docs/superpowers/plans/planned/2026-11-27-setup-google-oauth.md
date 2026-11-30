# Plan (rev 2) — "Sign in with Google" for org users (LATER phase)

> **Status (2026-11-30): Planned — deferred.**
> **Evidence:** No Google account-login flow is present. Safe linking and email-ownership requirements remain in this document.
> **Current scope:** Password/session hardening and manually shared reviewer links do not complete org-user email verification. Reconcile that dependency before implementation.
> [Plan index](../README.md). The dated status note takes precedence over the original task list.

**Date:** 2026-11-27 (revised after critique `../archive/2026-11-27-auth-storage-plan-critique.md`)
**Original planning status:** REVISED PLAN FOR REVIEW. LATER phase (after
[personal reviewer invitations](../implemented/2026-11-30-personal-reviewer-invitations.md)).
No implementation authorized. Findings R9 (safe linking) and R10 (ownership
evidence) mapped below. Consumer "Sign in with Google" only — NOT SAML/enterprise
SSO via SAP's IdP.

## Confirmed direction
- Org users (admins + viewers) share one login surface; role gates permissions,
  not login method. Reviewers unaffected.
- Keep password login + the SEPARATE later task of org-user password-email
  verification (this Google plan does not complete that task, and depends on it —
  see R9).
- Preserve DraftKite's domain policy (sap.com / emarsys.com) on Google logins too;
  Google must not be a bypass around the domain gate.

## You register (unchanged from setup guide)
Google Cloud project; OAuth consent screen (External, scopes `email`+`profile`);
Web OAuth client with JS origin + redirect URI matching the route we add; hand me
`GOOGLE_CLIENT_ID` + `GOOGLE_CLIENT_SECRET` (secret). Callback derived from
`BASE_URL`.

---

## R9 — Do NOT trust an unverified local email match for linking

**The hazard:** password signup currently accepts UNVERIFIED addresses
(`db.js:163` `password_hash` NOT NULL; login bcrypts it directly). So person X
could have registered `victim@sap.com` with a password X controls. If Google
login auto-links the REAL victim's Google identity to that existing row (matched
by lowercased email) and keeps the old password, attacker X retains access to the
victim's account. Lowercasing the email does not fix an ownership problem.

**Revised design:**
- **Identify a Google credential by `issuer` + stable `sub`** (the subject id),
  NOT by email. Email is account DATA and a linking *candidate*, never the
  identity key (R9).
- **Credentials are many-to-one with a user.** Replace the single
  `auth_provider` flag idea with an `auth_identities` table:
  `(user_id, provider, subject, email_at_link, created_at)`, so one user can hold
  BOTH a password credential and a Google credential (R9). A `provider='google'`
  row keys on `(provider, subject)`.
- **Linking is deliberate, not automatic.** If a Google `sub` is unknown but its
  email matches an existing LOCAL account:
  - If that local account's email is NOT verified → do NOT silently link.
    Require a deliberate link step with reauthentication, and a recovery path
    that addresses the retained untrusted password, existing sessions, and any
    machine credentials (API tokens) on that account (R9).
  - If verified (once org-user email verification exists) → linking can proceed
    under defined rules.
  This makes "safe handling of unverified local accounts" an explicit DEPENDENCY
  of Google linking → the password-email-verification task is a named
  prerequisite, not optional (R9).
- **Password schema/login change:** a Google-only user has no password. Make
  `password_hash` nullable (migration) and add a login branch that refuses
  password login for a null hash (never pass null to bcrypt). Preserve all
  existing valid password credentials (R9).
- **OAuth flow safety:** validate OAuth `state` (CSRF/replay), regenerate the
  session on success, honor only trusted local continuations (same allowlist as
  password login — invite/prototype paths), and return an invitation to its
  confirmation page (joining still requires the existing protected POST, not an
  implicit join) (R9). Preserve zero-org → create/join-home behavior.

---

## R10 — A Google email is not proof of CURRENT ownership of every address

The first draft assumed every Google email can skip app verification. Google's
token guidance distinguishes:
- **Gmail / managed Workspace** identities (a `hd` hosted-domain claim for
  Workspace) — strong evidence of current ownership.
- **Third-party emails on a Google account WITHOUT `hd`** — `email_verified` may
  reflect verification at Google-account CREATION, not current control of that
  mailbox. Relevant because sap.com / emarsys.com are exactly such corporate
  domains (R10).

**Revised design:**
- **Define which evidence establishes ownership.** Treat Gmail and `hd`-claimed
  Workspace identities as owned; for a non-`hd` corporate email, DO NOT infer
  ownership from the string — require an application email challenge (our own
  verification) or another suitable challenge before treating it as owned (R10).
- **Validate the provider response properly.** Via the chosen OAuth/OIDC
  integration; if consuming an ID token, verify signature, `iss`, `aud`, `exp`,
  and nonce. Never infer verification from the email string alone (R10).
- **Domain policy:** keep the sap.com/emarsys.com gate. If we decide DraftKite
  should require a MANAGED Workspace identity for those domains, validate the
  `hd` claim, not merely the email suffix (R10).
- **Ownership ≠ authorization ≠ linking.** Even an authoritative Google email
  does not make unsafe local linking safe (R9 still applies), and does not grant
  org membership or roles (R10).

---

## Env vars (set once creds provided)
`GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET` (secret). Callback from `BASE_URL`.

## Acceptance (per critique)
- R9: pre-registered UNVERIFIED email is not auto-linked; both linking directions
  (password-first→Google, Google-first→password) work only via the deliberate
  path; Google-only user rejected on password login (no bcrypt-null); duplicate/
  concurrent identity creation handled; a stable `sub` whose email later changes
  still maps to the same user; invalid OAuth `state` rejected; zero-org and
  invite-confirmation behavior preserved.
- R10: unverified email, allowed corporate email WITHOUT `hd`, managed Workspace
  identity, and a verified-but-disallowed-domain each have an explicit accept /
  reject / additional-challenge outcome.

## Named follow-up dependency
The [account/password/login security plan](../partially-implemented/2026-11-30-account-password-login-security.md)
records the implemented password/session foundation and its remaining
safeguards, including the confirmed 24-hour idle / 14-day maximum policy.
It does not verify signup email ownership; recovery was deliberately omitted
from that phase.

Org-user password **email verification** is a separate, prerequisite task for
safe Google linking (R9). It is not delivered by this plan or by manually shared
reviewer invitations. The initial reviewer release has no email-provider
dependency; that product decision does not establish org-user email ownership.
