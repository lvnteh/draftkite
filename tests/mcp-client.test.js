// tests/mcp-client.test.js — read-only DraftKite MCP HTTP client (no DB).
const { DraftkiteClient, DraftkiteError } = require('../mcp/lib/client.cjs');

// Fake fetch: routes by URL to canned { status, json | bytes, headers }.
function fakeFetch(routes) {
  const calls = [];
  const fn = async (url, opts = {}) => {
    calls.push({ url, opts });
    const key = Object.keys(routes).find(k => url.endsWith(k)) ;
    const r = key ? routes[key] : { status: 404, json: { code: 'NOT_FOUND', message: 'nope' } };
    const body = r.bytes != null ? Buffer.from(r.bytes) : Buffer.from(JSON.stringify(r.json ?? {}));
    const headers = r.headers || {};
    return {
      ok: (r.status || 200) < 400,
      status: r.status || 200,
      headers: { get: (h) => headers[h.toLowerCase()] ?? null },
      body: null,
      async arrayBuffer() { return body.buffer.slice(body.byteOffset, body.byteOffset + body.byteLength); },
    };
  };
  fn.calls = calls;
  return fn;
}

const BASE = 'https://host.example.com';
const mk = (f, extra = {}) => new DraftkiteClient({ baseUrl: BASE, token: 'ID.secret', fetchImpl: f, ...extra });

test('requires a token and a base URL', () => {
  expect(() => new DraftkiteClient({ baseUrl: BASE })).toThrow(/TOKEN/);
  expect(() => new DraftkiteClient({ token: 't' })).toThrow(/URL/);
});

test('sends the bearer token, GET only, and never follows redirects', async () => {
  const f = fakeFetch({ '/api/v2/context': { json: { userId: 'u' } } });
  await mk(f).context();
  expect(f.calls[0].opts.method).toBe('GET');
  expect(f.calls[0].opts.headers.Authorization).toBe('Bearer ID.secret');
  expect(f.calls[0].opts.redirect).toBe('error');
});

test('list() follows nextCursor across pages', async () => {
  const f = fakeFetch({
    '/api/v2/prototypes': { json: { prototypes: [{ id: 'b' }], nextCursor: 'b' } },
    '/api/v2/prototypes?cursor=b': { json: { prototypes: [{ id: 'a' }], nextCursor: null } },
  });
  expect((await mk(f).list()).map(p => p.id)).toEqual(['b', 'a']);
});

test('allThreads() fetches every page with state=all by default', async () => {
  const f = fakeFetch({
    '/threads?state=all&limit=100': { json: { threads: [{ id: 't3' }, { id: 't2' }], nextCursor: 't2' } },
    '/threads?state=all&cursor=t2&limit=100': { json: { threads: [{ id: 't1' }], nextCursor: null } },
  });
  const out = await mk(f).allThreads('p1');
  expect(out.threads.map(t => t.id)).toEqual(['t3', 't2', 't1']);
  expect(out.truncated).toBe(false);
});

test('allThreads() stops at maxThreads and reports truncation', async () => {
  const f = fakeFetch({
    '/threads?state=all&limit=100': { json: { threads: [{ id: 't2' }], nextCursor: 't2' } },
  });
  const out = await mk(f).allThreads('p1', { maxThreads: 1 });
  expect(out.truncated).toBe(true);
});

test('non-2xx throws DraftkiteError with status, code and server message', async () => {
  const f = fakeFetch({ '/api/v2/prototypes/x': { status: 404, json: { code: 'NOT_FOUND', message: 'Prototype not found.' } } });
  const err = await mk(f).getPrototype('x').catch(e => e);
  expect(err).toBeInstanceOf(DraftkiteError);
  expect(err.status).toBe(404);
  expect(err.code).toBe('NOT_FOUND');
  expect(err.message).toMatch(/Prototype not found/);
});

test('screenshot() returns bytes and mime type', async () => {
  const f = fakeFetch({ '/screenshot': { bytes: 'PNGDATA', headers: { 'content-type': 'image/png' } } });
  const out = await mk(f).screenshot('p', 't');
  expect(out.bytes.toString()).toBe('PNGDATA');
  expect(out.mimeType).toBe('image/png');
});

test('rejects a declared Content-Length over the cap before reading', async () => {
  const f = fakeFetch({ '/api/v2/context': { json: {}, headers: { 'content-length': '999999' } } });
  await expect(mk(f, { maxResponseBytes: 10 }).context()).rejects.toThrow(/too large/);
});

test('caps a streamed body without Content-Length', async () => {
  const chunk = new Uint8Array(8);
  let reads = 0;
  const fetchImpl = async () => ({
    ok: true, status: 200,
    headers: { get: () => null },
    body: { getReader: () => ({
      read: async () => (reads++ < 5 ? { done: false, value: chunk } : { done: true }),
      cancel: async () => {},
    }) },
  });
  await expect(mk(fetchImpl, { maxResponseBytes: 20 }).context()).rejects.toThrow(/too large/);
});

test('timeout covers the body read, not just headers', async () => {
  const fetchImpl = async (_url, { signal }) => ({
    ok: true, status: 200,
    headers: { get: () => null },
    body: { getReader: () => ({
      read: () => new Promise((_res, rej) => signal.addEventListener('abort', () => {
        const e = new Error('aborted'); e.name = 'AbortError'; rej(e);
      })),
      cancel: async () => {},
    }) },
  });
  await expect(mk(fetchImpl, { timeoutMs: 20 }).context()).rejects.toThrow(/timed out/);
});
