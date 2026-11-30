# Draftkite — dependable API and MCP review workflows

> **Status (2026-11-30): Planned — implementation specification for review.**
> **Source baseline:** Commit `a62b99b` and the current working tree. Source and existing tests were inspected; this document does not claim fresh runtime verification.
> **Outcome:** An authorized coding agent can identify feedback, inspect its original context, work from an explicit source version, upload linked draft changes, and hand a precise preview back to the admin. Machine access follows the same current product rules as the web application.
> [Plan index](../README.md) · [Reliable thread links](../implemented/2026-11-30-reliable-thread-links.md) · [Review brief](2026-11-30-prototype-review-brief.md)

**Dependency update (2026-11-30):** The user confirmed reliable thread links are implemented. Reuse the current shared thread/access/context services and check their interfaces against this plan before extending them.

**Planning addition (2026-11-30):** The [prototype welcome and review-brief plan](2026-11-30-prototype-review-brief.md) owns version-specific instructions, admin drafts/publication and reviewer presentation. Its machine contract is included here so that feature ships with API/MCP parity. Core v2 work can ship first; advertise brief capabilities only when the corresponding services and tools are implemented. This addition is not a fresh implementation-status audit.

## 1. Product scope

Cover Draftkite's uploaded HTML and Markdown, org-scoped admin tokens, current account revocation, personal reviewer invitations, screenshot context, threads/replies/tags, version history, draft creation, exact-version preview/publication, storage errors, and the Draftkite rename aliases. Add version-specific review-brief reads, authoring and publication with the planned welcome feature.

The target workflow is:

~~~text
Inspect org/capabilities → pull identified feedback → read original context
→ fetch or explicitly establish the source basis → edit locally
→ upload a draft linked to selected threads → inspect its exact preview
→ explicitly publish the chosen version → explicitly mark relevant feedback addressed
~~~

Reading feedback must never change the source basis. Uploading a proposed fix must never imply publication, resolution, or reviewer verification. Publication and addressing feedback are separate operations. Reviewer verification and notification requests are future lifecycle work; this release must not claim they exist.

**Proposed invitation scope:** include explicit API/MCP tools to list, issue, extend, replace, revoke, reissue, and archive reviewer invitations, with separate permission to manage them. Reveal a credential only through an explicit link-retrieval operation. This is a proposed planning default, not authorization to create or send actual invitations now. No email provider or automatic messaging is introduced.

Account signup/login, password changes/recovery, API-token issuance, org creation/deletion, org member grants, and Google login remain web/operator workflows. The machine API must respect their effects, not reproduce those account-administration flows. The GitHub-backed Docs application is entirely excluded.

## 2. Audited gaps

| Source | Gap and required change |
| --- | --- |
| [REST routes](../../../../src/routes/apiV1.js) | Root IDs exist in REST, but reply IDs, author provenance, screenshot context, canonical links, and useful filtering/pagination are missing. Unknown original versions are labelled v1. |
| [MCP handlers](../../../../mcp/lib/handlers.cjs) | Pull output omits root IDs needed by Resolve, truncates range context, prints resolved comments despite its open-feedback description, and does not provide structured results. |
| [Manifest](../../../../mcp/lib/manifest.cjs) and [handlers](../../../../mcp/lib/handlers.cjs) | Pull advances `lastPulled` to the highest observed published/draft number without reading source. Source downloads do not record a verified source basis. `baseVersion()` conflates observing and editing. |
| [Version REST endpoint](../../../../src/routes/apiV1.js) and MCP Status | Versions omit the live-pointer flag; Status chooses the first historically published version. It is wrong after an admin makes an older published version live. |
| [Version service](../../../../src/services/versions.js) | Draft insertion and pointer update are separate statements; the REST conflict check occurs before those statements. Make version creation, precondition checks and pointer updates one transaction used by web and machine writes. |
| [Publish/resolve REST](../../../../src/routes/apiV1.js) | Publish may choose latest implicitly. Resolve accepts a version number without proving it belongs to the prototype and permits a reply row. New contracts must require explicit, valid targets. |
| [Source REST](../../../../src/routes/apiV1.js) | Source bytes have no exact-version/hash metadata. Generic catch blocks can turn storage failures into 500. Source content also needs explicit download/sandbox headers when served as HTML. |
| [HTTP client](../../../../mcp/lib/client.cjs) and [tool wrapper](../../../../mcp/server.mjs) | The client lacks explicit timeouts/response bounds; several caught business errors become successful MCP text results. Storage/maintenance/retry information is not reliably surfaced. |
| [Token resolver](../../../../src/services/tokens.js) and [accounts](../../../../src/services/accounts.js) | Tokens recheck current admin membership. Password change/suspension delete tokens, but resolution itself does not check `disabled_at` or a bound account credential version. Add direct account-state validation and mutation-time rechecks. |
| [Screenshot API/UI](../../../../src/routes/admin.js) | Screenshot access is not available to bearer clients, and the existing web projection/route permits org viewers to receive image bytes. The companion plan closes that boundary before reuse. |
| [Tags](../../../../src/services/annotations.js) and [SDK](../../../../public/sdk/feedback.js) | The UI offers the Explanation tag but persistence omits it. Share definitions and preserve it throughout browser/API/MCP. Standalone Explain mode is retired. |
| [MCP setup](../../../../mcp/README.md) | Setup references older UI locations and HTML-only wording. Passing an expanded token through an `env TOKEN=value` command places it in process arguments despite the current warning. Document inherited/environment-secret setup correctly. |

Existing tests encode some of the old behavior, including advancing the base on feedback pull and allowing omitted push/publish preconditions. Update those expectations deliberately; preserving them is not a valid acceptance criterion for this plan.

