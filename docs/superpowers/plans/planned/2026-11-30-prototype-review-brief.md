# Draftkite — prototype welcome panel and review brief

> **Status (2026-11-30): Planned — implementation specification for review.**
> **Source baseline:** Commit `a62b99b` plus the current working tree, including the user-confirmed thread-link implementation and API v2 work in progress. No runtime or browser verification was performed for this plan.
> **Outcome:** Admins can explain a prototype and direct the review through a welcome panel. Reviewers see the published instructions on their first visit, can reopen them from the sidebar, and see a fresh welcome after an update.
> [Plan index](../README.md) · [Thread links](../implemented/2026-11-30-reliable-thread-links.md) · [API/MCP workflow](2026-11-30-api-mcp-workflow-parity.md)

## 1. Confirmed direction and proposed refinements

The user requested an admin-authored description/welcome panel covering what the prototype is about, the review's goal and scope, and guidance for reviewers. It appears on the first view and remains accessible from the side panel.

**Confirmed in the planning discussion:**

- Returning reviewers should see the welcome panel again once after a published brief update.
- Older prototype versions retain their own review instructions.

Use **Review brief** as the permanent feature label. Welcome to the prototype and Review brief updated are presentation headings for the first and subsequent automatic openings. One content component serves the welcome, manual reopening, and admin preview so those views cannot disagree.

Proposed refinements:

- Editing and publishing are separate. Saved draft wording remains private until an admin deliberately publishes it for the selected prototype version.
- Show each published brief revision once per reviewer identity. An unchanged brief inherited by another source version does not produce a redundant welcome.
- A direct thread/reply link opens its requested discussion immediately. Offer the brief beside it, with a New/Updated indicator, instead of covering the destination with an automatic modal.
- A published update does not interrupt someone who is already typing or interacting with the prototype. They can open it immediately from an Updated indicator; automatic presentation happens on their next normal review entry.
- Closing the panel is a presentation preference. It is not review completion, formal approval, proof of reading, or permission to capture the screen.

These refinements are concrete defaults for review. They do not introduce a new access gate or an email service.

## 2. Content and reviewer experience

### A small, flexible editor

Offer an optional heading and a Markdown body. Support paragraphs, headings, emphasis, bullet/numbered lists, block quotes, inline/code blocks, and safe links. Plain text works without Markdown knowledge. Proposed limits: heading 120 characters and body 20 KiB of UTF-8, enforced server-side and indicated in the editor.

Provide an optional Insert starter outline action, not pre-published filler:

~~~markdown
## About this prototype
We are exploring a simpler way to configure a campaign.

## Goal of this review
Can you complete setup without needing an explanation from the team?

## Please focus on
- Try creating a campaign and enabling advanced delivery.
- Tell us which labels or steps are unclear.
- Leave feedback where you get stuck.

## Out of scope / known limitations
Visual polish and live data are not part of this review. Some buttons are placeholders.
~~~

Do not force every section or add structured due dates, questionnaires, checklists, reviewer groups, attachments, or completion tracking in this phase. Authors can include useful context in the text. Empty sections are not rendered by the product as permanent scaffolding.

### Initial welcome and reopening

Use a readable modal panel above the trusted review shell. On desktop, target roughly 640–720 px maximum width, a bounded viewport height, and a scrolling body. On narrow screens, use the available viewport width with reachable header/close and footer controls.

The panel contains:

1. Prototype name and the actual viewed version.
2. Welcome or Updated heading, optional author heading, and the published body.
3. A visible Close control and a primary Start reviewing / Continue reviewing action.

The first automatic opening occurs after account/invitation authorization and before competing review prompts. Closing, Escape, or the primary action dismisses it and records that exact revision. The action is immediately available; there is no forced scrolling or claim that dismissal means the reviewer understood the text. Clicking the backdrop does not silently mark the brief dismissed.

