# Draftkite — personal reviewer invitations shared manually

> **Status (2026-11-30): Implemented in code; manual release checks remain.**
> **Evidence:** Commit `26008b3`; invitation/session services, `/review` routes, management/expiry UI, and reviewer tests. Included in deployed `f899487`.
> **Current scope:** Task 0 records personal invitations as required for logged-out review. The browser and deployed-flow checks below still need recorded results; inbox ownership is deliberately not claimed.
> [Plan index](../README.md). The dated status note takes precedence over the original task list.

**Date:** 2026-11-30
**Recorded decisions:** Task 0 confirms personal invitations for logged-out
review, the 14-day starting defaults, repeat copying, and archive-with-history
cleanup. Feature code is implemented; manual verification remains below.

This is the current plan for reviewer access. It supersedes the initial release
described in [the emailed magic-link plan](../archive/2026-11-27-reviewer-magic-link.md).
The [email-provider research](../planned/2026-11-27-setup-email-provider.md) is deferred.

## 1. Outcome and scope

An admin adds a reviewer to a prototype, copies that reviewer's personal link,
and sends it through their own email or messaging channel. A person holding the
link opens an email-entry gate. The entered email must match the reviewer to
whom that invitation belongs. Successful entry starts a prototype-scoped
reviewer session.

Draftkite sends no email in this release. There is no email-provider account,
sending-domain, delivery queue, or automated renewal prerequisite. The admin
controls when invitations are shared and how long review access remains open.

The admin can see expired invitations clearly, extend or replace them where
appropriate, and archive expired entries individually or in a batch. Cleanup
preserves comments and invitation history.

This work covers Draftkite prototype review. The GitHub-based Docs application
is excluded. The storage migration remains an independent workstream.

## 2. Accepted direction and proposed defaults

### Accepted product direction

- Each invitation belongs to one reviewer email and one prototype. It cannot
  be used to enter as another allowlisted reviewer or open another prototype.
- The admin distributes links manually and can send a personal message.
- The gate requires the invitation's configured email. Normalize by trimming
  and lowercasing, consistently with existing account and allowlist handling.
- Links are reusable during their review window. They are not consumed by the
  first successful visit or by an email/chat preview scanner.
- Admin controls include Copy link, Extend, Replace link, and Revoke invitation.
  Replacement and revocation also invalidate sessions from the old credential.
- Signed-in org members retain access according to current membership and role.
- Expired invitations are flagged in admin views and support cleanup.

### Implementation defaults proposed for review

| Item | Proposed default |
|------|------------------|
| Initial invitation window | 14 days from creation, with an admin-editable expiry |
| Reviewer session | At most 14 days from successful email confirmation, capped by invitation expiry |
| Link reuse | Unlimited successful entries within the current window, subject to abuse limits |
| Copy behavior | Admin can copy the current active link again without rotating it |
| Expired cleanup | Archive selected expired invitations; preserve feedback and history |
| Archived invitations | Hidden from normal lists, available through an Archived filter |
| General share link | Personal invitations required for logged-out review; confirmed in Task 0 and implemented as described in section 3 |

### What the email gate establishes

The secret link authorizes entry as its assigned reviewer. Typing the matching
email confirms the intended identity and catches wrong-invitation mistakes.
This does not prove inbox ownership. Someone with the link and the assigned
address can act as that reviewer. Admins should share links through the channel
they already use with that person.

Use product language such as personal invitation or invited reviewer. Do not
display an email-verified badge, set account email verification, or label
comments from this flow as having verified inbox ownership. A reviewer link
never creates an org membership or grants administrative privileges.

## 3. Recorded decision — personal invitation required

The former `/p/:shareToken/enter` route accepted an explicitly allowed email
or the email of a current member of the prototype's owning org. It is now
retired (`410`) as a logged-out entry path; retaining it would have bypassed
personal-invitation revocation.

**Confirmed and implemented policy:** logged-out review requires a personal invitation.
Signed-in members of the prototype's org can still open it directly through
their authenticated account. A general URL without an authorized session can
offer org sign-in or explain that a personal invitation is required. It must
not disclose reviewer emails or accept an email alone as a substitute.

This affects the earlier request to let logged-out same-org admins/viewers enter
their email through a general link. Under the confirmed policy, those people use
an invitation or sign in. Their authenticated membership access is preserved.

