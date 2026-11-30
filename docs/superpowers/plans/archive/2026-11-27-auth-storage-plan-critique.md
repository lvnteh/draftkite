# Plan critique — reviewer authentication, storage, Resend, and Google login

> **Status (2026-11-30): Archived — review record.**
> **Evidence:** Findings informed the revised storage, reviewer, email-provider, and Google plans.
> **Current scope:** Use the successor plans for implementation status. Google linking/ownership findings R9/R10 remain relevant; the earlier emailed-reviewer assumptions do not define the current release.
> [Plan index](../README.md). The dated status note takes precedence over the original task list.

**Date:** 2026-11-27
**Original planning status:** Review findings for the next planning round. No implementation is
authorized by this document. Recommendations below remain proposals for review.

> **Follow-up 2026-11-30:** The current initial-release design is
> [personal reviewer invitations shared manually](../implemented/2026-11-30-personal-reviewer-invitations.md).
> The user chose admin-distributed reusable links with an email-confirmation
> gate and expired-invitation cleanup. The emailed-delivery, single-use-token,
> and verified-inbox assumptions below are historical. Scope, authorship,
> session expiry, revocation, and storage findings remain relevant as detailed
> in the new plan.

## Purpose and reviewed plans

Revise the following plans to address the findings and acceptance criteria in
this critique, then return the revised plans for review before implementation.

1. [Reviewer magic links](2026-11-27-reviewer-magic-link.md) — current auth priority.
2. [Storage on the Railway volume](../partially-implemented/2026-11-27-storage-to-railway-volume.md).
3. [Resend setup](2026-11-27-setup-resend.md).
4. [Google OAuth setup](../planned/2026-11-27-setup-google-oauth.md) — later phase.

The review checked the current application code, Railway service configuration,
and official provider documentation. The new authentication and migration flows
have not been implemented or exercised. Source references describe the code at
the time of this review.

## Preserve the agreed direction

- Limit this work to DraftKite. The GitHub-based Docs application is excluded.
- Prioritize reviewer magic links. Keep Google login in a later phase.
- Retain the existing email-entry share flow for compatibility. This makes
  verification optional; describe the feature as optional verified reviewer
  identity. Do not claim that every prototype visitor has verified their email.
- Preserve effective access from explicit prototype reviewer entries and
  current admin/viewer membership in the prototype's owning organization.
  Membership in another organization grants no inherited access.
- Email verification authenticates a reviewer identity. It does not grant
  organization membership, an admin role, or access to unrelated prototypes.
- The single-replica volume choice is accepted. Existing application data is
  test data, so keep the storage transition proportionate to that situation.
- Keep password login plus org-user email verification as an explicit later
  phase. Reviewer verification does not complete that work.

The live Railway configuration confirmed during review was the DraftKite service
in production, with one replica in `sfo` and the 500 MB `protolab-volume` mounted
at `/data`. This is a configuration snapshot, not a claim that migration has
already happened or that volume-backed reads and writes have been tested.

## Findings and requested revisions

### R1 — Resend's shared sender cannot serve real reviewers

**Priority:** Blocker for sending to reviewers.
**Affected plan:** Resend setup, sending identity and deliverability sections.

