// mcp/server.mjs
// Local stdio MCP server for DraftKite. Read-only: it lets a coding agent fetch
// a prototype's comments and their screenshots. All rules are enforced by the
// deployed /api/v2 API; this process only translates tool calls into GETs.
//
//   DRAFTKITE_URL    required — base URL of the DraftKite deployment
//   DRAFTKITE_TOKEN  required — API token from Settings → API tokens
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';

import clientLib from './lib/client.cjs';
import handlers from './lib/handlers.cjs';

const { DraftkiteClient, DraftkiteError } = clientLib;

const baseUrl = process.env.DRAFTKITE_URL;
const token = process.env.DRAFTKITE_TOKEN;
if (!baseUrl || !token) {
  process.stderr.write('Fatal: set DRAFTKITE_URL and DRAFTKITE_TOKEN (Settings → API tokens).\n');
  process.exit(1);
}

const ctx = { client: new DraftkiteClient({ baseUrl, token }) };

// Every failure — transport or business (404, 403, …) — is thrown by the client
// or handler and reported here with isError:true.
function tool(fn) {
  return async (args) => {
    try {
      const result = await fn(ctx, args || {});
      const content = [{ type: 'text', text: result.text || '' }];
      for (const img of result.images || []) content.push({ type: 'image', data: img.data, mimeType: img.mimeType });
      return result.structured ? { content, structuredContent: result.structured } : { content };
    } catch (err) {
      const code = (err instanceof DraftkiteError && err.code) ? err.code : 'ERROR';
      const msg = err.message || 'Unknown error';
      return {
        content: [{ type: 'text', text: `Error [${code}]: ${msg}` }],
        structuredContent: { error: code, message: msg, status: err instanceof DraftkiteError ? err.status : null },
        isError: true,
      };
    }
  };
}

const server = new McpServer({ name: 'draftkite', version: '3.0.0' });
const readOnly = { annotations: { readOnlyHint: true } };
const protoId = z.string().describe('Prototype id (from draftkite_list)');

server.tool('draftkite_connect', 'Check the connection and show which account/org the token acts as.',
  {}, tool(handlers.connect), readOnly);

server.tool('draftkite_list', 'List the prototypes this token can read.',
  {}, tool(handlers.list), readOnly);

server.tool('draftkite_comments',
  'Fetch ALL comment threads for a prototype (every page). Each thread shows its id, version, state, author, text, anchor and whether it has a screenshot.',
  {
    prototype_id: protoId,
    state: z.enum(['open', 'addressed', 'all']).optional().describe('Filter (default: all)'),
    include_replies: z.boolean().optional().describe('Also fetch each thread\'s replies (one extra request per thread with replies)'),
  },
  tool(handlers.comments), readOnly);

server.tool('draftkite_thread', 'Full detail for one thread, including replies.',
  { prototype_id: protoId, thread_id: z.string().describe('Thread id from draftkite_comments') },
  tool(handlers.thread), readOnly);

server.tool('draftkite_screenshot', 'Return the screenshot attached to a thread as an image.',
  { prototype_id: protoId, thread_id: z.string().describe('Thread id from draftkite_comments') },
  tool(handlers.screenshot), readOnly);

try {
  await server.connect(new StdioServerTransport());
} catch (err) {
  process.stderr.write(`Fatal: failed to start MCP server: ${err}\n`);
  process.exit(1);
}