**Alternative considered, not selected:** keep general email-entry access alongside personal invitations.
If selected, the UI must distinguish revoking an invitation from removing all
reviewer access. Legacy sessions cannot inherit invitation identity or editing
rights merely by supplying the same email. This is a compatibility choice with
weaker control over individual reviewers.

Task 0 records the later explicit choice of personal-invitation-only entry.
That policy is implemented; no additional sharing-mode settings screen was
requested. The alternative above is retained only as decision history.

## 4. User journeys

### Admin adds and invites a reviewer

1. Open the prototype's Reviewers section in the current org.
2. Enter the reviewer's email and choose an expiry; the proposed default is
   14 days. Show that the invitation grants review access to this prototype.
3. For a new external reviewer, add the explicit reviewer authorization and
   create their invitation in one transaction. Return its copyable link.
4. For an existing eligible reviewer, generate or copy their invitation without
   duplicating the reviewer record. Adding an already-active reviewer must not
   silently replace their link.
5. Copy the link and send it manually. Draftkite reports that the link is ready
   or copied in the current UI. It does not claim that a message was sent,
   delivered, or read.

For inherited org-member access, generating an invitation must not create an
independent explicit allowlist entry. Label whether access currently comes from
the prototype's reviewer list, org membership, or both.

### Reviewer opens the prototype

1. Follow the personal invitation. A valid link displays the email-entry gate.
   An invalid, expired, revoked, or archived link displays a recovery message
   without exposing prototype content or a list of eligible addresses.
2. Enter the invited email. The gate does not prefill or reveal the complete
   expected address. A different eligible email still fails this invitation.
3. Submit the protected form. The server validates the link, entered email,
   current reviewer authorization, and expiry before establishing the grant.
4. Redirect to a clean review URL without the invitation secret. Show the
   prototype and the reviewer identity supplied by the server.
5. Return within the session/window to continue. A valid session can skip email
   entry; a new browser can use the same active invitation and confirm again.

If the invitation has expired, the reviewer contacts the admin through their
existing collaboration channel. The page must not imply that Draftkite can
send a renewal email. A valid invitation with an expired session can be used
again to establish a fresh session within its remaining review window.

### Admin revisits an invitation

| Action | Intended behavior |
|--------|-------------------|
| Copy link | Return the same current active URL; do not change expiry or sessions |
| Extend | Set a later expiry on an active or expired invitation; retain its URL |
| Replace link | Generate a new secret, invalidate the old secret and all sessions from its credential version; preserve reviewer identity and comments |
| Revoke invitation | Immediately close this invitation and its sessions |
| Remove reviewer | Remove explicit reviewer authorization and revoke invitations that lose their effective authorization; explain any remaining org access |
| Archive expired | Hide the expired invitation from the normal list and keep it unusable; preserve comments and history |
| Reissue archived/revoked | Deliberately issue a new credential with a new expiry after checking access; never reactivate the old secret |

Extend must not silently renew an existing session's fixed lifetime. If a
session has already expired, the reviewer confirms their email again. Extending
a revoked or archived credential is not allowed; use Reissue instead.

## 5. Admin visibility and expired-invitation cleanup

### Visibility

- Each prototype's Reviewers section shows email, access source, invitation
  status, expiry, first successful opening, and last authorized activity.
- Use explicit text such as Active, Expired, Revoked, Access removed, or Archived.
  Expired status must not rely only on color. Show the date and a useful relative
  label, for example Expired 3 days ago.
- Separate Never opened from Opened. GET/HEAD requests to the gate, link
  previews, invalid email attempts, and admin Copy actions do not mark a
  prototype as opened by the reviewer.
- Provide an org-admin invitation overview with prototype/email search and
  Active, Expired, Revoked, and Archived filters. Include an expired count/link
  so an admin can find cleanup work across prototypes in their org.
- Ordinary org viewers cannot list, reveal, extend, replace, or archive other
  reviewers' invitation credentials. Every query is scoped to the URL's org.

Compute expiration from stored timestamps and current server/database time.
No reviewer visit or scheduled expiry job is required before an expired flag
appears. Refresh status on navigation, returning to the tab, and after actions.
Local-time formatting is presentation only; access decisions use server time.
The Expired filter/count includes unarchived invitations whose expiry has
passed, even if they also carry a Revoked or Access removed indicator. Replacement
history does not make the current invitation appear expired when its current
credential has a future expiry.

