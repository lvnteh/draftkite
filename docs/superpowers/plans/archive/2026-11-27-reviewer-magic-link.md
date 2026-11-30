# Plan (rev 2) — Reviewer magic-link access (verified-email reviewers)

> **Status (2026-11-30): Archived — superseded.**
> **Evidence:** Personal reviewer invitations (`26008b3`) replace the initial emailed, single-use, verified-inbox design.
> **Current scope:** The active flow uses reusable admin-shared invitations plus matching email entry, without email sending or inbox verification.
> [Plan index](../README.md). The dated status note takes precedence over the original task list.

**Date:** 2026-11-27 (revised after critique `2026-11-27-auth-storage-plan-critique.md`)
**Original planning status:** SUPERSEDED for the initial release on 2026-11-30 by
[Personal reviewer invitations](../implemented/2026-11-30-personal-reviewer-invitations.md).
The current design uses reusable links shared manually by the admin, an email-
confirmation gate, and visible expired-invitation cleanup. It requires no email
provider and does not claim verified inbox ownership. The emailed, single-use
design below is retained as planning history.

## Confirmed direction (locked, from the critique's "preserve" section)
- DraftKite only; Docs app excluded.
- Reviewer magic links FIRST; Google login later.
- Legacy `/enter` email-entry flow STAYS → verified reviewer identity is an
  **optional, additive** stronger path. We must NOT claim every visitor is
  verified, and must NOT relabel existing unverified reviewers/password users as
  verified.
- Effective access rule unchanged: explicit `allowlist` row OR current admin/
  viewer of the prototype's OWNING org (other-org membership grants nothing).
- Verifying a reviewer email authenticates an IDENTITY; it grants no org
  membership, no role, no access to other prototypes.

## Proposed implementation choices (for review)
## Remaining product decisions (need your confirmation) — see end.

---

## Core model: a single reviewer "grant" (addresses R2, R3, R4)

The root cause of R2/R3/R4 is that reviewer state today is loose session fields
(`customerEmail`, `prototypeId`) set in several places that don't clear each
other. We replace this with ONE structured object, created/replaced/cleared
through ONE module, and resolved by ONE actor resolver used by BOTH the delivery
and feedback paths.

### The grant (session-stored, server-derived only)
```
req.session.reviewerGrant = {
  prototypeId,        // bound prototype — grant is per-prototype
  email,              // normalized (lowercased, trimmed)
  method,             // 'magic'  (verified) | 'entry' (legacy unverified)
  verifiedAt,         // ISO timestamp, ONLY for method='magic'; null for 'entry'
  expiresAt,          // absolute expiry from redemption; NOT renewed by activity
}
```
- There is at most ONE grant per session. Opening a different prototype, entering
  a different email, logging in/out, or switching accounts REPLACES or CLEARS it
  atomically (never partially mutates it). No stray `reviewerVerified` boolean
  can outlive an identity change (R2).
- `method='magic'` is the only thing that marks verified identity. Legacy
  `/enter` produces `method='entry'`, `verifiedAt=null`. An email match alone
  never upgrades `entry` → `magic` (R2).

### New module `src/services/reviewerGrant.js`
Single source of truth. Exports:
- `setGrant(req, {prototypeId, email, method, expiresAt})` — normalizes email,
  stamps `verifiedAt` iff magic, writes the whole object, clears any prior grant.
- `clearGrant(req)` — removes it (called on logout, account switch, legacy entry
  for a different prototype, member-open).
- `resolveReviewer(req, prototypeId)` — returns the grant IFF it is bound to
  `prototypeId`, not expired, AND `effectiveReviewerAccess` STILL allows the
  email now (revocation beats TTL). Else null.
Every place that today pokes `req.session.customerEmail`/`prototypeId` is routed
through this module: magic-link redemption, legacy `/enter`
(`delivery.js:74`), member-open (`admin.js:923`), logout, account switch.

### Unified actor resolution (R3, R4)
`api.js:resolveActor` and delivery's `resolveServed` currently each read reviewer
session fields independently. Both are refactored to call
`reviewerGrant.resolveReviewer(req, prototypeId)` for the reviewer branch, so a
single definition of "valid reviewer right now" governs delivery reads, feedback
reads, AND feedback writes. Account-actor precedence is unchanged (an account
membership still outranks a reviewer grant; displayed identity, authorship, and
permissions all use the one resolved actor).

