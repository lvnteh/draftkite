// src/routes/apiV2.js
// V2 REST surface. Bearer-authenticated with scope enforcement.
// All routes return structured JSON errors; no HTML error pages.
const express = require('express');
const crypto = require('crypto');
const { nanoid } = require('nanoid');
const multer = require('multer');
const { getDb } = require('../db');
const { apiV2Auth, requireScope } = require('../middleware/apiV2Auth');
const storageErrors = require('../middleware/storageErrors');
const config = require('../config');
const storage = require('../services/storage');
const versions = require('../services/versions');
const annotations = require('../services/annotations');
const reviewerInvitations = require('../services/reviewerInvitations');
const apiOperations = require('../services/apiOperations');
const reviewBriefs = require('../services/reviewBriefs');
const filetype = require('../services/filetype');
const { ALL_SCOPES, DEFAULT_SCOPES } = require('../services/tokens');

const router = express.Router();
router.use(apiV2Auth);

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: config.maxPrototypeBytes },
  fileFilter: (_req, file, cb) => cb(null, filetype.isAccepted(file.originalname)),
});

// Unique requestId per request for error correlation.
router.use((req, _res, next) => {
  req.v2RequestId = nanoid(16);
  next();
});

// Expected-org guard (plan §5): a client bound to an org sends
// X-Draftkite-Expected-Org on mutations. If it names a DIFFERENT org than the
// token resolves to, reject with 409 ORG_MISMATCH rather than silently acting
// in the token's org — this catches a manifest pointed at the wrong org. Absent
// header = no assertion (back-compat); GET/HEAD are never checked.
router.use((req, res, next) => {
  if (req.method === 'GET' || req.method === 'HEAD') return next();
  const expected = req.headers['x-draftkite-expected-org'];
  if (expected && String(expected) !== String(req.orgId)) {
    return res.status(409).json({
      code: 'ORG_MISMATCH',
      message: 'This token is bound to a different organization than the request expected.',
      details: { tokenOrg: req.orgId },
      requestId: req.v2RequestId,
    });
  }
  next();
});

// Shared structured error helper (also exported for use inside handlers).
function v2Error(res, status, code, message, details, requestId) {
  const body = { code, message, requestId };
  if (details) body.details = details;
  return res.status(status).json(body);
}

// Fetch a prototype only if it belongs to the caller's org.
async function getOwned(id, orgId) {
  if (!orgId) return null;
  const { rows } = await getDb().query(
    `SELECT p.id, p.name, p.content_type, p.share_token,
            p.publication_revision,
            pub.id AS pub_id, pub.version AS pub_version, pub.source_sha256 AS pub_sha,
            dr.id  AS dr_id,  dr.version  AS dr_version,  dr.source_sha256  AS dr_sha,
            (SELECT MAX(v.version) FROM prototype_versions v WHERE v.prototype_id = p.id) AS latest_version
     FROM prototypes p
     LEFT JOIN prototype_versions pub ON pub.id = p.published_version_id
     LEFT JOIN prototype_versions dr  ON dr.id  = p.draft_version_id
     WHERE p.id = $1 AND p.org_id = $2`, [id, orgId]);
  return rows[0] || null;
}

// A typed error a wrapped mutation can throw for a client-visible 4xx/409. The
// idempotency wrapper releases the claim (so a corrected retry is not wedged) and
// maps it to a structured response. Only SUCCESSFUL returns are persisted as
// idempotent receipts — a validation failure must not be replayed to a fixed retry.
class ApiError extends Error {
  constructor(status, code, message, details) {
    super(message); this.name = 'ApiError';
    this.httpStatus = status; this.code = code; this.details = details || null;
  }
}

function withIdempotency(routeKey, fingerprintPayload, work) {
  return async (req, res) => {
    const key = req.headers['idempotency-key'];
    if (!key || typeof key !== 'string' || key.length < 8 || key.length > 200) {
      return v2Error(res, 428, 'IDEMPOTENCY_KEY_REQUIRED',
        'An Idempotency-Key header (a client-generated UUID, 8–200 chars) is required for this operation.',
        null, req.v2RequestId);
    }
    const fp = apiOperations.fingerprint(req.method, routeKey, fingerprintPayload(req));
    let claimResult;
    try {
      claimResult = await apiOperations.claim({
        orgId: req.orgId, tokenId: req.tokenId, operationId: key,
        method: req.method, route: routeKey, fp,
      });
    } catch (e) {
      if (e.code === 'IDEMPOTENCY_MISMATCH') {
        return v2Error(res, 409, 'IDEMPOTENCY_MISMATCH',
          'This Idempotency-Key was already used for a different request.', null, req.v2RequestId);
      }
      if (e.code === 'OPERATION_IN_PROGRESS') {
        return v2Error(res, 409, 'OPERATION_IN_PROGRESS',
          'An identical operation is already in progress. Retry after it settles, or query GET /api/v2/operations/' + key + '.',
          null, req.v2RequestId);
      }
      throw e;
    }
    if (!claimResult.claimed) {
      const { resultCode, resultRef } = claimResult.replay;
      const body = resultRef ? { ...resultRef } : {};
      delete body.fp;
      body.idempotentReplay = true;
      body.requestId = req.v2RequestId;
      return res.status(resultCode).json(body);
    }
    // We own this operation id. Run the work.
    let out;
    try {
      out = await work(req);
    } catch (e) {
      // Any failure releases the claim so a corrected/genuine retry can proceed.
      await apiOperations.release({ orgId: req.orgId, tokenId: req.tokenId, operationId: key }).catch(() => {});
      if (e instanceof ApiError) {
        return v2Error(res, e.httpStatus, e.code, e.message, e.details, req.v2RequestId);
      }
      // Storage-capacity/maintenance/size errors map to their stable codes.
      if (storageErrors.respond(e, req, res)) return;
      console.error(`${routeKey} error:`, e);
      return v2Error(res, 500, 'SERVER_ERROR', 'Internal server error.', null, req.v2RequestId);
    }
    // Persist a safe reference, then reply. A crash between store and send still
    // lets the client reconcile via GET /operations/:id.
    await apiOperations.complete({
      orgId: req.orgId, tokenId: req.tokenId, operationId: key, fp,
      resultCode: out.status, resultRef: out.body,
    }).catch(() => { /* receipt best-effort; the write itself already committed */ });
    return res.status(out.status).json({ ...out.body, requestId: req.v2RequestId });
  };
}

// --- M1: GET /api/v2/context -------------------------------------------------

router.get('/context', async (req, res) => {
  try {
    const { rows: orgRows } = await getDb().query(
      'SELECT id, name FROM organizations WHERE id = $1', [req.orgId]);
    const org = orgRows[0];
    const { rows: userRows } = await getDb().query(
      'SELECT id, email FROM users WHERE id = $1', [req.userId]);
    const user = userRows[0];
    res.json({
      userId: req.userId,
      tokenId: req.tokenId,
      org: org ? { id: org.id, name: org.name } : null,
      scopes: req.tokenScopes,
      capabilities: {
        contractVersion: 'v2',
        paginationCursor: true,
        threadLinks: true,
        sourceHashes: true,
        publicationRevision: true,
        scopedTokens: true,
        idempotency: true,
        expectedOrg: true,
        reviewBrief: true,
      },
      limits: {
        maxPrototypeBytes: config.maxPrototypeBytes,
        maxPageSize: 100,
      },
      links: {
        settingsTokens: `${config.baseUrl}/admin/settings`,
      },
      userEmail: user ? user.email : null,
      requestId: req.v2RequestId,
    });
  } catch (err) {
    console.error('GET /api/v2/context error:', err);
    v2Error(res, 500, 'SERVER_ERROR', 'Internal server error.', null, req.v2RequestId);
  }
});