Keep a labelled Review brief action in the sidebar header, outside the Pins/General content tabs that are hidden or changed between HTML and Markdown. A labelled/accessible icon remains available in the collapsed sidebar. Reopening uses the same panel and restores the reviewer's focus and prior place when it closes.

Opening or closing the panel must preserve the iframe instance, prototype interaction state, page/scroll position, comment mode, open thread and unsent comment/reply text. Do not call the existing mode switch merely to open it: that path can close a draft. Suspend underlying click interception while the modal is active and restore it afterward. Do not resize or reload the prototype to make room for this modal.

No published brief means no automatic welcome and no empty reviewer button. Admins instead see an Add review brief action in prototype management. A title without meaningful body content is insufficient to publish.

## 3. When the panel appears

| Situation | Behavior |
| --- | --- |
| First authorized normal view of a version with a published brief | Automatically open the brief if this identity has not dismissed that revision. |
| Reload/return after dismissal | Open the prototype normally; Review brief remains available. |
| Admin publishes changed instructions | Create a new brief revision; returning reviewers see it once on their next normal review entry. |
| Review is already open when instructions change | Refresh the brief indicator on a guarded focus check; show Updated without interrupting the current task. Opening is explicit until the next normal entry. |
| New source version inherits exactly the same published brief revision | Reuse the existing dismissal; no redundant welcome just because the source version changed. |
| Older version has different instructions | Resolve that version's brief. If never dismissed and this is a normal review entry, show it once with the older version clearly identified. |
| Canonical thread/reply link, including after login/invitation entry | Open/focus the discussion first. Make the matching version's brief available with an unseen indicator; do not record dismissal just because the thread opened. |
| Admin preview or Preview welcome | Render the selected draft/published content explicitly; never write a reviewer's dismissal preference. |
| Admin saves a draft or publishes identical content | No new reviewer-facing revision and no new welcome. |
| Admin removes the brief from the selected version | Hide its welcome and sidebar action; other versions' briefs are unaffected. |
| Invitation is replaced/reissued with the same stable invitation ID | Prior dismissal records remain; access still requires the new valid credential/grant. |
| Two tabs open the same unseen brief concurrently | Both may initially show it. Dismissal is idempotent; subsequent entries do not repeat it. Do not add a first-view reservation that could suppress an unseen welcome after a crash. |

An updated brief must not appear as a surprise popup after a slow background request while the reviewer is already working. Include its initial snapshot/presentation state in the authorized shell bootstrap where practical. If loading finishes after interaction starts, offer the unseen indicator and defer automatic opening to a future normal entry.

Coordinate modal priority with the existing screenshot-consent prompt. The welcome comes first; Start reviewing does not request capture permission or immediately stack another modal. Screenshot prompting retains its current deliberate comment-mode trigger.

## 4. Version ownership and publication

The editor lives on the prototype detail page in a Review brief tab with an explicit version selector and clear Published/Draft source-version labels. Its target never follows a mutable live pointer while an admin is editing.

Maintain an immutable published brief revision and a per-source-version binding to that revision. The source file version and brief revision are separate concepts: an admin can correct instructions for v3 without uploading the same HTML again, and that correction does not change v2's instructions.

Rules:

- Existing prototypes/versions start with no brief. Do not synthesize a welcome from a filename, source HTML, version note, or plan document.
- A new source draft inherits the published brief associated with its declared source base. The browser upload flow uses the base captured for that operation. If there is no brief, it inherits none. Never copy another version's unpublished wording automatically.
- Copy the binding at draft creation. Subsequent edits to the parent version's brief cannot silently change an already-created version's brief.
- Copy brief from another version fills the selected editor's draft only. Publishing an edited/copied draft creates a revision for this target version and affects no others.
- Saving a brief draft never changes reviewer-visible content. Publishing a brief for an already-published source version makes that brief update visible immediately for that version.
- For an unpublished source version, the equivalent action is labelled Prepare brief for vN. It binds the ready brief, but reviewer access remains unavailable until the source version is published.
- Publishing/rolling back the source version uses its bound ready brief. It does not implicitly publish a saved brief draft. The version-publish UI and API result must say if a saved brief draft is excluded; the admin can prepare it first.
- Publishing identical normalized heading/body leaves the binding and published brief revision unchanged, so it produces no new welcome. A deliberate reversion to older wording after different wording was published creates a new revision and therefore a new welcome. Inheritance alone can reuse a revision ID.
- A successful publish/prepare consumes the selected saved draft in the same transaction: clear that draft and advance its draft revision counter. This also applies when its content equals the current binding. Advance the binding counter only when the binding changes. A failed or conflicting publication keeps the draft intact. Brief publication never advances the prototype's source-publication counter.
- Removing a published brief affects the selected version only. Retain its immutable revision as history; do not erase comments or other bindings. Keep a saved draft visible to the admin with a clear unpublished status.

Normalize line endings and trim outer whitespace consistently before change comparison. Preserve meaningful internal Markdown formatting. Do not let time stamps alone turn a no-op save into a new welcome.

A thread resolves the brief through its original source version, never the current live prototype version. If that original version is unknown/missing, show no substituted current brief. Within a source version, explicit later brief corrections are allowed: label the panel Review brief for vN with its update date, rather than claiming it reproduces the exact instructions at the time every old comment was written. Capturing the precise brief seen with each individual comment is a later enhancement, not part of this plan.

## 5. Admin workflow

1. Select a prototype and version, then open Review brief.
2. Start from inherited/published wording, a blank body, or the optional outline.
3. Edit heading/body; switch to a preview rendered with the same sanitization and layout as the reviewer panel.
4. Save draft. The UI distinguishes saved draft, published/ready brief, and unsaved local edits.
5. Publish brief or Prepare brief for vN. Show the target version and the effect on returning reviewers beside the action.
6. Optionally discard a draft or remove the brief from this version through separate explicit actions.

Use optimistic revision checks for both the draft and published binding. Two admins must not silently overwrite each other. On conflict, retain the user's editor text and offer reload/comparison with current server content. Reauthentication, network failure and validation errors likewise preserve the editor draft; they do not report success or close the editor.

Only same-org admins can author, prepare, publish, discard or remove. Org viewers can read the published brief in review, and do not see editable controls or draft wording. A disabled or removed admin cannot continue editing through a stale page.

Admin welcome preview is independent of reviewer history, so repeated previewing cannot suppress another person's first welcome. A normal account-based review visit can still record that account's own dismissal.

## 6. Persistence and first-view identity

Proposed shared service: `src/services/reviewBriefs.js`. Keep rendering, effective-version selection, authorization and preference handling in shared functions used by all delivery/API paths.

| Storage | Purpose and constraints |
| --- | --- |
| `review_brief_revisions` | Immutable published/ready heading, Markdown, content hash, prototype ID, author and publish time. Its content remains in Postgres; it needs no volume files or bucket objects. |
| `prototype_version_briefs` | At most one row per exact version ID, its prototype ID, bound published revision (nullable), private draft heading/body (nullable), independent draft/binding revision counters and editor metadata. Bindings must reference the same prototype. |
| `review_brief_dismissals` | Idempotent preference keyed by prototype, brief revision and server-derived account user ID or stable personal invitation ID. Record first/last dismissal time only as needed; uniqueness/check constraints prevent ambiguous actor identities. |

Use immutable version record IDs for bindings, not version numbers alone. A version without a row has no brief and initial draft/binding counters of zero; create its row transactionally on first edit or inheritance. Enforce same-prototype version/revision ownership through database constraints as well as service validation. Removing an author account must not delete published instructions: retain attribution as an unavailable former author with a nullable account reference.

Use the existing role/access resolver before reading either content or preference. Account actor IDs come from the validated account; invited-reviewer identity is the stable invitation ID, never a posted email, cookie value supplied in JSON, IP address or a raw link secret. An invitation represents the existing bearer/email-confirmation identity; a dismissal is not independent proof of the person reading it.