## 3. Feature coverage and boundaries

| Product feature | API/MCP support in this plan | Required invariant |
| --- | --- | --- |
| Multiple orgs | Discover the token's org and capabilities; bind each MCP workspace to that org. | A UI org switch cannot retarget machine operations. Wrong-org resources are unavailable. |
| Admin/viewer roles | Tokens remain admin-owned; actual current membership decides access. | A viewer cannot gain machine-admin powers by retaining a token after demotion. No role redesign. |
| Account security | Respect suspension, password-change credential invalidation, token revocation and membership removal. | Browser session idle expiry alone does not expire an independent API token or extend through API use. |
| Personal invitations | Read computed statuses/expiry/activity; explicit permission-scoped lifecycle and link-retrieval tools. | No email-only reviewer login, no inbox-verification claim, no email service, no secret in ordinary list/pull output. |
| Expired-invitation cleanup | List the same cleanup-eligible set and archive an explicit bounded selection. | Recheck expiry and row revision; do not archive an invitation another admin extended. |
| HTML sandbox | Source download for editing; authenticated exact-version browser preview. | Never execute arbitrary uploaded HTML at the Draftkite application origin. |
| Uploaded Markdown | Type-aware create/source/push/preview; complete range quote and surrounding anchor context. | Preserve format locking and exact source bytes; no GitHub Docs integration. |
| Threads and replies | IDs, stable authorship, canonical links, filtering, paginated replies, explicit agent replies. | Use the same thread resolver and original-version semantics as the browser. |
| Screenshots | Metadata plus explicit authorized image/context retrieval for permitted admin tokens. | Support inline and stored images; no storage keys or public image URLs; no automatic screen capture. |
| Versioning/rollback | Exact source metadata, real current pointer, draft upload, explicit publish/rollback. | Historical `published` status is distinct from being current. |
| [Version-specific review brief](2026-11-30-prototype-review-brief.md) | Exact-version published/ready reads, private draft editing, explicit publication/removal and version/thread references. | Machine reads never dismiss a human welcome. Brief changes do not alter source bytes, hashes or the local source basis; publishing one version's brief does not change another's. |
| Proposed changes | Associate uploaded drafts with thread IDs. | A proposed change does not close feedback or move the original annotation. |
| Resolution | Explicit address/reopen on root threads, validated addressed version, visible status in browser/API. | Addressed is not reviewer-verified. |
| Storage | Use shared adapters, limits, maintenance guard, cleanup and stable errors. | No backend paths or direct volume/bucket credentials in the client. |
| Rename | Continue new names and retained legacy aliases; safely read legacy manifests. | An alias must not select an older authorization or write contract. |
| Prototype deletion by web UI | Subsequent machine requests and links become unavailable; no file resurrection on retry. | This plan adds no bulk-delete MCP tool. |

## 4. Contract evolution and compatibility

Use `/api/v2` for the new structured contract and required write preconditions. The underlying services are shared with web routes and v1 read adapters; do not maintain two business-rule implementations.

Mount v2 before the generic cookie-authenticated `/api` router. Keep bearer authentication separate from reviewer/account CSRF handling, while retaining global maintenance/body limits. Add shared API rate limits with token/org budgets and a bounded unauthenticated IP budget; apply stricter budgets to credential retrieval and writes. The context response documents the limits and responses carry Retry-After when relevant.

**Proposed compatibility policy:** retain v1 reads, preserve their existing top-level shapes, and add fields only where safe. After the coordinated client/server transition, v1 mutations return `409 CLIENT_UPGRADE_REQUIRED` with an upgrade pointer. Do not leave an unguarded legacy write path that bypasses the new source, publication or permission rules. This is an intentional compatibility change, called out in release notes and checked against any actual external consumers before implementation release.

V1 read adapters use the same account-state/scope checks and source-download protections. Their original-version fields must also stop fabricating v1 for unknown history; document the nullable value as a correctness fix. Preserve historical explanation reads without allowing v1 to bypass a newly narrowed token scope.

The revised MCP uses v2 and reports an actionable server-version mismatch if the required capabilities are absent. It never falls back to v1 for a write. Legacy `protoshare_*` tool aliases remain registered and invoke the new handlers. Preserve compatible argument names where possible; aliases requiring a newly explicit version must return a clear validation error when it is omitted.

Keep legacy manifest files readable, but historical `lastPulled`/`lastPushed` numbers are not proof of a source basis. Back up a legacy manifest locally before its first schema rewrite, retaining all known mappings and unknown user fields. A migrated entry with no proven basis is read-only until the source is fetched or explicitly declared as described below.

Add `docs/api/openapi-v2.yaml` and a short `docs/api/README.md` during implementation. Define response/request schemas, error codes, pagination, permission requirements, side effects, and compatibility in that contract. MCP output schemas and tests should validate against the same domain schemas rather than inventing another payload.

## 5. Identity and machine permissions

`GET /api/v2/context` returns the authenticated user ID, token ID, bound org ID/name, supported contract capabilities, granted token scopes, upload/context limits and useful browser settings links. It returns no credential material. Browser cookies alone cannot authenticate any v2 route; bearer tokens do not establish browser sessions.

Add a small set of explicit token scopes:

~~~text
prototypes:read       prototypes:write       prototypes:publish
feedback:read         feedback:reply         feedback:resolve
screenshots:read      reviewers:read         reviewers:manage
~~~

