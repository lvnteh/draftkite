# Draftkite — reliable links to feedback threads

> **Status (2026-11-30): Implemented — completion confirmed by the user.**
> **Implementation record:** Thread routes, shared access/context services, SDK changes and thread-link tests are present in the current working tree. Application/browser tests and deployment were not reverified for this documentation move.
> **Planning baseline:** Commit `a62b99b` and the pre-implementation working tree inspected when this plan was written.
> **Outcome:** A copied thread link opens the correct prototype, its original version, and the discussion, after the visitor proves their existing access.
> [Plan index](../README.md) · [Companion API/MCP plan](../planned/2026-11-30-api-mcp-workflow-parity.md)

The implementation status above takes precedence over the original planning language below. Requirements, pre-implementation findings and acceptance criteria are retained as the implementation record.

## 1. Scope and decisions

Implement links for every current Draftkite feedback type: HTML screenshot/general comments, uploaded Markdown selection comments, legacy element comments, and replies. The link must work for an authenticated same-org admin or viewer and for a reviewer with a personal-invitation grant.

**A thread link identifies a destination; it never grants access.** It contains no invitation secret, API token, email address, or session identifier. Someone without access still needs account membership or their own personal invitation. Typing an email alone remains insufficient, and the matching-email invitation gate does not establish inbox ownership.

The guaranteed destination is the original prototype version and discussion. Arbitrary HTML application state, such as an open modal or completed form, cannot generally be reconstructed from a link. When that state is unavailable, show the discussion and permitted saved context with an honest explanation.

Keep HTML in its opaque-origin sandbox and retain existing screenshot visibility: captured images are for same-org admins and separately authorized admin tooling. This work does not introduce a public screenshot URL.

The separate GitHub-backed Docs application is excluded. Review briefs, notifications, a complete feedback-verification lifecycle, and general comment-draft persistence remain separate work. Preserve an in-progress composer when opening a thread within the current review surface, but do not turn this into the full draft-recovery project.

## 2. Pre-implementation findings

| Source at planning time | Finding and consequence |
| --- | --- |
| [Admin detail](../../../../src/views/admin-prototype-detail.html) | The View action exists only for element comments and builds a general share URL with `?focus=<id>`. It omits the original version. Current HTML comments are general comments, so they do not receive this action. |
| [Review SDK](../../../../public/sdk/feedback.js) | `focusPin()` waits for a rendered element pin. It cannot reliably open general/screenshot threads or a Markdown thread whose highlighted text is missing. |
| [Member delivery](../../../../src/routes/delivery.js) and [member-open handler](../../../../src/routes/admin.js) | Member delivery still depends on one session `prototypeId` populated by Open. Opening another prototype replaces that field. Direct thread access must resolve membership against the requested prototype instead. |
| [Personal delivery](../../../../src/routes/review.js) | Invitation entry always redirects to the plain review view, losing a thread destination. Its per-prototype reviewer grants already support multiple prototypes and must be preserved. |
| [Account login](../../../../src/routes/admin.js) | Continuations recognize only old share URLs and org-invite acceptance. A single session continuation also allows different tabs to overwrite each other's destination. |
| [Delivery](../../../../src/routes/delivery.js), [personal delivery](../../../../src/routes/review.js), and [annotations](../../../../src/services/annotations.js) | Unknown/draft versions can fall back or redirect to the live version. That is unacceptable for a link promising historical context. Live HTML shell URLs also omit an explicit raw-file version when the original request omitted one; publishing between the shell and iframe requests can mix versions. |
| [Admin preview](../../../../src/routes/admin.js) | File selection uses the live pointer while annotations can use a separately requested version. The preview can show historical comments against current content. |
| [SDK page identity](../../../../public/sdk/feedback.js) | Page matching includes delivery paths and query parameters. Two invitations to the same content, or adding `focus`/`version`, can change the apparent page identity. |
| [Schema](../../../../src/db.js) | Version deletion sets `comments.version_id` to null. Null is also used by older rows. A null value is not reliable evidence that a thread belongs to v1. |
| [Screenshot routes/serialization](../../../../src/routes/admin.js) | The admin list includes inline screenshot bytes for org viewers, and image routes use an org-member guard without an additional admin-role check. Close this gap before reusing screenshot context in a common thread surface. |
| [Browser sandbox test](../../../../tests/browser/sandbox-isolation.browser.js) | Its fixture still enters via the retired general email gate. Update that prerequisite before using this runner as acceptance evidence. |