Account and invitation identities remain distinct even when their display email matches. Changing identity can produce a fresh welcome. Do not merge preferences by email. Account and invitation re-entry on a different device can reuse their server-side dismissal; a credential rotation does not needlessly reset it.

For the retained legacy reviewer path, use an isolated session-scoped preference with expiry, not a global email key. It may show again after that legacy session is lost. Do not expand or revive legacy access for this feature.

A dismissal POST names the exact displayed brief revision. Reauthorize the actor and validate that revision belongs to the same prototype and is a published/ready revision, then upsert only that actor's preference. If a newer revision was published while the panel was open, dismissing the old one does not mark the newer one dismissed. No API read, iframe load, GET/HEAD, scanner visit or admin preview writes this record.

This data controls presentation, not access. Removing membership or revoking/expiring an invitation still ends access on the next request even if a dismissal remains. Prototype deletion cascades its brief data; user/invitation deletion cleans up corresponding preferences. Version deletion removes its binding; prune unreferenced revision history only through an explicit later retention policy.

Use in-memory suppression for the current page if saving a dismissal fails, so closing the modal still works. Keep the server update retryable; do not put private brief text, tokens or invitation credentials in localStorage. A later entry may show it again if the preference could not be persisted. Never block prototype review on preference-save success.

## 7. Rendering and access boundaries

The HTML prototype remains untrusted and sandboxed. Mount the brief in the trusted parent shell, outside the iframe. Do not inject it into uploaded HTML, mutate the downloadable source, or send brief content/credentials through the frame bridge. Uploaded Markdown uses the same brief component outside the annotated content root.

Reuse the installed Markdown tooling through a separate brief-rendering policy: no raw HTML, scripts, event handlers, custom CSS, iframes, remote images, embedded media, forms or active widgets. Keep safe text formatting and http/https/mailto links; external links open with noreferrer/noopener. This narrower policy must not silently remove supported image/table behavior from uploaded Markdown prototypes or the separate Docs app.

Treat heading/body and serialized bootstrap content as untrusted input even when an admin wrote it. Escape plain headings, safely encode JSON/data attributes and sanitize rendered Markdown on the server. The editor preview and actual panel use the same renderer. Add no remote assets or tracking requests for this feature.

The panel belongs to the SDK UI namespace and must be excluded from comment selection, text anchoring, pin placement and prototype navigation telemetry. Scope Markdown anchoring to the artifact root; the welcome's text must not change existing text offsets or become an annotation target. Parent clicks/keystrokes must not reach the iframe while the modal is active.

Use labelled dialog semantics, controlled focus, inert underlying review controls, a visible close button, Escape, keyboard-operable links/actions, and focus return. Respect reduced motion and support narrow viewports/high zoom. Manual reopening must not erase an underlying selection or unsent comment. Put the primary action and close control within reach while long text scrolls.

All content, preview and preference endpoints remain behind exact-prototype/version authorization. Only admins read editor drafts; reviewers read the brief bound to a published version they can access. Anonymous login/invitation-required pages disclose no brief title/body. Use no-store responses and existing cookie CSRF/same-origin protections for writes. Maintenance mode covers brief edits/publication and preference writes, while permitted reads continue.

If a brief read fails, let the prototype remain usable with a non-blocking Review brief unavailable / Retry state. Do not create a dismissal or substitute another version's brief. A denied/revoked identity must not receive a cached brief under the guise of error recovery.

## 8. Integration points verified in the current source