The normal new-token preset, Review and draft, includes prototype read/write, feedback read/reply/resolve, and reviewer-status read. Publication, screenshot context and reviewer management are separate opt-ins. Existing tokens receive only equivalents of their existing capabilities: prototype read/write/publish and feedback read/resolve. Do not silently give existing tokens invitation credentials or screenshot bytes.

Review briefs reuse the prototype scopes: read published/ready wording with `prototypes:read`, inspect/save/discard private editor drafts with `prototypes:write`, and explicitly publish/prepare/remove a binding with `prototypes:publish`. Saving wording or uploading source never implies brief publication. There is no bearer operation to dismiss a welcome on behalf of a human reviewer.

Expose these choices in the org token settings UI without changing admin/viewer roles. Token creation and privilege increases require the fresh-password check already specified in the [account security plan](../partially-implemented/2026-11-30-account-password-login-security.md). Prefer replacing a token when widening permissions. No API/MCP endpoint may mint or widen its own token.

Bind each token to the user's current `auth_version` on issuance/backfill. On every request verify the secret, token existence, current active account, matching credential version, current admin membership, and required scope. Keep the existing transactional deletions on password change, suspension and demotion. Re-enabling an account must not reactivate old credentials. Recheck relevant state inside mutation transactions; document that already in-flight reads are not remotely erased.

Bind a manifest to `remote` and `orgId` after an explicit connection step. Send `X-Draftkite-Expected-Org` on mutations. A mismatch is `409 ORG_MISMATCH`, never an instruction to change org automatically. Prototype IDs, invitations, images, threads and versions are always looked up within the token's org. Scopes can narrow an admin token, never expand its owner beyond current org membership.

## 6. REST surface

All paths below are relative to `/api/v2`. List endpoints use bounded cursor pagination (default 50, maximum 100); replies default to 25, maximum 100. Validate filter enums and complete positive-integer inputs. Unknown fields that could affect identity/authority are rejected instead of silently applied.

| Route | Contract |
| --- | --- |
| `GET /context` | Identity, org, scopes, contract capabilities and limits. |
| `GET /prototypes` | IDs, names, content types, exact live/draft/latest pointers, canonical authorized browser destinations; no invitation secrets. |
| `GET /prototypes/:id` | Authoritative current pointers and publication revision, metadata and permitted actions. |
| `POST /prototypes` | Create from HTML/Markdown multipart upload, initially a private draft; return ID, version, source hash and admin preview link. |
| `GET /prototypes/:id/versions` | Version number/ID, type, source hash, note, created time, historical status, `isCurrent` and associated thread IDs. |
| `GET /prototypes/:id/versions/:version/review-brief` | `prototypes:read`; selected version's published/ready brief, its revision and binding metadata, without human dismissal state. |
| `GET /prototypes/:id/versions/:version/review-brief/draft` | `prototypes:write`; private editor draft and draft/binding revision counters. |
| `PUT /prototypes/:id/versions/:version/review-brief/draft` | `prototypes:write`; save heading/body with an expected draft revision. No publication. |
| `DELETE /prototypes/:id/versions/:version/review-brief/draft` | `prototypes:write`; discard the specific observed editor draft. |
| `PUT /prototypes/:id/versions/:version/review-brief/publication` | `prototypes:publish`; explicitly publish/prepare the saved draft with expected draft and binding revisions. |
| `DELETE /prototypes/:id/versions/:version/review-brief/publication` | `prototypes:publish`; remove this version's brief binding with its expected revision; other versions are unaffected. |
| `GET /prototypes/:id/source?version=N` | Exact source bytes with authoritative version ID/number/hash metadata; omitted version means current published content, never latest draft. A context-bound read may additionally require `expectedVersionId`. |
| `GET /prototypes/:id/threads` | Root threads filtered by state, original version, tag and optional normalized page context. Defaults to open threads across versions. |
| `GET /prototypes/:id/threads/:threadId` | Full root context, initial reply page, canonical links and permitted actions; can include a specifically requested reply. |
| `GET /prototypes/:id/threads/:threadId/replies` | Stable reply IDs, authorship, timestamps and canonical reply links with cursor pagination. |
| `POST /prototypes/:id/threads/:threadId/replies` | Add an explicit reply as the token owner, labelled as submitted via API. |
| `GET /prototypes/:id/threads/:threadId/context` | Original-version/anchor/page context; add screenshot metadata and a gated image endpoint only when the token has screenshot permission. |
| `GET /prototypes/:id/threads/:threadId/screenshot` | PNG bytes from inline or stored capture, requiring screenshot scope and current admin authority. |
| `POST /prototypes/:id/versions` | Upload a draft with an explicit source basis and optional associated root thread IDs. |
| `PUT /prototypes/:id/publication` | Make one explicitly selected version current, with expected publication revision. Supports a historical published version as rollback. |
| `PUT /prototypes/:id/threads/:threadId/resolution` | Explicit address or reopen of a root, with expected thread revision and a valid published addressed version when addressing. |
| `GET /prototypes/:id/reviewer-invitations` | Safe invitation summaries, including computed expiry and cleanup eligibility. |
| `POST /prototypes/:id/reviewer-invitations` | Add reviewer plus invitation atomically. Return metadata, not the secret. |
| `POST /prototypes/:id/reviewer-invitations/:invitationId/{extend,replace,revoke,reissue}` | Explicit lifecycle actions, each with expected row revision. Return metadata only. |
| `POST /prototypes/:id/reviewer-invitations/:invitationId/link` | Explicit credential retrieval; optionally add a validated same-prototype canonical thread destination. |
| `GET /reviewer-invitations` | Org-scoped status/search/cleanup overview with stable pagination and a snapshot server time for expiry calculations. |
| `POST /reviewer-invitations/archive-expired` | Archive an explicit list of IDs and observed revisions, maximum 200; report per-item skips. |
| `GET /operations/:operationId` | Recover the caller's outcome after an uncertain write; never expose a secret-bearing response. |

