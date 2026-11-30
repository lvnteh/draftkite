# draftkite-mcp

A local stdio [MCP](https://modelcontextprotocol.io) server that lets Claude Code
pull feedback from, and push versioned updates to, a deployed DraftKite
prototype — without leaving your editor. It is a thin client over the deployed
`/api/v1` REST surface; every rule is enforced server-side.

## Setup

1. **Install deps** (once):
   ```bash
   cd mcp && npm install
   ```
2. **Generate an API token** in the DraftKite admin UI → *API Tokens* → *Generate*.
   Copy it (shown once).
3. **Create a manifest** in your prototype repo. Copy `.draftkite.example.json`
   to `.draftkite.json` and fill in `remote` and each prototype `id`
   (from `draftkite_list` or the admin URL). The manifest is safe to commit —
   the token is NOT stored in it.
4. **Register with Claude Code** (in your prototype repo). Export the token
   first so it does not land in your shell history or the process list:
   ```bash
   read -rs DRAFTKITE_TOKEN && export DRAFTKITE_TOKEN   # paste token, not echoed

   claude mcp add draftkite -- env \
     DRAFTKITE_TOKEN=$DRAFTKITE_TOKEN \
     DRAFTKITE_MANIFEST=$PWD/.draftkite.json \
     node /absolute/path/to/draftkite/mcp/server.mjs
   ```
   > Don't paste the token literally on the `claude mcp add` line — it would be
   > saved to your shell history and be visible via `ps`. Export it first (as
   > above) or keep it in a git-ignored `.env` you source.

## Tools

| Tool | Purpose |
|------|---------|
| `draftkite_connect` | Validate remote/org/token and show scopes (no mutation) |
| `draftkite_list` | List prototypes this token can access |
| `draftkite_pull` | Fetch feedback threads (default: open) with IDs, links, pagination |
| `draftkite_thread` | Full detail for one thread: replies, anchor, original context |
| `draftkite_source` | Inspect or download an exact source version (`mode:write` overwrites the mapped file and records the basis) |
| `draftkite_set_base` | Declare a verified remote version/hash as the source basis after integrating changes |
| `draftkite_push` | Upload the local file as a draft with explicit source-basis preconditions |
| `draftkite_status` | Local basis vs. observed remote pointers |
| `draftkite_preview` | Authenticated admin preview link for an exact version |
| `draftkite_publish` | Explicitly publish/roll back a selected version |
| `draftkite_reply` | Add an attributed reply to a thread as the token owner |
| `draftkite_resolve` / `draftkite_reopen` | Address a thread in a published version, or reopen it |
| `draftkite_reviewers` | List reviewer-invitation statuses (never reveals links) |
| `draftkite_reviewer_link` | Retrieve one personal invitation link (**sensitive** — a credential) |
| `draftkite_brief` | Read a version's published review brief, or its editor draft (`draft:true`) |
| `draftkite_brief_save` | Save a version's private review-brief draft (never shows a reviewer welcome) |
| `draftkite_brief_publish` | Publish/prepare the saved brief draft for a version |
| `draftkite_brief_discard` / `draftkite_brief_unpublish` | Discard the draft / remove the published brief from one version |

### Review brief

A **review brief** is an admin-authored welcome panel bound to an exact source
version. Reviewers see it on their first normal view of that version and can
reopen it from the sidebar; a published update re-presents it once. Agents can
propose wording (`draftkite_brief_save`) and, with `prototypes:publish` scope,
publish it (`draftkite_brief_publish`) — but **reading a brief or pulling
feedback never suppresses a human reviewer's welcome**, and there is no bearer
route to dismiss it on a reviewer's behalf. Brief updates do not advance a
source-file basis or trigger a source upload; they use independent revision
counters. New source versions inherit the published brief of their declared
source base.

## Environment

| Var | Required | Default | Meaning |
|-----|----------|---------|---------|
| `DRAFTKITE_TOKEN` | yes | — | API token (`id.secret`) from the admin panel |
| `DRAFTKITE_MANIFEST` | no | `./.draftkite.json` | Path to the manifest |

The `remote` base URL comes from the manifest, not the environment.

## Legacy names (back-compat during the ProtoShare → DraftKite rename)

The old identifiers still work so an existing setup keeps running until you
migrate it; they will be removed in a future release:

- Env vars `PROTOSHARE_TOKEN` / `PROTOSHARE_MANIFEST` are still read (the new
  `DRAFTKITE_*` names take precedence).
- A pre-existing `.protoshare.json` manifest is used if no `.draftkite.json` is
  present.
- The `protoshare_*` tool names are registered as deprecated aliases of the
  `draftkite_*` tools.
