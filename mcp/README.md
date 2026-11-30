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
| `draftkite_list` | List prototypes this token can access |
| `draftkite_pull` | Fetch comments + replies + explanations |
| `draftkite_source` | Download published/specific HTML (writes to the local file) |
| `draftkite_push` | Upload the local file as a draft |
| `draftkite_publish` | Promote a draft to live |
| `draftkite_status` | Local vs remote version summary |
| `draftkite_resolve` | Mark a comment resolved in a version so future pulls surface only open feedback |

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