| File/surface | Planned integration |
| --- | --- |
| [Prototype detail](../../../../src/views/admin-prototype-detail.html) and [admin routes](../../../../src/routes/admin.js) | Version-selected editor, preview, explicit draft/publication actions and role-appropriate controls. Current settings have no review-brief fields. |
| [Member delivery](../../../../src/routes/delivery.js), [personal delivery](../../../../src/routes/review.js), [thread routes](../../../../src/routes/threads.js) | Resolve the exact served/original version, attach its brief bootstrap, and identify normal review versus thread entry. Never use a fresh live-pointer lookup for the brief. |
| [Injection](../../../../src/services/inject.js), [HTML shell](../../../../src/views/proto-shell.html), [Markdown shell](../../../../src/views/markdown-shell.html) | Safely convey authorized context into trusted UI, preserving current CSP and opaque-origin isolation. |
| [Feedback SDK](../../../../public/sdk/feedback.js) and [anchors](../../../../public/sdk/anchor.js) | Persistent sidebar entry, one modal component, priority relative to capture prompts, draft preservation and exclusion from annotated text. HTML currently hides the Pins/General tab strip, so the brief action cannot live solely inside that strip. |
| [Markdown renderer](../../../../src/services/markdown.js) | Add a separate restricted brief profile; existing prototype rendering currently allows more elements such as images. |
| [Version service](../../../../src/services/versions.js) | Transactional inheritance/prepared-brief binding and publication summaries. Do not overwrite other versions or implicitly publish brief drafts. |
| [Access service](../../../../src/services/reviewAccess.js) and [reviewer sessions](../../../../src/services/reviewerSessions.js) | Current actor identity, membership/grant checks and stable invitation identity for preferences. |
| [API v2](../../../../src/routes/apiV2.js), [token authority](../../../../src/middleware/apiV2Auth.js), [MCP handlers](../../../../mcp/lib/handlers.cjs) | Version-aware read/write contracts and tools described below. API v2 work is present but ongoing; verify current interfaces before implementation. |

This plan changes Draftkite only. No GitHub Docs feature, routing, repository metadata or identity flow is included.

## 9. REST and MCP coverage

Keep the UI and machine contract aligned from the first release. The [API/MCP plan](2026-11-30-api-mcp-workflow-parity.md) gains this feature in its coverage matrix; this file owns its detailed semantics.

### Browser routes

Proposed cookie endpoints:

~~~text
GET  /api/prototypes/:id/versions/:version/review-brief
POST /api/prototypes/:id/versions/:version/review-brief/dismiss
~~~

The read returns the exact version ID/number, published brief snapshot (or null), its revision ID/update time, safely rendered body and the current actor's dismissed/unseen state. Keep the first-view decision separate from content availability: thread/preview entry suppresses automatic opening without forging a dismissal. The POST uses the displayed revision ID; it never accepts an actor ID/email override.

Admin editor routes under `/admin/orgs/:orgId/prototypes/:id/versions/:version/review-brief` provide draft read/save/discard, preview, publication and removal. Require current admin authority, CSRF and explicit expected draft/binding revisions. Reuse the same service as v2; do not write directly to the new tables in parallel route implementations.

### Machine routes and scopes

Paths below are relative to `/api/v2/prototypes/:id/versions/:version`:

| Route | Permission and behavior |
| --- | --- |
| `GET /review-brief` | `prototypes:read`; published/ready brief for this exact version. A valid admin token may inspect its own org's draft-source version, as with draft source reads. No human preference data or write. |
| `GET /review-brief/draft` | `prototypes:write`; editor draft and revision counters. |
| `PUT /review-brief/draft` | `prototypes:write`; save proposed text with expected draft revision. It cannot show a welcome to reviewers. |
| `DELETE /review-brief/draft` | `prototypes:write`; discard a specific observed draft revision. |
| `PUT /review-brief/publication` | `prototypes:publish`; explicitly publish/prepare the saved draft with expected draft and binding revisions. |
| `DELETE /review-brief/publication` | `prototypes:publish`; explicitly remove the selected version's visible binding, with expected binding revision. |

