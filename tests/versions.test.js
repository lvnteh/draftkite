// tests/versions.test.js
const os = require('os');
process.env.UPLOADS_PATH = os.tmpdir();

const hasDb = !!process.env.DATABASE_URL;
jest.setTimeout(15000);
const { initDb, getDb, closeDb } = require('../src/db');
const { ensurePublishedV1 } = require('./fixtures');
const { nanoid } = require('nanoid');

let orgId;
async function mkOrg() {
  orgId = nanoid(12);
  await getDb().query(
    'INSERT INTO organizations (id, name, created_at) VALUES ($1,$2,$3)',
    [orgId, 'Test Org', new Date().toISOString()]);
  return orgId;
}

async function mkProto() {
  const id = nanoid(12);
  await getDb().query(
    'INSERT INTO prototypes (id,name,filename,share_token,created_at,org_id) VALUES ($1,$2,$3,$4,$5,$6)',
    [id, 'P', `${id}.html`, nanoid(12), new Date().toISOString(), orgId]);
  return id;
}

(hasDb ? describe : describe.skip)('schema: versions + tokens', () => {
  beforeAll(async () => { await initDb(); await mkOrg(); });
  afterAll(async () => { await closeDb(); });

  test('api_tokens table exists with expected columns', async () => {
    const { rows } = await getDb().query(
      `SELECT column_name FROM information_schema.columns WHERE table_name = 'api_tokens'`
    );
    const cols = rows.map(r => r.column_name);
    expect(cols).toEqual(expect.arrayContaining(
      ['id', 'user_id', 'token_hash', 'name', 'created_at', 'last_used_at']));
  });

  test('prototype_versions table exists with expected columns', async () => {
    const { rows } = await getDb().query(
      `SELECT column_name FROM information_schema.columns WHERE table_name = 'prototype_versions'`
    );
    const cols = rows.map(r => r.column_name);
    expect(cols).toEqual(expect.arrayContaining(
      ['id', 'prototype_id', 'version', 'filename', 'status', 'note', 'created_at']));
  });

  test('prototypes gains published_version_id and draft_version_id', async () => {
    const { rows } = await getDb().query(
      `SELECT column_name FROM information_schema.columns WHERE table_name = 'prototypes'`
    );
    const cols = rows.map(r => r.column_name);
    expect(cols).toEqual(expect.arrayContaining(['published_version_id', 'draft_version_id']));
  });

  test('comments gains version_id', async () => {
    const { rows } = await getDb().query(
      `SELECT column_name FROM information_schema.columns WHERE table_name = 'comments'`
    );
    expect(rows.map(r => r.column_name)).toContain('version_id');
  });

});

(hasDb ? describe : describe.skip)('version service', () => {
  // These tests share protoId and run in order: createDraft (v2) → publish → latestVersion.
  const versions = require('../src/services/versions');
  let protoId, userId;

  beforeAll(async () => {
    await initDb();
    await mkOrg();
    userId = nanoid(12);
    await getDb().query('INSERT INTO users (id,email,password_hash,created_at) VALUES ($1,$2,$3,$4)',
      [userId, `ver-${userId}@sap.com`, 'x', new Date().toISOString()]);
    protoId = nanoid(12);
    await getDb().query(
      'INSERT INTO prototypes (id,name,filename,share_token,created_at,owner_id,org_id) VALUES ($1,$2,$3,$4,$5,$6,$7)',
      [protoId, 'Ver', `${protoId}.html`, nanoid(12), new Date().toISOString(), userId, orgId]);
    await ensurePublishedV1(); // directly-inserted fixture prototype needs its v1
  });
  afterAll(async () => { await closeDb(); });

  test('createDraft allocates the next version number as a draft', async () => {
    const v = await versions.createDraft(protoId, `${protoId}-v2.html`, 'my note');
    expect(v.version).toBe(2);
    expect(v.status).toBe('draft');
    const { rows } = await getDb().query('SELECT draft_version_id FROM prototypes WHERE id = $1', [protoId]);
    expect(rows[0].draft_version_id).toBe(v.id);
  });

  test('resolvePublishedFile returns the v1 filename before any publish', async () => {
    const file = await versions.resolvePublishedFile(protoId);
    expect(file).toBe(`${protoId}.html`);
  });

  test('publish promotes the draft and moves the published pointer', async () => {
    await versions.publish(protoId, 2);
    const file = await versions.resolvePublishedFile(protoId);
    expect(file).toBe(`${protoId}-v2.html`);
    const { rows } = await getDb().query(
      'SELECT status FROM prototype_versions WHERE prototype_id = $1 AND version = 2', [protoId]);
    expect(rows[0].status).toBe('published');
  });

  test('latestVersion returns the highest version number', async () => {
    expect(await versions.latestVersion(protoId)).toBe(2);
  });

  test('createDraft records content_type', async () => {
    const v = await versions.createDraft(protoId, `${nanoid(12)}.md`, 'md draft', 'markdown');
    const { rows } = await getDb().query('SELECT content_type FROM prototype_versions WHERE id = $1', [v.id]);
    expect(rows[0].content_type).toBe('markdown');
  });

  test('resolvePublished returns filename + content_type', async () => {
    const info = await versions.resolvePublished(protoId);
    expect(info).toHaveProperty('filename');
    expect(info).toHaveProperty('contentType');
  });

  test('setPublished promotes a draft, then re-points to an older published version without 409', async () => {
    const p = await mkProto();                     // helper already in versions.test.js
    const v1 = await versions.createDraft(p, 'f1.html', 'v1');
    await versions.setPublished(p, v1.version);    // v1 live
    const v2 = await versions.createDraft(p, 'f2.html', 'v2');
    const r2 = await versions.setPublished(p, v2.version);
    expect(r2.promoted).toBe(true);                // draft promoted
    expect(r2.status).toBe('published');

    const back = await versions.setPublished(p, v1.version);  // switch BACK (Review Focus #5)
    expect(back.promoted).toBe(false);             // already published → re-point only, no CONFLICT
    const { rows } = await getDb().query('SELECT published_version_id FROM prototypes WHERE id = $1', [p]);
    expect(rows[0].published_version_id).toBe(back.publishedVersionId);
  });

  test('setPublished on a missing version throws CONFLICT', async () => {
    const p = await mkProto();
    await expect(versions.setPublished(p, 99)).rejects.toMatchObject({ code: 'CONFLICT' });
  });

  test('list/resolve helpers respect status and flag the live version', async () => {
    const p = await mkProto();
    const v1 = await versions.createDraft(p, 'f1.html', 'first');
    await versions.setPublished(p, v1.version);
    const v2 = await versions.createDraft(p, 'f2.html', 'second'); // stays draft

    const pub = await versions.listPublishedVersions(p);
    expect(pub.map(v => v.version)).toEqual([1]);                 // draft excluded
    expect(pub[0].isCurrent).toBe(true);

    const all = await versions.listAllVersions(p);
    expect(all.map(v => v.version)).toEqual([2, 1]);              // newest-first
    expect(all.find(v => v.version === 2).isDraft).toBe(true);    // every draft flagged
    expect(all.find(v => v.version === 1).isCurrent).toBe(true);

    const r1 = await versions.resolvePublishedVersion(p, 1);
    expect(r1).toMatchObject({ version: 1, filename: 'f1.html', contentType: 'html' });
    expect(await versions.resolvePublishedVersion(p, 2)).toBeNull();   // draft → null
    expect(await versions.resolvePublishedVersion(p, 'x')).toBeNull(); // non-integer → null
    void v2;
  });
});
