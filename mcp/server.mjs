// mcp/server.mjs
// Local stdio MCP server for the DraftKite local-AI integration. Thin ESM
// wrapper: it wires seven tools to the (CommonJS, unit-tested) handlers. All
// rules live in the deployed /api/v1 REST layer — this process only translates
// tool calls into HTTP requests. Run locally and registered with Claude Code.
//
//   DRAFTKITE_TOKEN     required — the API token from the admin "API Tokens" panel
//   DRAFTKITE_MANIFEST  optional — path to .draftkite.json (default ./.draftkite.json)
//
// Backward-compat shims (legacy ProtoShare names) are accepted during the
// rename transition: the old PROTOSHARE_* env vars, the .protoshare.json
// manifest, and protoshare_* tool aliases still work. Remove once migrated.
import fs from 'node:fs';
import path from 'node:path';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';

import manifestLib from './lib/manifest.cjs';
import clientLib from './lib/client.cjs';
import handlers from './lib/handlers.cjs';

const { DraftkiteClient } = clientLib;

// Manifest path: prefer the new env var / filename; fall back to the legacy
// PROTOSHARE_MANIFEST, then to .draftkite.json, then to a pre-existing
// .protoshare.json if that is the only one present.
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
const ctx = {
  client,
  manifest,
  manifestPath,
  readFile: (p) => fs.readFileSync(p, 'utf8'),
  writeFile: (p, data) => fs.writeFileSync(p, data),
  // Single manifest-persistence path. recordPull/recordPush mutate the in-memory
  // manifest; handlers call this to write it once.
  saveManifest: (m) => manifestLib.save(m, manifestPath),
};

// Wrap a handler so a thrown error becomes an MCP error result rather than
// crashing the server; the message is surfaced to the calling agent.
function tool(fn) {
  return async (args) => {
    try {
      return { content: [{ type: 'text', text: await fn(ctx, args) }] };
    } catch (err) {
      return { content: [{ type: 'text', text: `Error: ${err.message}` }], isError: true };
    }
  };
}

const server = new McpServer({ name: 'draftkite', version: '1.0.0' });

// Register each tool under its new draftkite_* name AND its legacy protoshare_*
// alias, so agent configs that still call the old names keep working during the
// rename transition. Drop the aliases once all callers are migrated.
function registerTool(verb, description, schema, fn) {
  server.tool(`draftkite_${verb}`, description, schema, tool(fn));
  server.tool(`protoshare_${verb}`, `(Deprecated alias of draftkite_${verb}.) ${description}`, schema, tool(fn));
}

registerTool('list', 'List the prototypes this token can access, with their published/draft versions.',
  {}, handlers.list);

registerTool('pull', 'Fetch all feedback (comments, replies, explanations) for a prototype. Accepts a local file name from the manifest or a prototype id.',
  { file_or_id: z.string().describe('Local HTML file (from .draftkite.json) or prototype id') },
  handlers.pull);

registerTool('source', 'Download the published (or a specific) version HTML. If the argument is a known local file, it is written to that file — but an existing local file with differing content is NOT overwritten unless overwrite:true is passed.',
  { file_or_id: z.string().describe('Local HTML file or prototype id'),
    version: z.number().int().optional().describe('Specific version number (defaults to published)'),
    overwrite: z.boolean().optional().describe('Overwrite the local file even if it has local changes that differ from the fetched version') },
  handlers.source);

registerTool('push', 'Upload the local HTML file as a new DRAFT version (does not affect the live share link). Sends the manifest baseVersion for conflict detection.',
  { file: z.string().describe('Local HTML file to upload (must be a key in .draftkite.json)'),
    note: z.string().optional().describe('Optional note describing the change') },
  handlers.push);

registerTool('publish', 'Promote a version to live. The share link starts serving it. Defaults to the highest-numbered version (errors if it is already published).',
  { file_or_id: z.string().describe('Local HTML file or prototype id'),
    version: z.number().int().optional().describe('Version to publish (defaults to the highest version number; errors if that version is already published)') },
  handlers.publish);

registerTool('status', 'Show the local (manifest) vs remote version summary for a prototype.',
  { file_or_id: z.string().describe('Local HTML file or prototype id') },
  handlers.status);

registerTool('resolve', 'Mark a comment as addressed (resolved) in a given version. Run after pushing a fix so future pulls surface only open feedback.',
  { file_or_id: z.string().describe('Local HTML file or prototype id'),
    comment_id: z.string().describe('The comment id from draftkite_pull'),
    version: z.number().int().optional().describe('The version that addressed it (defaults to none)') },
  handlers.resolve);

try {
  const transport = new StdioServerTransport();
  await server.connect(transport);
} catch (err) {
  process.stderr.write(`Fatal: failed to start MCP server: ${err}\n`);
  process.exit(1);
}
