# Plan — Rename ProtoLab → DraftKite

> **Status (2026-11-30): Implemented in code.**
> **Evidence:** Commit `567d816`: brand rename, option 2A compatibility shims, and option 3B dual-read comment markers.
> **Current scope:** External domain/repository/project renames and removal of legacy aliases are separate, optional follow-ups. Docs codec changes are recorded history, not future Draftkite scope.
> [Plan index](../README.md). The dated status note takes precedence over the original task list.

**Date:** 2026-11-30
**Implemented choices:** Tier 1 brand rename; **2A** machine rename with
compatibility shims; **3B** new comment markers with both old/new markers read.
The options below are retained as the decision record. Tier 3 concerns the
separate Docs application's historical codec change, not future Draftkite work.
**Why:** `protolab.*` domain is taken; rebranding the app to **DraftKite**.

## The rename has THREE tiers with very different risk. Survey (live code only,
excluding node_modules/.git/.claude worktrees/historical plans):

| Tier | Strings | Live count | Risk |
|---|---|---|---|
| 1. Brand/display | `ProtoLab`, `Proto Share` | 53 | None — cosmetic |
| 2. Machine contract | `protoshare`, `PROTOSHARE`, `.protoshare.json`, MCP tool names, npm names, User-Agent | 64 | **Breaking** — external configs, user files, npm |
| 3. Data format | `<!-- protoshare:v1 ... -->` marker in GitHub comment bodies | 2 (codec) | **Breaking** — decodes feedback ALREADY posted |

---

## Tier 1 — Brand/display strings (SAFE, do unconditionally)
Replace user-visible "ProtoLab" and "Proto Share" → **DraftKite** across:
- HTML views: titles, topbars, logos, landing page (`src/views/*.html`,
  including the `<title>…ProtoLab (Beta!)</title>` and the purple-bar wordmark).
- Server banner `Proto Share running on …` (`src/server.js`).
- Comments/doc prose that are purely descriptive.
- The landing page copy, signup/login subtitles, invite page header.
Keep the "(Beta!)" suffix unless you say otherwise.

### Wordmark / logo
The views use a text wordmark + a paper-plane-ish SVG icon (good luck — a *kite*
would fit the new name). Decision: keep the current SVG or swap for a kite?
Default: keep the SVG for now (pure rename), revisit the glyph later.

---

## Tier 2 — Machine contract (option 2A implemented)
These are consumed OUTSIDE this repo; renaming breaks installed integrations:
- **Env vars** `PROTOSHARE_TOKEN`, `PROTOSHARE_MANIFEST` — set in users'
  `claude mcp add` configs and shells. (We saw `admin-members.html` even tells
  users to store `PROTOSHARE_TOKEN` in their `.env`.)
- **Manifest file** `.protoshare.json` (+ `.protoshare.example.json`) — committed
  in users' OWN prototype repos.
- **MCP tool names** `protoshare_list/pull/source/push/publish/status/resolve` —
  saved in agent configs; renaming changes the tool surface.
- **npm package** `proto-share` (root), `protoshare-mcp` (mcp) + its `bin`.
- **User-Agent** `protoshare-docs` (GitHub API calls).

**Who actually depends on this today?** Only YOU (single real user) + your own
MCP setup. So the blast radius is small IF you're willing to update your local
MCP config + any `.protoshare.json` you've committed. 

