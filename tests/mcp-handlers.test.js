const handlers = require('../mcp/lib/handlers.cjs');

// Build a ctx with a fake client, an in-memory manifest, and in-memory file I/O.
function makeCtx(overrides = {}) {
  const calls = [];
  const files = overrides.files || {};
  const client = {
    baseUrl: 'https://r',
    list: async () => (calls.push(['list']), overrides.list || []),
    feedback: async (id, opts) => (calls.push(['feedback', id, opts]),
      overrides.feedback || { threads: [], nextCursor: null, complete: true }),
    sourceV2: async (id, v) => (calls.push(['sourceV2', id, v]),
      overrides.source != null
        ? overrides.source
        : { bytes: '<html></html>', version: '1', versionId: 'vid1', sha256: 'abc', contentType: 'html' }),
    versions: async (id) => (calls.push(['versions', id]),
      overrides.versions || [{ version: 1, isCurrent: true, isDraft: false }]),
    pushVersionV2: async (id, opts) => (calls.push(['pushVersionV2', id, opts]),
      overrides.push || { version: 2, id: 'vid2', status: 'draft' }),
    publishV2: async (id, v, opts) => (calls.push(['publishV2', id, v, opts]),
      overrides.publish || { version: v, status: 'published' }),
    resolveThread: async (id, threadId, opts) => (calls.push(['resolveThread', id, threadId, opts]),
      overrides.resolve || { state: 'addressed' }),
    addReply: async (id, threadId, text) => (calls.push(['addReply', id, threadId, text]),
      overrides.reply || { id: 'r1', text }),
    listInvitations: async (id) => (calls.push(['listInvitations', id]),
      overrides.invitations || { invitations: [] }),
    getInvitationLink: async (id, invId) => (calls.push(['getInvitationLink', id, invId]),
      { link: 'https://example.com/invite/tok' }),
    getPrototype: async (id) => (calls.push(['getPrototype', id]),
      overrides.prototype || { id, draftVersion: 2, publishedVersion: 1, orgId: 'org1' }),
    thread: async (id, threadId) => (calls.push(['thread', id, threadId]),
      overrides.thread || {
        id: threadId, type: 'element', tag: 'bug', text: 'broken', state: 'open',
        originalVersion: 1, originalVersionId: 'vid1', author: { kind: 'reviewer', email: 'rev@test.com' },
        anchor: null, element: { selector: '#btn' }, replies: [], replyCount: 0,
        links: { thread: 'https://example.com/t/1' },
      }),
    briefGet: async (id, version, opts) => (calls.push(['briefGet', id, version, opts]),
      overrides.briefGet || { version, versionId: 'vid' + version, brief: { revisionId: 'revABCDEF123', heading: 'Welcome', bodyHtml: '<p>hi</p>', seen: false } }),
    briefSave: async (id, version, o) => (calls.push(['briefSave', id, version, o]), overrides.briefSave || { versionId: 'vid' + version, draftRevision: 1 }),
    briefPublish: async (id, version, o) => (calls.push(['briefPublish', id, version, o]), overrides.briefPublish || { versionId: 'vid' + version, revisionId: 'revABCDEF123', bindingChanged: true, bindingRevision: 1 }),
    briefDiscard: async (id, version, o) => (calls.push(['briefDiscard', id, version, o]), overrides.briefDiscard || { versionId: 'vid' + version, draftRevision: 2 }),
    briefUnpublish: async (id, version, o) => (calls.push(['briefUnpublish', id, version, o]), overrides.briefUnpublish || { versionId: 'vid' + version, bindingRevision: 2 }),
  };
  const manifest = overrides.manifest || {
    remote: 'https://r',
    prototypes: { 'checkout.html': {
      id: 'ID_C',
      sourceBase: { version: 1, sha256: 'base-sha256', kind: 'downloaded' },
      lastPush: null,
      observed: { latestVersion: 1, publishedVersion: 1, draftVersion: null, publicationRevision: 0 },
    } },
  };
  const saved = [];
  const ctx = {
    client,
    manifest,
    manifestPath: '/tmp/fake-manifest.json',
    readFile: (p) => { if (!(p in files)) { const e = new Error('no'); e.code = 'ENOENT'; throw e; } return files[p]; },
    writeFile: (p, data) => { files[p] = data; },
    saveManifest: (m) => { saved.push(JSON.parse(JSON.stringify(m))); },
  };
  return { ctx, calls, files, saved, manifest };
}