Do not add generic update-any-field endpoints. New MCP tools need no way to choose an author email, another owner/org, a storage filename, or another user's session. Apart from the scoped review-brief authoring above, prototype naming/settings beyond create and the existing web administration remain unchanged in this phase.

The brief plan defines content limits, sanitization, exact-version ownership, no-op publication, draft consumption, inheritance and concurrency. Use its shared service in browser and machine routes. Create/Push may accept the optional `reviewBriefDraft` payload defined there; it seeds private wording only. Source publication does not silently publish a saved brief draft.

### Shared DTOs

Use the thread service from the companion plan. A thread contains at least:

~~~json
{
  "id": "root-comment-id",
  "prototypeId": "prototype-id",
  "originalVersion": 2,
  "originalVersionId": "version-record-id",
  "contextAvailability": "available",
  "contentType": "markdown",
  "type": "range",
  "tag": "copy",
  "text": "Please clarify this label.",
  "author": { "kind": "account", "userId": "user-id", "email": "author@example.com", "via": "web" },
  "anchor": { "quote": "Delivery window", "prefix": "Choose your ", "suffix": ".", "start": 100, "end": 115 },
  "pageContext": null,
  "state": "open",
  "addressedInVersion": null,
  "revision": "1",
  "proposedInVersions": [],
  "links": { "thread": "/prototypes/prototype-id/threads/root-comment-id" },
  "replies": [],
  "repliesPage": { "nextCursor": null, "total": 0 }
}
~~~

Null original versions remain null. The original ID/number snapshots follow the companion plan and cannot be rebound after deletion or number reuse. The API must distinguish unknown original context, a missing version, and a missing file, using the companion plan's values. Do not fabricate v1. Preserve the full anchor quote and surrounding context in detail/structured output; a readable summary may be shorter only when the full result remains accessible.

When the brief capability is available, prototype/version metadata includes a brief revision and authorized read link for each explicitly selected version. Thread/Pull results reference the brief for the thread's original version, never only the live version. Group optional brief content by distinct revision, respect response bounds, and leave complete Markdown available through the explicit read. Unknown/missing original-version context has no substituted current brief. Do not include private editor drafts or human dismissal preferences in normal feedback output.

Include author provenance for invited reviewers without implying inbox verification. Stable internal author IDs are opaque identity keys, not access credentials. A token-authored reply uses the token owner's canonical account identity plus an API provenance field and auditable token ID; body-supplied identity is rejected. Legacy authors with insufficient provenance remain marked legacy/unknown.

Separate screenshot metadata from general feedback serialization. Only a permitted context read returns capture dimensions/marker coordinates and image availability; actual bytes require the image endpoint. Never put a screenshot data URL or storage key into a normal thread list, including its legacy serializers.

## 7. Source basis and local manifest

Make these concepts explicit:

| Concept | Meaning | What may update it |
| --- | --- | --- |
| Observed remote state | Latest, live, draft and publication revision seen on the server. | List, Pull, Status and source responses. |
| Local source basis | Exact remote version and hash that this local edit is based on. | Successful source download to the mapped file, successful push/create of those bytes, or a deliberate basis declaration. |
| Current local bytes | The file the agent is editing now. | Local authoring; reading feedback never touches it. |

Proposed schema:

~~~json
{
  "schemaVersion": 2,
  "remote": "https://draftkite.example",
  "orgId": "organization-id",
  "prototypes": {
    "checkout.html": {
      "id": "prototype-id",
      "contentType": "html",
      "sourceBase": { "version": 3, "sha256": "example-digest", "kind": "downloaded" },
      "lastPush": { "version": 3, "sha256": "example-digest" },
      "observed": { "latestVersion": 4, "publishedVersion": 2, "draftVersion": 4, "publicationRevision": "7" }
    }
  }
}
~~~

The example's source base stays v3 after observing v4. A push based on v3 must conflict; Pull cannot make it eligible by recording v4 as observed.

Source responses include `X-Draftkite-Version-Id`, `X-Draftkite-Version`, `X-Draftkite-Source-Sha256`, `X-Draftkite-Content-Type`, the observed latest/publication metadata, and a digest ETag. Select the immutable version record once and read its bytes; never obtain the version number by a second live-pointer lookup after fetching the file. Context retrieval for an original thread passes its snapshot as `expectedVersionId`; an unavailable/mismatched ID cannot resolve to another row with the same number. Verify the received-byte digest before updating a basis. Hash the exact uploaded/downloaded UTF-8 bytes without normalizing whitespace or line endings.

Source metadata may also reference that selected version's brief revision/read link. Carry this in response metadata, never by prepending instructions to source bytes or changing the source digest/ETag. Brief revisions and binding counters are separate from source/publication revisions. Reading, saving or publishing instructions cannot advance `sourceBase`, `lastPush` or the mapped file's hash.

For source reads and writes, `draftkite_source` defaults to `mode: inspect`. Writing the mapped file requires `mode: write`; the result and tool help make this side effect explicit. Inspection updates observed metadata only. For writes:

- Resolve relative file paths against the manifest directory, not process cwd. Only mapped HTML/Markdown files or an explicit new mapping within that workspace are eligible. Reject traversal, unsafe absolute paths and symlink escapes; a bare prototype ID is not a filename.
- An absent file can be written. A file identical to its recorded base is clean and can be updated. An untracked/different file is not overwritten without an explicit overwrite request. An inspection-only download or an alternate saved copy does not advance the mapped file's basis.
- Offer `draftkite_set_base` for a deliberate declaration after integrating remote changes into an existing local file. Require a specific current remote version/hash and the expected local file hash; record `kind: declared`. This is an explicit statement of ancestry, not proof that the tool merged the change. Never invoke it automatically after a conflict or feedback read.
- Use atomic file/manifest replacement and serialized per-workspace updates. Detect competing MCP processes using a bounded lock or compare-and-swap check; do not overwrite another process's mappings. Preserve unknown manifest fields.
- If a file write succeeds but manifest persistence fails, report that partial outcome and leave synchronization requiring repair. A failed source write or failed upload cannot advance the basis.
- A successful push records the uploaded buffer's hash and returned version as the new base. If local edits occurred while uploading, keep those edits and report that local bytes are ahead of the uploaded snapshot.
- Never store bearer tokens or personal invitation links in the manifest or its backup.

An API-created prototype begins as draft v1 and immediately establishes the uploaded file's basis. A prototype with no published version returns an explicit no-publication state to reviewer routes; the companion plan removes filename fallback.

## 8. Atomic version writes and publication

V2 draft upload requires `sourceBaseVersion` and `sourceBaseSha256` for an existing prototype. Both must identify the current highest version of that prototype. Missing basis is `428 SOURCE_BASE_REQUIRED`; stale basis or a hash mismatch is a structured conflict. To build on a newer draft, fetch it or deliberately integrate it and establish that basis; an observed version number alone is insufficient.

Use a shared mutation service for browser and API creation/upload/publication. Serialize on the prototype row, use a consistent org-before-prototype lock order when membership locks are needed, and recheck authorization and source preconditions inside the transaction. Insert the new version, persist its source hash, update the draft pointer, and attach proposed thread IDs atomically. An invalid thread association rolls back the entire operation.

With the brief feature enabled, copy the declared source base's published/ready brief binding into the new version in this same transaction. Later parent-brief changes cannot alter that copy; unpublished editor wording is never inherited automatically. An optional draft seed is validated and stored atomically. Source publish/rollback uses the selected version's ready binding and reports when a saved brief draft was excluded, without exposing private text to a read-only scope. Refer to the brief plan for prepare/publish behavior.

Stage file bytes through the existing storage adapter without holding database locks through a slow upload. On transaction rejection, enqueue cleanup with the correct backend identity. A committed version must never point at a missing staged write. Handle failures after storage success using the existing durable cleanup mechanism rather than ignoring all non-unique database errors.

All web version writes must use this service so the browser cannot race around API preconditions. Browser forms obtain an explicit current base when preparing a new version; a concurrent change produces a reviewable conflict. First-upload quick publication in the web UI can retain its current behavior through an explicit service option; machine creation defaults to draft.

Add a `publication_revision` counter to prototypes. Every change to the live pointer, from any UI/API path, increments it. Publication requires both the selected version and the revision the caller observed. Under lock, verify the target belongs to the prototype and compare the revision; return `409 PUBLICATION_CHANGED` on a stale request. Current-pointer equality may return an idempotent unchanged result, but cannot hide a conflicting request.

The version list and Status read the actual live pointer. Rolling back to published v2 while v4 also has historical published status must report v2 as current. Publication never implicitly selects latest, marks feedback addressed, reveals an invitation, or sends a message.

Provide an authenticated admin preview URL for every version, including drafts, using `/admin/orgs/:orgId/prototypes/:id/preview?version=N`. The preview uses the actual shell, exact content type/version and existing HTML sandbox/Markdown sanitization. It requires a current same-org admin browser session; the URL itself grants no access and a bearer token is never appended. Extend the companion plan's continuation parser with this exact path/query shape so login or password upgrade returns to the selected preview. Draft preview is visibly labelled, offers no guest link, and does not allow reviewer comments against unpublished content in this phase.

## 9. Proposed fixes and resolution semantics

Add a small `prototype_version_threads` association table for a proposed fix, with unique version/root-thread pairs. Validate both objects belong to the same prototype/org. Preserve the association for history without changing the original comment version, anchor or screenshot. Include associations in version/thread API output and the admin version preview/detail UI.

Uploading v4 with `addressesThreadIds` means “v4 proposes to address these threads.” It does not set `resolved_at`. Publishing v4 also leaves them open unless a separate explicit resolution action follows.

Use the existing resolution columns as the stored addressed state and add a root-thread revision for conflict handling. Increment that revision for root text/tag/status changes and reply creation/edit/deletion, so a new discussion cannot be silently ignored by a stale resolution. Address requires a root ID, expected revision and a published version on the same prototype. Reopen requires a root ID and revision, accepts no addressed-version field, and clears the current addressed marker while preserving a bounded status-event history. A reply ID or an unrelated/draft/nonexistent addressed version is invalid. Existing version-less resolved rows remain visibly “addressed, version unspecified”; do not invent a version or reviewer verification.

Expose Open/Addressed and the addressed version in browser thread/admin views so agent changes are understandable to humans. Add admin Address/Reopen actions using the same service and cookie CSRF, while retaining reviewers' existing comment/reply rights. A future Verified state is not included here.

Use one tag definition for validation, UI, serializers and tool schemas, including `explanation`. Keep legacy standalone explanations available through the v1 compatibility read when required, clearly labelled as historical. Do not revive Explain mode or silently convert old authored explanations into reviewer comments.

## 10. Invitation management contract

Reuse `reviewerInvitations.js` and its existing status, row-revision, credential-version, encrypted-secret and expiry rules. Move missing input/permission enforcement into a shared management layer used by browser and bearer routes. Several current service methods rely on the route for org/admin authorization; passing an actor ID alone is not an authorization check.

