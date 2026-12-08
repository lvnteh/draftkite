// tests/mcp-handlers.test.js — read-only DraftKite MCP tool handlers (no DB).
const handlers = require('../mcp/lib/handlers.cjs');

function ctxWith(client) {
  return { client: { baseUrl: 'https://dk.example.com', ...client } };
}

test('list summarises prototypes', async () => {
  const ctx = ctxWith({ list: async () => [{ id: 'p1', name: 'Checkout', contentType: 'html', publishedVersion: 2, draftVersion: 3 }] });
  const out = await handlers.list(ctx);
  expect(out.text).toContain('Checkout [p1]');
  expect(out.text).toContain('published v2, draft v3');
});

test('comments returns every thread with absolute links and screenshot hint', async () => {
  const threads = [
    { id: 't1', state: 'open', originalVersion: 1, text: 'Button too small', author: { email: 'a@x.com' },
      element: { selector: '#buy', label: 'Buy' }, replyCount: 0, hasScreenshot: true,
      links: { thread: '/prototypes/p1/threads/t1' } },
    { id: 't2', state: 'addressed', originalVersion: 1, text: 'Typo', author: { email: 'b@x.com' },
      anchor: { quote: 'teh' }, replyCount: 2, hasScreenshot: false, links: { thread: '/prototypes/p1/threads/t2' } },
  ];
  let askedState;
  const ctx = ctxWith({ allThreads: async (_id, { state }) => { askedState = state; return { threads, truncated: false }; } });
  const out = await handlers.comments(ctx, { prototype_id: 'p1' });
  expect(askedState).toBe('all');
  expect(out.text).toContain('2 comment threads');
  expect(out.text).toContain('https://dk.example.com/prototypes/p1/threads/t1');
  expect(out.text).toContain('@ Buy');
  expect(out.text).toContain('"teh"');
  expect(out.text).toContain('2 replies');
  expect(out.text).toContain('draftkite_screenshot');
  expect(out.structured.threads).toHaveLength(2);
});

test('comments with include_replies fetches replies only for threads that have them', async () => {
  const fetched = [];
  const ctx = ctxWith({
    allThreads: async () => ({ threads: [
      { id: 't1', replyCount: 0, text: 'a', links: {} },
      { id: 't2', replyCount: 1, text: 'b', links: {} },
    ], truncated: false }),
    thread: async (_p, id) => { fetched.push(id); return { replies: [{ text: 'agreed', author: { email: 'c@x.com' } }] }; },
  });
  const out = await handlers.comments(ctx, { prototype_id: 'p1', include_replies: true });
  expect(fetched).toEqual(['t2']);
  expect(out.text).toContain('c@x.com: agreed');
});

test('comments flags truncation', async () => {
  const ctx = ctxWith({ allThreads: async () => ({ threads: [], truncated: true }) });
  expect((await handlers.comments(ctx, { prototype_id: 'p1' })).text).toContain('TRUNCATED');
});

test('thread renders replies and screenshot hint', async () => {
  const ctx = ctxWith({ thread: async () => ({
    id: 't1', state: 'open', tag: 'bug', originalVersion: 2, text: 'Broken', author: { email: 'a@x.com' },
    hasScreenshot: true, replies: [{ text: 'on it', author: { email: 'me@x.com' } }], links: { thread: '/x' },
  }) });
  const out = await handlers.thread(ctx, { prototype_id: 'p1', thread_id: 't1' });
  expect(out.text).toContain('tag: bug');
  expect(out.text).toContain('me@x.com: on it');
  expect(out.text).toContain('draftkite_screenshot');
});

test('screenshot returns the image as base64 content', async () => {
  const ctx = ctxWith({ screenshot: async () => ({ bytes: Buffer.from('PNG'), mimeType: 'image/png' }) });
  const out = await handlers.screenshot(ctx, { prototype_id: 'p1', thread_id: 't1' });
  expect(out.images[0]).toEqual({ data: Buffer.from('PNG').toString('base64'), mimeType: 'image/png' });
});

test('client errors propagate (so the server marks them isError)', async () => {
  const ctx = ctxWith({ thread: async () => { throw new Error('GET failed with 404'); } });
  await expect(handlers.thread(ctx, { prototype_id: 'p', thread_id: 'x' })).rejects.toThrow(/404/);
});