## 3. Canonical URL and identity

Use these routes:

~~~text
/prototypes/:prototypeId/threads/:rootCommentId
/prototypes/:prototypeId/threads/:rootCommentId?reply=:replyId
~~~

The root comment ID is the thread ID; no second thread table or duplicate identity is needed. The server derives the original version from persisted thread context. A caller cannot move an annotation to a different version by changing a query parameter.

- An input comment ID that identifies a reply can normalize to its actual root and add the reply parameter, after authorization and prototype checks.
- A requested reply must belong to that root and prototype to be selected. If it is missing or mismatched, open the authorized root with the same generic reply-unavailable notice. Never expose an unrelated reply or distinguish a foreign reply from a deleted one.
- Editing text, resolving/reopening, publishing another version, replacing an invitation, or renaming an org/prototype does not change the URL.
- Deleted roots/prototypes produce an unavailable state. Never silently open the current prototype as if it were the requested thread.
- Invalid identifiers and duplicate/unrecognized navigation parameters receive a controlled response. Use complete identifier and positive-integer validation, not permissive `parseInt()` coercion.
- Build absolute URLs from the validated application base URL. Do not trust an arbitrary Host or forwarded-host header. Store relative paths in domain objects where possible.
- Use `Cache-Control: no-store` and `Referrer-Policy: no-referrer` on destination, entry, and error responses. Anonymous responses disclose no prototype name, thread text, version list, reviewer email, or screenshot metadata.

The URL does not include an invitation ID. It stays useful to different authorized participants and after credential rotation. An invitation may carry a validated `next` pointing to this URL, but that does not turn the canonical URL into a credential.

## 4. Shared access and context resolution

Introduce a shared service, proposed as `src/services/reviewAccess.js`, by extracting the relevant actor resolution from the cookie feedback API. Use it for canonical thread pages, member and invitation delivery, raw HTML delivery, and cookie thread reads.

Resolution order:

1. Validate the account session, including idle/absolute expiry, credential version, suspension, and full-session purpose; resolve membership in the prototype's actual org.
2. Otherwise validate the independent personal reviewer grant for that exact prototype, including invitation expiry/status, credential version, and effective access.
3. Retain a genuine legacy reviewer grant only for the existing compatibility period. Account-derived member fields must never fall through as an independent legacy grant after the account expires or membership is removed.

Account membership takes precedence when both account and reviewer credentials exist. A valid independent reviewer grant can still authorize its own review after account membership is lost, according to the existing invitation rules. A matching email by itself cannot do so.

The active org in another tab is a navigation preference, not an authorization input. These reads must not switch the account's active org or replace another prototype's reviewer grant. Account logout retains its existing behavior of clearing reviewer state; this plan does not change account/reviewer lifetimes.

| Visitor | Thread/read behavior |
| --- | --- |
| Same-org admin, valid account | Open published thread; show admin-permitted context. |
| Same-org viewer, valid account | Open published thread and replies; no admin-only image bytes or controls. |
| Valid invited reviewer | Open published thread for that prototype, under their own stable invitation identity. |
| Member of another org | Membership grants no access; a separate valid invitation can still qualify. |
| Expired/revoked account or reviewer credential | Re-entry needed; preserve destination without retaining authority. |
| Anonymous visitor | Generic entry page with account sign-in and personal-invitation entry options. |
| API bearer token in a browser URL | Never accepted. API/MCP returns this link for a human's browser authentication. |

For each authorized request, scope the root, reply, version, and image to the same prototype. Recheck access on the shell, raw content, thread JSON, replies, and image routes. No shared cache may bypass these checks.

## 5. Preserve the destination through entry

### Account sign-in and signup

Create a shared continuation parser with explicit allowed route shapes. Add canonical thread URLs, including an optional reply, to the existing legitimate org-invite destinations. Retain supported historical share-link forms through an exact parser rather than a loose prefix match.

Carry the validated destination per form/URL through sign-in, sign-up, validation failures, the login/signup cross-links, and a required password-upgrade step. Revalidate it on every transition. Use a form's own continuation instead of a shared last-written `req.session.continuation`. Session rotation must retain the submitted destination without retaining stale identity. Consume legacy session continuation only as a compatibility fallback when no per-request continuation exists, then clear it.

