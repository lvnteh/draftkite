const { DraftkiteClient } = require('../mcp/lib/client.cjs');

// A fake fetch that records all calls and returns a canned response.
function fakeFetch(response) {
  const calls = [];
  const fn = async (url, opts = {}) => {
    calls.push({ url, opts });
    const headers = response.headers || {};
    return {
      ok: response.ok !== false,
      status: response.status || 200,
      headers: { get: (h) => headers[h.toLowerCase()] || headers[h] || null },
      async json() { return response.json; },
      async text() { return response.text != null ? response.text : ''; },
      // Return a correctly-sized ArrayBuffer, like a real Response. Buffer.from(s).buffer
      // would hand back the Buffer pool's whole backing store, not just these bytes.
      async arrayBuffer() {
        const b = Buffer.from(response.text || '');
        return b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength);
      },
    };
  };
  fn.calls = calls;
  return fn;
}

function makeClient(fetchImpl) {
  return new DraftkiteClient({ baseUrl: 'https://host.example.com', token: 'ID.secret', fetchImpl });
}

test('list() GETs /api/v2/prototypes and returns the prototypes array', async () => {
  const protoList = [{ id: 'p1', name: 'Test' }];
  const f = fakeFetch({ json: { prototypes: protoList } });
  const out = await makeClient(f).list();
  expect(f.calls[0].url).toBe('https://host.example.com/api/v2/prototypes');
  expect((f.calls[0].opts.method || 'GET')).toBe('GET');
  expect(f.calls[0].opts.headers.Authorization).toBe('Bearer ID.secret');
  expect(out).toEqual(protoList);
});

test('feedback(id) GETs the v2 threads endpoint with open filter', async () => {
  const f = fakeFetch({ json: { threads: [], nextCursor: null, complete: true } });
  const out = await makeClient(f).feedback('p1');
  expect(f.calls[0].url).toMatch('/api/v2/prototypes/p1/threads');
  expect(f.calls[0].url).toContain('state=open');
  expect(out.threads).toEqual([]);
});

test('feedback(id, { state: "all" }) passes state param', async () => {
  const f = fakeFetch({ json: { threads: [] } });
  await makeClient(f).feedback('p1', { state: 'all' });
  expect(f.calls[0].url).toContain('state=all');
});

test('sourceV2(id) returns bytes and version headers', async () => {
  const f = fakeFetch({
    text: '<html>v2</html>',
    headers: {
      'x-draftkite-version': '3',
      'x-draftkite-version-id': 'vid123',
      'x-draftkite-source-sha256': 'abc123',
      'x-draftkite-content-type': 'html',
    },
  });
  const c = makeClient(f);
  const result = await c.sourceV2('p1');
  expect(f.calls[0].url).toBe('https://host.example.com/api/v2/prototypes/p1/source');
  expect(result.bytes).toBe('<html>v2</html>');
  expect(result.version).toBe('3');
  expect(result.versionId).toBe('vid123');
  expect(result.sha256).toBe('abc123');
});

test('sourceV2(id, version) adds ?version=N', async () => {
  const f = fakeFetch({ text: '<html/>', headers: {} });
  await makeClient(f).sourceV2('p1', 2);
  expect(f.calls[0].url).toBe('https://host.example.com/api/v2/prototypes/p1/source?version=2');
});

test('versions(id) GETs the v2 versions list', async () => {
  const f = fakeFetch({ json: [{ version: 2, status: 'published', isCurrent: true }] });
  await makeClient(f).versions('p1');
  expect(f.calls[0].url).toBe('https://host.example.com/api/v2/prototypes/p1/versions');
});

test('pushVersionV2 POSTs multipart with sourceBaseVersion and sourceBaseSha256', async () => {
  const f = fakeFetch({ status: 201, json: { version: 3, id: 'vid3', status: 'draft' } });
  const out = await makeClient(f).pushVersionV2('p1', {
    buffer: Buffer.from('<html>x</html>'), filename: 'checkout.html', note: 'fix',
    sourceBaseVersion: 2, sourceBaseSha256: 'deadbeef',
  });
  const { url, opts } = f.calls[0];
  expect(url).toBe('https://host.example.com/api/v2/prototypes/p1/versions');
  expect(opts.method).toBe('POST');
  expect(opts.headers.Authorization).toBe('Bearer ID.secret');
  expect(opts.body).toBeInstanceOf(FormData);
  expect(opts.body.get('note')).toBe('fix');
  expect(opts.body.get('sourceBaseVersion')).toBe('2');
  expect(opts.body.get('sourceBaseSha256')).toBe('deadbeef');
  expect(opts.body.get('file')).toBeInstanceOf(Blob);
  expect(out).toEqual({ version: 3, id: 'vid3', status: 'draft' });
});

test('publishV2 PUTs JSON with version and publicationRevision', async () => {
  const f = fakeFetch({ json: { version: 3, status: 'published' } });
  const c = makeClient(f);
  await c.publishV2('p1', 3, { publicationRevision: 7 });
  expect(f.calls[0].opts.method).toBe('PUT');
  expect(f.calls[0].opts.headers['Content-Type']).toBe('application/json');
  expect(JSON.parse(f.calls[0].opts.body)).toEqual({ version: 3, publicationRevision: 7 });
});

test('publishV2 omits publicationRevision when not given', async () => {
  const f = fakeFetch({ json: { version: 3, status: 'published' } });
  await makeClient(f).publishV2('p1', 3);
  expect(JSON.parse(f.calls[0].opts.body)).toEqual({ version: 3 });
});

test('a non-2xx response throws a DraftkiteError with .status and .code', async () => {
  const f = fakeFetch({ ok: false, status: 409, json: { code: 'PUBLICATION_CHANGED', message: 'stale' } });
  const err = await makeClient(f).publishV2('p1', 3).catch(e => e);
  expect(err.status).toBe(409);
  expect(err.code).toBe('PUBLICATION_CHANGED');
  expect(err.body.message).toBe('stale');
});

test('resolveThread PUTs JSON to the resolution endpoint', async () => {
  const f = fakeFetch({ json: { state: 'addressed' } });
  const c = makeClient(f);
  await c.resolveThread('p1', 't1', { action: 'address', addressedVersion: 3, expectedRevision: 1 });
  expect(f.calls[0].url).toBe('https://host.example.com/api/v2/prototypes/p1/threads/t1/resolution');
  expect(f.calls[0].opts.method).toBe('PUT');
  expect(JSON.parse(f.calls[0].opts.body)).toEqual({ action: 'address', addressedVersion: 3, expectedRevision: 1 });
});

test('context() GETs /api/v2/context', async () => {
  const f = fakeFetch({ json: { userId: 'u1', scopes: ['prototypes:read'] } });
  const out = await makeClient(f).context();
  expect(f.calls[0].url).toBe('https://host.example.com/api/v2/context');
  expect(out.userId).toBe('u1');
});

test('constructor throws when token is missing', () => {
  expect(() => new DraftkiteClient({ baseUrl: 'x', token: '' })).toThrow(/token/i);
});