### Cleanup workflow

1. Filter to Expired in a prototype or the org-wide overview.
2. Select individual rows or a bounded batch of the filtered results.
3. Choose Archive selected expired invitations, showing the count and explaining
   that feedback is retained. Extending or replacing a selected row is an
   alternative when the review should continue.
4. On submission, check current admin role, org/prototype ownership, row
   revision, and expiry again. Archive only entries that still qualify.
5. Return per-item results. If another admin extended or replaced an invitation
   after the list loaded, skip it and explain that it is no longer eligible.

Archiving preserves the stable reviewer identity, comments, and invitation
history. It does not delete prototypes, remove org memberships, or silently
change an independent reviewer allowlist entry. Archive invalidates any
remaining grant from that invitation and removes its recoverable secret.

Archived rows remain inspectable in the Archived filter. Issuing another link
requires an explicit Reissue action and new credential. Permanent history
purging is outside this release. Expired counts exclude already-archived rows.

## 6. Authorization and identity rules

- Resolve the prototype and owning org from stored records. An invitation
  cannot change scope based on the browser's selected org or a request body.
- Creating or managing invitations requires a current admin role in that org,
  explicit org context, and CSRF protection. Use the existing org-lock protocol
  for management transactions and recheck the actor's role inside the lock.
- A personal reviewer request requires a live session grant, the current
  invitation credential version, an active review window, and current effective
  reviewer access. Check this for delivery and every feedback read/write.
- Current effective access remains the union of explicit reviewer authorization
  and membership in the prototype's own org. A matching email domain, pending
  org invitation, bare account, or membership in another org grants nothing.
- Losing the last effective authorization invalidates the invitation and its
  sessions. Re-adding access later must not resurrect a previously revoked
  credential. Keep any independent remaining grant explicit in the admin UI.
- Changing between org admin and viewer retains member review eligibility.
  Reviewer invitations themselves never confer account-management powers.
- Recheck publication/version rules. An invitation opens published prototype
  content and authorized feedback, never an unpublished draft or another
  prototype's annotations or screenshots.

### Comment authorship

Use a stable invitation/reviewer ID as the personal reviewer's author identity.
Proposed comment fields are `author_kind='invited_reviewer'` and
`author_invitation_id`, together with an email snapshot from the server record.
Account authors continue to use their user ID. If legacy email entry remains,
its author kind stays distinct.

An unverified email-entry session cannot edit an invited reviewer's comment by
typing the same address. Link replacement preserves the reviewer ID, so the
reviewer can retain permitted own-comment actions after confirming with the
new link. Preserve the existing five-minute edit/delete window and current
role-based moderation rules. Do not infer ownership for historical comments
whose author identity is insufficient, or relabel them as invited/verified.

### Mixed account and reviewer sessions

An explicitly opened personal review view uses the invitation actor. An
authenticated member view uses the account actor. Render that choice into the
trusted shell and carry the context to API requests. The server independently
validates the selected session/grant and resource. Selecting an account context
in a request cannot create an authenticated account or a role.

Do not silently switch an invitation's comment author to whichever admin
account happens to be logged in in the same browser. Provide an explicit way
to open as the signed-in member when their membership permits it.

## 7. Link credentials, sessions, and lifecycle consistency

### Reusable credentials and repeat copying

- Generate at least 256 bits of cryptographic randomness for each credential.
  Bind it to an opaque invitation ID and an integer credential version.
- Store a unique SHA-256 token hash for checking credentials. Keep raw secrets
  out of logs, analytics, client storage, and prototype HTML.
- Repeat Copy is part of the proposed UX. A hash alone cannot reconstruct a
  link, so keep an authenticated-encrypted copy of the current secret using a
  dedicated server-managed encryption key. Use a standard primitive such as
  AES-256-GCM; keep the key outside the database and source repository.
- Decrypt only for an explicit, authorized admin Copy action. Mark the response
  `no-store`. Normal list responses contain status and IDs, never secret URLs.
- Preserve encryption-key configuration across redeploys. Missing/invalid key
  configuration must fail clearly when invitation issuance/copy is enabled.
  Revocation and archive can erase the encrypted copy of the retired secret.
- A hash-only design would require showing a link once and replacing it to
  obtain another copy. This plan proposes encrypted recovery to avoid making
  an ordinary Copy operation invalidate a reviewer's active sessions.

