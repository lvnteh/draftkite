// mcp/server.mjs
// Local stdio MCP server for the Draftkite local-AI integration (v2 protocol).
// Thin ESM wrapper: wires tools to the (CommonJS, unit-tested) handlers.
// All rules live in the deployed /api/v2 REST layer — this process only
// translates tool calls into HTTP requests.
//
//   DRAFTKITE_TOKEN     required — API token from the admin "API Tokens" panel
//   DRAFTKITE_MANIFEST  optional — path to .draftkite.json (default ./.draftkite.json)
//
// Legacy compat: PROTOSHARE_* env vars, .protoshare.json, and protoshare_* aliases.
import fs from 'node:fs';
import path from 'node:path';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';

import manifestLib from './lib/manifest.cjs';
import clientLib from './lib/client.cjs';
import handlers from './lib/handlers.cjs';
import safepath from './lib/safepath.cjs';

const { DraftkiteClient, DraftkiteError } = clientLib;
const { safeWorkspacePath } = safepath;

function resolveManifestPath() {
  const envPath = process.env.DRAFTKITE_MANIFEST || process.env.PROTOSHARE_MANIFEST;
  if (envPath) return path.resolve(envPath);
  const preferred = path.resolve('./.draftkite.json');
  const legacy = path.resolve('./.protoshare.json');
  if (!fs.existsSync(preferred) && fs.existsSync(legacy)) return legacy;
  return preferred;
}

const manifestPath = resolveManifestPath();
const token = process.env.DRAFTKITE_TOKEN || process.env.PROTOSHARE_TOKEN;

if (!token) {
  process.stderr.write('Fatal: DRAFTKITE_TOKEN is not set. Generate one in the admin "API Tokens" panel.\n');
  process.exit(1);
}

let manifest;
try {
  manifest = manifestLib.load(manifestPath);
} catch (err) {
  process.stderr.write(`Fatal: ${err.message}\n`);
  process.exit(1);
}

const client = new DraftkiteClient({ baseUrl: manifest.remote, token });

// The workspace root is the directory containing the manifest. Local file keys
// from the manifest (and any new mapping) are resolved against it; a key that
// escapes the workspace — via traversal, an absolute path, or a symlink that
// points outside — is rejected (see lib/safepath.cjs). This bounds every file
// read/write the MCP tools perform to the prototype repo.
const WORKSPACE_ROOT = path.dirname(manifestPath);

const ctx = {
  client,
  manifest,
  manifestPath,
  readFile: (p) => fs.readFileSync(safeWorkspacePath(WORKSPACE_ROOT, p), 'utf8'),
  writeFile: (p, data) => fs.writeFileSync(safeWorkspacePath(WORKSPACE_ROOT, p), data),
  saveManifest: (m) => manifestLib.save(m, manifestPath),
};

// Wrap a handler: returns structuredContent when available; errors become
// isError:true with a typed code/message rather than a text success string.
function tool(fn) {
  return async (args) => {
    try {
      const result = await fn(ctx, args);
      // result is { text, structured } from v2 handlers.
      const content = [{ type: 'text', text: result.text || '' }];
      return result.structured
        ? { content, structuredContent: result.structured }
        : { content };
    } catch (err) {
      const isApi = err instanceof DraftkiteError;
      const code = (isApi && err.code) ? err.code : 'SERVER_ERROR';
      const msg = err.message || 'Unknown error';
      return {
        content: [{ type: 'text', text: `Error [${code}]: ${msg}` }],
        structuredContent: { error: code, message: msg, status: isApi ? err.status : null },
        isError: true,
      };
    }
  };
}

const server = new McpServer({ name: 'draftkite', version: '2.0.0' });

// Register under draftkite_* AND legacy protoshare_* alias.
function registerTool(verb, description, schema, fn, opts = {}) {
  const annotations = opts.annotations || {};
  server.tool(`draftkite_${verb}`, description, schema, tool(fn), { annotations });
  server.tool(`protoshare_${verb}`, `(Deprecated alias of draftkite_${verb}.) ${description}`, schema, tool(fn), { annotations });
}

