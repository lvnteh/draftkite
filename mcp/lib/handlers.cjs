// mcp/lib/handlers.cjs
// Read-only MCP tool handlers. Each is async (ctx, args) => { text, structured,
// images? }. Business failures THROW (a DraftkiteError from the client or a
// plain Error here) so the server wrapper reports them with isError:true —
// a handler never returns an error disguised as a successful result.

const QUOTE_MAX = 160;
function oneLine(s, max = QUOTE_MAX) {
  const q = String(s == null ? '' : s).replace(/\s+/g, ' ').trim();
  return q.length > max ? q.slice(0, max - 1) + '…' : q;
}

function absolute(ctx, link) {
  if (!link) return '';
  return /^https?:\/\//.test(link) ? link : `${ctx.client.baseUrl}${link}`;
}

function who(author) {
  if (!author) return 'unknown';
  return author.email || author.kind || 'unknown';
}

async function connect(ctx) {
  const data = await ctx.client.context();
  return {
    text: `Connected to ${ctx.client.baseUrl} as ${data.userEmail || data.userId} (org: ${data.org ? data.org.name : '?'}).`,
    structured: { userId: data.userId, userEmail: data.userEmail, org: data.org, scopes: data.scopes },
  };
}

async function list(ctx) {
  const items = await ctx.client.list();
  if (!items.length) return { text: 'No prototypes found for this token.', structured: { prototypes: [] } };
  const lines = items.map(p => {
    const pub = p.publishedVersion != null ? `published v${p.publishedVersion}` : 'unpublished';
    const draft = p.draftVersion != null ? `, draft v${p.draftVersion}` : '';
    return `• ${p.name} [${p.id}] — ${p.contentType}, ${pub}${draft}`;
  });
  return { text: lines.join('\n'), structured: { prototypes: items } };
}

function describeLocation(t) {
  if (t.element) return ` @ ${t.element.label || t.element.selector}`;
  if (t.anchor && t.anchor.quote) return ` @ "${oneLine(t.anchor.quote, 80)}"`;
  return '';
}

// All comment threads for a prototype — every page, not just the first.
async function comments(ctx, { prototype_id, state = 'all', include_replies = false }) {
  const { threads, truncated } = await ctx.client.allThreads(prototype_id, { state });
  if (include_replies) {
    for (const t of threads) {
      if (t.replyCount > 0) {
        const detail = await ctx.client.thread(prototype_id, t.id);
        t.replies = detail.replies || [];
      } else {
        t.replies = [];
      }
    }
  }
  const lines = [`${threads.length} comment thread${threads.length === 1 ? '' : 's'} on [${prototype_id}] (state: ${state})${truncated ? ' — TRUNCATED, more exist' : ''}`];
  for (const t of threads) {
    const tag = t.tag ? `[${t.tag}] ` : '';
    const ver = t.originalVersion != null ? `v${t.originalVersion}` : 'v?';
    const shot = t.hasScreenshot ? ' 📷' : '';
    lines.push(`\n• [${t.id}] ${ver} ${t.state}${shot} — ${who(t.author)}`);
    lines.push(`  ${tag}${t.text}${describeLocation(t)}`);
    if (t.replies) {
      for (const r of t.replies) lines.push(`  ↳ ${who(r.author)}: ${oneLine(r.text)}`);
    } else if (t.replyCount > 0) {
      lines.push(`  ↳ ${t.replyCount} repl${t.replyCount === 1 ? 'y' : 'ies'} (draftkite_thread or include_replies:true)`);
    }
    lines.push(`  ${absolute(ctx, t.links && t.links.thread)}`);
  }
  if (threads.some(t => t.hasScreenshot)) lines.push('\n📷 = has a screenshot; fetch it with draftkite_screenshot.');
  return { text: lines.join('\n'), structured: { threads, truncated } };
}

async function thread(ctx, { prototype_id, thread_id }) {
  const t = await ctx.client.thread(prototype_id, thread_id);
  const lines = [];
  lines.push(`Thread [${t.id}] — ${t.state || 'open'}, tag: ${t.tag || 'none'}, original version: ${t.originalVersion != null ? `v${t.originalVersion}` : 'unknown'}`);
  lines.push(`Author: ${who(t.author)}`);
  if (t.element) lines.push(`Element: ${t.element.selector}${t.element.label ? ` (${t.element.label})` : ''}`);
  if (t.anchor) lines.push(`Anchor: "…${t.anchor.prefix || ''}[${t.anchor.quote}]${t.anchor.suffix || ''}…"`);
  if (t.pageUrl) lines.push(`Page: ${t.pageUrl}`);
  lines.push('', t.text, '');
  for (const r of (t.replies || [])) lines.push(`↳ ${who(r.author)}: ${r.text}`);
  if (t.hasScreenshot) lines.push('', 'Has a screenshot — fetch it with draftkite_screenshot.');
  lines.push('', `Link: ${absolute(ctx, t.links && t.links.thread)}`);
  return { text: lines.join('\n'), structured: t };
}

async function screenshot(ctx, { prototype_id, thread_id }) {
  const { bytes, mimeType } = await ctx.client.screenshot(prototype_id, thread_id);
  return {
    text: `Screenshot for thread [${thread_id}] (${bytes.length} bytes).`,
    structured: { threadId: thread_id, mimeType, bytes: bytes.length },
    images: [{ data: bytes.toString('base64'), mimeType }],
  };
}

module.exports = { connect, list, comments, thread, screenshot };
