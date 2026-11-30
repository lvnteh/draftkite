# Draftkite plan index

**Status audited: 2026-11-30, against commit `f899487` and the current working tree.**

This is the entry point for Draftkite planning. It consolidates the former
top-level `plans/` documents with these implementation plans. All 30 original
documents are retained. Three new feature plans were added on 2026-11-30, bringing the
total to 33: 30 for Draftkite and three for the separate
[GitHub-backed Docs application](../../docs-app/plans/README.md). Docs features
are excluded from the Draftkite roadmap.

The thread-link and API/MCP plans originated from a source audit against `a62b99b`.
The user confirmed thread links are implemented on 2026-11-30; that plan is now
in `implemented/`. The API/MCP plan remains planned. This status update does not
replace the earlier audit with a new application or production verification.
The welcome/review-brief specification was added later on 2026-11-30 and remains
planned, including its API/MCP integration.

| Folder | Documents | Meaning |
| --- | ---: | --- |
| [implemented/](implemented/) | 15 | Feature code exists. Later design changes and unrecorded manual checks are called out below. |
| [partially-implemented/](partially-implemented/) | 2 | Core code exists, but specified safeguards or operational closeout remain. |
| [planned/](planned/) | 6 | API/MCP and review-brief specifications, deferred plans and product research. |
| [archive/](archive/) | 7 | Superseded designs, a retired feature, and review history. These are not an active backlog. |

The dated status note at the top of each document takes precedence over its
original planning text. Historical unchecked task boxes do not mean a feature
is missing; checked boxes do not prove a production or browser verification
occurred. Implementation status records source/commit evidence or explicit user
completion confirmation, not filenames or those boxes alone.

## Partially implemented / still to close

| Plan | Delivered | Still open |
| --- | --- | --- |
| [Storage on the Railway volume](partially-implemented/2026-11-27-storage-to-railway-volume.md) | Explicit backends, safe volume writes, limits/readiness, maintenance, cleanup, migration/recovery utility (`d87726f`). The deployment guide reports volume storage in production. | Record or locate the migration manifest, verification across redeploy, backup coverage, and recovery-retention closeout. Production code deployment is verified; full migration acceptance is not. Do not repeat the cutover merely because the old plan lacked a status update. |
| [Account, password, and login security](partially-implemented/2026-11-30-account-password-login-security.md) | Password hashing/policy, 24-hour idle / 14-day maximum account sessions, security settings, revocation, suspension tooling, and initial throttles (`dabd7df`). | Account-wide throttling across IPs; fresh authentication for token creation, admin grants, and org deletion; auth-page CSP/no-store coverage; failure-counter reset semantics; recorded deployed acceptance checks. Recovery was deliberately omitted, not accidentally left unfinished. |

## Planned and deferred

| Plan | Status / next planning step |
| --- | --- |
| [Dependable API and MCP workflows](planned/2026-11-30-api-mcp-workflow-parity.md) | New specification for review. Current-feature coverage matrix, structured v2 contract, org/scoped-token authority, real source-basis tracking, draft preview and publication, feedback associations, explicit reviewer tools, compatibility and end-to-end acceptance. Includes the planned brief feature's machine contract; advertise it when that feature ships. Proposed defaults are labelled in the file. |
| [Prototype welcome panel and review brief](planned/2026-11-30-prototype-review-brief.md) | New specification for review. Admin draft/publish workflow, version-specific instructions, first-visit welcome and sidebar reopening. Confirmed: show again after published updates and retain older versions' instructions. Includes safe Markdown rendering, actor-specific dismissals, thread-link priority and API/MCP parity. |
| [Product workflow research](planned/2026-11-24-product-workflow-research.md) | Research backlog. Thread links are implemented; the API/MCP and review-brief specifications above now scope those topics. Revalidate remaining UX topics such as draft preservation, narrow-screen review and broader triage/verification. Org/member access, multiple reviewer grants, and the sandbox/screenshot shell have since changed. Docs parity proposals are excluded. |
| [Owner / Admin / Member / Viewer roles](planned/2026-07-29-future-owner-member-roles.md) | Deferred by product decision. The current admin/viewer model remains intentional. |
| [Transactional email provider](planned/2026-11-27-setup-email-provider.md) | Deferred research. Recheck current provider/sender requirements when automated email or account verification is chosen. Manual reviewer invitations do not depend on this. |
| [Google account login](planned/2026-11-27-setup-google-oauth.md) | Deferred. Resolve the account-email ownership and safe-linking prerequisite first; password hardening does not verify an inbox. |