**Options:**
- **(2A) Full rename** `protoshare`→`draftkite` everywhere, incl. env vars
  (`DRAFTKITE_TOKEN`…), manifest `.draftkite.json`, tool names `draftkite_*`,
  packages. Cleanest end state. Requires: you re-run `claude mcp add` with the
  new env var names, rename any committed `.protoshare.json`→`.draftkite.json`,
  and regenerate nothing (tokens are unaffected — they're opaque secrets).
  I'll add **backward-compat shims** so old names keep working during transition:
  read `DRAFTKITE_TOKEN` || `PROTOSHARE_TOKEN`; accept `.draftkite.json` ||
  `.protoshare.json`; keep old tool names as hidden aliases. Shims removed later.
- **(2B) Leave tier 2 as-is.** Rename only the brand; the MCP protocol keeps the
  `protoshare` identifier internally. Zero integration breakage, but the internal
  name stays "protoshare" forever (slightly inconsistent, invisible to end users).
- **(2C) Full rename, NO shims.** Simplest code, but your MCP client breaks until
  you update its config in the same sitting.

**Recommendation: 2A** (full rename WITH shims) — clean target, nothing breaks
mid-flight, shims dropped once you've migrated your config.

---

## Tier 3 — Data-format marker (option 3B implemented; Docs history)
`ghCommentCodec.js` writes `<!-- protoshare:v1 {json} -->` into GitHub comment
bodies and decodes with `MARKER_RE = /protoshare:v1/`. Comments ALREADY posted to
GitHub carry the `protoshare:v1` marker. If we change the marker string:
- New comments get `draftkite:v1`; OLD comments still say `protoshare:v1`.
- A naive rename of the regex would make the decoder STOP recognizing every
  existing comment → published feedback history decodes as plain notes (loses
  kind/anchor/tag). **Data-visible regression.**

**Options:**
- **(3A) Keep `protoshare:v1` as the wire marker forever.** It's an internal
  format token users never see. Zero history risk. Add a code comment explaining
  the name is legacy-by-design. **Recommended.**
- **(3B) Introduce `draftkite:v1` for NEW writes, DECODE BOTH** (`protoshare:v1`
  || `draftkite:v1`). Clean new writes, no history loss, but permanent dual-read
  code. Acceptable if you want the new name on the wire.
- **(3C) Migrate:** rewrite every existing GitHub comment body to the new marker.
  Most invasive (mutates external data via the GitHub API); not worth it for a
  cosmetic token. **Not recommended.**

**Recommendation: 3A** — the marker is invisible plumbing; renaming it buys
nothing and risks history.

---

## Infra / external identifiers (out of code, your call, I can do with approval)
- **GitHub repo** `lvnteh/protolab-` → rename to `draftkite` (GitHub auto-
  redirects the old URL; I update the `origin` remote). Low risk.
- **Railway project** named "ProtoLab" + service "ProtoLab" → rename in Railway
  (display only; service IDs unchanged, so `DATABASE_URL`/refs unaffected).
- **Public URL** `protolab-production.up.railway.app` — changing the Railway
  service name does NOT auto-change the generated domain; a new domain would be a
  separate step (and would break the current bookmark). Recommend: leave the URL,
  or attach a custom `draftkite.*` domain later (ties into the email-domain
  decision).
- **`EMAIL_FROM` / sender**, `BASE_URL` — unaffected by the rename unless you
  move to a `draftkite` domain.

## Org data note
There is an org literally named **"Default Organization"** and the EMS org in the
DB — those are DATA, not brand strings. The rename does NOT touch org names.
(Earlier you said nvm on the Default Org; flagging so the rename doesn't
accidentally rewrite DB content — it won't; this is a code/string rename only.)

## Original execution order (code work delivered)
1. Tier 1 brand strings (bulk, reviewed per file for false positives).
2. Tier 2 per the chosen option (+ shims if 2A).
3. Tier 3 per the chosen option (default: leave marker).
4. Update tests that assert on the old strings (titles, banner, MCP tool names).
5. `package.json` name(s), README, DEPLOYMENT.md.
6. Run full suite + lint. Nothing committed/pushed without your say-so.
7. (Optional, separate) infra renames: GitHub repo, Railway display names.

## Explicitly NOT done without separate approval
- Changing the public Railway URL (breaks the live bookmark).
- Rewriting historical GitHub comment markers (3C).
- Renaming the GitHub repo / Railway project (infra — I'll ask before each).
- Committing or pushing.