### Entry handling

GET/HEAD may validate the URL and prepare the gate's CSRF state. They do not
establish reviewer authorization, consume the reusable credential, or record a
successful opening. POST checks the typed email and establishes the grant.
Apply rate limits to invalid-token and email-entry attempts.

Use a top-level-form-compatible CSRF check. The existing
`reviewerCsrfFormNav` handles form navigation separately from SDK API requests;
test it with the gate's `Referrer-Policy: no-referrer` and real browser behavior.
Retain stricter request protection for API mutations from the trusted shell.

Serve gate responses with `Cache-Control: no-store` and
`Referrer-Policy: no-referrer`, with no third-party resources. Redirect after
successful entry to a URL without the secret. Preserve the existing HTML
sandbox on invited views, direct raw responses, and applicable previews.

### Reviewer sessions

Use a separate secure, HttpOnly reviewer cookie and a Postgres-backed reviewer
session/grant store, exposed separately from the existing account `req.session`.
Account authentication lifetime must remain independent. Reuse the existing
database pool; no new external service is required.

Each grant stores the invitation ID, prototype ID, credential version, entry
time, and a fixed expiry. At entry, set grant expiry to the earlier of 14 days
from now and invitation expiry. The current invitation expiry is also checked
on every request. Store retention and cookie expiry must cover valid grants.
Ordinary activity does not extend their absolute lifetime.

Proposed session behavior supports a bounded set of grants keyed by prototype,
so opening a second prototype does not invalidate the first tab. Entry as a
different reviewer for the same prototype replaces that prototype's grant only.
Start with a limit of 20 grants per browser, pruning expired grants first and
then the oldest grant if necessary. Explain re-entry when a grant is evicted.

Rotate reviewer session identifiers on successful entry while preserving other
valid grants safely. Protect the session/grant operations from concurrent-tab
lost updates. Save before redirect. A session-save failure can be retried through
the still-active reusable link. Sign out of review removes the relevant grant;
account logout/account switching clears reviewer state to avoid carrying
another user's review context forward on a shared browser.

### Concurrent management

Separate credential version from a row revision used for stale-admin-action
checks. Replace and Reissue change the credential version. Extend changes the
row revision and expiry without changing the secret.

Serialize issue/extend/replace/revoke/archive with applicable membership and
prototype lifecycle changes. A grant established just before replacement or
revocation must fail its next authorization check. Duplicate creation must not
issue multiple active credentials; repeated stale replacement must return a
conflict rather than rotating twice. Cleanup must re-evaluate row revision and
expiry under the same management rules.

## 8. Proposed persistence and service boundaries

### Data

| Record | Required data and rules |
|--------|-------------------------|
| `reviewer_invitations` | Stable ID; prototype FK; normalized email; one managed record per prototype/email; creator and timestamps; current credential version/hash/encrypted secret; link issue time; expiry; revoked/archived timestamps; row revision; first opening and last activity |
| Invitation events | Issue, extend, replace, revoke, archive, reissue, and authorization-removal events with actor, time, and relevant version/expiry changes; no raw secret |
| Reviewer sessions/grants | Separate cookie credential stored safely server-side, CSRF state, fixed session/grant expiries, prototype/invitation bindings, and credential version |
| Comments | Stable invited-reviewer author ID/kind and server-derived email snapshot; preserve existing account and legacy authorship |

Use timezone-aware timestamps for the new records and a consistent database
clock. Invitation records and events belong to the prototype and participate
in complete prototype/org deletion. Archiving does not invoke those cascades.

Existing explicit reviewer entries remain the authorization source. Do not
materialize every inherited member into the allowlist. Update all paths that
remove explicit entries or memberships so loss of effective access cannot leave
old invitations usable or later resurrect them unintentionally.
Keep the invitation's prototype/email binding immutable. Correcting an email
revokes the old invitation and creates a different reviewer record; it must not
reassign historical comments to another address.

### Services

- `reviewerInvitations`: issue/find, list with computed status, reveal current
  link to an admin, extend, replace, revoke, archive-expired, and reissue. All
  management methods take the authenticated actor and explicit org/prototype.
- `reviewerSessions`: prepare gate CSRF state, establish/replace a grant,
  resolve a current grant, and clear reviewer sessions safely.
- Shared prototype actor resolution: consistently resolve account, personal
  invitation, and any retained legacy actor for delivery and feedback APIs.