// --- list ---

test('list formats each prototype with id, name and versions', async () => {
  const { ctx, calls } = makeCtx({ list: [
    { id: 'ID_C', name: 'Checkout', shareLink: 'https://r/p/t', publishedVersion: 2, draftVersion: 3 },
  ] });
  const result = await handlers.list(ctx, {});
  expect(calls[0]).toEqual(['list']);
  expect(result.text).toMatch(/Checkout/);
  expect(result.text).toMatch(/ID_C/);
  expect(result.text).toMatch(/published v2/i);
  expect(result.text).toMatch(/draft v3/i);
});

test('list reports when there are no prototypes', async () => {
  const { ctx } = makeCtx({ list: [] });
  const result = await handlers.list(ctx, {});
  expect(result.text).toMatch(/No prototypes found/i);
});

// --- pull ---

test('pull resolves file→id, calls v2 feedback, and saves manifest', async () => {
  const { ctx, calls, saved } = makeCtx({
    feedback: {
      threads: [{ id: 'c1', tag: 'bug', text: 'broken', originalVersion: 2, state: 'open', replyCount: 0, links: {} }],
      nextCursor: null, complete: true,
    },
  });
  const result = await handlers.pull(ctx, { file_or_id: 'checkout.html' });
  expect(calls[0]).toEqual(['feedback', 'ID_C', { state: 'open' }]);
  expect(result.text).toMatch(/broken/);
  expect(saved.length).toBe(1);
});

test('pull does NOT advance sourceBase', async () => {
  const { ctx, saved } = makeCtx({
    feedback: { threads: [], nextCursor: null, complete: true },
  });
  await handlers.pull(ctx, { file_or_id: 'checkout.html' });
  if (saved.length > 0) {
    // sourceBase must not change from what it was (v1, base-sha256)
    expect(saved[0].prototypes['checkout.html'].sourceBase).toEqual({
      version: 1, sha256: 'base-sha256', kind: 'downloaded',
    });
  }
});

