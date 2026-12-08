# draftkite-mcp

A local stdio [MCP](https://modelcontextprotocol.io) server that lets a coding
agent (e.g. Claude Code) **read** a DraftKite prototype's feedback: every
comment thread, its replies, and the attached screenshots. It is read-only —
uploading, publishing, replying and reviewer management happen in the
DraftKite web UI.

## Setup

1. **Install deps** (once, Node 22+):
   ```bash
   cd mcp && npm install
   ```
2. **Create an API token** in DraftKite → *Settings* → *API tokens*. Copy it —
   it is shown once. Only org admins can create tokens; a token stops working if
   you lose admin rights or change your password.
3. **Register with Claude Code.** Read the token into an env var first so it
   doesn't land in shell history:
   ```bash
   read -rs DRAFTKITE_TOKEN && export DRAFTKITE_TOKEN   # paste, not echoed

   claude mcp add draftkite \
     -e DRAFTKITE_URL=https://your-draftkite.up.railway.app \
     -e DRAFTKITE_TOKEN="$DRAFTKITE_TOKEN" \
     -- node /absolute/path/to/protolab/mcp/server.mjs
   ```
4. In Claude Code, ask e.g. *"Use draftkite to fetch all comments on the
   checkout prototype and show me the screenshots for the open ones."*

## Tools

| Tool | Purpose |
|------|---------|
| `draftkite_connect` | Check the connection; shows the account and org the token acts as |
| `draftkite_list` | List prototypes (ids, versions) |
| `draftkite_comments` | **All** comment threads for a prototype (every page). `state`: `open` / `addressed` / `all` (default). `include_replies: true` also fetches replies |
| `draftkite_thread` | One thread in full, with replies |
| `draftkite_screenshot` | The screenshot attached to a thread, returned as an image |

## Environment

| Var | Required | Meaning |
|-----|----------|---------|
| `DRAFTKITE_URL` | yes | Base URL of the DraftKite deployment |
| `DRAFTKITE_TOKEN` | yes | API token (`id.secret`) from Settings → API tokens |

## API

The server calls these read-only endpoints (Bearer token):

- `GET /api/v2/context`
- `GET /api/v2/prototypes`, `GET /api/v2/prototypes/:id`, `GET /api/v2/prototypes/:id/versions`
- `GET /api/v2/prototypes/:id/threads?state=&tag=&cursor=&limit=` (follow `nextCursor`)
- `GET /api/v2/prototypes/:id/threads/:threadId` (+ `/replies`, `/context`)
- `GET /api/v2/prototypes/:id/threads/:threadId/screenshot` (PNG)
