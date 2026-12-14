// tests/content-origin.test.js
// Separate content origin (CONTENT_ORIGIN): signed capability URLs, host
// isolation, and the headers that make allow-same-origin safe there.
const os = require('os');
process.env.UPLOADS_PATH = os.tmpdir();
process.env.CONTENT_ORIGIN = 'http://content.test';
jest.setTimeout(20000);

const HTML_DOC = '<!DOCTYPE html><html><head></head><body><h1 id="h">Proto</h1></body></html>';
jest.mock('../src/services/storage', () => {
  const files = new Map();
  return {
    putPrototype: jest.fn(async (f, b) => { files.set(f, String(b)); }),
    getPrototype: jest.fn(async (f) => (files.has(f) ? files.get(f) : null)),
    deletePrototype: jest.fn(async (f) => { files.delete(f); }),
    putImage: jest.fn(async () => {}), getImage: jest.fn(async () => null), deleteImage: jest.fn(async () => {}),
    SCREENSHOT_PREFIX: 'screenshots/', __files: files,
  };
});

jest.resetModules(); // config was loaded by the setup file before CONTENT_ORIGIN was set
const request = require('supertest');
const { nanoid } = require('nanoid');
const { initDb, getDb, closeDb } = require('../src/db');
const storage = require('../src/services/storage');
const contentUrls = require('../src/services/contentUrls');
const app = require('../src/server');

const SHELL = 'http://app.test';
let protoId, versionId;

beforeAll(async () => {
  await initDb();
  const now = new Date().toISOString();
  const orgId = nanoid(12), userId = nanoid(12);
  protoId = nanoid(12); versionId = nanoid(12);
  await getDb().query('INSERT INTO users (id,email,password_hash,created_at) VALUES ($1,$2,$3,$4)', [userId, `co-${userId}@sap.com`, 'x', now]);
  await getDb().query('INSERT INTO organizations (id,name,created_at) VALUES ($1,$2,$3)', [orgId, 'co', now]);
  const filename = `${protoId}.html`;
  storage.__files.set(filename, HTML_DOC);
  await getDb().query('INSERT INTO prototypes (id,name,filename,share_token,created_at,owner_id,org_id,content_type) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)',
    [protoId, 'co', filename, nanoid(12), now, userId, orgId, 'html']);
  await getDb().query("INSERT INTO prototype_versions (id,prototype_id,version,filename,status,created_at,content_type) VALUES ($1,$2,1,$3,'published',$4,'html')",
    [versionId, protoId, filename, now]);
});
afterAll(async () => { await closeDb(); });

const onContent = (path) => request(app).get(path).set('Host', 'content.test');
const tokenOf = (url) => url.slice(url.indexOf('/c/') + 3);

describe('signed content URLs', () => {
  test('round-trip, tamper and expiry', () => {
    const url = contentUrls.frameUrl({ prototypeId: protoId, versionId, shellOrigin: SHELL });
    expect(url.startsWith('http://content.test/c/')).toBe(true);
    const t = tokenOf(url);
    expect(contentUrls.verify(t)).toMatchObject({ k: 'frame', p: protoId, v: versionId, o: SHELL });
    const [body, mac] = t.split('.');
    const forged = Buffer.from(JSON.stringify({ ...JSON.parse(Buffer.from(body, 'base64url')), p: 'other' })).toString('base64url');
    expect(contentUrls.verify(`${forged}.${mac}`)).toBeNull();
    expect(contentUrls.verify(t, Date.now() + 5 * 3600 * 1000)).toBeNull();
    expect(contentUrls.verify('garbage')).toBeNull();
  });
});

describe('content host', () => {
  test('frame document: allow-same-origin sandbox, embeddable only by the shell, no referrer', async () => {
    const t = tokenOf(contentUrls.frameUrl({ prototypeId: protoId, versionId, shellOrigin: SHELL }));
    const res = await onContent(`/c/${t}`);
    expect(res.status).toBe(200);
    expect(res.headers['content-security-policy']).toBe(`sandbox allow-scripts allow-forms allow-same-origin; frame-ancestors ${SHELL}`);
    expect(res.headers['x-frame-options']).toBeUndefined();
    expect(res.headers['referrer-policy']).toBe('no-referrer');
    expect(res.text).toContain('<h1 id="h">Proto</h1>');
    expect(res.text).toContain(`data-shell-origin="${SHELL}"`);
  });

  test('preview document is top-level only', async () => {
    const t = tokenOf(contentUrls.previewUrl({ prototypeId: protoId, versionId, highlightId: '' }));
    const res = await onContent(`/c/${t}`);
    expect(res.status).toBe(200);
    expect(res.headers['content-security-policy']).toContain("frame-ancestors 'none'");
    expect(res.text).toContain('/sdk/preview.js');
  });

  test('invalid token is 404; the app itself is unreachable on the content host', async () => {
    expect((await onContent('/c/nope.nope')).status).toBe(404);
    for (const p of ['/', '/admin/login', '/api/v2/context', '/health', `/prototypes/${protoId}/threads/x`]) {
      expect((await onContent(p)).status).toBe(404);
    }
    expect((await onContent('/sdk/frame-bridge.js')).status).toBe(200);
  });

  test('the app host does not serve content documents', async () => {
    const t = tokenOf(contentUrls.frameUrl({ prototypeId: protoId, versionId, shellOrigin: SHELL }));
    const res = await request(app).get(`/c/${t}`).set('Host', 'app.test');
    expect(res.status).not.toBe(200);
  });
});
