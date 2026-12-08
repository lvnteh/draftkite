// src/routes/apiV2.js
// Read-only machine API. Bearer-authenticated with scope enforcement; all routes
// return structured JSON errors. Scope is deliberately narrow: an agent (or
// script) fetches a prototype's comments and their screenshots. Authoring,
// publishing, replies and reviewer management stay in the browser UI.
const express = require('express');
const { nanoid } = require('nanoid');
const { getDb } = require('../db');
const { apiV2Auth, requireScope } = require('../middleware/apiV2Auth');
const config = require('../config');
const storage = require('../services/storage');
const versions = require('../services/versions');
const storageErrors = require('../middleware/storageErrors');

const router = express.Router();
router.use(apiV2Auth);

// Unique requestId per request for error correlation.
router.use((req, _res, next) => {
  req.v2RequestId = nanoid(16);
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
        screenshots: true,
        readOnly: true,
      },
      limits: {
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

// --- M1: GET /api/v2/prototypes --------------------------------------------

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
      },
    });
  } catch (err) {
    console.error('GET /api/v2/prototypes/:id error:', err);
    v2Error(res, 500, 'SERVER_ERROR', 'Internal server error.', null, req.v2RequestId);
  }
});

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
             (c.screenshot_key IS NOT NULL OR c.screenshot_thumb IS NOT NULL) AS has_screenshot,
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
        createdAt: r.created_at,
        hasScreenshot: !!r.has_screenshot,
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

module.exports = router;