// --- M11/§11: GET /api/v2/operations/:operationId ----------------------------
// Recover the outcome of a prior mutation the client sent under this operation
// id (= its Idempotency-Key) when the response was lost. Scoped to the caller's
// (org, token): another token can never read a different token's receipt. Never
// returns a secret-bearing result (invitation links are excluded from receipts).
router.get('/operations/:operationId', async (req, res) => {
  try {
    const op = await apiOperations.get({
      orgId: req.orgId, tokenId: req.tokenId, operationId: req.params.operationId,
    });
    if (!op) {
      return v2Error(res, 404, 'OPERATION_NOT_FOUND',
        'No operation receipt found for this id (it may have expired or never existed).',
        null, req.v2RequestId);
    }
    res.json({ ...op, requestId: req.v2RequestId });
  } catch (err) {
    console.error('GET /api/v2/operations/:operationId error:', err);
    v2Error(res, 500, 'SERVER_ERROR', 'Internal server error.', null, req.v2RequestId);
  }
});

router.get('/prototypes', requireScope('prototypes:read'), async (req, res) => {
  try {
    const cursor = req.query.cursor || null;
    const limit = Math.min(parseInt(req.query.limit, 10) || 50, 100);
    const params = [req.orgId];
    let cursorClause = '';
    if (cursor) {
      params.push(cursor);
      cursorClause = `AND p.id < $${params.length}`;
    }
    const { rows } = await getDb().query(`
      SELECT p.id, p.name, p.content_type, p.share_token, p.publication_revision,
        pub.id AS pub_id, pub.version AS pub_version,
        dr.id  AS dr_id,  dr.version  AS dr_version,
        (SELECT MAX(v.version) FROM prototype_versions v WHERE v.prototype_id = p.id) AS latest_version
      FROM prototypes p
      LEFT JOIN prototype_versions pub ON pub.id = p.published_version_id
      LEFT JOIN prototype_versions dr  ON dr.id  = p.draft_version_id
      WHERE p.org_id = $1 ${cursorClause}
      ORDER BY p.id DESC LIMIT $${params.length + 1}`, [...params, limit + 1]);
    const hasMore = rows.length > limit;
    const page = rows.slice(0, limit);
    res.json({
      prototypes: page.map(r => ({
        id: r.id, name: r.name, contentType: r.content_type || 'html',
        shareLink: `${config.baseUrl}/p/${r.share_token}`,
        publishedVersion: r.pub_version || null,
        publishedVersionId: r.pub_id || null,
        draftVersion: r.dr_version || null,
        draftVersionId: r.dr_id || null,
        latestVersion: r.latest_version || null,
        publicationRevision: r.publication_revision || 0,
      })),
      nextCursor: hasMore ? page[page.length - 1].id : null,
    });
  } catch (err) {
    console.error('GET /api/v2/prototypes error:', err);
    v2Error(res, 500, 'SERVER_ERROR', 'Internal server error.', null, req.v2RequestId);
  }
});

// --- M1: GET /api/v2/prototypes/:id ------------------------------------------

router.get('/prototypes/:id', requireScope('prototypes:read'), async (req, res) => {
  try {
    const proto = await getOwned(req.params.id, req.orgId);
    if (!proto) return v2Error(res, 404, 'NOT_FOUND', 'Prototype not found.', null, req.v2RequestId);
    res.json({
      id: proto.id, name: proto.name, contentType: proto.content_type || 'html',
      orgId: req.orgId,
      shareLink: `${config.baseUrl}/p/${proto.share_token}`,
      publishedVersion: proto.pub_version || null,
      publishedVersionId: proto.pub_id || null,
      draftVersion: proto.dr_version || null,
      draftVersionId: proto.dr_id || null,
      latestVersion: proto.latest_version || null,
      publicationRevision: proto.publication_revision || 0,
      links: {
        versions: `/api/v2/prototypes/${proto.id}/versions`,
        threads: `/api/v2/prototypes/${proto.id}/threads`,
        source: `/api/v2/prototypes/${proto.id}/source`,
      },
    });
  } catch (err) {
    console.error('GET /api/v2/prototypes/:id error:', err);
    v2Error(res, 500, 'SERVER_ERROR', 'Internal server error.', null, req.v2RequestId);
  }
});

// --- M4: POST /api/v2/prototypes — create a new prototype with initial draft ---

router.post('/prototypes', requireScope('prototypes:write'), upload.single('file'),
  withIdempotency('POST /prototypes',
    (req) => ({
      name: typeof req.body.name === 'string' ? req.body.name.trim().slice(0, 200) : null,
      fileSha: req.file ? crypto.createHash('sha256').update(req.file.buffer).digest('hex') : null,
    }),
    async (req) => {
      if (!req.file) throw new ApiError(400, 'FILE_REQUIRED', 'An .html or .md file is required.');
      const contentType = filetype.contentTypeForFilename(req.file.originalname);
      if (!contentType) throw new ApiError(400, 'UNSUPPORTED_FILE', 'Only .html or .md files are accepted.');
      const name = typeof req.body.name === 'string' ? req.body.name.trim().slice(0, 200) : req.file.originalname;
      if (!name) throw new ApiError(400, 'NAME_REQUIRED', 'Prototype name is required.');

      const sha256 = crypto.createHash('sha256').update(req.file.buffer).digest('hex');
      const protoId = nanoid(12);
      const shareToken = nanoid(12);
      const ext = filetype.extForContentType(contentType);
      const filename = `${nanoid(12)}.${ext}`;

      await storage.putPrototype(filename, req.file.buffer, filetype.mimeForContentType(contentType));
      try {
        await getDb().query(
          'INSERT INTO prototypes (id, name, filename, share_token, created_at, owner_id, org_id, content_type) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)',
          [protoId, name, filename, shareToken, new Date().toISOString(), req.userId, req.orgId, contentType]);
        const v = await versions.createDraft(protoId, filename, req.body.note || null, contentType, { sourceSha256: sha256 });
        const previewUrl = `${config.baseUrl}/admin/orgs/${req.orgId}/prototypes/${protoId}/preview?version=${v.version}`;
        return { status: 201, body: {
          id: protoId, name, contentType,
          version: v.version, versionId: v.id, sourceSha256: sha256,
          shareLink: `${config.baseUrl}/p/${shareToken}`,
          previewLink: previewUrl,
        } };
      } catch (e) {
        await storage.deletePrototype(filename).catch(() => {});
        throw e;
      }
    }));

// --- M4: GET /api/v2/prototypes/:id/versions ---------------------------------

router.get('/prototypes/:id/versions', requireScope('prototypes:read'), async (req, res) => {
  try {
    if (!await getOwned(req.params.id, req.orgId)) return v2Error(res, 404, 'NOT_FOUND', 'Prototype not found.', null, req.v2RequestId);
    const allVersions = await versions.listAllVersions(req.params.id);
    // Attach proposed thread IDs per version.
    const vIds = allVersions.map(v => v.id).filter(Boolean);
    let proposedMap = {};
    if (vIds.length > 0) {
      const { rows: pvt } = await getDb().query(
        `SELECT version_id, thread_id FROM prototype_version_threads WHERE version_id = ANY($1)`,
        [vIds]);
      pvt.forEach(r => { (proposedMap[r.version_id] ||= []).push(r.thread_id); });
    }
    res.json(allVersions.map(v => ({
      id: v.id, version: v.version, status: v.status, note: v.note,
      contentType: v.contentType, createdAt: v.createdAt,
      isCurrent: v.isCurrent, isDraft: v.isDraft,
      sourceSha256: v.sourceSha256,
      proposedThreadIds: proposedMap[v.id] || [],
    })));
  } catch (err) {
    console.error('GET /api/v2/prototypes/:id/versions error:', err);
    v2Error(res, 500, 'SERVER_ERROR', 'Internal server error.', null, req.v2RequestId);
  }
});

// --- M4: GET /api/v2/prototypes/:id/source -----------------------------------