// connect — validate remote/org/token; no server mutation.
registerTool('connect',
  'Validate remote/org/token capabilities and show org context. No server mutation.',
  {},
  async (ctx) => {
    const data = await ctx.client.context();
    return {
      text: `Connected to ${ctx.client.baseUrl} as ${data.userEmail || data.userId} (org: ${data.org ? data.org.name : '?'}). Scopes: ${(data.scopes || []).join(', ')}.`,
      structured: data,
    };
  },
  { annotations: { readOnly: true } }
);

// list — list org prototypes.
registerTool('list', 'List the prototypes this token can access, with their published/draft versions.',
  {}, handlers.list, { annotations: { readOnly: true } });

// pull — filtered feedback (default: open threads).
registerTool('pull',
  'Fetch open (or filtered) feedback threads for a prototype. Updates observed metadata only — never advances the source basis.',
  { file_or_id: z.string().describe('Local file from .draftkite.json or prototype id'),
    state: z.enum(['open', 'addressed', 'all']).optional().describe('Thread state filter (default: open)') },
  handlers.pull, { annotations: { readOnly: true } });

// thread — full selected thread with replies and original context.
registerTool('thread',
  'Retrieve full detail for one thread: replies, anchor, original context and links.',
  { file_or_id: z.string().describe('Local file or prototype id'),
    thread_id: z.string().describe('Thread (root comment) id from draftkite_pull') },
  handlers.thread, { annotations: { readOnly: true } });

// source — inspect or download exact source bytes.
registerTool('source',
  'Inspect or download an exact source version. Use mode:write to overwrite the mapped local file and record it as the source basis.',
  { file_or_id: z.string().describe('Local file or prototype id'),
    version: z.number().int().optional().describe('Version number (default: current published)'),
    mode: z.enum(['inspect', 'write']).optional().describe('inspect (default) = metadata only; write = overwrite local file and record basis'),
    overwrite: z.boolean().optional().describe('Allow overwriting local file even if it differs from the recorded basis') },
  handlers.source);

// set_base — explicitly declare a source basis after integrating remote changes.
registerTool('set_base',
  'Declare a verified remote version and hash as the source basis after integrating changes. Requires remote_version and remote_sha256. This is a statement of ancestry, not proof of merge.',
  { file: z.string().describe('Local file key from .draftkite.json'),
    remote_version: z.number().int().describe('Remote version number this local file is based on'),
    remote_sha256: z.string().describe('SHA-256 hex digest of the remote source bytes'),
    local_sha256: z.string().optional().describe('Expected sha256 of current local file (optional verification)') },
  handlers.setBase);

// push — upload mapped file as a new draft with source basis.
registerTool('push',
  'Upload the mapped local file as a new DRAFT version with explicit source basis preconditions. Never publishes automatically.',
  { file: z.string().describe('Local file key from .draftkite.json'),
    note: z.string().optional().describe('Version note describing the change'),
    addresses_thread_ids: z.array(z.string()).optional().describe('Root thread IDs this draft proposes to address (does not close them)') },
  handlers.push);

// status — show observed server pointers vs local basis without changing anything.
registerTool('status',
  'Show observed remote pointers and local source basis/hash differences. Never changes the basis.',
  { file_or_id: z.string().describe('Local file or prototype id') },
  handlers.status, { annotations: { readOnly: true } });

// preview — return authenticated admin preview link for a version.
registerTool('preview',
  'Return an authenticated admin preview link for an exact version (requires org admin browser session).',
  { file_or_id: z.string().describe('Local file or prototype id'),
    version: z.number().int().optional().describe('Version to preview (default: current draft or published)') },
  handlers.preview, { annotations: { readOnly: true } });

// publish — explicit selected-version publication/rollback.
registerTool('publish',
  'Publish an explicitly selected version (or roll back to a previously published one). Requires version. Never invoked by push automatically.',
  { file_or_id: z.string().describe('Local file or prototype id'),
    version: z.number().int().describe('Version to publish (required)'),
    publication_revision: z.number().int().optional().describe('Expected publication revision for conflict guard (from draftkite_status)') },
  handlers.publish);