Only application-local, recognized paths are allowed: reject absolute or protocol-relative URLs, backslashes, control characters, encoded bypasses, repeated parameters, and invitation-secret paths as return destinations. Construct redirects from parsed fields, not the original string. Landing on a valid destination still requires fresh authorization; a zero-org account does not automatically join the prototype's org.

### Personal invitation

The generic thread entry page offers a field to use the personal invitation URL the reviewer already received. This avoids asking someone to find the original thread again after opening an invitation elsewhere.

- Proposed endpoint: `POST /prototypes/:prototypeId/threads/:threadId/entry`. Protect it with reviewer-session CSRF, same-origin checks, bounded input, and an entry rate limit. Add its prefix to the storage-maintenance write guard.
- Accept only the configured application's exact personal-invitation URL shape. Parse locally; never fetch a supplied URL. Do not store/log the pasted secret or render it in errors.
- Validate the invitation credential and require its prototype to match the requested destination. Pass a normalized `next` into the existing matching-email gate. This step does not establish a grant or mark the invitation opened.
- Carry `next` in the gate form and its error redisplays. After a successful email POST, establish the normal grant, then redirect to the clean canonical thread URL and reauthorize it.
- GET/HEAD/scanner visits must not establish grants, consume invitations, or mark first-opened. Maintain the current scanner-safe behavior.
- If a reviewer instead opens their invitation in another tab, provide a Continue action on the original thread page that retries authorization. Do not poll a credential endpoint or automatically infer an invitation from an email.
- Invalid, expired, revoked, archived, or wrong-prototype invitations show a generic recovery message. Link replacement never changes the destination URL, but an old secret or grant remains invalid.

Use per-request `next` values for two concurrent thread-entry flows. Do not create another single global pending-thread field.

## 6. Pin content and annotations to one version

Introduce one strict version-context resolver used by both delivery paths and the existing admin preview. It returns the selected version's ID, number, filename, content type, availability, and current-publication relationship from one consistent database context.

- A normal live entry resolves the pointer once. Stamp that number into the SDK and **always** into the iframe/raw URL, including when the visitor omitted a version parameter. Subsequent publishing must not change the bytes under an already-rendered shell.
- A thread entry derives its context from the root. Content, annotation queries, replies, and subsequent comment writes use that context.
- An explicit unavailable/invalid/draft version must not fall back to live content. Reviewers only see published versions. Existing published versions remain readable after rollback to another live version.
- Admin preview must load the exact requested published version now. The companion plan adds authorized draft preview using the same resolver and sandbox rules.
- A prototype with no published version has no public/member review fallback to `prototypes.filename`. This is required for the companion plan's draft-first API creation.
- Root comments are immutable in their original version association. Replies inherit their root's context; body-supplied version fields cannot move them.

Add `comments.original_version_number` and an immutable `original_version_id` snapshot for roots, populated from the validated version at creation and backfilled only where an existing version join proves the identity. The snapshot ID is historical metadata, not a cascading FK; keep both values after `version_id` becomes null. Resolve the original row by ID plus prototype and number, never by number alone: deletion followed by accidental number reuse must not attach a thread to different bytes. Replies derive this information from the root; do not invent an independent original version.

For legacy roots with unprovable version history, return `originalVersion: null` and `contextAvailability: legacy_unknown`. Open a discussion-only view with that explanation. If a known historical version/file is missing, use `version_missing`/`content_missing` and preserve the discussion. Offer current content as a separately labelled navigation action, never as the historical context.

Do not bulk assign unknown roots to v1, and do not treat a historical file's current content hash as proof of the comment's original version.

## 7. Open the discussion independently of an anchor

Provide one thread-opening operation in the SDK, for example `openThread(threadId, { replyId })`. It loads the requested thread independently of page filters or the first page of a comment list, expands the correct sidebar section, renders all supported comment types, and focuses the requested discussion/reply.

The thread remains readable when:

- an HTML comment has no live DOM pin;
- a screenshot was never captured, failed to save, or is unavailable to this role;
- a Markdown quote cannot be located;
- a legacy target is hidden, absent, or on another screen;
- replies are paginated and the target reply is beyond the first page.