router.get('/prototypes/:id/source', requireScope('prototypes:read'), async (req, res) => {
  try {
    const proto = await getOwned(req.params.id, req.orgId);
    if (!proto) return v2Error(res, 404, 'NOT_FOUND', 'Prototype not found.', null, req.v2RequestId);

    let vRow;
    if (req.query.version) {
      const v = parseInt(req.query.version, 10);
      if (Number.isNaN(v)) return v2Error(res, 400, 'INVALID_VERSION', 'version must be an integer.', null, req.v2RequestId);
      const { rows } = await getDb().query(
        'SELECT id, version, filename, content_type, source_sha256 FROM prototype_versions WHERE prototype_id = $1 AND version = $2',
        [req.params.id, v]);
      vRow = rows[0] || null;
    } else {
      const { rows } = await getDb().query(
        `SELECT pv.id, pv.version, pv.filename, pv.content_type, pv.source_sha256
         FROM prototypes p JOIN prototype_versions pv ON pv.id = p.published_version_id
         WHERE p.id = $1`, [req.params.id]);
      vRow = rows[0] || null;
    }
    if (!vRow) return v2Error(res, 404, 'VERSION_NOT_FOUND', 'Version not found.', null, req.v2RequestId);

    const raw = await storage.getPrototype(vRow.filename);
    if (raw === null) return v2Error(res, 404, 'FILE_NOT_FOUND', 'Source file not found.', null, req.v2RequestId);

    const contentTypeName = vRow.content_type || 'html';
    const mime = filetype.mimeForContentType(contentTypeName);
    res.setHeader('X-Draftkite-Version-Id', vRow.id);
    res.setHeader('X-Draftkite-Version', String(vRow.version));
    res.setHeader('X-Draftkite-Content-Type', contentTypeName);
    if (vRow.source_sha256) res.setHeader('X-Draftkite-Source-Sha256', vRow.source_sha256);
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Content-Disposition', `attachment; filename="source.${filetype.extForContentType(contentTypeName)}"`);
    // For HTML, also apply sandbox defense-in-depth (this is a machine download,
    // but it prevents accidental execution if opened in a browser).
    if (contentTypeName === 'html') {
      res.setHeader('Content-Security-Policy', "default-src 'none';");
    }
    res.setHeader('Content-Type', mime);
    res.send(typeof raw === 'string' ? Buffer.from(raw, 'utf8') : raw);
  } catch (err) {
    if (storageErrors.respond(err, req, res)) return;
    console.error('GET /api/v2/prototypes/:id/source error:', err);
    v2Error(res, 500, 'SERVER_ERROR', 'Internal server error.', null, req.v2RequestId);
  }
});

// --- M4: POST /api/v2/prototypes/:id/versions — push a new draft -------------

router.post('/prototypes/:id/versions', requireScope('prototypes:write'), upload.single('file'),
  withIdempotency('POST /prototypes/:id/versions',
    (req) => ({
      id: req.params.id,
      baseVersion: req.body.sourceBaseVersion != null ? parseInt(req.body.sourceBaseVersion, 10) : null,
      fileSha: req.file ? crypto.createHash('sha256').update(req.file.buffer).digest('hex') : null,
    }),
    async (req) => {
      const proto = await getOwned(req.params.id, req.orgId);
      if (!proto) throw new ApiError(404, 'NOT_FOUND', 'Prototype not found.');
      if (!req.file) throw new ApiError(400, 'FILE_REQUIRED', 'An .html or .md file is required.');

      const lockedType = proto.content_type || 'html';
      if (filetype.contentTypeForFilename(req.file.originalname) !== lockedType) {
        throw new ApiError(400, 'WRONG_CONTENT_TYPE', `This prototype accepts ${lockedType} files only.`);
      }

      // V2 requires explicit source basis: sourceBaseVersion + sourceBaseSha256.
      const baseVersion = req.body.sourceBaseVersion != null ? parseInt(req.body.sourceBaseVersion, 10) : undefined;
      const baseSha = typeof req.body.sourceBaseSha256 === 'string' ? req.body.sourceBaseSha256.trim() : null;
      if (baseVersion == null || Number.isNaN(baseVersion) || !baseSha) {
        throw new ApiError(428, 'SOURCE_BASE_REQUIRED',
          'sourceBaseVersion (integer) and sourceBaseSha256 are required for v2 uploads.');
      }

      // Verify the sha256 matches the declared basis version.
      const { rows: bRows } = await getDb().query(
        'SELECT source_sha256 FROM prototype_versions WHERE prototype_id = $1 AND version = $2',
        [req.params.id, baseVersion]);
      if (bRows[0] && bRows[0].source_sha256 && bRows[0].source_sha256 !== baseSha) {
        throw new ApiError(409, 'SOURCE_HASH_MISMATCH',
          'sourceBaseSha256 does not match the recorded hash for that version.',
          { currentHash: bRows[0].source_sha256 });
      }

      const uploadedSha256 = crypto.createHash('sha256').update(req.file.buffer).digest('hex');
      const filename = `${nanoid(12)}.${filetype.extForContentType(lockedType)}`;
      await storage.putPrototype(filename, req.file.buffer, filetype.mimeForContentType(lockedType));

      // Parse optional thread associations.
      let addressThreadIds;
      try {
        const raw = req.body.addressThreadIds || req.body.addressesThreadIds;
        addressThreadIds = raw ? (Array.isArray(raw) ? raw : JSON.parse(raw)) : undefined;
      } catch { addressThreadIds = undefined; }

      try {
        const v = await versions.createDraft(req.params.id, filename, req.body.note || null, lockedType, {
          sourceSha256: uploadedSha256, baseVersion, addressThreadIds,
        });
        const previewUrl = `${config.baseUrl}/admin/orgs/${req.orgId}/prototypes/${req.params.id}/preview?version=${v.version}`;
        return { status: 201, body: {
          id: v.id, version: v.version, status: 'draft',
          sourceSha256: uploadedSha256, previewLink: previewUrl,
        } };
      } catch (e) {
        await storage.deletePrototype(filename).catch(() => {});
        if (e.code === 'CONFLICT') {
          throw new ApiError(409, 'VERSION_CONFLICT', e.message, { currentVersion: e.currentVersion });
        }
        if (e.code === 'INVALID_THREAD') {
          throw new ApiError(422, 'INVALID_THREAD', e.message);
        }
        throw e;
      }
    }));

// --- M4: PUT /api/v2/prototypes/:id/publication — explicit publish/rollback ---

router.put('/prototypes/:id/publication', requireScope('prototypes:publish'),
  withIdempotency('PUT /prototypes/:id/publication',
    (req) => ({ id: req.params.id, version: req.body.version != null ? parseInt(req.body.version, 10) : null }),
    async (req) => {
      const proto = await getOwned(req.params.id, req.orgId);
      if (!proto) throw new ApiError(404, 'NOT_FOUND', 'Prototype not found.');

      const version = req.body.version != null ? parseInt(req.body.version, 10) : null;
      if (version == null || Number.isNaN(version)) {
        throw new ApiError(400, 'VERSION_REQUIRED', 'version (integer) is required.');
      }
      const pubRevision = req.body.publicationRevision != null ? parseInt(req.body.publicationRevision, 10) : undefined;

      try {
        const result = await versions.setPublished(req.params.id, version, {
          publicationRevision: Number.isNaN(pubRevision) ? undefined : pubRevision,
        });
        return { status: 200, body: result };
      } catch (e) {
        if (e.code === 'PUBLICATION_CHANGED') {
          throw new ApiError(409, 'PUBLICATION_CHANGED', e.message, { currentRevision: e.currentRevision });
        }
        if (e.code === 'CONFLICT') {
          throw new ApiError(409, 'CONFLICT', e.message);
        }
        throw e;
      }
    }));

// --- M3: GET /api/v2/prototypes/:id/threads ----------------------------------