test('pull formats element selectors and thread replies count', async () => {
  const { ctx } = makeCtx({
    feedback: {
      threads: [{ id: 'c1', tag: 'bug', text: 'broken', state: 'open', originalVersion: 1,
        element: { selector: '#btn' }, replyCount: 2, links: {} }],
      complete: true,
    },
  });
  const result = await handlers.pull(ctx, { file_or_id: 'checkout.html' });
  expect(result.text).toMatch(/@ #btn/);
  expect(result.text).toMatch(/2 repl/);
});

test('pull shows the anchored quote for a range comment', async () => {
  const { ctx } = makeCtx({
    feedback: {
      threads: [{ id: 'r1', type: 'range', tag: 'copy', text: 'reword this', state: 'open',
        originalVersion: 1, element: null,
        anchor: { quote: 'must authenticate', prefix: 'The system ', suffix: ' every request', start: 11, end: 28 },
        replyCount: 0, links: {} }],
      complete: true,
    },
  });
  const result = await handlers.pull(ctx, { file_or_id: 'checkout.html' });
  expect(result.text).toMatch(/reword this/);
  expect(result.text).toMatch(/"must authenticate"/);
});

test('pull collapses newlines and caps an over-long range quote', async () => {
  const longQuote = 'line A\nline B ' + 'x'.repeat(300);
  const { ctx } = makeCtx({
    feedback: {
      threads: [{ id: 'r1', type: 'range', tag: 'copy', text: 'tighten this', state: 'open',
        originalVersion: 1, element: null,
        anchor: { quote: longQuote, prefix: '', suffix: '', start: 0, end: longQuote.length },
        replyCount: 0, links: {} }],
      complete: true,
    },
  });
  const result = await handlers.pull(ctx, { file_or_id: 'checkout.html' });
  const bulletLines = result.text.split('\n').filter(l => l.trimStart().startsWith('•'));
  expect(bulletLines).toHaveLength(1);
  expect(bulletLines[0]).not.toMatch(/\n/);
  expect(bulletLines[0]).toMatch(/line A line B/);
  expect(bulletLines[0]).toMatch(/…/);
  expect(bulletLines[0].length).toBeLessThan(200);
});

// --- source ---

test('source (mode:inspect) returns metadata only, does NOT write file', async () => {
  const { ctx, files } = makeCtx({
    source: { bytes: '<html>live</html>', version: '2', versionId: 'vid2', sha256: 'sha2', contentType: 'html' },
  });
  const result = await handlers.source(ctx, { file_or_id: 'checkout.html', mode: 'inspect' });
  expect(result.text).toMatch(/Source v2/);
  expect(result.text).toMatch(/Inspect mode/);
  expect(result.structured.written).toBe(false);
  expect('checkout.html' in files).toBe(false);
});

test('source (mode:write) writes the bytes to the local file and records sourceBase', async () => {
  const { ctx, files, saved } = makeCtx({
    source: { bytes: '<html>live</html>', version: '2', versionId: 'vid2', sha256: 'sha2', contentType: 'html' },
  });
  const result = await handlers.source(ctx, { file_or_id: 'checkout.html', mode: 'write' });
  expect(files['checkout.html']).toBe('<html>live</html>');
  expect(result.text).toMatch(/Wrote/);
  expect(result.structured.written).toBe(true);
  // sourceBase must have been recorded
  expect(saved[0].prototypes['checkout.html'].sourceBase).toMatchObject({ version: 2, sha256: 'sha2', kind: 'downloaded' });
});

test('source (mode:write) does NOT overwrite a dirty local file unless overwrite:true', async () => {
  const baseEntry = { id: 'ID_C', sourceBase: { version: 1, sha256: 'other-sha', kind: 'downloaded' }, lastPush: null, observed: null };
  const { ctx, files } = makeCtx({
    source: { bytes: '<html>remote</html>', version: '2', versionId: 'vid2', sha256: 'sha2', contentType: 'html' },
    files: { 'checkout.html': '<html>local edits</html>' },
    manifest: { remote: 'https://r', prototypes: { 'checkout.html': baseEntry } },
  });
  const result = await handlers.source(ctx, { file_or_id: 'checkout.html', mode: 'write' });
  expect(files['checkout.html']).toBe('<html>local edits</html>');
  expect(result.text).toMatch(/uncommitted changes|overwrite/i);
});

test('source (mode:write, overwrite:true) replaces a dirty local file', async () => {
  const baseEntry = { id: 'ID_C', sourceBase: { version: 1, sha256: 'other-sha', kind: 'downloaded' }, lastPush: null, observed: null };
  const { ctx, files } = makeCtx({
    source: { bytes: '<html>remote</html>', version: '2', versionId: 'vid2', sha256: 'sha2', contentType: 'html' },
    files: { 'checkout.html': '<html>local edits</html>' },
    manifest: { remote: 'https://r', prototypes: { 'checkout.html': baseEntry } },
  });
  const result = await handlers.source(ctx, { file_or_id: 'checkout.html', mode: 'write', overwrite: true });
  expect(files['checkout.html']).toBe('<html>remote</html>');
  expect(result.text).toMatch(/Wrote/);
});

test('source (mode:write) writes normally when the local file is absent', async () => {
  const { ctx, files } = makeCtx({
    source: { bytes: '<html>fresh</html>', version: '1', versionId: 'vid1', sha256: 'fsha', contentType: 'html' },
  });
  const result = await handlers.source(ctx, { file_or_id: 'checkout.html', mode: 'write' });
  expect(files['checkout.html']).toBe('<html>fresh</html>');
  expect(result.text).toMatch(/Wrote/);
});

test('source (mode:write) surfaces a writeFile failure', async () => {
  const { ctx } = makeCtx({
    source: { bytes: '<html>fresh</html>', version: '1', versionId: 'vid1', sha256: 'x', contentType: 'html' },
  });
  ctx.writeFile = () => { throw new Error('EACCES: permission denied'); };
  const result = await handlers.source(ctx, { file_or_id: 'checkout.html', mode: 'write' });
  expect(result.text).toMatch(/Failed to write to checkout\.html/);
  expect(result.text).toMatch(/EACCES/);
});

test('source (bare id, mode:inspect) returns metadata for unknown id', async () => {
  const { ctx } = makeCtx({
    source: { bytes: '<html>inline</html>', version: '1', versionId: 'vid1', sha256: 'x', contentType: 'html' },
  });
  const result = await handlers.source(ctx, { file_or_id: 'UNKNOWN_ID', mode: 'inspect' });
  expect(result.structured.written).toBe(false);
});

// --- push ---

test('push reads the local file, sends sourceBase from manifest, and records lastPush', async () => {
  const { ctx, calls, saved } = makeCtx({
    files: { 'checkout.html': '<html>edited</html>' },
    manifest: { remote: 'https://r', prototypes: { 'checkout.html': {
      id: 'ID_C',
      sourceBase: { version: 2, sha256: 'sha-base', kind: 'downloaded' },
      lastPush: null, observed: null,
    } } },
    push: { version: 3, id: 'vid3', status: 'draft' },
  });
  const result = await handlers.push(ctx, { file: 'checkout.html', note: 'fix cart' });
  const call = calls.find(c => c[0] === 'pushVersionV2');
  expect(call[1]).toBe('ID_C');
  expect(call[2].sourceBaseVersion).toBe(2);
  expect(call[2].sourceBaseSha256).toBe('sha-base');
  expect(call[2].note).toBe('fix cart');
  expect(Buffer.isBuffer(call[2].buffer)).toBe(true);
  expect(result.text).toMatch(/draft v3/i);
  expect(saved[0].prototypes['checkout.html'].lastPush.version).toBe(3);
  // push also advances sourceBase
  expect(saved[0].prototypes['checkout.html'].sourceBase.kind).toBe('pushed');
});

test('push returns NO_SOURCE_BASIS when no basis established', async () => {
  const { ctx } = makeCtx({
    files: { 'checkout.html': '<html>x</html>' },
    manifest: { remote: 'https://r', prototypes: { 'checkout.html': {
      id: 'ID_C', sourceBase: null, lastPush: null, observed: null,
    } } },
  });
  const result = await handlers.push(ctx, { file: 'checkout.html' });
  expect(result.structured.error).toBe('NO_SOURCE_BASIS');
  expect(result.text).toMatch(/source basis/i);
});

test('push surfaces a 409 VERSION_CONFLICT as a clear message', async () => {
  const { ctx } = makeCtx({ files: { 'checkout.html': 'x' } });
  ctx.client.pushVersionV2 = async () => {
    const e = new Error('x'); e.status = 409;
    e.body = { code: 'VERSION_CONFLICT', message: 'prototype changed', details: { currentVersion: 5 } }; throw e;
  };
  const result = await handlers.push(ctx, { file: 'checkout.html' });
  expect(result.text).toMatch(/conflict/i);
});

test('push surfaces 404 and 401 with clear messages', async () => {
  const mk = () => makeCtx({ files: { 'checkout.html': 'x' } });
  const c1 = mk();
  c1.ctx.client.pushVersionV2 = async () => { const e = new Error('x'); e.status = 404; throw e; };
  expect((await handlers.push(c1.ctx, { file: 'checkout.html' })).text).toMatch(/not found/i);
  const c2 = mk();
  c2.ctx.client.pushVersionV2 = async () => { const e = new Error('x'); e.status = 401; throw e; };
  expect((await handlers.push(c2.ctx, { file: 'checkout.html' })).text).toMatch(/unauthorized/i);
});

test('push reports when the local file is missing (no basis → NO_SOURCE_BASIS)', async () => {
  const { ctx } = makeCtx({});
  // 'missing.html' has no entry in manifest → no source basis → handler returns before file read
  const result = await handlers.push(ctx, { file: 'missing.html' });
  expect(result.structured.error).toMatch(/NO_SOURCE_BASIS|FILE_NOT_FOUND/);
});

// --- status ---

test('status shows remote versions and local basis info', async () => {
  const { ctx } = makeCtx({
    manifest: { remote: 'https://r', prototypes: { 'checkout.html': {
      id: 'ID_C',
      sourceBase: { version: 2, sha256: 'basissha', kind: 'downloaded' },
      lastPush: { version: 2, sha256: 'basissha' },
      observed: { latestVersion: 2, publishedVersion: 2, draftVersion: null, publicationRevision: 1 },
    } } },
    versions: [
      { version: 3, isCurrent: false, isDraft: true },
      { version: 2, isCurrent: true, isDraft: false },
    ],
  });
  const result = await handlers.status(ctx, { file_or_id: 'checkout.html' });
  expect(result.text).toMatch(/remote/i);
  expect(result.text).toMatch(/3/); // remote latest
  expect(result.text).toMatch(/draft v3/i);
  expect(result.text).toMatch(/published v2/i);
});

test('status falls back to the id when the file is unknown', async () => {
  const { ctx } = makeCtx({ versions: [{ version: 1, isCurrent: true }] });
  const result = await handlers.status(ctx, { file_or_id: 'ID_ONLY' });
  expect(result.text).toMatch(/Status for ID_ONLY/);
});

// --- publish ---

test('publish reports the promoted version', async () => {
  const { ctx, calls } = makeCtx({ publish: { version: 3, status: 'published' } });
  const result = await handlers.publish(ctx, { file_or_id: 'checkout.html', version: 3 });
  const call = calls.find(c => c[0] === 'publishV2');
  expect(call[1]).toBe('ID_C');
  expect(call[2]).toBe(3);
  expect(result.text).toMatch(/published v3/i);
});

test('publish returns VERSION_REQUIRED when version is omitted', async () => {
  const { ctx } = makeCtx({});
  const result = await handlers.publish(ctx, { file_or_id: 'checkout.html' });
  expect(result.structured.error).toBe('VERSION_REQUIRED');
});

test('publish surfaces 404', async () => {
  const { ctx } = makeCtx({});
  ctx.client.publishV2 = async () => { const e = new Error('x'); e.status = 404; throw e; };
  const result = await handlers.publish(ctx, { file_or_id: 'checkout.html', version: 3 });
  expect(result.text).toMatch(/not found/i);
});

test('publish rethrows unexpected errors', async () => {
  const { ctx } = makeCtx({});
  ctx.client.publishV2 = async () => { throw new Error('boom'); };
  await expect(handlers.publish(ctx, { file_or_id: 'checkout.html', version: 3 })).rejects.toThrow('boom');
});

// --- resolve ---

test('resolve calls resolveThread with action:address', async () => {
  const { ctx, calls } = makeCtx({});
  const result = await handlers.resolve(ctx, { file_or_id: 'checkout.html', thread_id: 'c1', addressed_version: 3 });
  const call = calls.find(c => c[0] === 'resolveThread');
  expect(call[1]).toBe('ID_C');
  expect(call[2]).toBe('c1');
  expect(call[3]).toMatchObject({ action: 'address', addressedVersion: 3 });
  expect(result.text).toMatch(/addressed/i);
});

test('resolve surfaces a 404 as a clear message', async () => {
  const { ctx } = makeCtx({});
  ctx.client.resolveThread = async () => { const e = new Error('x'); e.status = 404; throw e; };
  const result = await handlers.resolve(ctx, { file_or_id: 'checkout.html', thread_id: 'nope', addressed_version: 1 });
  expect(result.text).toMatch(/not found/i);
});

// --- preview (orgId must come from the prototype detail response) ---

test('preview builds an admin URL using the org from the prototype detail', async () => {
  const { ctx } = makeCtx({});
  const result = await handlers.preview(ctx, { file_or_id: 'checkout.html', version: 2 });
  expect(result.structured.url).toBe('https://r/admin/orgs/org1/prototypes/ID_C/preview?version=2');
  expect(result.structured.requiresAdminSession).toBe(true);
});

test('preview errors clearly when the server did not return an orgId', async () => {
  const { ctx } = makeCtx({ prototype: { id: 'ID_C', draftVersion: 2, publishedVersion: 1 } }); // no orgId
  const result = await handlers.preview(ctx, { file_or_id: 'checkout.html', version: 2 });
  expect(result.structured.error).toBe('ORG_UNKNOWN');
  expect(result.structured.url).toBeUndefined();
});

// --- review brief ---

test('brief reads the published brief for a version', async () => {
  const { ctx, calls } = makeCtx({});
  const r = await handlers.brief(ctx, { file_or_id: 'checkout.html', version: 2 });
  const call = calls.find(c => c[0] === 'briefGet');
  expect(call[1]).toBe('ID_C');
  expect(call[2]).toBe(2);
  expect(r.structured.brief.heading).toBe('Welcome');
});

test('brief requires a version', async () => {
  const { ctx } = makeCtx({});
  const r = await handlers.brief(ctx, { file_or_id: 'checkout.html' });
  expect(r.structured.error).toBe('VERSION_REQUIRED');
});

test('brief draft:true reads the private draft', async () => {
  const { ctx, calls } = makeCtx({ briefGet: { version: 2, draft: { heading: 'H', body: 'B' }, draftRevision: 3, bindingRevision: 0 } });
  const r = await handlers.brief(ctx, { file_or_id: 'checkout.html', version: 2, draft: true });
  const call = calls.find(c => c[0] === 'briefGet');
  expect(call[3]).toEqual({ draft: true });
  expect(r.structured.draftRevision).toBe(3);
});

test('brief_save requires body and forwards the draft text', async () => {
  const { ctx, calls } = makeCtx({});
  const empty = await handlers.briefSave(ctx, { file_or_id: 'checkout.html', version: 2, body: '  ' });
  expect(empty.structured.error).toBe('BODY_REQUIRED');
  const ok = await handlers.briefSave(ctx, { file_or_id: 'checkout.html', version: 2, heading: 'H', body: 'Real body', expected_draft_revision: 0 });
  const call = calls.find(c => c[0] === 'briefSave');
  expect(call[3]).toMatchObject({ heading: 'H', body: 'Real body', expectedDraftRevision: 0 });
  expect(ok.text).toMatch(/Not visible to reviewers/);
});

test('brief_publish surfaces a stale-revision conflict', async () => {
  const { ctx } = makeCtx({});
  ctx.client.briefPublish = async () => { const e = new Error('x'); e.status = 409; e.body = { message: 'changed' }; throw e; };
  const r = await handlers.briefPublish(ctx, { file_or_id: 'checkout.html', version: 2 });
  expect(r.structured.error).toBe('STALE_ACTION');
});

test('brief_publish reports a successful publish', async () => {
  const { ctx, calls } = makeCtx({});
  const r = await handlers.briefPublish(ctx, { file_or_id: 'checkout.html', version: 2, expected_draft_revision: 1, expected_binding_revision: 0 });
  const call = calls.find(c => c[0] === 'briefPublish');
  expect(call[3]).toMatchObject({ expectedDraftRevision: 1, expectedBindingRevision: 0 });
  expect(r.text).toMatch(/Published review brief/);
});

test('brief_unpublish maps 404 to a clear message', async () => {
  const { ctx } = makeCtx({});
  ctx.client.briefUnpublish = async () => { const e = new Error('x'); e.status = 404; throw e; };
  const r = await handlers.briefUnpublish(ctx, { file_or_id: 'checkout.html', version: 2 });
  expect(r.structured.error).toBe('NOT_FOUND');
});