For located Markdown/legacy targets, highlight/scroll as a secondary enhancement. Use bounded work and a clear fallback; opening the discussion must not depend on a pin eventually appearing. Do not send thread bodies, credentials, screenshots, or authenticated commands into the untrusted HTML frame.

Expose real Copy thread link/Open thread actions in all root/reply surfaces, including the admin table, screenshot context panel, general comment list, and Markdown discussion. A reply link uses the same root path plus its reply ID. Support keyboard activation, focus return, and an accessible announcement that identifies the opened thread and version. Keep target focus stable after replies refresh; do not repeatedly steal focus on each fetch.

Do not silently switch an open thread to a newer version. If the visitor chooses another version, leave the original discussion context explicitly or navigate to that version's normal review view with the thread parameter cleared.

## 8. Separate page context from delivery URLs

Add a normalized, optional page-context value for root comments, proposed as `page_context JSONB`. Represent a prototype's internal path/query/hash independently of `/p/...`, `/review/...`, and canonical thread wrapper routes. Strip Draftkite navigation parameters, including version/thread/focus/reply and invitation credentials. Keep meaningful prototype routing parameters.

Use one normalization contract for capture, browser filtering, canonical-thread output, and the API/MCP serializer. Legacy `page_url` remains a compatibility field; derive context only for recognized delivery URL shapes. Unknown/external values become an unavailable context hint, not a redirect or fetch target. Do not guess that arbitrary query parameters are safe to discard.

For supported hash navigation, an explicit Open recorded screen action can construct a URL against the already-authorized, version-pinned raw endpoint. Validate/encode the recorded hash and retain the sandbox. Other state receives a human-readable location hint; automatic interaction replay and generic state adapters are out of scope.

## 9. Shared thread API contract

The common thread service owns root/reply lookup, original-version context, normalized page context, and canonical link generation. Cookie and bearer transports apply their own authorization and response projection.

Proposed cookie endpoint:

~~~text
GET /api/prototypes/:prototypeId/threads/:threadId?reply=:replyId
GET /api/prototypes/:prototypeId/threads/:threadId/replies?cursor=:cursor
GET /api/prototypes/:prototypeId/threads/:threadId/context
GET /api/prototypes/:prototypeId/threads/:threadId/screenshot
~~~

Return IDs, complete root text, stable author provenance, original-version metadata, tag, optional range anchor, available replies, reply pagination, canonical root/reply URLs, and role-appropriate capabilities. Include an explicitly requested reply even when it is outside the initial page. The companion plan defines the matching bearer DTO and pagination limits.

Never expose storage keys, screenshot data URLs, invitation secrets, or token hashes in a general thread response. The context read projects image metadata only for same-org admins; the screenshot read requires that same authority and returns bytes separately. Correct the existing member-readable screenshot endpoints and remove inline image bytes from viewer responses, including retained legacy admin routes. Authorized admin context can use inline-stored or file-stored captures through one image service.

Keep existing comment list fields compatible during transition. Add canonical links to existing create/list/reply responses where practical so clients do not reassemble them. Preserve server-derived authorship and the five-minute own-edit rules.

## 10. Implementation sequence and ownership

| Task | Work and likely files | Completion evidence |
| --- | --- | --- |
| L1 — Shared context | Add review-access, thread-query/link, continuation, and page-context services; add proven original-version backfill in `src/db.js`. Extract logic from `api.js` without widening permissions. | Root/reply/prototype consistency, legacy-null, membership and grant tests pass. |
| L2 — Delivery correctness | Refactor `delivery.js`/`review.js` and member Open to validate access per requested prototype; pin shell/raw/SDK to one version. Correct historical admin preview. | Two member tabs remain independent; publish-between-shell-and-raw still serves the selected bytes; no draft/live fallback. |
| L3 — Canonical routes and entry | Add proposed `src/routes/threads.js`; mount it in `server.js`; wire per-form continuations through auth/upgrade and reviewer entry templates; cover maintenance and entry rate limiting. | Auth failures, session rotation, invitation entry and two-tab continuations preserve the correct destination. |
| L4 — SDK and admin actions | Implement type-independent thread opening and target reply loading; add Copy/Open actions to all relevant surfaces; use normalized page identity. | General, screenshot, range and unavailable-anchor threads all open visibly. |
| L5 — Screenshot boundary | Add a shared image-access service/projection; close viewer access to inline bytes and image routes. The API/MCP plan reuses this service. | Viewer/reviewer denial plus same-org admin reads for small-inline and large-stored images. |
| L6 — Compatibility and acceptance | Adapt supported legacy `focus`/`comment` links to the canonical resolver; update the old browser fixture and add link journeys; document URL behavior. | Browser and HTTP matrix below is recorded; index reflects actual delivery status. |