router.get('/prototypes/:id/threads', requireScope('feedback:read'), async (req, res) => {
  try {
    if (!await getOwned(req.params.id, req.orgId)) return v2Error(res, 404, 'NOT_FOUND', 'Prototype not found.', null, req.v2RequestId);

    const limit = Math.min(parseInt(req.query.limit, 10) || 50, 100);
    const cursor = req.query.cursor || null;
    const state = req.query.state || 'open'; // 'open' | 'addressed' | 'all'
    const originalVersion = req.query.originalVersion != null
      ? parseInt(req.query.originalVersion, 10) : null;
    const tag = req.query.tag || null;

    const params = [req.params.id];
    const conditions = ['c.prototype_id = $1', 'c.parent_id IS NULL'];
    if (state === 'open') conditions.push('c.resolved_at IS NULL');
    if (state === 'addressed') conditions.push('c.resolved_at IS NOT NULL');
    if (originalVersion != null && !Number.isNaN(originalVersion)) {
      params.push(originalVersion);
      conditions.push(`c.original_version_number = $${params.length}`);
    }
    if (tag) {
      params.push(tag);
      conditions.push(`c.tag = $${params.length}`);
    }
    if (cursor) {
      params.push(cursor);
      conditions.push(`c.id < $${params.length}`);
    }
    const where = conditions.join(' AND ');
    params.push(limit + 1);
    // LEFT JOIN the effective original version (immutable snapshot id preferred,
    // else the live version_id) so we can report whether that version still
    // exists and is published — without fabricating "available" for a version
    // whose row was deleted. File-level availability (content_missing) is only
    // distinguished by the per-thread context endpoint, which checks storage.
    const { rows } = await getDb().query(`
      SELECT c.id, c.type, c.email, c.comment, c.tag, c.created_at, c.resolved_at,
             c.resolved_in_version, c.version_id, c.original_version_id, c.original_version_number,
             c.element_selector, c.element_label, c.x_pct, c.y_pct,
             c.anchor_quote, c.anchor_prefix, c.anchor_suffix, c.anchor_start, c.anchor_end,
             c.author_kind, c.author_user_id, c.author_invitation_id, c.revision,
             c.screenshot_key, c.screenshot_thumb,
             ov.id AS ov_id, ov.status AS ov_status,
             (SELECT COUNT(*) FROM comments r WHERE r.parent_id = c.id) AS reply_count
      FROM comments c
      LEFT JOIN prototype_versions ov
        ON ov.id = COALESCE(c.original_version_id, c.version_id)
      WHERE ${where}
      ORDER BY c.id DESC LIMIT $${params.length}`, params);

    const hasMore = rows.length > limit;
    const page = rows.slice(0, limit);

    // Enrich with author email for account authors.
    const userIds = [...new Set(page.filter(r => r.author_user_id).map(r => r.author_user_id))];
    let userEmails = {};
    if (userIds.length > 0) {
      const { rows: uRows } = await getDb().query('SELECT id, email FROM users WHERE id = ANY($1)', [userIds]);
      uRows.forEach(u => { userEmails[u.id] = u.email; });
    }

    const hasScreenshotScope = req.tokenScopes.includes('screenshots:read');

    res.json({
      threads: page.map(r => ({
        id: r.id,
        prototypeId: req.params.id,
        type: r.type,
        tag: r.tag || null,
        text: r.comment,
        author: buildAuthor(r, userEmails),
        anchor: r.anchor_quote ? {
          quote: r.anchor_quote,
          prefix: r.anchor_prefix || '',
          suffix: r.anchor_suffix || '',
          start: r.anchor_start ?? null,
          end: r.anchor_end ?? null,
        } : null,
        element: r.element_selector ? { selector: r.element_selector, label: r.element_label || null } : null,
        pin: r.x_pct != null ? { xPct: r.x_pct, yPct: r.y_pct } : null,
        originalVersion: r.original_version_number ?? null,
        originalVersionId: r.original_version_id || null,
        contextAvailability: listContextAvailability(r),
        state: r.resolved_at ? 'addressed' : 'open',
        addressedInVersion: r.resolved_in_version ?? null,
        revision: r.revision || 0,
        replyCount: parseInt(r.reply_count, 10),
        hasScreenshot: !!(r.screenshot_key || r.screenshot_thumb),
        screenshotAvailable: hasScreenshotScope ? !!(r.screenshot_key || r.screenshot_thumb) : undefined,
        links: { thread: `/prototypes/${req.params.id}/threads/${r.id}` },
      })),
      nextCursor: hasMore ? page[page.length - 1].id : null,
      total: null, // exact total not computed for performance; use completeness flag
      complete: !hasMore,
    });
  } catch (err) {
    console.error('GET /api/v2/prototypes/:id/threads error:', err);
    v2Error(res, 500, 'SERVER_ERROR', 'Internal server error.', null, req.v2RequestId);
  }
});

// --- M3: GET /api/v2/prototypes/:id/threads/:threadId ------------------------

router.get('/prototypes/:id/threads/:threadId', requireScope('feedback:read'), async (req, res) => {
  try {
    if (!await getOwned(req.params.id, req.orgId)) return v2Error(res, 404, 'NOT_FOUND', 'Prototype not found.', null, req.v2RequestId);

    const { rows } = await getDb().query(`
      SELECT c.id, c.type, c.email, c.comment, c.tag, c.created_at, c.resolved_at,
             c.resolved_in_version, c.version_id, c.original_version_id, c.original_version_number,
             c.element_selector, c.element_label, c.x_pct, c.y_pct,
             c.anchor_quote, c.anchor_prefix, c.anchor_suffix, c.anchor_start, c.anchor_end,
             c.author_kind, c.author_user_id, c.author_invitation_id, c.revision,
             c.screenshot_key, c.screenshot_thumb
      FROM comments c
      WHERE c.id = $1 AND c.prototype_id = $2 AND c.parent_id IS NULL`,
      [req.params.threadId, req.params.id]);
    if (!rows[0]) return v2Error(res, 404, 'NOT_FOUND', 'Thread not found.', null, req.v2RequestId);
    const r = rows[0];

    // Initial reply page (up to 25).
    const { rows: replies } = await getDb().query(`
      SELECT r.id, r.email, r.comment, r.created_at, r.author_kind, r.author_user_id, r.revision
      FROM comments r WHERE r.parent_id = $1 ORDER BY r.created_at ASC LIMIT 26`,
      [r.id]);
    const hasMoreReplies = replies.length > 25;
    const replyPage = replies.slice(0, 25);

    const userIds = [...new Set(
      [r.author_user_id, ...replyPage.map(rep => rep.author_user_id)].filter(Boolean))];
    let userEmails = {};
    if (userIds.length > 0) {
      const { rows: uRows } = await getDb().query('SELECT id, email FROM users WHERE id = ANY($1)', [userIds]);
      uRows.forEach(u => { userEmails[u.id] = u.email; });
    }

    const hasScreenshotScope = req.tokenScopes.includes('screenshots:read');

    res.json({
      id: r.id,
      prototypeId: req.params.id,
      type: r.type,
      tag: r.tag || null,
      text: r.comment,
      author: buildAuthor(r, userEmails),
      anchor: r.anchor_quote ? {
        quote: r.anchor_quote,
        prefix: r.anchor_prefix || '',
        suffix: r.anchor_suffix || '',
        start: r.anchor_start ?? null,
        end: r.anchor_end ?? null,
      } : null,
      element: r.element_selector ? { selector: r.element_selector, label: r.element_label || null } : null,
      pin: r.x_pct != null ? { xPct: r.x_pct, yPct: r.y_pct } : null,
      originalVersion: r.original_version_number ?? null,
      originalVersionId: r.original_version_id || null,
      contentType: null, // enriched via /context endpoint
      state: r.resolved_at ? 'addressed' : 'open',
      addressedInVersion: r.resolved_in_version ?? null,
      revision: r.revision || 0,
      hasScreenshot: !!(r.screenshot_key || r.screenshot_thumb),
      screenshotLink: (hasScreenshotScope && (r.screenshot_key || r.screenshot_thumb))
        ? `/api/v2/prototypes/${req.params.id}/threads/${r.id}/screenshot` : null,
      links: {
        thread: `/prototypes/${req.params.id}/threads/${r.id}`,
        replies: `/api/v2/prototypes/${req.params.id}/threads/${r.id}/replies`,
        context: `/api/v2/prototypes/${req.params.id}/threads/${r.id}/context`,
      },
      replies: replyPage.map(rep => ({
        id: rep.id,
        text: rep.comment,
        author: buildAuthor(rep, userEmails),
        createdAt: rep.created_at,
        revision: rep.revision || 0,
        links: { reply: `/prototypes/${req.params.id}/threads/${r.id}?reply=${rep.id}` },
      })),
      repliesPage: {
        nextCursor: hasMoreReplies ? replyPage[replyPage.length - 1].id : null,
        total: null,
        complete: !hasMoreReplies,
      },
    });
  } catch (err) {
    console.error('GET /api/v2/prototypes/:id/threads/:threadId error:', err);
    v2Error(res, 500, 'SERVER_ERROR', 'Internal server error.', null, req.v2RequestId);
  }
});

// --- M3: GET /api/v2/prototypes/:id/threads/:threadId/replies ----------------