---

## Verified vs unverified authorship (addresses R3)

Today `canEditOwnComment` (`api.js:132-139`) keys a reviewer on
`author_kind='reviewer'` + email. If verified and unverified reviewers share the
`'reviewer'` kind, an UNVERIFIED visitor who types a verified author's allow-
listed email can edit/delete that author's comments inside the 5-min window.

**Change (from the first release, not optional):**
- Persist a server-derived author distinction. Proposed: keep `author_kind` but
  add values `reviewer_verified` vs `reviewer` (unverified). Exact column/enum
  chosen in implementation; comments carry the authorship AS RECORDED at creation
  time.
- `resolveActor` returns the reviewer's verification status from the grant;
  comment creation stamps `reviewer_verified` only when `grant.method='magic'`.
- `canEditOwnComment`: a reviewer may edit/delete own comment only when the
  CURRENT actor's verification status matches the stored author kind AND email.
  An unverified actor can never act on a `reviewer_verified` comment (and vice
  versa). Admin moderation and account-author rules are unchanged (R3).
- NEVER relabel old comments as verified because the email is later verified
  (R3). Verification time is not retroactive.
- A visible "verified reviewer" badge in the UI MAY be deferred; the
  authorization distinction may not.

---

## Token: storage, redemption, atomicity (addresses R5)

### Table `reviewer_magic_links`
```
token_hash   TEXT PRIMARY KEY   -- SHA-256 of the raw secret; raw sent ONLY in the link
prototype_id TEXT NOT NULL REFERENCES prototypes(id) ON DELETE CASCADE
email        TEXT NOT NULL      -- normalized intended recipient
created_at   TEXT NOT NULL
expires_at   TEXT NOT NULL      -- LINK lifetime (short, e.g. 30 min) — not the session
redeemed_at  TEXT               -- set on successful consume; distinguishes consumed
revoked_at   TEXT               -- set when superseded by a resend / admin revoke
```
- Store only the HASH; the raw high-entropy secret (≥128 bits, URL-safe) exists
  only in the emailed URL (R5). Consumed vs revoked are distinguishable.

### Two-step redemption — NO token consumption on GET (R5)
Email scanners and link-prefetchers issue GET/HEAD automatically. So:
- `GET /p/:shareToken/magic/:token` → renders a **read-only confirmation page**
  ("Open prototype as <email>" button). It does NOT consume the token, does NOT
  set a grant, performs no state change. Safe for scanners. Sets
  `Cache-Control: no-store`, `Referrer-Policy: no-referrer`, and loads NO third-
  party resources (no token leak via Referer/analytics) (R5).