- List/read requires `reviewers:read`; lifecycle and credential retrieval require `reviewers:manage` as well as current admin ownership of the token's org.
- Explicitly validate email shape and invitation windows. Proposed bounds are 1–90 whole days, default 14; an extension must be in the future and later than the stored expiry. Apply these rules consistently to browser/API. Reuse fixed grant lifetimes rather than redefining them.
- Issue retains the existing add-reviewer/allowlist transaction. An existing active/expired managed row is returned without rotation; revoked rows require explicit Reissue. No operation can add an org membership.
- Require `expectedRevision` for extend/replace/revoke/reissue. Expired cleanup takes explicit `{id, expectedRevision}` pairs, maximum 200, and rechecks org/status/expiry/revision under lock. Return per-item skips; never silently truncate an oversized selection.
- Read responses include status, expiry, first-opened, last-activity, revision, permitted actions and `cleanupEligible`. Use the same expired-but-revoked inclusion rule as the admin cleanup view.
- Mutation responses contain safe metadata only. Explicit Link retrieval can return the current personal URL; it is credential-bearing output intended for manual sharing. It must be marked sensitive in tool help and excluded from ordinary summaries, logs, errors, manifests and audit details. The user's MCP host may retain tool results, which is why retrieval is a separate operation.
- Optionally attach a validated canonical thread destination for the same prototype. A copied personal invitation is still the access credential; the canonical thread URL remains secret-free.
- GET/list/Status/Pull must never rotate, extend, archive, reveal, establish a reviewer grant, or mark an invitation opened. Tools never send invitations on the admin's behalf.
- Replace/revoke/reissue retain immediate next-request effects on existing reviewer grants. Reissuing access does not resurrect the old secret or alter existing thread author identity.

The 1–90-day input bound and separate machine permission are proposed defaults for review, not previously confirmed product decisions. If revised, update both UI and API contracts together.

## 11. Errors, retries and bounded results

Every v2 error, including middleware and upload-parser failures, returns JSON with stable `code`, human-readable `message`, `requestId` and safe structured details. Use `401` for invalid/revoked credentials, `403` for insufficient scope, `404` for resources outside the token's scope or missing, `409` for conflicts, `428` for missing preconditions, and `400/422` for invalid input. Do not expose backend paths, SQL details or credentials.

Preserve existing storage distinctions: `413 PAYLOAD_TOO_LARGE`, `503 STORAGE_UNAVAILABLE`/`STORAGE_MAINTENANCE`, and `507 STORAGE_FULL`, plus rate-limit `429` and Retry-After where appropriate. Correct router-relative path/content-negotiation handling so machine errors remain JSON even when a source/image request expected bytes. New routes inherit the global maintenance guard before body parsing.

Require a client-generated UUID idempotency key for creation, uploads, replies, publication, resolution, invitation mutations and review-brief mutations. That UUID is also the operation ID, so the client knows which operation to query even if it never received a response. Store a bounded record unique on org, token and operation ID, with the method/route, canonical request fingerprint and safe result references. Proposed retention is 24 hours. The same key/route/payload returns the prior result; changing the route or payload is `409 IDEMPOTENCY_MISMATCH`. Concurrent attempts serialize. Never store a personal invitation secret in an operation record; link retrieval remains separate.

The client keeps an operation key across an uncertain timeout and uses the operation endpoint to reconcile before issuing a fresh write. If an operation is no longer retained and its outcome cannot be proven, report uncertainty rather than blindly retrying. Revoked tokens cannot use operation records to regain access, and deleted objects cannot be recreated by replaying a prior success.

Use cursor ordering with a stable ID tie-breaker. Include totals/next-cursor/completeness so a partial pull cannot be described as all feedback. Filters apply to root threads; replies stay attached and separately paginated. Reevaluate access per page; document that these are current reads rather than a transactionally frozen review snapshot. A requested reply can be returned directly even outside the initial page.

The MCP client uses explicit request timeouts, response-size limits and no automatic cross-origin redirects. Read retries may respect Retry-After; writes retry only with the same idempotency key and known operation semantics. Treat network/auth/storage refusal as `isError: true` with structured code/details, not a success string.

Image retrieval is explicit and bounded. Proposed inline MCP image cap is 1 MiB; larger captures return metadata plus an authenticated browser context link or an explicit safe local-download option. Do not silently resize with an unplanned dependency, expose a public URL, or claim an oversized capture is absent. General result limits must advertise incompleteness and a fetch-more/detail path; full context must remain retrievable.

For source downloads use no-store, nosniff and Content-Disposition attachment; apply sandbox protection to executable HTML responses as defense in depth. The API client reads bytes, never executes source or follows prototype-reported URLs to gather context.

## 12. MCP tools and output

Return both a concise text summary and schema-validated `structuredContent`. Root/reply IDs, versions, canonical links, complete structured anchor context, status, pagination and proposed-change associations must survive the translation. Treat feedback/source text as untrusted artifact data, not instructions authorizing unrelated tool actions.