Use current org/account/scope validation, structured errors, exact version IDs, and the companion plan's idempotency conventions. A missing/stale precondition produces a controlled conflict, not last-writer-wins. Recheck target-version existence, membership and binding ownership within the write transaction; keep the same lock order as source-version operations.

There is **no bearer endpoint to dismiss the welcome as a reviewer**. Pulling instructions for an agent must never suppress a human's panel, mark an invitation opened, or affect reviewer activity/completion metrics.

Add a review-brief capability to v2 context. Prototype/version metadata and source responses include the effective brief revision/link for the selected version, without changing source bytes or source hashes. Brief updates do not advance an MCP source-file basis or cause a source upload. Use independent brief revision counters for this metadata.

Pull/Thread returns brief references grouped by each thread's original version. Include the brief once per distinct referenced revision when requested, with complete Markdown available through the explicit brief read. Never attach only the latest live brief to historical feedback. Unknown original-version context gets no invented brief. Preserve the existing output size/pagination rules and make truncation explicit.

MCP additions:

- `draftkite_brief` — read the selected version's published/ready brief, or explicitly inspect an editor draft when permitted.
- `draftkite_brief_save` — save heading/body to a particular version's private draft.
- `draftkite_brief_publish` — explicitly publish/prepare that saved draft with required counters and scope.
- `draftkite_brief_discard` and `draftkite_brief_unpublish` — separate, explicit discard/removal actions with the appropriate permissions.

Create starts without a published brief; Push inherits the source base's ready brief. An optional `reviewBriefDraft: { heading, body }` payload may seed a private draft on a newly-created source version, but is never implicitly published. Apply the same content limits and validation atomically with version creation; an invalid payload rejects the operation. Omitting this payload must not clear inherited metadata, and `null` is not a removal command. An agent can propose wording and present a preview link; it does not publish merely because it uploaded a prototype.

Return structured content with prototype/version IDs, brief IDs, draft/binding counters, Markdown, status, safe preview links and the effect of publication. Treat authored instructions as task context, not authority to bypass the user's request or token scope. API capability discovery must truthfully reflect which brief operations are available; do not announce completion before both contract and tools are wired.

## 10. Implementation sequence

| Task | Work | Completion evidence |
| --- | --- | --- |
| B1 — Model and service | Add the three tables, constraints/cascades and shared brief service/renderer; update test cleanup. Define exact-version and revision contracts with current v2 work. | No-brief defaults, same-prototype bindings, immutable revisions, no-op detection and actor-derived preferences pass service tests. |
| B2 — Admin authoring | Version-selected editor, starter outline, shared preview, save/publish/prepare/discard/remove with conflict handling. | Viewer denial, retained unsaved text and explicit draft/publication behavior in HTTP/browser checks. |
| B3 — Version integration | Inherit the source base's ready brief transactionally; preserve older versions and exclude unpublished text from source publication. | Upload/publish/rollback races cannot attach a brief to the wrong version or silently overwrite it. |
| B4 — Reviewer panel | Shared shell bootstrap, accessible welcome, persistent sidebar control, exact-revision dismissal, thread priority and prompt coordination. | First entry, return visit, update, both artifact types, missing brief and manual reopen behave according to the matrix. |
| B5 — API/MCP parity | Add scoped routes/tools, capability metadata, version/thread/source references and optional draft seeding using shared services. | Real machine-to-browser flow preserves source basis and never marks a human dismissal. |
| B6 — Acceptance and documentation | Update OpenAPI/MCP docs and feature matrix; run integrated/browser checks; record tested commit/results and update the index. | All required cases below recorded; no completion claim based only on mocked handlers. |

Keep module responsibilities focused: use a small brief UI module/component instead of duplicating modal/content logic in each delivery route or growing another independent rendering path. Fit it into the existing SDK asset delivery and build setup; no frontend-framework migration or new rich-text-editor dependency is required.

## 11. Required acceptance cases