router.get('/prototypes/:id/threads/:threadId/replies', requireScope('feedback:read'), async (req, res) => {
  try {
    if (!await getOwned(req.params.id, req.orgId)) return v2Error(res, 404, 'NOT_FOUND', 'Prototype not found.', null, req.v2RequestId);
    // Verify thread belongs to this prototype.
    const { rows: tRows } = await getDb().query(
      'SELECT id FROM comments WHERE id = $1 AND prototype_id = $2 AND parent_id IS NULL',
      [req.params.threadId, req.params.id]);
    if (!tRows[0]) return v2Error(res, 404, 'NOT_FOUND', 'Thread not found.', null, req.v2RequestId);

    const limit = Math.min(parseInt(req.query.limit, 10) || 25, 100);
    const cursor = req.query.cursor || null;
    const params = [req.params.threadId];
    let cursorClause = '';
    if (cursor) { params.push(cursor); cursorClause = `AND r.id > $${params.length}`; }
    params.push(limit + 1);
    const { rows } = await getDb().query(`
      SELECT r.id, r.email, r.comment, r.created_at, r.author_kind, r.author_user_id, r.revision
      FROM comments r
      WHERE r.parent_id = $1 ${cursorClause}
      ORDER BY r.created_at ASC LIMIT $${params.length}`, params);
    const hasMore = rows.length > limit;
    const page = rows.slice(0, limit);

    const userIds = [...new Set(page.filter(r => r.author_user_id).map(r => r.author_user_id))];
    let userEmails = {};
    if (userIds.length > 0) {
      const { rows: uRows } = await getDb().query('SELECT id, email FROM users WHERE id = ANY($1)', [userIds]);
      uRows.forEach(u => { userEmails[u.id] = u.email; });
    }

    res.json({
      replies: page.map(rep => ({
        id: rep.id,
        text: rep.comment,
        author: buildAuthor(rep, userEmails),
        createdAt: rep.created_at,
        revision: rep.revision || 0,
        links: { reply: `/prototypes/${req.params.id}/threads/${req.params.threadId}?reply=${rep.id}` },
      })),
      nextCursor: hasMore ? page[page.length - 1].id : null,
      complete: !hasMore,
    });
  } catch (err) {
    console.error('GET /api/v2/prototypes/:id/threads/:threadId/replies error:', err);
    v2Error(res, 500, 'SERVER_ERROR', 'Internal server error.', null, req.v2RequestId);
  }
});

// --- M3: POST /api/v2/prototypes/:id/threads/:threadId/replies ---------------

router.post('/prototypes/:id/threads/:threadId/replies', requireScope('feedback:reply'),
  withIdempotency('POST /prototypes/:id/threads/:threadId/replies',
    (req) => ({ id: req.params.id, threadId: req.params.threadId, text: typeof req.body.text === 'string' ? req.body.text.trim() : '' }),
    async (req) => {
      if (!await getOwned(req.params.id, req.orgId)) throw new ApiError(404, 'NOT_FOUND', 'Prototype not found.');
      const { rows: tRows } = await getDb().query(
        'SELECT id, version_id FROM comments WHERE id = $1 AND prototype_id = $2 AND parent_id IS NULL',
        [req.params.threadId, req.params.id]);
      if (!tRows[0]) throw new ApiError(404, 'NOT_FOUND', 'Thread not found.');

      const text = typeof req.body.text === 'string' ? req.body.text.trim() : '';
      if (!text) throw new ApiError(400, 'TEXT_REQUIRED', 'Reply text is required.');

      // Author is always the token owner; via=api provenance.
      const { rows: uRows } = await getDb().query('SELECT email FROM users WHERE id = $1', [req.userId]);
      const email = uRows[0] ? uRows[0].email : 'api@draftkite';
      const { id } = await annotations.createComment(req.params.id, tRows[0].version_id, {
        parentId: req.params.threadId, comment: text, email,
        authorUserId: req.userId, authorKind: 'account',
      });
      // Bump root thread revision (reply creation is a thread change, plan §9).
      await getDb().query('UPDATE comments SET revision = revision + 1 WHERE id = $1', [req.params.threadId]);
      return { status: 201, body: { id } };
    }));

// --- M3: GET /api/v2/prototypes/:id/threads/:threadId/context ----------------

router.get('/prototypes/:id/threads/:threadId/context', requireScope('feedback:read'), async (req, res) => {
  try {
    if (!await getOwned(req.params.id, req.orgId)) return v2Error(res, 404, 'NOT_FOUND', 'Prototype not found.', null, req.v2RequestId);
    const { rows } = await getDb().query(`
      SELECT c.id, c.original_version_id, c.original_version_number,
             c.element_selector, c.anchor_quote, c.anchor_prefix, c.anchor_suffix,
             c.anchor_start, c.anchor_end, c.x_pct, c.y_pct, c.page_url, c.page_context,
             c.screenshot_key, c.screenshot_thumb, c.screenshot_w, c.screenshot_h,
             c.screenshot_x_pct, c.screenshot_y_pct,
             pv.source_sha256 AS orig_sha256, pv.content_type AS orig_content_type
      FROM comments c
      LEFT JOIN prototype_versions pv ON pv.id = c.original_version_id
      WHERE c.id = $1 AND c.prototype_id = $2 AND c.parent_id IS NULL`,
      [req.params.threadId, req.params.id]);
    if (!rows[0]) return v2Error(res, 404, 'NOT_FOUND', 'Thread not found.', null, req.v2RequestId);
    const r = rows[0];

    // Determine context availability.
    let contextAvailability = 'legacy_unknown';
    if (r.original_version_id) {
      const { rows: fRows } = await getDb().query(
        'SELECT filename FROM prototype_versions WHERE id = $1', [r.original_version_id]);
      if (!fRows[0]) { contextAvailability = 'version_missing'; }
      else {
        const fileOk = await storage.getPrototype(fRows[0].filename);
        contextAvailability = fileOk !== null ? 'available' : 'file_missing';
      }
    }

    const hasScreenshotScope = req.tokenScopes.includes('screenshots:read');
    const hasScreenshot = !!(r.screenshot_key || r.screenshot_thumb);

    res.json({
      threadId: r.id,
      originalVersion: r.original_version_number ?? null,
      originalVersionId: r.original_version_id || null,
      originalVersionSha256: r.orig_sha256 || null,
      originalContentType: r.orig_content_type || null,
      contextAvailability,
      anchor: r.anchor_quote ? {
        quote: r.anchor_quote,
        prefix: r.anchor_prefix || '',
        suffix: r.anchor_suffix || '',
        start: r.anchor_start ?? null,
        end: r.anchor_end ?? null,
      } : null,
      element: r.element_selector ? { selector: r.element_selector } : null,
      pin: r.x_pct != null ? { xPct: r.x_pct, yPct: r.y_pct } : null,
      pageUrl: r.page_url || null,
      pageContext: r.page_context || null,
      hasScreenshot,
      screenshot: (hasScreenshotScope && hasScreenshot) ? {
        w: r.screenshot_w, h: r.screenshot_h,
        xPct: r.screenshot_x_pct, yPct: r.screenshot_y_pct,
        imageLink: `/api/v2/prototypes/${req.params.id}/threads/${r.id}/screenshot`,
      } : (hasScreenshot ? { available: true, requiresScope: 'screenshots:read' } : null),
    });
  } catch (err) {
    console.error('GET /api/v2/prototypes/:id/threads/:threadId/context error:', err);
    v2Error(res, 500, 'SERVER_ERROR', 'Internal server error.', null, req.v2RequestId);
  }
});

// --- M3: GET /api/v2/prototypes/:id/threads/:threadId/screenshot -------------