- Reuse `effectiveReviewerAccess` as an eligibility check; it is not sufficient
  by itself to authenticate someone through a personal-invitation route.

### Suggested routes

| Route | Purpose and authorization |
|-------|---------------------------|
| `GET /review/:invitationId/link/:secret` | Validate current invitation credential and show email gate |
| `POST /review/:invitationId/link/:secret/enter` | CSRF-protected email confirmation and reviewer session entry |
| `GET /review/:invitationId/view` | Clean review shell URL; requires current matching grant |
| `GET /review/:invitationId/raw` | Sandboxed content; independently validates grant and published version |
| `GET /admin/orgs/:orgId/reviewer-invitations` | Org-admin overview and status filters |
| `GET /admin/orgs/:orgId/prototypes/:id/reviewer-invitations` | Prototype-admin reviewer/invitation list |
| `POST /admin/orgs/:orgId/prototypes/:id/reviewer-invitations` | Add/invite reviewer or issue for an already eligible member |
| `POST .../reviewer-invitations/:invitationId/copy` | Authorized reveal of the existing URL, with CSRF and no-store |
| `POST .../reviewer-invitations/:invitationId/{extend,replace,revoke,reissue}` | Explicit lifecycle actions with CSRF and row revision checks |
| `POST /admin/orgs/:orgId/reviewer-invitations/archive-expired` | Archive a bounded selection of still-expired, scoped records |

Keep an invitation-scoped API context when using the shared feedback endpoints.
A clean view/raw URL without the matching session is not an alternate bearer
credential. Configure version links and the SDK to retain their review context.

## 9. Implementation tasks

### Task 0 — Finalize entry policy and document defaults

**Decisions (2026-11-30, confirmed with product owner before implementation):**

- **Entry policy (section 3): personal invitation required for logged-out review.**
  The general email-entry route (`GET /p/:shareToken` + `POST /p/:shareToken/enter`)
  is retired as a logged-out entry path. A logged-out person reaches a prototype
  only through a personal invitation link, or by signing in as an org member.
  Signed-in members of the prototype's org still open it directly through their
  authenticated account (the admin "open as member" path and `resolveActor`'s
  account branch are preserved). The old general route, if kept reachable at all,
  must not accept an email alone as a substitute for an invitation and must not
  disclose reviewer emails — it offers org sign-in or an "ask for an invitation"
  message. Existing `allowlist` rows remain the authorization SOURCE (an invitation
  is only valid while its email still has effective access); they are no longer a
  standalone logged-out entry key.
- **Defaults accepted as proposed:** 14-day initial window (admin-editable), 14-day
  session cap bounded by invitation expiry, unlimited reuse within window,
  repeat-copy without rotation, archive-with-history cleanup. Link possession is
  NOT inbox verification — no verified badge, no account email verification.
- **Repeat-copy encryption key:** a dedicated env var `INVITATION_SECRET_KEY`
  (32-byte key, hex or base64), set in Railway and local `.env`, kept out of the
  DB and the repo. AES-256-GCM. Issuance and copy fail clearly when it is missing
  or invalid; nothing else in the app depends on it.

- [x] Keep email-provider setup, automated sending, and org-user verification
  outside this release. Obsolete cross-references were reconciled in the
  2026-11-30 plan cleanup; email and Google plans remain deferred.

### Task 1 — Schema and invitation lifecycle

Files include `src/db.js`, a new `src/services/reviewerInvitations.js`, and
`src/services/orgs.js`.

- [x] Add invitation, lifecycle-event, and author-reference schema plus indexes
  for prototype/email lookup and org-scoped expiry lists. *(db.js:
  `reviewer_invitations`, `reviewer_invitation_events`, `reviewer_sessions`,
  `reviewer_grants`; `comments.author_invitation_id`; partial unique index
  `uq_reviewer_inv_managed`.)*
- [x] Implement generation, encrypted repeat-copy, extension, replacement,
  revocation, reissue, and status calculation under consistent locks.
  *(`src/services/reviewerInvitations.js` + `src/services/invitationCrypto.js`;
  per-invitation `pg_advisory_xact_lock`.)*
- [x] Integrate authorization removal and prototype/org deletion.
  *(`revokeForLostAccess`; FKs cascade on prototype/org delete — verified.)*