The plan recommends `onboarding@resend.dev` for corporate beta recipients.
[Resend restricts this sender to the account owner's own email address](https://resend.com/docs/knowledge-base/403-error-resend-dev-domain).
Sending to other recipients requires a verified sending domain. This is a
provider restriction, not a spam-folder or branding concern.

**Revise the plan to:**

- Make a verified domain a prerequisite for real reviewer delivery. Keep the
  shared sender only for the provider's permitted account-owner tests.
- Keep the correct statement that the Railway-owned `*.up.railway.app` domain
  cannot be verified as the user's sending domain.
- Require explicit production email configuration when magic links are enabled.
  Missing credentials or an invalid sender must not produce a successful-send
  message or activate the development logging fallback.
- Specify provider-error handling and a delivery smoke test to an inbox other
  than the Resend account owner's address.

**Acceptance:** An allowed external reviewer receives a link through the verified
sender. Missing configuration, sender rejection, and quota errors produce clear
failure/retry behavior. Development remains testable without sending real email.

### R2 — Verification must belong to a particular reviewer grant

**Priority:** Security blocker.
**Affected plan:** Reviewer magic links, session establishment.

The proposed session-wide `reviewerVerified = true` can survive a later change
of reviewer identity. Current [email entry](../../../../src/routes/delivery.js#L74)
and [member opening](../../../../src/routes/admin.js#L923) replace the email and
prototype fields without clearing other reviewer state. Implementing the plan
literally could carry Alice's verification into an unverified entry as Bob.

**Revise the plan to:**

- Define a reviewer grant that binds the prototype ID, normalized email,
  authentication method, verification evidence/time, and absolute expiry.
- Centralize grant creation, replacement, and clearing across magic-link entry,
  legacy email entry, member opening, logout, and account switching.
- Ensure unverified entry cannot inherit verification from a previous identity
  or prototype. An email match alone cannot upgrade an account or reviewer.
- Define actor precedence when a signed-in account and reviewer grant coexist.
  Displayed identity, comment authorship, and permissions must use the same
  resolved actor.

**Acceptance:** Verify Alice for prototype A, then enter Bob's email or open
prototype B through another path. No unrelated verification survives. Include
mixed account/reviewer sessions and forged request-body verification fields.

### R3 — Verified authorship must affect authorization from the first release

**Priority:** Security blocker.
**Affected plan:** Reviewer magic links, attribution.

The plan makes recording verified authorship optional. Current
[comment ownership checks](../../../../src/routes/api.js#L132) identify a reviewer
by author kind plus email. If both entry methods remain the same reviewer kind,
an unverified visitor entering the verified author's email can edit or delete
that author's comments within the existing five-minute window.

**Revise the plan to:**

- Persist a server-derived distinction between account authors, verified
  reviewers, and unverified reviewers. Choose the exact schema in the revision.
- Update actor resolution, comment creation, and edit/delete checks together.
  A verification flag that affects only display is insufficient.
- Preserve authorship evidence as recorded when a comment was created. Do not
  relabel old comments as verified because the email is verified later.
- Keep account roles and existing moderation rules independent of reviewer
  verification. A visible verification badge may be deferred.

**Acceptance:** An unverified visitor using the same email cannot edit/delete
the verified reviewer's comment. The verified author retains permitted own-
comment actions. Account authorship and admin moderation remain consistent.

### R4 — A timestamp alone does not implement a 14-day reviewer session

**Priority:** Security and functional blocker.
**Affected plan:** Reviewer magic links, session lifetime.

The plan checks expiry in `customerAuth` or delivery's `resolveServed`, but the
feedback API uses its own [actor resolver](../../../../src/routes/api.js#L94).
Expiry enforced only in delivery leaves another protected access path open.

The [session cookie](../../../../src/server.js#L46) has no persistent expiry, and
the Postgres store is constructed without an explicit TTL. The installed
`connect-pg-simple` implementation defaults to one day when no cookie expiry
is available. A reviewer expiry stamp alone changes neither behavior.

**Revise the plan to:**

- Use a shared grant validator for delivery, feedback reads and writes, and
  other protected content endpoints. Check both expiry and current effective
  access on every applicable request.
- Specify browser-cookie persistence, session-store retention, and a fixed
  grant expiry measured from successful redemption. Routine activity must not
  silently renew the grant beyond that absolute expiry.
- Keep reviewer persistence distinct from administrator authentication lifetime.
  A longer shared cookie must not silently extend an existing admin login.
- Specify logout, expiry, renewal, and access-revocation behavior in the UI.

**Acceptance:** Exercise browser reopen, more than one day of inactivity, a
server redeploy, and direct API calls after expiry. A revoked reviewer loses
access immediately on the next protected request, regardless of remaining TTL.
Test the production session-store configuration as well as route-level mocks.

### R5 — Token redemption needs a safe, atomic transition

**Priority:** Security and usability blocker.
**Affected plan:** Reviewer magic links, click route and token storage.

The proposed GET consumes the token and establishes authentication. Email
scanners can consume it before the person opens it. Separately reading an unused
token and then marking it used also permits concurrent redemption unless the
database transition is conditional or serialized.

**Revise the plan to:**

- Make GET/HEAD render a confirmation page without consuming a token or
  establishing a verified grant. Use an explicit CSRF-protected POST to redeem.
- Bind the token to the stored prototype and normalized email, recheck current
  effective access, and atomically consume only an unused, unrevoked, unexpired
  token. Concurrent redemptions must have one successful consumer.
- Store a cryptographic token hash; send the raw random secret only in the link.
  Keep consumed and revoked states distinguishable. Define expiry consistently.
- Specify session rotation and save/redirect ordering. Define recovery if token
  consumption succeeds but session persistence fails, without making the token
  globally reusable.
- Avoid leaking tokens through application logs or third-party resources on the
  token landing page. Use appropriate cache and referrer policies.

**Acceptance:** Scanner GET/HEAD requests leave the link redeemable. Test
concurrent POSTs, wrong-prototype tokens, expiry, revocation, duplicate clicks,
CSRF rejection, and session persistence failure.

### R6 — Renewal, delivery failure, and authorization need separate workflows

**Priority:** Required for a complete reviewer journey.
**Affected plans:** Reviewer magic links and Resend setup.

The plan promises a request-new-link action without specifying an endpoint or
its behavior. It also creates access and a token before sending email, without
defining failure/retry behavior. A short-lived link is difficult to use when an
admin sends it well before the recipient reads the message unless renewal works.

**Revise the plan to:**

- Specify the public request/renew endpoint and UI. Recheck effective access
  before sending, use generic public responses, and define cooldowns and rate
  limits for IPs, recipients, and the relevant org/admin sending actions.
- Separate adding an explicit reviewer from sending an authentication link to
  someone who already has access. A public request must never grant access.
- Sending to a same-org member must not silently create an independent
  `allowlist` row. That extra row would preserve access after membership removal.
- Define delivery states, provider errors/timeouts, idempotent retries, and what
  the admin sees. A failed send must not be reported as successful.
- Define how resending interacts with old unused links, delivery failure, and
  concurrent requests. Keep established reviewer sessions separate from unused
  token invalidation. Avoid holding a database transaction open for email I/O.

**Acceptance:** Cover expired-link recovery without admin intervention, unknown
or removed recipients, provider failures, repeated clicks, concurrent resends,
rate limits, and both explicit-reviewer and inherited-member access. Sending a
member a link must not change the result of later membership removal.

### R7 — The storage migration must run where the volume is mounted

**Priority:** Operational blocker.
**Affected plan:** Storage migration, execution and cutover steps.

The proposed execution methods cannot populate the production volume:
[`railway run` executes locally](https://docs.railway.com/cli/run), while
[volumes are unavailable during pre-deploy](https://docs.railway.com/volumes#volume-availability).
Setting the live backend to volume before copying also exposes missing files.

**Revise the plan to:**

- Choose execution in the running service through SSH, or a startup migration
  that finishes before accepting application requests. Identify the service,
  environment, and mounted target path explicitly.
- Ensure the migration script is available in that execution environment.
- Copy and validate before serving from the destination. Use a short write
  freeze/maintenance period where needed to prevent writes escaping the copy.
- Keep backend selection explicit and fail clearly if the expected production
  mount is unavailable or unwritable. Merely naming a directory `/data` does
  not establish that it is persistent.

**Acceptance:** Files are written to the actual attached volume, remain readable
after redeploy, and are validated before user traffic uses the new backend.

### R8 — Storage inventory, retries, and rollback need correction

**Priority:** Data-integrity and recovery requirement; keep execution lightweight.
**Affected plan:** Storage migration, verification and rollback.

The plan inventories HTML and PNG files and verifies current prototype filenames.
The application also stores Markdown and separate files for prototype versions.
Skipping any existing destination file can retain a truncated previous copy.
Finally, switching one flag back to Supabase cannot restore files written only
to the volume after cutover.

**Revise the plan to:**

- Include `prototypes.filename`, every `prototype_versions.filename`, and
  comment screenshot keys. Cover HTML, Markdown, published history, and drafts.
  Paginate bucket listings if enumerating the bucket.
- Preserve the storage adapter's exact mapping, including flattened screenshot
  names. Validate keys and contents, not just counts or destination existence.
  Use verified copies and atomic completion so interrupted writes are retryable.
- Check total required space against the 500 MB volume and handle copy failures
  clearly. Exercise missing-mount, unwritable-path, and out-of-space failures.
- State the rollback boundary: a flag-only rollback is valid only while the
  original backend has all required data. After volume-only writes, synchronize
  required files back before switching, or explicitly end the rollback window.
- Keep the Supabase implementation and credentials until that window closes.
  Do not promise a Supabase flag rollback after removing its dependency/code.

**Acceptance:** Validate an HTML prototype, a Markdown prototype, older published
versions, a draft, and screenshot bytes across redeploy. Resume an interrupted
copy. Exercise rollback with a file created after cutover. A brief maintenance
window and documented recovery sequence are sufficient for this test-data app;
this critique does not require a large dual-write migration system.

### R9 — Google account linking must not trust an unverified local email match

**Priority:** Security blocker for the later Google phase.
**Affected plan:** Google OAuth, find-or-create and account linking.

Password signup currently accepts unverified addresses. Someone can register
another person's email with a password they control. Automatically linking the
real person's Google identity to that row while retaining the old password
would leave the first person with access. Lowercasing the email does not solve
that ownership problem.

**Revise the plan to:**

- Identify a Google credential by provider/issuer plus stable `sub`. Use email
  as account data and a linking candidate, not the provider identity key.
- Specify deliberate linking with appropriate reauthentication and a recovery
  path for pre-existing unverified accounts. Recovery must address retained
  untrusted passwords, sessions, and machine credentials.
- Support multiple credentials for one user. A single `auth_provider` flag
  cannot fully represent an account with both password and Google login.
- Specify the password schema/login changes. Currently
  [`password_hash` is non-null](../../../../src/db.js#L163), and password login
  passes it directly to bcrypt. A nullable hash needs a migration and a safe
  login branch; preserve existing valid password credentials appropriately.
- Include OAuth state validation, session regeneration, trusted continuation
  handling, and exact callback configuration. Return invitations to their
  confirmation page; joining still requires the existing protected POST.
- Make safe handling of unverified local accounts an explicit dependency of
  Google linking. Retain the later password-email-verification planning task.

**Acceptance:** Test a pre-registered unverified email, both linking directions,
Google-only password attempts, duplicate/concurrent identity creation, and a
stable Google subject whose email changes. Reject invalid OAuth state and retain
correct zero-org and invitation-confirmation behavior.

### R10 — Google does not prove current ownership of every third-party email

**Priority:** Security requirement for the later Google phase.
**Affected plan:** Google OAuth, email verification and domain gating.

The plan assumes that every Google email can skip application verification.
[Google's guidance](https://developers.google.com/identity/gsi/web/guides/verify-google-id-token)
distinguishes Gmail and verified Workspace identities from third-party emails
without a hosted-domain (`hd`) claim. For the latter, `email_verified` may reflect
verification when the Google account was created, rather than current ownership.
This distinction matters for the allowed corporate email domains.

**Revise the plan to:**

- Define which provider evidence establishes email ownership and which cases
  require an application email challenge or another suitable challenge.
- Validate the provider response through the chosen OAuth/OIDC integration.
  If consuming ID tokens, specify signature, issuer, audience, expiry, and
  applicable nonce checks. Never infer verification from the email string alone.
- Preserve DraftKite's domain policy. If requiring a managed Workspace identity,
  validate the relevant `hd` claim rather than only the email suffix.
- Keep ownership verification separate from authorization and account linking.
  Even an authoritative Google email does not make unsafe local linking safe.

**Acceptance:** Cover unverified email, allowed corporate email without `hd`,
managed Workspace identity, and a verified but disallowed domain. Each case
must have an explicit accept, reject, or additional-challenge outcome.

## Recommendations for the four open decisions

These are review recommendations, not newly confirmed product decisions.

| Decision | Recommended revision |
|----------|----------------------|
| Scanner protection | Read-only GET landing page and explicit CSRF-protected POST confirmation. |
| Re-send | Invalidate older unused links for the same prototype/email when replacing them. Preserve established sessions and specify delivery-failure handling. |
| Attribution | Record and enforce verified/unverified authorship immediately. The visual badge may follow later. |
| Lifetimes | Start with a 30-minute link and fixed 14-day reviewer grant, subject to product confirmation. Implement renewal and align cookie/store behavior. |

The retained legacy email-entry flow means verification remains optional.
Neither existing unverified reviewers nor users authenticated only through the
current password flow should be relabeled as having verified email ownership.

## Expected output from the next planning round

- Revise the four source plans and map each finding R1–R10 to a concrete change
  or an explicit alternative with its rationale.
- Include the reviewer grant/actor model, token state transitions, route methods,
  session persistence, and the new acceptance cases.
- Specify the resend/renew journey and provider-failure semantics together.
- Correct the Resend prerequisite and storage execution/cutover/rollback steps.
- Keep Google later, while making its ownership and safe-linking requirements
  explicit. Record org-user password email verification as a named follow-up.
- Distinguish confirmed direction, proposed implementation choices, and remaining
  product decisions. Make document status accurately reflect that distinction.
- Return the revised documents for review. This round is planning work.