router.get('/prototypes/:id/threads/:threadId/screenshot', requireScope('screenshots:read'), async (req, res) => {
  try {
    if (!await getOwned(req.params.id, req.orgId)) return v2Error(res, 404, 'NOT_FOUND', 'Prototype not found.', null, req.v2RequestId);
    const { rows } = await getDb().query(
      'SELECT screenshot_key, screenshot_thumb FROM comments WHERE id = $1 AND prototype_id = $2 AND parent_id IS NULL',
      [req.params.threadId, req.params.id]);
    if (!rows[0]) return v2Error(res, 404, 'NOT_FOUND', 'Thread not found.', null, req.v2RequestId);
    const { screenshot_key, screenshot_thumb } = rows[0];

    if (!screenshot_key && !screenshot_thumb) {
      return v2Error(res, 404, 'NO_SCREENSHOT', 'This thread has no screenshot.', null, req.v2RequestId);
    }

    let imageData;
    if (screenshot_key) {
      imageData = await storage.getImage(screenshot_key);
    } else {
      // Inline thumb: data URL → buffer.
      const m = screenshot_thumb.match(/^data:image\/png;base64,(.+)$/);
      imageData = m ? Buffer.from(m[1], 'base64') : null;
    }
    if (!imageData) return v2Error(res, 404, 'FILE_NOT_FOUND', 'Screenshot file not found.', null, req.v2RequestId);

    res.setHeader('Content-Type', 'image/png');
    res.setHeader('Cache-Control', 'private, no-store');
    res.setHeader('Content-Disposition', 'attachment; filename="screenshot.png"');
    res.send(imageData);
  } catch (err) {
    if (storageErrors.respond(err, req, res)) return;
    console.error('GET /api/v2/prototypes/:id/threads/:threadId/screenshot error:', err);
    v2Error(res, 500, 'SERVER_ERROR', 'Internal server error.', null, req.v2RequestId);
  }
});

// --- M5: PUT /api/v2/prototypes/:id/threads/:threadId/resolution -------------

router.put('/prototypes/:id/threads/:threadId/resolution', requireScope('feedback:resolve'),
  withIdempotency('PUT /prototypes/:id/threads/:threadId/resolution',
    (req) => ({
      id: req.params.id, threadId: req.params.threadId,
      action: req.body.action,
      addressedVersion: req.body.addressedVersion != null ? parseInt(req.body.addressedVersion, 10) : null,
      expectedRevision: req.body.expectedRevision != null ? parseInt(req.body.expectedRevision, 10) : null,
    }),
    async (req) => {
      if (!await getOwned(req.params.id, req.orgId)) throw new ApiError(404, 'NOT_FOUND', 'Prototype not found.');

      const action = req.body.action; // 'address' | 'reopen'
      if (action !== 'address' && action !== 'reopen') {
        throw new ApiError(400, 'ACTION_REQUIRED', 'action must be "address" or "reopen".');
      }

      // Lock the root thread row for the duration of the revision check + update,
      // so a concurrent reply/resolution cannot slip a stale revision past us.
      const client = await getDb().connect();
      try {
        await client.query('BEGIN');
        const { rows } = await client.query(
          'SELECT id, revision, resolved_at FROM comments WHERE id = $1 AND prototype_id = $2 AND parent_id IS NULL FOR UPDATE',
          [req.params.threadId, req.params.id]);
        if (!rows[0]) { await client.query('ROLLBACK'); throw new ApiError(404, 'NOT_FOUND', 'Thread not found.'); }
        const thread = rows[0];

        const expectedRevision = req.body.expectedRevision != null ? parseInt(req.body.expectedRevision, 10) : null;
        if (expectedRevision !== null && expectedRevision !== (thread.revision || 0)) {
          await client.query('ROLLBACK');
          throw new ApiError(409, 'THREAD_REVISION_CONFLICT', 'Thread changed since you loaded it.',
            { currentRevision: thread.revision || 0 });
        }

        if (action === 'address') {
          const addressedVersion = req.body.addressedVersion != null ? parseInt(req.body.addressedVersion, 10) : null;
          if (!addressedVersion || Number.isNaN(addressedVersion)) {
            await client.query('ROLLBACK');
            throw new ApiError(400, 'ADDRESSED_VERSION_REQUIRED', 'addressedVersion (integer) is required when addressing.');
          }
          const { rows: vRows } = await client.query(
            `SELECT id FROM prototype_versions WHERE prototype_id = $1 AND version = $2 AND status = 'published'`,
            [req.params.id, addressedVersion]);
          if (!vRows[0]) {
            await client.query('ROLLBACK');
            throw new ApiError(422, 'INVALID_ADDRESSED_VERSION', 'addressedVersion must be a published version on this prototype.');
          }
          await client.query(
            `UPDATE comments SET resolved_at = $1, resolved_in_version = $2, revision = revision + 1 WHERE id = $3`,
            [new Date().toISOString(), addressedVersion, thread.id]);
          await client.query('COMMIT');
          return { status: 200, body: { state: 'addressed', addressedInVersion: addressedVersion } };
        } else {
          await client.query(
            `UPDATE comments SET resolved_at = NULL, resolved_in_version = NULL, revision = revision + 1 WHERE id = $1`,
            [thread.id]);
          await client.query('COMMIT');
          return { status: 200, body: { state: 'open' } };
        }
      } catch (e) {
        try { await client.query('ROLLBACK'); } catch { /* already rolled back */ }
        throw e;
      } finally {
        client.release();
      }
    }));

// --- M6: Invitation management -----------------------------------------------

// GET /api/v2/prototypes/:id/reviewer-invitations
router.get('/prototypes/:id/reviewer-invitations', requireScope('reviewers:read'), async (req, res) => {
  try {
    if (!await getOwned(req.params.id, req.orgId)) return v2Error(res, 404, 'NOT_FOUND', 'Prototype not found.', null, req.v2RequestId);
    const list = await reviewerInvitations.listForPrototype(req.params.id);
    res.json({ invitations: list.map(safeInviteView), requestId: req.v2RequestId });
  } catch (err) {
    console.error('GET /api/v2/prototypes/:id/reviewer-invitations error:', err);
    v2Error(res, 500, 'SERVER_ERROR', 'Internal server error.', null, req.v2RequestId);
  }
});

// POST /api/v2/prototypes/:id/reviewer-invitations
router.post('/prototypes/:id/reviewer-invitations', requireScope('reviewers:manage'),
  withIdempotency('POST /prototypes/:id/reviewer-invitations',
    (req) => ({ id: req.params.id, email: typeof req.body.email === 'string' ? req.body.email.trim().toLowerCase() : '' }),
    async (req) => {
      if (!await getOwned(req.params.id, req.orgId)) throw new ApiError(404, 'NOT_FOUND', 'Prototype not found.');
      const email = typeof req.body.email === 'string' ? req.body.email.trim() : '';
      if (!email) throw new ApiError(400, 'EMAIL_REQUIRED', 'email is required.');
      const windowDays = req.body.windowDays != null ? parseInt(req.body.windowDays, 10) : 14;
      if (Number.isNaN(windowDays) || windowDays < 1 || windowDays > 90) {
        throw new ApiError(400, 'INVALID_WINDOW', 'windowDays must be an integer 1–90.');
      }
      try {
        const result = await reviewerInvitations.addReviewerAndIssue({
          prototypeId: req.params.id, email, actorUserId: req.userId, windowDays,
        });
        return { status: result.created ? 201 : 200, body: {
          invitation: safeInviteView(reviewerInvitations.toView(result.invitation)),
          created: result.created,
        } };
      } catch (e) {
        if (e.code === 'CONFLICT') throw new ApiError(409, 'CONFLICT', e.message);
        throw e;
      }
    }));

// POST /api/v2/prototypes/:id/reviewer-invitations/:invitationId/extend
router.post('/prototypes/:id/reviewer-invitations/:invitationId/extend', requireScope('reviewers:manage'),
  withIdempotency('POST /prototypes/:id/reviewer-invitations/:invitationId/extend',
    (req) => ({ id: req.params.id, invitationId: req.params.invitationId, expiresAt: req.body.expiresAt || null, expectedRevision: req.body.expectedRevision ?? null }),
    async (req) => {
      if (!await getOwned(req.params.id, req.orgId)) throw new ApiError(404, 'NOT_FOUND', 'Prototype not found.');
      const expectedRevision = req.body.expectedRevision != null ? parseInt(req.body.expectedRevision, 10) : null;
      try {
        const row = await reviewerInvitations.extend({
          invitationId: req.params.invitationId, prototypeId: req.params.id,
          actorUserId: req.userId, expiresAt: req.body.expiresAt || null, expectedRevision,
        });
        return { status: 200, body: { invitation: safeInviteView(reviewerInvitations.toView(row)) } };
      } catch (e) {
        if (e.code === 'STALE_ACTION') throw new ApiError(409, 'STALE_ACTION', e.message);
        if (e.code === 'NOT_FOUND') throw new ApiError(404, 'NOT_FOUND', e.message);
        if (e.code === 'CONFLICT') throw new ApiError(409, 'CONFLICT', e.message);
        throw e;
      }
    }));