- [x] Add stale-action handling and a bounded archive-expired service that
  reports archived and skipped entries without touching other orgs.
  *(`row_revision` guard → `StaleActionError`; `archiveExpired` org-scoped,
  capped at 200, returns `{archived, skipped}`.)*

### Task 2 — Independent reviewer sessions and actor resolution

Files include `src/server.js`, `src/middleware/customerAuth.js`,
`src/middleware/reviewerCsrf.js`, `src/routes/api.js`, and new reviewer session/
actor services.

- [x] Add the separate cookie/store and prototype-bound grants.
  *(`src/services/reviewerSessions.js`: `dk_reviewer_sid` cookie,
  `reviewer_sessions`/`reviewer_grants`, 20-grant cap, session-id rotation.)*
- [x] Centralize current invitation, version, expiry, and access checks for
  every protected reviewer endpoint. *(`reviewerSessions.resolveGrant`
  revalidates credential version + status + effective access on every request.)*
- [x] Use stable invited-reviewer author identity for comments and permissions.
  *(`resolveActor` returns `kind:'invited_reviewer'` with stable `invitationId`;
  `canEditOwnComment` keys off `author_invitation_id`.)*
- [x] Preserve account capabilities, declared view context, CSRF, and independent
  admin lifetime. *(Account actor branch unchanged; `reviewerCsrf` now accepts
  EITHER account or reviewer-session token. Account logout/switch → `clearAll`
  wired in Task 4.)*

### Task 3 — Gate and review delivery

Files include `src/routes/delivery.js`, the gate/review shell views,
`src/services/inject.js`, and `public/sdk/feedback.js`.

- [x] Render the email gate only for a valid current credential.
  *(`src/routes/review.js` `GET /review/:id/link/:secret`; invalid → generic
  `review-unavailable.html`, no disclosure.)*
- [x] Confirm the exact assigned email by POST and save the session before
  redirecting to a clean URL. Leave the invitation reusable.
- [x] Reuse published-version resolution, Markdown rendering, HTML sandboxing,
  screenshots, and feedback behavior with explicit invitation context.
  *(`review.js` reuses `versions`, `markdown`, `inject`, the proto/markdown
  shells, and the same sandbox/markdown CSP as delivery.js.)*
- [x] Implement expired/revoked/session-ended messages and manual-admin recovery.
  *(`review-unavailable.html`; gate copy explains link possession ≠ inbox
  verification.)*
- [x] Apply the chosen general-link policy consistently, including direct raw
  and API requests and any pre-existing reviewer sessions. *(Task 0: personal
  invite required. `GET /p/:token` → `review-invitation-required.html`;
  `POST /p/:token/enter` → 410. Member "open as self" and legacy reviewer
  sessions still served via `/p/:token/view`. Existing tests migrated.)*

### Task 4 — Admin management and cleanup UI

Files include `src/routes/admin.js`, `src/views/admin-prototype-detail.html`,
and an org-admin invitation overview view.

- [x] Add the per-reviewer creation and copy workflow and lifecycle controls.
  *(admin-prototype-detail Settings tab: add-reviewer form + per-row
  Copy/Extend/Replace/Revoke/Reissue; `src/routes/admin.js` handlers.)*
- [x] Render computed expiry/status, first opening, and last activity with
  accessible text indicators and accurate empty states. *(Text status labels +
  relative dates + "Never opened"; not color-only.)*
- [x] Add org/prototype status filters, expired counts, and a bounded bulk
  archive action with stale-row/skipped-item feedback.
  *(`src/views/admin-reviewer-invitations.html`; `archive-expired` route.)*
- [x] Preserve comments/history, provide the Archived view, and make Reissue
  create a new credential. Do not render secrets in table/list payloads.

### Task 5 — Verification and rollout

- [x] Run the acceptance matrix below using actual route middleware, CSRF
  enabled, the Postgres-backed store, and the development login bypass off.
  *(`tests/reviewer-invitations.test.js` — 28 service tests;
  `tests/reviewer-flow.test.js` — 20 HTTP tests. A focused test sets
  `CSRF_ENABLED=1` to prove the gate + comment token checks.)*
- [ ] Verify browser behavior for copying links, email entry, separate tabs,
  logout, expiry, archived filters, screenshots, and version selection.
  *(Covered at the HTTP/service layer; manual browser pass still recommended
  before release — see "Manual check" below.)*