The API/MCP plan owns new bearer routes, machine schemas, token capabilities, source synchronization, draft preview, version mutations, and proposed-change associations. This plan owns canonical URLs, browser entry/navigation, published context resolution, and shared thread/image reads. Agree service interfaces before parallel implementation; do not implement a second resolver in the MCP client.

## 11. Required acceptance coverage

| Scenario | Required result |
| --- | --- |
| Copy every supported root type and a reply | Fresh navigation opens the right prototype, original version and expanded discussion; reply focus works beyond the first page. |
| Publish v3 after commenting on v2; later roll live back to v1 | The v2 thread link continues to serve v2 and its thread. |
| Publish between HTML shell and raw fetch | Shell, raw bytes, SDK annotation context and subsequent post agree on one version. |
| Authenticated admin/viewer belongs to A and B, active org is B, link targets A | Current membership in A decides access; no active-org switch or cross-org leak. |
| Member has two prototypes open | Neither tab overwrites the other's delivery authorization. |
| Logged-out account needs sign-in, signup, or password upgrade | Destination survives errors/rotation; signup does not grant membership. |
| Two tabs enter different thread links | Each form completes to its own destination; the last opened form cannot hijack both. |
| Reviewer has two prototype grants | Both canonical links work; signout/revocation affects only the relevant grant under existing rules. |
| Personal invitation entered from a thread destination | Matching-email POST returns to that thread; GET/HEAD alone never grants access or marks opened. |
| Invitation replaced/revoked/expired/archived | Next protected read rejects the stale grant; renewed legitimate access can use the same canonical thread URL. |
| Removed/suspended/expired account with stale member fields | Fields cannot revive account access through the legacy reviewer fallback. |
| Wrong-org prototype/thread/reply/image IDs or offsite next/URL input | No data leak, open redirect, external fetch, or capability bypass. |
| Requested historical version missing, its number reused, or original unknown | Discussion-only state explains the limit; current or unrelated bytes are not substituted. |
| Deleted root/prototype or deleted reply | Root/prototype is unavailable; a deleted reply retains the authorized root with an explanation. |
| Screenshot under admin, viewer, reviewer and bearer identities | Shared policy is enforced for inline and stored images and all old/new endpoints. |
| Lost Markdown anchor / hidden legacy target / HTML state absent | Discussion and replies are usable without reconstructing the live target. |
| Same internal screen reached through two invitations or a permalink | Page identity is consistent and Draftkite routing parameters do not hide the target thread. |
| Forged frame messages or arbitrary HTML | Sandbox isolation and mutation-origin protections remain intact. |

Extend the existing tenancy, capability, annotation, version, reviewer-flow, screenshot, and sandbox suites. Add focused `thread-links` and continuation tests. Use the dedicated test database and serial Jest execution; this repository's parallel command does not provide isolated databases per worker.

After implementation, run relevant focused suites, then `npm run check` once. Update and run the standalone browser sandbox runner, and add a browser thread-link runner using the same supported browser setup. Its account fixtures must include the authoritative session registry, and reviewer fixtures must use personal invitations. Record missing browser prerequisites as unverified checks rather than treating Jest alone as browser evidence.

## 12. Delivery and review notes

Ship shared correctness/access changes before changing every Copy/Open action. Retain old supported URLs as adapters; do not remove them as part of this release. Schema changes are additive, and backfills must preserve comments without provable version history.

A completed release record must identify the tested commit, focused/full test results, browser journeys, and any remaining context limitations. This document is retained in `implemented/` following the user's completion confirmation on 2026-11-30.

The principal product choice proposed here is a **secret-free canonical thread link plus an explicit personal-invitation entry option**. This fits manual sharing while keeping access issuance and navigation separate.