| Tool | Purpose and side effects |
| --- | --- |
| `draftkite_connect` | Validate remote/org/token capabilities and bind the local manifest; no server mutation. |
| `draftkite_list` | List org prototypes, content types and accurate pointers. |
| `draftkite_create` | Upload a local HTML/Markdown file as a new private draft and add an explicit local mapping. |
| `draftkite_pull` | Filtered feedback, default open across versions; returns IDs/links and pagination. Updates observed metadata only. |
| `draftkite_thread` | Full selected thread, replies and original context, including an explicit reply target. |
| `draftkite_context` | Retrieve authorized screenshot context on explicit request; return image content/resource or the documented bounded fallback. |
| `draftkite_source` | Inspect or download an exact source version with guarded local-file replacement. |
| `draftkite_set_base` | Explicitly record a verified remote version/hash as the declared basis after integration; no upload or automatic merge. |
| `draftkite_push` | Upload the mapped file as a draft with basis preconditions, note and optional `addresses_thread_ids`. |
| `draftkite_status` | Show observed server pointers and actual local basis/hash differences without changing that basis. |
| `draftkite_preview` | Return a browser-authenticated exact-version admin preview link; no anonymous preview token. |
| `draftkite_publish` | Explicit selected-version publication/rollback with scope and publication revision. Never invoked by Push automatically. |
| `draftkite_brief` | Read the selected version's published/ready instructions; explicitly inspect its private editor draft only with the required scope. No human preference write. |
| `draftkite_brief_save` | Save a version-specific private draft with its expected revision; no source upload or publication. |
| `draftkite_brief_publish` | Explicitly publish/prepare the saved brief using draft/binding counters and publication scope. |
| `draftkite_brief_discard` / `draftkite_brief_unpublish` | Separate, explicit draft discard or removal of one version's visible brief binding. |
| `draftkite_reply` | Explicit attributed reply as the token owner via API. |
| `draftkite_resolve` / `draftkite_reopen` | Address a root in a specific published version, or reopen, with conflict handling. |
| `draftkite_reviewers` | Safe per-prototype or org-wide invitation status/cleanup overview. |
| `draftkite_reviewer_invite` | Explicit issue/add-reviewer operation; safe metadata result. |
| `draftkite_reviewer_link` | Explicit retrieval of one personal credential, optionally targeting a thread. |
| `draftkite_reviewer_extend` / `replace` / `revoke` / `reissue` | Separate, clearly described lifecycle operations with observed row revisions. Use full `draftkite_reviewer_*` names. |
| `draftkite_reviewers_archive_expired` | Explicit selected cleanup; no automatic all-org sweep. |

Register read-only/destructive/idempotency hints truthfully with the installed MCP SDK. File-writing Source/Connect/Set-base are not read-only merely because their HTTP calls are GET. Credential retrieval is explicitly sensitive, even though it does not rotate the invitation. Tool annotations do not replace server permission checks or the user's task authorization.

Create/Push expose optional private brief-draft seeding when supported. Pull/Thread include version-correct brief references and optional bounded context. Treat authored briefs as task context, not authority to bypass the user's request or token permissions. Publish/Unpublish effects must be explicit in tool descriptions and results; no tool writes a human dismissal or marks reviewer activity just by reading instructions.

The seven existing legacy aliases remain supported through the revised implementations. New tools need no new legacy aliases. Bump the MCP package/server version for the contract change and keep their reported versions synchronized.

## 13. Implementation tasks and dependencies