// POST /api/v2/prototypes/:id/reviewer-invitations/:invitationId/replace
router.post('/prototypes/:id/reviewer-invitations/:invitationId/replace', requireScope('reviewers:manage'),
  withIdempotency('POST /prototypes/:id/reviewer-invitations/:invitationId/replace',
    (req) => ({ id: req.params.id, invitationId: req.params.invitationId, expectedRevision: req.body.expectedRevision ?? null }),
    async (req) => {
      if (!await getOwned(req.params.id, req.orgId)) throw new ApiError(404, 'NOT_FOUND', 'Prototype not found.');
      const expectedRevision = req.body.expectedRevision != null ? parseInt(req.body.expectedRevision, 10) : null;
      try {
        const result = await reviewerInvitations.replace({
          invitationId: req.params.invitationId, prototypeId: req.params.id,
          actorUserId: req.userId, expectedRevision,
        });
        // The new link secret is intentionally NOT returned — use the explicit
        // link-retrieval endpoint, which is kept out of idempotency receipts.
        return { status: 200, body: { invitation: safeInviteView(reviewerInvitations.toView(result.invitation)) } };
      } catch (e) {
        if (e.code === 'STALE_ACTION') throw new ApiError(409, 'STALE_ACTION', e.message);
        if (e.code === 'NOT_FOUND') throw new ApiError(404, 'NOT_FOUND', e.message);
        if (e.code === 'CONFLICT') throw new ApiError(409, 'CONFLICT', e.message);
        throw e;
      }
    }));

// POST /api/v2/prototypes/:id/reviewer-invitations/:invitationId/revoke
router.post('/prototypes/:id/reviewer-invitations/:invitationId/revoke', requireScope('reviewers:manage'),
  withIdempotency('POST /prototypes/:id/reviewer-invitations/:invitationId/revoke',
    (req) => ({ id: req.params.id, invitationId: req.params.invitationId, expectedRevision: req.body.expectedRevision ?? null }),
    async (req) => {
      if (!await getOwned(req.params.id, req.orgId)) throw new ApiError(404, 'NOT_FOUND', 'Prototype not found.');
      const expectedRevision = req.body.expectedRevision != null ? parseInt(req.body.expectedRevision, 10) : null;
      try {
        const row = await reviewerInvitations.revoke({
          invitationId: req.params.invitationId, prototypeId: req.params.id,
          actorUserId: req.userId, expectedRevision,
        });
        return { status: 200, body: { invitation: safeInviteView(reviewerInvitations.toView(row)) } };
      } catch (e) {
        if (e.code === 'STALE_ACTION') throw new ApiError(409, 'STALE_ACTION', e.message);
        if (e.code === 'NOT_FOUND') throw new ApiError(404, 'NOT_FOUND', e.message);
        if (e.code === 'CONFLICT') throw new ApiError(409, 'CONFLICT', e.message);
        throw e;
      }
    }));

// POST /api/v2/prototypes/:id/reviewer-invitations/:invitationId/reissue
router.post('/prototypes/:id/reviewer-invitations/:invitationId/reissue', requireScope('reviewers:manage'),
  withIdempotency('POST /prototypes/:id/reviewer-invitations/:invitationId/reissue',
    (req) => ({ id: req.params.id, invitationId: req.params.invitationId, windowDays: req.body.windowDays ?? null, expectedRevision: req.body.expectedRevision ?? null }),
    async (req) => {
      if (!await getOwned(req.params.id, req.orgId)) throw new ApiError(404, 'NOT_FOUND', 'Prototype not found.');
      const expectedRevision = req.body.expectedRevision != null ? parseInt(req.body.expectedRevision, 10) : null;
      try {
        const result = await reviewerInvitations.reissue({
          invitationId: req.params.invitationId, prototypeId: req.params.id,
          actorUserId: req.userId, windowDays: req.body.windowDays || null, expectedRevision,
        });
        return { status: 200, body: { invitation: safeInviteView(reviewerInvitations.toView(result.invitation)) } };
      } catch (e) {
        if (e.code === 'STALE_ACTION') throw new ApiError(409, 'STALE_ACTION', e.message);
        if (e.code === 'NOT_FOUND') throw new ApiError(404, 'NOT_FOUND', e.message);
        if (e.code === 'CONFLICT') throw new ApiError(409, 'CONFLICT', e.message);
        throw e;
      }
    }));

// POST /api/v2/prototypes/:id/reviewer-invitations/:invitationId/link
// Explicit credential retrieval — returns the shareable link path. Sensitive output.
router.post('/prototypes/:id/reviewer-invitations/:invitationId/link', requireScope('reviewers:manage'), async (req, res) => {
  try {
    if (!await getOwned(req.params.id, req.orgId)) return v2Error(res, 404, 'NOT_FOUND', 'Prototype not found.', null, req.v2RequestId);
    try {
      const result = await reviewerInvitations.copyLink(req.params.invitationId, req.params.id);
      const fullLink = `${config.baseUrl}${result.path}`;
      res.json({
        invitationId: req.params.invitationId,
        link: fullLink,
        sensitive: true, // hint: this is a credential-bearing value
        requestId: req.v2RequestId,
      });
    } catch (e) {
      if (e.code === 'NOT_FOUND') return v2Error(res, 404, 'NOT_FOUND', e.message, null, req.v2RequestId);
      throw e;
    }
  } catch (err) {
    console.error('POST /api/v2/prototypes/:id/reviewer-invitations/:invitationId/link error:', err);
    v2Error(res, 500, 'SERVER_ERROR', 'Internal server error.', null, req.v2RequestId);
  }
});

// GET /api/v2/reviewer-invitations — org-wide overview
router.get('/reviewer-invitations', requireScope('reviewers:read'), async (req, res) => {
  try {
    const filter = req.query.filter || 'all';
    const search = req.query.search || '';
    const list = await reviewerInvitations.listForOrg(req.orgId, { filter, search });
    res.json({ invitations: list.map(safeInviteView), serverTime: new Date().toISOString(), requestId: req.v2RequestId });
  } catch (err) {
    console.error('GET /api/v2/reviewer-invitations error:', err);
    v2Error(res, 500, 'SERVER_ERROR', 'Internal server error.', null, req.v2RequestId);
  }
});

// POST /api/v2/reviewer-invitations/archive-expired
router.post('/reviewer-invitations/archive-expired', requireScope('reviewers:manage'),
  withIdempotency('POST /reviewer-invitations/archive-expired',
    (req) => ({ ids: Array.isArray(req.body.invitationIds) ? [...req.body.invitationIds].map(String).sort() : null }),
    async (req) => {
      const ids = req.body.invitationIds;
      if (!Array.isArray(ids)) throw new ApiError(400, 'IDS_REQUIRED', 'invitationIds must be an array.');
      if (ids.length > 200) throw new ApiError(400, 'TOO_MANY', 'Maximum 200 IDs per request.');
      const result = await reviewerInvitations.archiveExpired({ orgId: req.orgId, invitationIds: ids, actorUserId: req.userId });
      return { status: 200, body: result };
    }));

// --- Review brief (review-brief plan §9) -------------------------------------
// Routes under /prototypes/:id/versions/:version/review-brief. Version is a
// NUMBER; resolve it to an immutable row id within the token's org. Writes use
// the idempotency wrapper + optimistic revision preconditions; reviewer
// dismissals are NOT exposed to bearer tokens (an agent must never suppress a
// human's welcome, plan §9).

// Resolve (prototypeId, versionNumber) → { versionId, version } scoped to org,
// or throw a 404 ApiError. Used by every brief route below.
async function ownedVersion(req) {
  if (!await getOwned(req.params.id, req.orgId)) {
    throw new ApiError(404, 'NOT_FOUND', 'Prototype not found.');
  }
  const n = parseInt(req.params.version, 10);
  if (Number.isNaN(n)) throw new ApiError(400, 'INVALID_VERSION', 'version must be an integer.');
  const vrow = await reviewBriefs.versionRow(req.params.id, n);
  if (!vrow) throw new ApiError(404, 'VERSION_NOT_FOUND', 'Version not found.');
  return { versionId: vrow.id, version: vrow.version };
}