// reply — add an attributed reply to a thread.
registerTool('reply',
  'Add an explicit attributed reply to a thread as the token owner.',
  { file_or_id: z.string().describe('Local file or prototype id'),
    thread_id: z.string().describe('Thread (root comment) id'),
    text: z.string().describe('Reply text') },
  handlers.reply);

// resolve — address a root thread in a specific published version.
registerTool('resolve',
  'Mark a root thread as addressed in a specific published version. Requires a valid published version on this prototype.',
  { file_or_id: z.string().describe('Local file or prototype id'),
    thread_id: z.string().describe('Root thread id from draftkite_pull (not a reply id)'),
    addressed_version: z.number().int().describe('Published version that addresses this thread'),
    expected_revision: z.number().int().optional().describe('Expected thread revision for conflict guard') },
  handlers.resolve);

// reopen — reopen an addressed thread.
registerTool('reopen',
  'Reopen an addressed thread, clearing its addressed marker.',
  { file_or_id: z.string().describe('Local file or prototype id'),
    thread_id: z.string().describe('Root thread id'),
    expected_revision: z.number().int().optional().describe('Expected thread revision for conflict guard') },
  handlers.reopen);

// reviewers — list invitation statuses.
registerTool('reviewers',
  'List reviewer invitation statuses for a prototype. Never reveals invitation links.',
  { file_or_id: z.string().describe('Local file or prototype id') },
  handlers.reviewers, { annotations: { readOnly: true } });

// reviewer_link — explicit credential retrieval (sensitive).
registerTool('reviewer_link',
  'Retrieve one personal invitation link explicitly. SENSITIVE — the returned link is a credential. Do not include in summaries, logs, or other tool results.',
  { file_or_id: z.string().describe('Local file or prototype id'),
    invitation_id: z.string().describe('Invitation id from draftkite_reviewers') },
  handlers.reviewerLink);

// review brief — read/save/publish/discard/unpublish the per-version welcome panel.
registerTool('brief',
  'Read the published/ready review brief for an exact version, or its editor draft (draft:true, write scope). Reading never shows a welcome to a human.',
  { file_or_id: z.string().describe('Local file or prototype id'),
    version: z.number().int().describe('Exact source version number'),
    draft: z.boolean().optional().describe('Read the private editor draft instead of the published brief') },
  handlers.brief, { annotations: { readOnly: true } });

registerTool('brief_save',
  'Save heading/body to a version\'s PRIVATE review-brief draft. Never publishes and never shows a welcome to reviewers.',
  { file_or_id: z.string().describe('Local file or prototype id'),
    version: z.number().int().describe('Exact source version number'),
    heading: z.string().optional().describe('Optional heading (max 120 chars)'),
    body: z.string().describe('Markdown body (max 20 KiB)'),
    expected_draft_revision: z.number().int().optional().describe('Expected draft revision for conflict guard') },
  handlers.briefSave);

registerTool('brief_publish',
  'Explicitly publish (or prepare, for an unpublished version) the saved brief draft. Requires publish scope. Returning reviewers see it once on their next normal entry.',
  { file_or_id: z.string().describe('Local file or prototype id'),
    version: z.number().int().describe('Exact source version number'),
    expected_draft_revision: z.number().int().optional().describe('Expected draft revision'),
    expected_binding_revision: z.number().int().optional().describe('Expected published-binding revision') },
  handlers.briefPublish);

registerTool('brief_discard',
  'Discard the saved review-brief draft for a version. Does not affect the published brief.',
  { file_or_id: z.string().describe('Local file or prototype id'),
    version: z.number().int().describe('Exact source version number'),
    expected_draft_revision: z.number().int().optional().describe('Expected draft revision') },
  handlers.briefDiscard);

registerTool('brief_unpublish',
  'Remove the published review brief from a single version (publish scope). Other versions keep theirs; revision history is retained.',
  { file_or_id: z.string().describe('Local file or prototype id'),
    version: z.number().int().describe('Exact source version number'),
    expected_binding_revision: z.number().int().optional().describe('Expected published-binding revision') },
  handlers.briefUnpublish);

try {
  const transport = new StdioServerTransport();
  await server.connect(transport);
} catch (err) {
  process.stderr.write(`Fatal: failed to start MCP server: ${err}\n`);
  process.exit(1);
}