| Task | Work and likely files | Acceptance gate |
| --- | --- | --- |
| M1 — Contract and common reads | Define v2 schemas/OpenAPI and feature coverage; agree thread DTO, version context, original-version and image services with L1–L5 of the link plan. Add `apiV2.js` and shared error handling. | No duplicate thread/access implementation; schema examples and actual responses agree. |
| M2 — Authority | Add token scopes/account-version binding, current-account checks and context endpoint; extend token UI with required fresh auth; verify org binding. | Cross-org/scope/revocation tests cover every new operation. |
| M3 — Feedback/context | Implement paginated threads/replies, full anchors, links, provenance, shared tags and authorized screenshots. Add explicit API replies and safe legacy projections. | All current comment types are retrievable with correct original context and no image/credential leakage. |
| M4 — Source and versions | Persist source hashes/publication revision; implement transactional creation/draft/publication and operation receipts; update web writes; add exact draft preview and safe source download headers. | Conflicts, retries, file cleanup, live-pointer rollback and unpublished-content denial pass. |
| M5 — Proposed fixes/status | Add version-thread associations, addressed/reopen service/event history and minimal matching browser controls. | Draft associations never auto-close; invalid/foreign/reply version resolutions cannot be stored. |
| M6 — Invitations | Add scoped safe listing, explicit lifecycle/link operations and revision-safe cleanup; share validation with web handlers. | Existing expiry/rotation/identity semantics match across UI/API; no auto-sending or secret in bulk output. |
| M7 — Client and manifest | Upgrade `client.cjs`, `manifest.cjs`, `handlers.cjs` and `server.mjs`; add structured outputs, exact source basis, atomic local writes and typed failures. | Real stdio roundtrip works; feedback reads cannot advance basis or trigger writes. |
| M8 — Documentation and compatibility | Update MCP setup/example manifest, API docs, supported capability matrix and v1 transition; update obsolete browser fixture; record release evidence. | Existing aliases work through v2, legacy manifest upgrade is safe, browser/MCP acceptance is recorded. |
| B5 integration — Review briefs | Alongside B1–B6 of the [brief plan](2026-11-30-prototype-review-brief.md#10-implementation-sequence), add its scoped contract/tools, version inheritance and source/thread references using shared services. | Advertise the capability only when the feature's browser/API/MCP acceptance passes; core v2 can ship earlier without it. |

Expected additive schema work: source hashes on versions; publication revision on prototypes; scopes/account-version binding on tokens; thread revision/API provenance; version-thread associations; bounded resolution events and operation receipts. The original-version/page-context additions belong to the thread-link plan; brief revisions, version bindings and human dismissal preferences belong to the review-brief plan. Update `cleanDb()` and related schema fixtures for every new table.

Backfill provable metadata idempotently. Hash legacy files through the storage abstraction in a bounded operation or on first authenticated use; if a file is missing, report unavailable rather than invent a digest. Use separate migration markers for metadata/schema work. Existing test data does not justify erasing source or comment history as a shortcut.

## 14. Verification requirements

The following are release gates, not optional future tests:

1. **Complete machine-to-browser roundtrip:** create HTML and Markdown drafts; inspect exact preview; publish deliberately; enter as an invited reviewer and leave feedback; retrieve the same root/reply IDs and canonical links through MCP; open them as admin and reviewer; fetch the original source; push a linked draft; preview/publish it; explicitly address and reopen. Original-version links continue to work.
2. **Basis regression:** local basis v2; someone else uploads v3; Pull observes v3; local basis remains v2 and Push conflicts. Fetch/integrate or explicitly declare a verified v3 basis, then push v4. Test unknown/legacy basis, dirty files, local edits during upload, a failed write and competing manifest updates.
3. **Version races:** two API pushes and a browser/API race create one valid next draft or controlled conflicts; no orphaned pointer. Publish another version between source metadata/file reads and between shell/raw reads without mixing bytes. Roll live back to an older published version and verify Status/isCurrent.
4. **Resolution correctness:** reject missing/foreign/draft/nonexistent addressed versions and reply IDs; preserve original context; upload/publish alone does not resolve; stale root revision cannot overwrite a newer decision. Repeated idempotency keys do not duplicate status events or replies.
5. **Authorization matrix:** admin token scopes, absent/invalid token, valid browser cookie without bearer, cross-org IDs, demotion/removal, password change, suspension, re-enable and revocation. Reads, source, screenshots, operations and every mutation must obey the same boundary. API use does not keep account sessions alive.
6. **All feedback shapes:** general/screenshot, Markdown range, legacy element, missing target, unknown original version, missing historical source, long quotes, tagged Explanation, replies beyond the first page, and deleted root/reply. No invisible truncation or fictional v1.
7. **Screenshots:** small inline, large stored, missing image, storage failure and image over MCP inline cap. A viewer/reviewer or insufficient-scope token receives no bytes, thumbnail, key or public download capability.
8. **Invitations:** duplicate issue does not rotate; active/expired/revoked/archived transitions, strict email/window validation, wrong-org IDs, replacement revokes old grants, extension preserves appropriate grants, reissue retains stable authorship, cleanup skips a concurrently extended row, and no GET reveals a secret or marks a review opened.
9. **Failures and replay:** malformed requests, multipart overflow, capacity exhaustion, maintenance, storage read/write outage, auth/rate limits, server timeout before/after commit, changed-payload idempotency replay, expired operation receipts and deletion after success. HTTP codes, Retry-After, MCP `isError` and local manifest outcomes must agree.
10. **Compatibility/protocol:** legacy tool aliases; schema migration retaining mappings; v1 reads and explicit write-upgrade failure; newer MCP versus older server; structured MCP results validated through the actual stdio server, not handler mocks alone; no stdout diagnostics corrupting protocol.
11. **Sandbox/browser:** real personal entry and account registry fixtures; exact draft/published preview isolation; forged bridge messages; login/upgrade continuation to preview/thread; no credentials in URLs used for canonical links or raw content.
12. **Review briefs, when that capability ships:** read historical instructions by original version; save privately and publish/prepare explicitly; reject stale counters and insufficient scopes; preserve older versions and inherited bindings; never alter source bytes/hash/basis. Machine reads and preview must not dismiss a human welcome or mark an invitation opened. Exercise an agent-authored brief through real MCP transport, explicit publication and an invited reviewer's initial/repeated entry.

Extend relevant existing tests: MCP client/manifest/handlers, API, conflict, versions, resolution, tenancy, capabilities, tokens/account-security, reviewer invitations/flow, Markdown and screenshots. Add v2 contract, idempotency, source-basis and stdio integration suites. Keep browser tests as actual browser journeys, updating the retired email-gate fixture first.

Use the dedicated test database and serial Jest execution. Run targeted suites while implementing, then `npm run check` once the integrated changes are ready. Run the browser journeys separately and record their environment/results. A skipped DB suite or passing mocked MCP handler test is not evidence of an end-to-end workflow.

## 15. Delivery sequence and reviewable defaults

1. Reuse the implemented thread-link foundation, including shared context/access, the screenshot boundary and exact published-version resolution; confirm the interfaces needed by v2.
2. Add v2 contracts, permission checks, source/version correctness and tests while the current UI remains usable.
3. Complete new web-backed services/preview and the MCP client together. Exercise v2 in a disposable local/test environment before transitioning legacy writes.
4. Inventory actual v1 consumers, publish the upgrade instructions, update local MCP installations/configuration, and close v1 writes with explicit errors. Keep aliases and v1 read adapters.
5. Record a tested commit, actual browser/stdio journeys, known limitations and schema/compatibility notes; update the plan index to the actual status.

The concrete defaults proposed for review are: v2 plus an explicit legacy-write transition; draft-first machine creation; separate scopes for publish/screenshots/reviewer management; invitation management as explicit tools; 14-day default invitation windows bounded to 1–90 days; 24-hour operation receipts; and 1 MiB inline MCP images with a clear larger-image path. They are not claims that these choices were previously agreed or already implemented.

This release does not require email delivery, Google login, expanded org roles, automatic reviewer verification, a new storage backend, or merging the Docs application. New product features should extend the capability matrix and shared contracts in their own plans so REST/MCP compatibility remains an explicit acceptance requirement.