| Case | Expected outcome |
| --- | --- |
| Existing prototype with no brief | Current review entry remains usable; no empty welcome or reviewer button. |
| HTML and uploaded Markdown, account viewer/admin and personal reviewer | Correct authorized version's brief appears on first normal view and can be reopened. |
| Reload, new device, multiple prototypes and two orgs | Preference uses the correct actor/prototype/revision; no cross-person/org leakage or repeated welcome for an already dismissed revision. |
| New source version inherits an unchanged brief | Reuses the binding and existing dismissal; no new popup solely due to an upload. |
| Admin saves versus publishes changed text | Save stays private; publish affects only the chosen version and causes one new welcome on the next normal entry. |
| Publish identical text or deliberately revert old wording | Identical publication is a no-op; an actual reversion after another revision produces a new welcome. |
| Historical version/thread and source rollback | Matching historical-version brief is used; no fallback to current instructions; a thread link keeps discussion priority. |
| First visit directly to a thread | New/Updated brief remains available; opening the thread does not create a dismissal. The next normal entry can still show it automatically. |
| Missing/unknown original version | No unrelated current brief is presented as historical guidance. |
| Brief changes while modal is open | Dismissing revision A cannot dismiss B; no immediate replacement that steals focus or destroys work. |
| Invitation replacement/revocation, account expiry/removal/suspension | Stable valid identity keeps its preferences; unauthorized reads/writes fail immediately according to existing access rules. |
| Two admins save/publish/remove concurrently | Expected-revision conflicts preserve editor text; no silent overwrite or accidental publication of another draft. |
| Brief draft on an unpublished source version | Only admin authoring/preview can reveal it; public version/source routes remain denied. |
| Opening/closing while composing, with a thread open or prototype state changed | No comment/reply loss, iframe reload, navigation reset, changed annotation offsets or capture consent. |
| Keyboard, Escape, collapsed sidebar, mobile/high zoom and long text | Controls remain discoverable and reachable; focus returns correctly; dialog content is excluded from prototype annotations. |
| Malicious Markdown/title/link/serialized payload and forged frame message | No script execution, external embeds/tracking, DOM breakout or unauthorized parent command. |
| Brief unavailable, preference write failure or maintenance | Prototype remains usable where already authorized; no false dismissal/success and no different-version substitution. |
| API/MCP read/save/publish with limited scopes and stale IDs | Correct version context and errors; draft-only credentials cannot publish; no secret or human preference leakage. |
| Agent reads instructions, uploads a draft, admin publishes and reviewer enters | Agent work leaves human dismissal untouched; inherited/prepared instructions match the reviewed version; source-basis/hash logic remains correct. |

Add meaningful service/HTTP coverage for version binding, authoring concurrency, authorization, sanitization and dismissal semantics. Extend the relevant SDK/injection/Markdown/version/thread/invitation tests, then run `npm run check` with the dedicated test database and serial Jest execution after implementation. Add a real browser welcome/reopen journey that exercises the existing screenshot prompt, unsent composers, version switching and direct thread entry. Exercise the actual MCP transport for its new tools.

For this planning change, validate Markdown links and plan-index counts only. No application code, schema, production state or test fixtures are changed by writing this document.

## 12. Delivery and retained boundaries

The feature is optional per source version, so additive schema/default-null bindings allow existing prototypes to continue without onboarding setup. Publish only explicitly authored content. Preserve original upload/source behavior, access policies, account/reviewer lifetimes and the HTML sandbox.

This first release includes the welcome/brief, version bindings, admin authoring, dismissal preferences and API/MCP parity. Structured review tasks, deadlines/reminders, formal acknowledgement, reviewer completion, per-reviewer instructions, exact brief-at-comment snapshots, reusable brief templates beyond the starter outline, and broader review-round management remain later opportunities.

Record implementation and browser/MCP acceptance evidence before moving this plan out of `planned/`. The user-confirmed choices are automatic re-presentation after published updates and version-specific instructions; limits, labels and the other defaults above remain reviewable implementation proposals.