### Topics retained without a current implementation specification

These remain visible so that archiving an older design does not erase its
unresolved product questions. None is silently added to the current release.

- **Org-user email ownership and verification:** a separate detailed plan is
  still needed before the later Google/email work. Current account signup and
  reviewer email confirmation do not establish inbox ownership.
- **Forgotten-password recovery:** explicitly omitted from this account phase;
  a locked-out sole admin has no self-service recovery. A later phase must choose
  identity checks and delivery. See the [account plan](partially-implemented/2026-11-30-account-password-login-security.md#7-forgotten-passwords--deferred-from-this-phase).
- **MFA/passkeys, email changes, and account deletion:** deferred account work
  with enrollment/recovery and multi-org consequences still to design.
- **Member-initiated org departure:** needs a product flow and the same last-admin
  safeguards as the existing membership operations.
- **Optional saved prototype state / “How to reach it” context:** retained from
  the [older HTML context design](archive/html-prototype-comment-context.md).
  HTML now uses screenshot comments; restoring live DOM pins is not planned.
- **External branding and compatibility cleanup:** a custom domain, external
  repository/project names, and retirement of legacy MCP aliases are optional
  follow-ups to the implemented rename.

## Implemented in code

| Plan | Evidence and current behavior |
| --- | --- |
| [Persistent feedback pins](implemented/2026-06-09-persistent-feedback-pins.md) | `ca2cef9`, `0b00c3a`, `7e53461`. Persistent feedback and previews shipped; HTML later moved to screenshot comments, while Markdown retains range markers. |
| [Funnels analytics](implemented/2026-06-10-funnels-analytics.md) | `nav_events`, `/api/nav`, admin funnels routes, and the Funnels tab exist. |
| [Initial Railway deployment](implemented/2026-06-10-railway-deploy.md) | `57b5ea6`, `c608a51`, `2d1c116`. PostgreSQL/container deployment is delivered; this is historical infrastructure planning, not the current storage runbook. |
| [Threaded replies](implemented/2026-06-17-threaded-replies.md) | `bce2493`, `89defe1`, `3404f51`, `518964d`, `faf30c4`. Reply schema/API and viewer/admin threads exist. |
| [Comments sidebar](implemented/2026-06-19-comments-sidebar.md) | `e2a2d12`, `11f96f2`; `renderSidebar()` remains. HTML and Markdown now have different comment presentation. |
| [Local AI integration: REST/versioning](implemented/2026-07-29-local-ai-integration-phase1.md) | `997115a`, `b9e6334`, `d0d3b6d`, `8bdd908`. REST, tokens, drafts, and publishing exist; authorization is now org-scoped. |
| [Local AI integration: MCP/manifest](implemented/2026-07-29-local-ai-integration-phase2.md) | `35c5707`, `17ac522`, `9d715b6`. MCP client/server and manifests exist; Draftkite naming has legacy compatibility aliases. |
| [Local AI integration: resolution/token UI](implemented/2026-07-29-local-ai-integration-phase3.md) | `c1599fb`, `544861c`, `3304c6e`. Resolution and version history exist; token management subsequently moved into org Settings (`54da341`). |
| [Markdown sharing and selection comments](implemented/2026-08-08-markdown-sharing-selection-comments.md) | `31a6e2d`, `2f68323`, `f374ee3`. Markdown rendering and range annotations exist; HTML range comments were intentionally removed (`fb1a95b`). |
| [Versioned annotations and publishing](implemented/2026-10-03-versioned-annotations.md) | `f85d9ff`. Shared version resolution, admin upload/publish, and reviewer version selection exist. |
| [Screenshot comment context](implemented/comment-screenshot-context.md) | `372ae62`, `aedb0db`, `19a4640`, `691218f`. Consented capture, persistence, and cleanup exist. Remediation of the follow-up org-viewer image-access gap is recorded in the implemented thread-link plan. |
| [Multi-org accounts, invitations, and HTML isolation](implemented/2026-11-27-org-accounts-invites-self-serve.md) | Org services/routes, EMS consolidation, same-org access, capability guards, and opaque-origin sandboxing are implemented. Later personal invitations supersede logged-out email-only entry. |
| [Personal reviewer invitations](implemented/2026-11-30-personal-reviewer-invitations.md) | `26008b3`. Manually shared links, matching-email gate, independent per-prototype sessions, lifecycle controls, expired indicators, and cleanup UI exist. Manual browser/release checks still need recorded results. |
| [Rename to Draftkite](implemented/2026-11-30-rename-to-draftkite.md) | `567d816`. Brand/machine names changed with compatibility shims; external identifiers are separate follow-ups. |
| [Reliable thread links](implemented/2026-11-30-reliable-thread-links.md) | User-confirmed implementation on 2026-11-30; thread routes, shared access/context services, SDK changes and regression tests are present in the working tree. Shares its foundation with the planned API/MCP work. Tests and deployment were not reverified for this status update. |

## Archived history

| Document | Why it is archived / replacement |
| --- | --- |
| [Explain mode](archive/2026-06-10-explain-mode.md) | Implemented, then standalone mode retired in `bd6e731` in favor of the Explanation comment tag. |
| [Automatic personal org on signup](archive/2026-07-29-future-self-serve-org-signup.md) | Superseded by explicit org creation and zero-org accounts in the implemented multi-org plan. |
| [Older secure-auth roadmap](archive/2026-08-02-future-secure-auth.md) | Superseded immediate sequence. Use the current account-security/reviewer plans; deferred email/MFA/recovery topics remain listed above. |
| [Emailed reviewer magic links](archive/2026-11-27-reviewer-magic-link.md) | Superseded by manually shared personal invitations; no current inbox-verification claim. |
| [Resend-only setup](archive/2026-11-27-setup-resend.md) | Superseded by deferred provider-neutral research. |
| [Auth/storage plan critique](archive/2026-11-27-auth-storage-plan-critique.md) | Review evidence, not an executable plan. R9/R10 remain incorporated in the deferred Google plan. |
| [Interactive HTML comment context](archive/html-prototype-comment-context.md) | Screenshot context shipped; the original live-pin approach was superseded. Optional state hooks need a new scoped design. |

## Verification record and maintenance

The source audit used current implementation files, existing tests, and commit
history. No application tests or manual browser journeys were rerun for this
documentation cleanup. The three original documents under `plans/` were moved
here; their [research evidence](../../../plans/research-assets/2026-11-23/) remains
in place.

A read-only Railway check on 2026-11-30 confirmed the DraftKite production
deployment `18e5e150-55f0-463b-a38a-6d1e36a00d47` is `SUCCESS`, running `f899487`.
The connector exposes variable names but redacts values. The
[deployment guide](../../DEPLOYMENT.md) reports `volume` as the current backend;
this audit did not inspect stored bytes or migration/backup manifests. Deployment
success alone does not close those acceptance items. Reviewer and account
browser checks likewise remain separate from that release status.

When work advances, update its dated status note and this index, record the
implementation/release evidence, and move the file only when its remaining
scope warrants it. Update incoming links when moving a document. Keep historical
decisions intact and point superseded documents at the current plan.