- `POST /p/:shareToken/magic/:token` (CSRF-protected via reviewerCsrf) → the
  actual redemption:
  1. Load token by hash. Bind-check: token's `prototype_id` matches the
     `shareToken`'s prototype; email normalized.
  2. Re-check `effectiveReviewerAccess(proto.id, token.email)` NOW (de-allow-
     listing since send wins).
  3. **Atomic single-use consume:** a conditional UPDATE
     `SET redeemed_at=now WHERE token_hash=$1 AND redeemed_at IS NULL AND
     revoked_at IS NULL AND expires_at > now` — exactly one concurrent POST wins
     (the UPDATE's affected-row count is the lock). Losers get the "link already
     used / expired" page (R5).
  4. On win: **regenerate the session id** (fixation defense), then
     `reviewerGrant.setGrant(req, {prototypeId, email, method:'magic',
     expiresAt: now+SESSION_TTL})`, `save()` the session, THEN redirect to
     `/p/<shareToken>/view` (explicit save→redirect ordering) (R5).
  5. Recovery if consume succeeds but session save fails: the grant is lost but
     the token is spent. Mitigation: the "request a new link" path (R6) always
     works, so the user is never permanently locked out; we do NOT make the token
     reusable (R5). Documented tradeoff.

---

## Reviewer session lifetime (addresses R4)

The link is short-lived (≈30 min). The GRANT it establishes is a fixed absolute
window (≈14 days) measured from redemption, NOT renewed by activity.

- Enforced via `grant.expiresAt`, checked inside `reviewerGrant.resolveReviewer`,
  which BOTH delivery and the feedback API call → no unguarded path (R4).
- Browser-cookie + store retention: `connect-pg-simple` defaults to ~1 day when
  no cookie `maxAge` is set (`server.js:46` sets none). To hold a 14-day reviewer
  grant we must set an explicit cookie `maxAge`/store TTL ≥ grant window.
  **Constraint (R4):** reviewer persistence must NOT silently extend ADMIN login
  lifetime. Options to keep them independent (choose in implementation):
  (a) a separate cookie/session for reviewers, or (b) a single cookie sized to
  the max of the two, with the grant's own `expiresAt` as the authoritative
  reviewer bound and admin auth gated on its own stamp. Plan will specify one.
- Revocation beats TTL: `effectiveReviewerAccess` is re-checked on every
  protected request regardless of remaining session time (R4).
- UI: specify logout (clears grant), expiry ("link expired, request a new one"),
  renewal entry point, and revoked-access messaging.

---

## Resend / renew / delivery-failure journey (addresses R6)

Separate the three concerns the first draft conflated:

1. **Admin adds an explicit reviewer** (authorization) — adds an `allowlist` row.
   DISTINCT from sending a link. NOTE (R6): adding a same-org member as an
   explicit `allowlist` row would make their access survive membership removal —
   so sending a link to a member must NOT silently create an allowlist row; it
   sends to their membership-derived access instead.
2. **Send/resend an auth link** (authentication) — to someone who already has
   effective access. Recheck access before sending. New token; mark prior UNUSED
   tokens for the same (prototype,email) `revoked_at` (resend invalidates old
   links). Do NOT touch an already-established reviewer SESSION when revoking
   unused tokens (R6).
3. **Public request-a-new-link** endpoint (self-service renewal) —
   `POST /p/:shareToken/request-link` with the email. MUST:
   - Recheck effective access before sending; a public request NEVER grants
     access (unknown/removed email → generic "if you have access, a link is on
     the way" response, no enumeration) (R6).
   - Rate-limit per IP, per recipient email, and per prototype; cooldowns.
   - Use generic public responses (no "that email isn't allowed" oracle).
- Delivery states + provider errors: email send is OUTSIDE any DB transaction
  (no open txn across network I/O). A failed/timed-out send is surfaced to the
  admin as a failure (never reported success), with idempotent retry. Define the
  admin-visible states (queued/sent/failed).

---

## Open product decisions (need your confirmation)
1. **Link lifetime 30 min / session 14 days** — confirm values.
2. **Reviewer cookie strategy** — separate reviewer cookie vs one sized cookie
   (R4). I recommend a separate reviewer session to keep admin lifetime
   independent; confirm.
3. **Verified badge** — record authorship now (required), surface badge now or
   later? Recommend: later.
4. **Sender prerequisite** — depends on the email-provider research (R1); may be
   "verify one address" (SMTP2GO/Mailjet) instead of "own a domain" (Resend).

## Acceptance tests (per critique)
- R2: verify Alice@A, then enter Bob's email / open prototype B via member-open
  → no verification or identity bleeds across; forged request-body verification
  fields ignored. Mixed account+reviewer sessions resolve to one actor.
- R3: unverified visitor with the verified author's email cannot edit/delete the
  verified reviewer's comment; verified author keeps own-comment actions; admin
  moderation + account authorship unchanged; old comments not relabeled.
- R4: browser reopen, >1 day idle, redeploy, and DIRECT API calls after expiry
  all denied; revoked reviewer denied on next request regardless of TTL; tested
  against the real prod session store, not just route mocks.
- R5: scanner GET/HEAD leaves the link redeemable; concurrent POSTs → one
  winner; wrong-prototype/expired/revoked/duplicate/CSRF-missing all rejected;
  session-persistence-failure path doesn't make the token reusable.
- R6: expired-link self-recovery without an admin; unknown/removed recipients get
  generic responses; provider failure surfaced, not swallowed; resend invalidates
  old unused links but not live sessions; sending a member a link does NOT change
  the outcome of later membership removal.