- [x] Run relevant authorization/session tests and required repository checks.
  *(Full suite: 389 passed, 1 skipped, 0 failed; `eslint src tests mcp`: 0
  errors.)*
- [x] Existing test data needs no bulk invitation email operation. Provide
  admin generation for existing reviewers and record the chosen legacy-entry
  transition. *(Admin "add reviewer" issues on demand; general gate retired to
  410 / invitation-required page; existing comments + stable `/p/:token/view`
  for members preserved.)*
- [ ] Verify representative reviewer entry and admin cleanup AFTER deployment
  (set `INVITATION_SECRET_KEY` in Railway first). Keep this release independent
  of storage migration and deferred email setup.

**Known test-infra flake (pre-existing, not feature code):** `npm test` shares one
Postgres test DB and TRUNCATEs in each suite's `afterAll`. Under serial runs a
still-closing connection from a prior suite can collide with the next, surfacing
as a non-deterministic `api_tokens_user_id_fkey` violation in `tests/orgs.test.js`
or a supertest `Parse Error: Expected HTTP/` in `tests/reviewer-flow.test.js`.
Every suite passes in isolation and a re-run of the full suite is green. The new
test files widened the surface but did not cause it; worth fixing independently
(e.g. per-worker DB, or await connection drain before TRUNCATE).

**Manual check before release:** copy a link as admin and open it in a clean
browser; confirm wrong email is refused and the right one enters; open a second
prototype in another tab (both grants live); Replace the link and confirm the
open tab is denied on its next action while the new link works; Revoke and
confirm access stops; log out and confirm review state is cleared.

## 10. Acceptance matrix

| Scenario | Required result |
|----------|-----------------|
| Add Alice to prototype A | One eligible reviewer and personal invitation; copyable URL; no email sent |
| Retry adding an existing active reviewer | No duplicate invitation or silent credential rotation |
| Alice's link with Bob's otherwise eligible email | Denied; cannot select another reviewer through email input |
| Alice's link used against prototype B | Denied before content, feedback, or identity is exposed |
| Scanner GET/HEAD and incorrect email attempts | No authorization, token consumption, or reviewer-opened indicator |
| Correct email, repeated visits, and a second browser | Allowed while current invitation and authorization remain active |
| Admin copies current link again | Same URL and existing sessions remain valid |
| Admin replaces link while a reviewer has it open | Old URL and old credential-version sessions denied on next request; new link works |
| Admin revokes invitation | Its current sessions and link stop working; remaining independent org access is explained |
| Browser reopen, more than one day idle, or redeploy before expiry | Reviewer grant remains usable within its fixed window |
| Invitation or session expires | Content and direct feedback API calls are denied; no activity-based lifetime extension |
| Extend an expired invitation | Same URL can be used again; expired sessions require entry again |
| Two prototype tabs or different account/reviewer identities | Correct resource and author context; no role, identity, or grant leakage |
| Legacy email actor uses the invited reviewer's address | Cannot edit/delete the invited reviewer's comments |
| Membership removal with and without an independent explicit entry | Effective access and invalidation follow the documented grant rules; no cross-org access |
| Invitation passes expiry with no reviewer visit | Admin lists/counts flag it as expired on the next refresh |
| Bulk archive of selected expired invitations | Eligible entries disappear from normal lists and appear in Archived; feedback/history preserved |
| Another admin extends/replaces a selected cleanup row | Cleanup skips the changed row and explains the conflict |
| Reissue archived invitation | New credential required; historical secret and sessions never reactivate |
| Viewer or other-org admin manages/copies/archives invitations | Denied; no secret or other-org invitation data exposed |
| Missing CSRF, forged author fields, or direct raw/API bypass | Denied without side effects |
| Invitation encryption key missing/invalid | Clear configuration/copy failure; no silent replacement or secret exposure |

## 11. Deferred work and review checkpoint

Automated email delivery, self-service email renewal, inbox-verified reviewer
identity, and permanent invitation-history purging are deferred. Org-user email
verification and Google login remain separate later work. The historical
[auth/storage critique](../archive/2026-11-27-auth-storage-plan-critique.md) still informs
scope checks, identity isolation, expiry, and revocation, but its emailed
single-use-token assumptions are superseded for this initial reviewer flow.

Section 3's general-link policy and the starting defaults were settled in
Task 0 and implemented. The remaining release work is the recorded manual
browser/deployed-flow verification, not another product-choice round.