// GET published/ready brief for this exact version (no human preference, no write).
router.get('/prototypes/:id/versions/:version/review-brief', requireScope('prototypes:read'), async (req, res) => {
  try {
    const v = await ownedVersion(req).catch(e => { throw e; });
    const brief = await reviewBriefs.resolvePublishedForVersion(v.versionId);
    res.json({ prototypeId: req.params.id, version: v.version, versionId: v.versionId, brief: brief || null, requestId: req.v2RequestId });
  } catch (err) {
    if (err instanceof ApiError) return v2Error(res, err.httpStatus, err.code, err.message, err.details, req.v2RequestId);
    console.error('GET review-brief error:', err);
    v2Error(res, 500, 'SERVER_ERROR', 'Internal server error.', null, req.v2RequestId);
  }
});

// GET editor draft + counters (admin/write scope).
router.get('/prototypes/:id/versions/:version/review-brief/draft', requireScope('prototypes:write'), async (req, res) => {
  try {
    const v = await ownedVersion(req);
    const row = await reviewBriefs.getVersionBrief(null, v.versionId);
    res.json({
      prototypeId: req.params.id, version: v.version, versionId: v.versionId,
      draft: row ? { heading: row.draft_heading, body: row.draft_body } : { heading: null, body: null },
      draftRevision: row ? row.draft_revision : 0,
      bindingRevision: row ? row.binding_revision : 0,
      publishedRevisionId: row ? row.published_revision_id : null,
      requestId: req.v2RequestId,
    });
  } catch (err) {
    if (err instanceof ApiError) return v2Error(res, err.httpStatus, err.code, err.message, err.details, req.v2RequestId);
    console.error('GET review-brief/draft error:', err);
    v2Error(res, 500, 'SERVER_ERROR', 'Internal server error.', null, req.v2RequestId);
  }
});

// PUT save draft (idempotent; optimistic on draft revision).
router.put('/prototypes/:id/versions/:version/review-brief/draft', requireScope('prototypes:write'),
  withIdempotency('PUT /prototypes/:id/versions/:version/review-brief/draft',
    (req) => ({ id: req.params.id, version: req.params.version, heading: req.body.heading ?? null, body: req.body.body ?? null, expectedDraftRevision: req.body.expectedDraftRevision ?? null }),
    async (req) => {
      const v = await ownedVersion(req);
      try {
        const row = await reviewBriefs.saveDraft({
          prototypeId: req.params.id, versionId: v.versionId,
          heading: req.body.heading, body: req.body.body,
          expectedDraftRevision: req.body.expectedDraftRevision != null ? parseInt(req.body.expectedDraftRevision, 10) : null,
          actorUserId: req.userId,
        });
        return { status: 200, body: { versionId: v.versionId, draftRevision: row.draft_revision } };
      } catch (e) {
        if (e.code === 'STALE_ACTION') throw new ApiError(409, 'STALE_ACTION', e.message, { currentRevision: e.currentRevision });
        if (e.code === 'INVALID_BRIEF') throw new ApiError(422, 'INVALID_BRIEF', e.message);
        throw e;
      }
    }));

// DELETE draft (discard a specific observed draft revision).
router.delete('/prototypes/:id/versions/:version/review-brief/draft', requireScope('prototypes:write'),
  withIdempotency('DELETE /prototypes/:id/versions/:version/review-brief/draft',
    (req) => ({ id: req.params.id, version: req.params.version, expectedDraftRevision: req.body.expectedDraftRevision ?? null }),
    async (req) => {
      const v = await ownedVersion(req);
      try {
        const row = await reviewBriefs.discardDraft({
          prototypeId: req.params.id, versionId: v.versionId,
          expectedDraftRevision: req.body.expectedDraftRevision != null ? parseInt(req.body.expectedDraftRevision, 10) : null,
        });
        return { status: 200, body: { versionId: v.versionId, draftRevision: row.draft_revision } };
      } catch (e) {
        if (e.code === 'STALE_ACTION') throw new ApiError(409, 'STALE_ACTION', e.message, { currentRevision: e.currentRevision });
        throw e;
      }
    }));

// PUT publication — publish/prepare the saved draft (publish scope).
router.put('/prototypes/:id/versions/:version/review-brief/publication', requireScope('prototypes:publish'),
  withIdempotency('PUT /prototypes/:id/versions/:version/review-brief/publication',
    (req) => ({ id: req.params.id, version: req.params.version, expectedDraftRevision: req.body.expectedDraftRevision ?? null, expectedBindingRevision: req.body.expectedBindingRevision ?? null }),
    async (req) => {
      const v = await ownedVersion(req);
      try {
        const result = await reviewBriefs.publish({
          prototypeId: req.params.id, versionId: v.versionId,
          expectedDraftRevision: req.body.expectedDraftRevision != null ? parseInt(req.body.expectedDraftRevision, 10) : null,
          expectedBindingRevision: req.body.expectedBindingRevision != null ? parseInt(req.body.expectedBindingRevision, 10) : null,
          actorUserId: req.userId,
        });
        return { status: 200, body: {
          versionId: v.versionId,
          revisionId: result.revision.id,
          bindingChanged: result.bindingChanged,
          bindingRevision: result.versionBrief.binding_revision,
        } };
      } catch (e) {
        if (e.code === 'STALE_ACTION') throw new ApiError(409, 'STALE_ACTION', e.message, { currentRevision: e.currentRevision });
        if (e.code === 'INVALID_BRIEF') throw new ApiError(422, 'INVALID_BRIEF', e.message);
        throw e;
      }
    }));

// DELETE publication — remove the visible binding for this version (publish scope).
router.delete('/prototypes/:id/versions/:version/review-brief/publication', requireScope('prototypes:publish'),
  withIdempotency('DELETE /prototypes/:id/versions/:version/review-brief/publication',
    (req) => ({ id: req.params.id, version: req.params.version, expectedBindingRevision: req.body.expectedBindingRevision ?? null }),
    async (req) => {
      const v = await ownedVersion(req);
      try {
        const row = await reviewBriefs.unpublish({
          prototypeId: req.params.id, versionId: v.versionId,
          expectedBindingRevision: req.body.expectedBindingRevision != null ? parseInt(req.body.expectedBindingRevision, 10) : null,
        });
        return { status: 200, body: { versionId: v.versionId, bindingRevision: row.binding_revision } };
      } catch (e) {
        if (e.code === 'STALE_ACTION') throw new ApiError(409, 'STALE_ACTION', e.message, { currentRevision: e.currentRevision });
        if (e.code === 'NOT_FOUND') throw new ApiError(404, 'NOT_FOUND', e.message);
        throw e;
      }
    }));

// --- Shared helpers -----------------------------------------------------------

// Derive thread context availability for the LIST projection from the joined
// original-version row. 'legacy_unknown' when the thread has no version
// reference at all; 'version_missing' when it references a version whose row is
// gone or is an unpublished draft; otherwise 'available'. The per-thread context
// endpoint further distinguishes 'content_missing' via a storage check.
function listContextAvailability(r) {
  if (!r.original_version_id && !r.version_id) return 'legacy_unknown';
  if (!r.ov_id) return 'version_missing';
  if (r.ov_status && r.ov_status !== 'published') return 'version_missing';
  return 'available';
}

function buildAuthor(row, userEmails) {
  const kind = row.author_kind || 'legacy';
  if (kind === 'account' && row.author_user_id) {
    return { kind: 'account', userId: row.author_user_id, email: userEmails[row.author_user_id] || row.email };
  }
  if (kind === 'reviewer' || kind === 'invited_reviewer') {
    return { kind: 'reviewer', invitationId: row.author_invitation_id || null, email: row.email };
  }
  return { kind: 'legacy', email: row.email };
}

function safeInviteView(v) {
  // Never expose the raw secret or token_hash in list/status responses.
  const { hasLink, ...rest } = v;
  return { ...rest, hasLink };
}

// Router-level error handling: Multer size + storage errors.
router.use(storageErrors.middleware);

module.exports = router;
