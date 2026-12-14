// src/routes/admin/prototypes.js — prototypes, versions, review briefs,
// comments, preview, analytics, member open.
const path = require('path');
const { nanoid } = require('nanoid');
const { getDb } = require('../../db');
const contentUrls = require('../../services/contentUrls');
const orgs = require('../../services/orgs');
const config = require('../../config');
const { injectPreview } = require('../../services/inject');
const storage = require('../../services/storage');
const markdown = require('../../services/markdown');
const filetype = require('../../services/filetype');
const versions = require('../../services/versions');
const annotations = require('../../services/annotations');
const reviewBriefs = require('../../services/reviewBriefs');
const storageCleanup = require('../../services/storageCleanup');
const reviewerInvitations = require('../../services/reviewerInvitations');
const { readView, renderView, escapeHtml, getOrgPrototype, rejectOrgMismatch, paging } = require('./shared');

async function listPrototypesHandler(req, res) {
  const { rows } = await getDb().query(`
    SELECT p.id, p.name, p.share_token, p.created_at,
      (SELECT COUNT(*) FROM access_log WHERE prototype_id = p.id) AS view_count,
      (SELECT COUNT(*) FROM comments   WHERE prototype_id = p.id) AS comment_count
    FROM prototypes p WHERE p.org_id = $1 ORDER BY p.created_at DESC
  `, [req.orgId]);
  // Effective reviewer counts (explicit allowlist ∪ current org members),
  // deduplicated, computed per prototype so the list labels reviewer reach
  // consistently with the settings page (Task 6).
  for (const r of rows) {
    const c = await orgs.effectiveReviewerCount(r.id);
    r.allowlist_count = c.explicit;
    r.effective_reviewer_count = c.effective;
  }
  const navOrgs = await orgs.listUserOrgs(req.userId || req.session.userId);
  res.send(renderView('admin-prototypes.html', {
    prototypesJson: JSON.stringify(rows).replace(/</g, '\\u003c'),
    csrfToken: res.locals.csrfToken || '',
    orgRole: req.orgRole,
    orgId: req.orgId,
    orgName: escapeHtml((navOrgs.find(o => o.id === req.orgId) || {}).name || ''),
    orgsJson: JSON.stringify(navOrgs).replace(/</g, '\\u003c'),
  }));
}


async function createPrototypeHandler(req, res) {
  if (rejectOrgMismatch(req, res)) return;
  if (!req.file) return res.status(400).send('Only .html or .md files are accepted.');
  const contentType = filetype.contentTypeForFilename(req.file.originalname) || 'html';
  const id = nanoid(12);
  const shareToken = nanoid(12);
  const filename = `${id}.${filetype.extForContentType(contentType)}`;
  const versionId = nanoid(12);
  await storage.putPrototype(filename, req.file.buffer, filetype.mimeForContentType(contentType));

  const client = await getDb().connect();
  try {
    await client.query('BEGIN');
    await client.query(
      'INSERT INTO prototypes (id, name, filename, share_token, created_at, owner_id, org_id, content_type) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)',
      [id, req.body.name || 'Untitled', filename, shareToken, new Date().toISOString(), req.userId || req.session.userId, req.orgId, contentType]
    );
    await client.query(
      `INSERT INTO prototype_versions (id, prototype_id, version, filename, status, created_at, content_type)
       VALUES ($1,$2,1,$3,'published',$4,$5)`,
      [versionId, id, filename, new Date().toISOString(), contentType]
    );
    await client.query('UPDATE prototypes SET published_version_id = $1 WHERE id = $2', [versionId, id]);
    await client.query('COMMIT');
  } catch (e) {
    await client.query('ROLLBACK');
    // Compensate the orphaned object store write on a failed DB commit.
    await storage.deletePrototype(filename).catch(() => {});
    throw e;
  } finally {
    client.release();
  }

  // Reviewers are no longer added at upload time. Access is granted through the
  // reviewer-invitation flow on the prototype's Settings (add reviewer → issues a
  // personal invitation link), so a fresh prototype starts with an empty explicit
  // allowlist and org members retain their automatic access.

  const shareLink = `${config.baseUrl}/p/${shareToken}`;
  if (req.headers.accept && req.headers.accept.includes('application/json')) {
    return res.json({ id, shareToken, shareLink, name: req.body.name || 'Untitled' });
  }
  // Plain form post: land on the new prototype's Reviewers settings, the one
  // place where access is granted (member link + personal invitations).
  res.redirect(`/admin/orgs/${req.orgId}/prototypes/${id}#settings`);
}

async function prototypeDetailHandler(req, res) {
  const proto = await getOrgPrototype(req.params.id, req.orgId);
  if (!proto) return res.status(404).send('Not found.');
  // The Sharing tab manages reviewers through the invitation list and shows org
  // members live via /members.json, so the page no longer bakes in an allowlist
  // textarea or an inherited-members snapshot.
  res.send(renderView('admin-prototype-detail.html', {
    id: proto.id, name: escapeHtml(proto.name),
    shareToken: proto.share_token, csrfToken: res.locals.csrfToken || '', orgRole: req.orgRole,
    orgId: req.orgId,
    contentType: proto.content_type || 'html',
    uploadAccept: proto.content_type === 'markdown' ? '.md' : '.html',
  }));
}

async function prototypeSettingsHandler(req, res) {
  if (rejectOrgMismatch(req, res)) return;
  const proto = await getOrgPrototype(req.params.id, req.orgId, 'id');
  if (!proto) return res.status(404).send('Not found.');
  await getDb().query('UPDATE prototypes SET name = $1 WHERE id = $2', [req.body.name || 'Untitled', proto.id]);
  // The allowlist is managed through the reviewer-invitation add/revoke flow, not
  // this form. Only rewrite it when an `allowlist` field is actually submitted
  // (legacy bulk editor); when the field is absent the Settings form is name-only
  // and must NOT touch existing allowlist rows (otherwise saving the name would
  // wipe every reviewer). See plan: "one list, invitations only".
  if (typeof req.body.allowlist === 'string') {
    // Snapshot the explicit allowlist BEFORE the rewrite so we can detect which
    // emails the admin removed. An email that loses its explicit entry AND is not a
    // current org member loses effective access, so its invitations must be revoked
    // (plan §6/§8) — re-adding access later never resurrects the old secret.
    const { rows: beforeRows } = await getDb().query(
      'SELECT LOWER(email) AS email FROM allowlist WHERE prototype_id = $1', [proto.id]);
    const before = new Set(beforeRows.map(r => r.email));
    await getDb().query('DELETE FROM allowlist WHERE prototype_id = $1', [proto.id]);
    const emails = req.body.allowlist.split(/\r?\n/).map(e => e.trim().toLowerCase()).filter(Boolean);
    const after = new Set(emails);
    for (const email of emails) {
      await getDb().query(
        'INSERT INTO allowlist (prototype_id, email) VALUES ($1,$2) ON CONFLICT DO NOTHING',
        [proto.id, email]
      );
    }
    // For every removed explicit email, revoke its invitations if it no longer has
    // effective access (idempotent; a still-effective org member keeps access).
    for (const email of before) {
      if (after.has(email)) continue;
      const { allowed } = await orgs.effectiveReviewerAccess(proto.id, email);
      if (!allowed) {
        await reviewerInvitations.revokeForLostAccess({ prototypeId: proto.id, email, reason: 'allowlist-removed' })
          .catch(() => { /* best-effort; a concurrent revoke is fine */ });
      }
    }
  }
  res.redirect(`/admin/orgs/${req.orgId}/prototypes/${proto.id}?saved=1`);
}

async function createVersionHandler(req, res) {
  if (rejectOrgMismatch(req, res)) return;
  const proto = await getOrgPrototype(req.params.id, req.orgId, 'id, content_type');
  if (!proto) return res.status(404).json({ error: 'Not found.' });
  if (!req.file) return res.status(400).json({ error: 'Only .html or .md files are accepted.' });
  const uploadedType = filetype.contentTypeForFilename(req.file.originalname);
  const lockedType = proto.content_type || 'html';
  if (uploadedType !== lockedType) {
    return res.status(400).json({ error: `This prototype accepts ${lockedType} files only.` });
  }
  const filename = `${nanoid(12)}.${filetype.extForContentType(lockedType)}`;
  await storage.putPrototype(filename, req.file.buffer, filetype.mimeForContentType(lockedType));
  try {
    const v = await versions.createDraft(req.params.id, filename, req.body.note, lockedType);
    res.status(201).json(v);
  } catch (e) {
    if (e.code === '23505') {
      await storage.deletePrototype(filename).catch(() => {});
      return res.status(409).json({ error: 'Prototype changed; reload and retry.', currentVersion: await versions.latestVersion(req.params.id) });
    }
    throw e;
  }
}

async function publishVersionHandler(req, res) {
  if (rejectOrgMismatch(req, res)) return;
  if (!await getOrgPrototype(req.params.id, req.orgId, 'id')) return res.status(404).json({ error: 'Not found.' });
  const version = parseInt(req.body.version, 10);
  if (Number.isNaN(version)) return res.status(400).json({ error: 'version must be an integer.' });
  try {
    res.json(await versions.setPublished(req.params.id, version));
  } catch (err) {
    if (err.code === 'CONFLICT') return res.status(409).json({ error: err.message });
    throw err;
  }
}

async function allowlistCountHandler(req, res) {
  if (!await getOrgPrototype(req.params.id, req.orgId, 'id')) return res.status(404).json({ error: 'Not found.' });
  // Report the EFFECTIVE (deduplicated) reviewer count — explicit allowlist ∪
  // current org members — plus the explicit-only count (Task 6).
  const c = await orgs.effectiveReviewerCount(req.params.id);
  res.json({ count: c.explicit, effectiveCount: c.effective, explicitCount: c.explicit });
}

// --- Review brief editor (admin, cookie-authenticated — review-brief plan §5/§9) ---
// All require current same-org admin (requireAdminParam at registration) + CSRF.
// Resolve the version NUMBER to an immutable row id scoped to the admin's org.
async function resolveBriefVersion(req, res) {
  if (!await getOrgPrototype(req.params.id, req.orgId, 'id')) { res.status(404).json({ error: 'Not found.' }); return null; }
  const n = parseInt(req.params.version, 10);
  if (Number.isNaN(n)) { res.status(400).json({ error: 'version must be an integer.' }); return null; }
  const vrow = await reviewBriefs.versionRow(req.params.id, n);
  if (!vrow) { res.status(404).json({ error: 'Version not found.' }); return null; }
  return vrow;
}

// GET editor state: the private draft, counters, the bound published revision
// (rendered for the preview-against-published case) — admin-only.
async function briefGetHandler(req, res) {
  const v = await resolveBriefVersion(req, res); if (!v) return;
  const row = await reviewBriefs.getVersionBrief(null, v.id);
  const published = await reviewBriefs.resolvePublishedForVersion(v.id);
  res.json({
    version: v.version, versionId: v.id, versionStatus: v.status,
    draft: row ? { heading: row.draft_heading, body: row.draft_body } : { heading: null, body: null },
    draftRevision: row ? row.draft_revision : 0,
    bindingRevision: row ? row.binding_revision : 0,
    publishedRevisionId: row ? row.published_revision_id : null,
    published, // {revisionId, heading, bodyHtml, createdAt} | null
  });
}

// Shared preview: render arbitrary editor text with the exact reviewer renderer,
// WITHOUT saving. Lets the admin preview before publishing.
async function briefPreviewHandler(req, res) {
  const v = await resolveBriefVersion(req, res); if (!v) return;
  try {
    const content = reviewBriefs.validateContent({ heading: req.body.heading, body: req.body.body });
    res.json({
      heading: content.heading,
      bodyHtml: require('../../services/markdown').renderBrief(content.body || '').html,
    });
  } catch (e) {
    if (e.code === 'INVALID_BRIEF') return res.status(422).json({ error: e.message, code: e.code });
    throw e;
  }
}

async function briefSaveHandler(req, res) {
  const v = await resolveBriefVersion(req, res); if (!v) return;
  try {
    const row = await reviewBriefs.saveDraft({
      prototypeId: req.params.id, versionId: v.id,
      heading: req.body.heading, body: req.body.body,
      expectedDraftRevision: req.body.expectedDraftRevision != null ? parseInt(req.body.expectedDraftRevision, 10) : null,
      actorUserId: req.session.userId,
    });
    res.json({ draftRevision: row.draft_revision });
  } catch (e) {
    if (e.code === 'STALE_ACTION') return res.status(409).json({ error: e.message, code: e.code, currentRevision: e.currentRevision });
    if (e.code === 'INVALID_BRIEF') return res.status(422).json({ error: e.message, code: e.code });
    throw e;
  }
}

async function briefDiscardHandler(req, res) {
  const v = await resolveBriefVersion(req, res); if (!v) return;
  try {
    const row = await reviewBriefs.discardDraft({
      prototypeId: req.params.id, versionId: v.id,
      expectedDraftRevision: req.body.expectedDraftRevision != null ? parseInt(req.body.expectedDraftRevision, 10) : null,
    });
    res.json({ draftRevision: row.draft_revision });
  } catch (e) {
    if (e.code === 'STALE_ACTION') return res.status(409).json({ error: e.message, code: e.code, currentRevision: e.currentRevision });
    throw e;
  }
}

async function briefPublishHandler(req, res) {
  const v = await resolveBriefVersion(req, res); if (!v) return;
  try {
    const result = await reviewBriefs.publish({
      prototypeId: req.params.id, versionId: v.id,
      expectedDraftRevision: req.body.expectedDraftRevision != null ? parseInt(req.body.expectedDraftRevision, 10) : null,
      expectedBindingRevision: req.body.expectedBindingRevision != null ? parseInt(req.body.expectedBindingRevision, 10) : null,
      actorUserId: req.session.userId,
    });
    res.json({
      revisionId: result.revision.id,
      bindingChanged: result.bindingChanged,
      bindingRevision: result.versionBrief.binding_revision,
      draftRevision: result.versionBrief.draft_revision,
      // Label for the admin UI: "prepared" when the source version isn't published.
      prepared: v.status !== 'published',
    });
  } catch (e) {
    if (e.code === 'STALE_ACTION') return res.status(409).json({ error: e.message, code: e.code, currentRevision: e.currentRevision });
    if (e.code === 'INVALID_BRIEF') return res.status(422).json({ error: e.message, code: e.code });
    throw e;
  }
}

async function briefUnpublishHandler(req, res) {
  const v = await resolveBriefVersion(req, res); if (!v) return;
  try {
    const row = await reviewBriefs.unpublish({
      prototypeId: req.params.id, versionId: v.id,
      expectedBindingRevision: req.body.expectedBindingRevision != null ? parseInt(req.body.expectedBindingRevision, 10) : null,
    });
    res.json({ bindingRevision: row.binding_revision });
  } catch (e) {
    if (e.code === 'STALE_ACTION') return res.status(409).json({ error: e.message, code: e.code, currentRevision: e.currentRevision });
    if (e.code === 'NOT_FOUND') return res.status(404).json({ error: e.message, code: e.code });
    throw e;
  }
}

async function deletePrototypeHandler(req, res) {
  if (rejectOrgMismatch(req, res)) return;
  const proto = await getOrgPrototype(req.params.id, req.orgId);
  if (!proto) return res.status(404).json({ error: 'Not found.' });
  // Delete the rows and enqueue their stored files in ONE transaction, then let
  // the restart-safe cleanup queue remove the bytes. A failed DB delete leaves
  // files and rows intact; a crash after commit leaves queued (not leaked) files.
  const client = await getDb().connect();
  try {
    await client.query('BEGIN');
    const { rows: verRows } = await client.query(
      'SELECT filename FROM prototype_versions WHERE prototype_id = $1', [proto.id]);
    const { rows: shotRows } = await client.query(
      'SELECT screenshot_key FROM comments WHERE prototype_id = $1 AND screenshot_key IS NOT NULL', [proto.id]);
    const jobs = new Map();
    for (const f of [proto.filename, ...verRows.map(r => r.filename)]) if (f) jobs.set(`prototype:${f}`, ['prototype', f]);
    for (const r of shotRows) jobs.set(`screenshot:${r.screenshot_key}`, ['screenshot', r.screenshot_key]);
    const nowIso = new Date().toISOString();
    for (const [kind, key] of jobs.values()) {
      await client.query(
        `INSERT INTO storage_cleanup_queue (id, kind, object_key, status, attempts, next_attempt_at, created_at)
         VALUES ($1,$2,$3,'pending',0,$4,$4)`,
        [nanoid(12), kind, key, nowIso]);
    }
    await client.query('DELETE FROM prototypes WHERE id = $1', [proto.id]);
    await client.query('COMMIT');
  } catch (e) {
    await client.query('ROLLBACK').catch(() => {});
    throw e;
  } finally {
    client.release();
  }
  // Drain now so files go promptly; the background runner retries any failure.
  await storageCleanup.drainGuarded().catch(() => {});
  res.json({ ok: true });
}

async function listCommentsHandler(req, res) {
  if (!await getOrgPrototype(req.params.id, req.orgId, 'id')) return res.status(404).json({ error: 'Not found.' });
  const { sortingKey, sortingOrder = 'asc', filterValues = {} } = req.body || {};
  const { limit, offset } = paging(req.body);
  const allowedSort = ['email', 'type', 'created_at'];
  const orderBy = allowedSort.includes(sortingKey) ? sortingKey : 'created_at';
  const order = sortingOrder === 'desc' ? 'DESC' : 'ASC';
  const typeFilter = filterValues.type;
  const versionFilter = filterValues.version != null ? parseInt(filterValues.version, 10) : null;
  const conds = ['prototype_id = $1', 'parent_id IS NULL'];
  const base = [req.params.id];
  if (typeFilter && typeFilter.length > 0) { base.push(typeFilter); conds.push(`type = $${base.length}`); }
  if (filterValues.state === 'open') conds.push('resolved_at IS NULL');
  else if (filterValues.state === 'resolved') conds.push('resolved_at IS NOT NULL');
  if (versionFilter != null && !Number.isNaN(versionFilter)) {
    base.push(versionFilter);
    conds.push(`version_id = (SELECT id FROM prototype_versions WHERE prototype_id = $1 AND version = $${base.length})`);
  }
  const whereSql = conds.join(' AND ');
  const totalResult = await getDb().query(`SELECT COUNT(*) AS n FROM comments WHERE ${whereSql}`, base);
  const rowsResult = await getDb().query(
    `SELECT * FROM comments WHERE ${whereSql} ORDER BY ${orderBy} ${order} LIMIT $${base.length + 1} OFFSET $${base.length + 2}`,
    [...base, limit, offset]);
  const total = parseInt(totalResult.rows[0].n, 10);
  const isAdmin = req.orgRole === 'admin';
  const rows = rowsResult.rows.map(r => {
    const { screenshot_key, screenshot_thumb, ...rest } = r;
    return {
      ...rest,
      // Inline screenshot bytes are admin-only. Viewers see the flag only.
      ...(isAdmin && screenshot_thumb != null ? { screenshot_thumb } : {}),
      hasScreenshot: screenshot_key != null || screenshot_thumb != null,
      breadcrumb_display: (() => { try { return r.breadcrumb ? JSON.parse(r.breadcrumb).join(' → ') : ''; } catch { return ''; } })(),
    };
  });
  const parentIds = rows.filter(r => r.type !== 'reply').map(r => r.id);
  let replyRows = [];
  if (parentIds.length) {
    const placeholders = parentIds.map((_, i) => `$${i + 1}`).join(',');
    const rr = await getDb().query(
      `SELECT id, parent_id, email, comment, created_at FROM comments WHERE parent_id IN (${placeholders}) ORDER BY created_at ASC`,
      parentIds);
    replyRows = rr.rows;
  }
  const replyMap = {};
  replyRows.forEach(r => { (replyMap[r.parent_id] ||= []).push(r); });
  // Unfiltered open-thread count for the page's headline stat.
  const { rows: openRows } = await getDb().query(
    'SELECT COUNT(*) AS n FROM comments WHERE prototype_id = $1 AND parent_id IS NULL AND resolved_at IS NULL',
    [req.params.id]);
  res.json({ data: rows.map(r => ({ ...r, replies: replyMap[r.id] || [] })), totalCount: total, openCount: parseInt(openRows[0].n, 10) });
}

// Reply to a root thread from the dashboard, as the signed-in member.
async function replyCommentHandler(req, res) {
  if (!await getOrgPrototype(req.params.id, req.orgId, 'id')) return res.status(404).json({ error: 'Not found.' });
  const text = typeof (req.body && req.body.text) === 'string' ? req.body.text.trim() : '';
  if (!text) return res.status(400).json({ error: 'Reply text is required.' });
  if (text.length > 10000) return res.status(400).json({ error: 'Reply is too long (max 10,000 characters).' });
  const { rows } = await getDb().query(
    'SELECT id, parent_id, version_id FROM comments WHERE id = $1 AND prototype_id = $2',
    [req.params.commentId, req.params.id]);
  if (!rows[0]) return res.status(404).json({ error: 'Comment not found.' });
  if (rows[0].parent_id) return res.status(400).json({ error: 'Cannot reply to a reply.' });
  const { rows: u } = await getDb().query('SELECT email FROM users WHERE id = $1', [req.userId]);
  if (!u[0]) return res.status(401).json({ error: 'Session expired.' });
  const { id } = await annotations.createComment(req.params.id, rows[0].version_id, {
    parentId: rows[0].id, comment: text, email: u[0].email,
    authorUserId: req.userId, authorKind: 'account',
  });
  res.status(201).json({ id });
}

// Resolve / reopen a root thread (admins).
async function commentResolutionHandler(req, res) {
  if (!await getOrgPrototype(req.params.id, req.orgId, 'id')) return res.status(404).json({ error: 'Not found.' });
  try {
    const row = await annotations.setResolution(req.params.id, req.params.commentId, req.body && req.body.action);
    if (!row) return res.status(404).json({ error: 'Thread not found.' });
    res.json({ id: row.id, resolvedAt: row.resolved_at, resolvedInVersion: row.resolved_in_version });
  } catch (e) {
    if (e.code === 'BAD_ACTION') return res.status(400).json({ error: e.message });
    throw e;
  }
}

async function commentScreenshotHandler(req, res) {
  if (req.orgRole !== 'admin') return res.status(403).send('Admin access required.');
  if (!await getOrgPrototype(req.params.id, req.orgId, 'id')) return res.status(404).send('Not found.');
  const { rows } = await getDb().query(
    'SELECT screenshot_key FROM comments WHERE id = $1 AND prototype_id = $2',
    [req.params.commentId, req.params.id]);
  const key = rows[0] && rows[0].screenshot_key;
  if (!key) return res.status(404).send('Not found.');
  const buffer = await storage.getImage(key);
  if (!buffer) return res.status(404).send('Not found.');
  res.setHeader('Content-Type', 'image/png');
  res.setHeader('Cache-Control', 'private, no-store');
  res.send(buffer);
}

async function clearCommentsHandler(req, res) {
  if (rejectOrgMismatch(req, res)) return;
  if (!await getOrgPrototype(req.params.id, req.orgId, 'id')) return res.status(404).json({ error: 'Not found.' });
  const { rows: shotRows } = await getDb().query(
    'SELECT screenshot_key FROM comments WHERE prototype_id = $1 AND screenshot_key IS NOT NULL', [req.params.id]);
  await getDb().query('DELETE FROM comments WHERE prototype_id = $1', [req.params.id]);
  for (const r of shotRows) await storage.deleteImage(r.screenshot_key).catch(() => {});
  res.json({ ok: true });
}

async function deleteCommentHandler(req, res) {
  if (rejectOrgMismatch(req, res)) return;
  if (!await getOrgPrototype(req.params.id, req.orgId, 'id')) return res.status(404).json({ error: 'Not found.' });
  const { rows } = await getDb().query('SELECT id, screenshot_key FROM comments WHERE id = $1 AND prototype_id = $2', [req.params.commentId, req.params.id]);
  if (!rows.length) return res.status(404).json({ error: 'Not found.' });
  await getDb().query('DELETE FROM comments WHERE id = $1', [req.params.commentId]);
  if (rows[0].screenshot_key) await storage.deleteImage(rows[0].screenshot_key).catch(() => {});
  res.json({ ok: true });
}

async function accessLogHandler(req, res) {
  if (!await getOrgPrototype(req.params.id, req.orgId, 'id')) return res.status(404).json({ error: 'Not found.' });
  const { limit, offset } = paging(req.body);
  const totalResult = await getDb().query('SELECT COUNT(*) AS n FROM access_log WHERE prototype_id = $1', [req.params.id]);
  const total = parseInt(totalResult.rows[0].n, 10);
  const { rows } = await getDb().query(
    'SELECT * FROM access_log WHERE prototype_id = $1 ORDER BY opened_at DESC LIMIT $2 OFFSET $3',
    [req.params.id, limit, offset]);
  res.json({ data: rows, totalCount: total });
}

async function previewHandler(req, res) {
  const proto = await getOrgPrototype(req.params.id, req.orgId);
  if (!proto) return res.status(404).send('Prototype not found.');
  // Resolve ONE version and use it for source, format and comments alike.
  // ?version=N previews that exact version — admins may preview drafts, viewers
  // only published versions. No ?version = the live published version.
  let filename, contentType, versionId;
  if (req.query.version != null) {
    const v = parseInt(req.query.version, 10);
    if (Number.isNaN(v)) return res.status(400).send('Invalid version.');
    const { rows } = await getDb().query(
      `SELECT id, filename, content_type, status FROM prototype_versions
       WHERE prototype_id = $1 AND version = $2`, [proto.id, v]);
    const row = rows[0];
    if (!row || (row.status !== 'published' && req.orgRole !== 'admin')) {
      return res.status(404).send('Version not found.');
    }
    ({ id: versionId, filename } = row);
    contentType = row.content_type || 'html';
  } else {
    const published = await versions.resolvePublished(proto.id);
    filename = published ? published.filename : proto.filename;
    contentType = published ? published.contentType : (proto.content_type || 'html');
    versionId = await versions.publishedVersionId(proto.id);
  }
  if (path.basename(filename) !== filename) return res.status(400).send('Invalid prototype filename.');
  const raw = await storage.getPrototype(filename);
  if (raw === null) return res.status(404).send('Prototype file not found.');
  const highlightId = req.query.comment || '';
  // With a separate content origin, render the preview there (its own site, so
  // the prototype's nested frames and storage work) via a short-lived signed URL.
  if (contentUrls.enabled()) {
    res.setHeader('Cache-Control', 'no-store');
    return res.redirect(302, contentUrls.previewUrl({ prototypeId: proto.id, versionId, highlightId: String(highlightId) }));
  }
  const comments = await annotations.listComments(proto.id, versionId);
  let documentHtml = raw;
  if (contentType === 'markdown') {
    const { html } = markdown.render(raw);
    documentHtml = readView('markdown-shell.html').split('{{content}}').join(html);
  }
  const html = injectPreview(documentHtml, proto.id, highlightId, JSON.stringify(comments));
  // HTML previews render EXECUTABLE uploaded markup at the app origin in the
  // admin's own browser. Sandbox it the same way /p/:token/raw is: the CSP
  // `sandbox allow-scripts allow-forms` forces an opaque origin (prototype scripts
  // still run, but it cannot touch the admin's app-origin cookies, storage, or
  // authenticated endpoints) and blocks top navigation. `allow-forms` matches the
  // /raw delivery header and the proto-shell iframe so a prototype with a form
  // previews identically to how it is delivered; the opaque origin still prevents
  // the form from carrying the admin's session. preview.js only reads its own
  // injected DOM + inline data-comments, so it needs no app-origin privilege and
  // works unchanged under the opaque origin. Markdown previews are already
  // sanitized (markdown-it html:false + sanitize-html) and carry no executable
  // author markup, so they are NOT sandboxed here (parity with the markdown
  // delivery view, which keeps its own restrictive CSP).
  if (contentType !== 'markdown') {
    res.setHeader('Content-Security-Policy', 'sandbox allow-scripts allow-forms');
  }
  res.setHeader('Cache-Control', 'no-store');
  res.send(html);
}

async function listVersionsHandler(req, res) {
  if (!await getOrgPrototype(req.params.id, req.orgId, 'id')) return res.status(404).json({ error: 'Not found.' });
  res.json(await versions.listAllVersions(req.params.id));
}

async function explanationsHandler(req, res) {
  if (!await getOrgPrototype(req.params.id, req.orgId, 'id')) return res.status(404).json({ error: 'Not found.' });
  const v = req.query.version != null ? parseInt(req.query.version, 10) : null;
  const params = [req.params.id];
  let where = 'e.prototype_id = $1';
  if (v != null && !Number.isNaN(v)) { params.push(v); where += ` AND pv.version = $2`; }
  const { rows } = await getDb().query(
    `SELECT e.id, e.element_selector, e.page_url, e.body, pv.version
     FROM explanations e
     LEFT JOIN prototype_versions pv ON pv.id = e.version_id
     WHERE ${where} ORDER BY e.created_at ASC`, params);
  res.json(rows);
}

async function funnelsHandler(req, res) {
  const protoId = req.params.id;
  if (!await getOrgPrototype(protoId, req.orgId, 'id')) return res.status(404).json({ error: 'Not found.' });
  const { rows: events } = await getDb().query(
    'SELECT email, page_url, occurred_at FROM nav_events WHERE prototype_id = $1 ORDER BY email, occurred_at ASC',
    [protoId]);
  const sessions = [];
  const userRoot = {};
  for (const ev of events) { if (!(ev.email in userRoot)) userRoot[ev.email] = ev.page_url; }
  let cur = null;
  for (const ev of events) {
    const isRoot = ev.page_url === userRoot[ev.email];
    if (!cur || ev.email !== cur.email || (isRoot && cur.pages.length > 0)) {
      cur = { email: ev.email, startedAt: ev.occurred_at, pages: [], lastAt: ev.occurred_at };
      sessions.push(cur);
    }
    if (cur.pages[cur.pages.length - 1] !== ev.page_url) cur.pages.push(ev.page_url);
    cur.lastAt = ev.occurred_at;
  }
  const { rows: commentRows } = await getDb().query(
    "SELECT email, created_at FROM comments WHERE prototype_id = $1 AND type = 'element'", [protoId]);
  const journeys = sessions.slice(-50).reverse().map(s => {
    const sStart = new Date(s.startedAt).getTime();
    const sEnd = new Date(s.lastAt || s.startedAt).getTime() + 60000;
    const hadComment = commentRows.some(c => {
      const ct = new Date(c.created_at).getTime();
      return c.email === s.email && ct >= sStart && ct <= sEnd;
    });
    return { email: s.email, startedAt: s.startedAt, pages: s.pages, hadComment };
  });
  const rootPages = new Set(Object.values(userRoot));
  const pagePositions = {};
  for (const s of sessions) {
    s.pages.forEach((page, i) => {
      if (rootPages.has(page)) return;
      (pagePositions[page] ||= []).push(i);
    });
  }
  const pageSessionCount = {};
  for (const s of sessions) {
    const seen = new Set();
    for (const p of s.pages) {
      if (rootPages.has(p)) continue;
      if (!seen.has(p)) { pageSessionCount[p] = (pageSessionCount[p] || 0) + 1; seen.add(p); }
    }
  }
  const median = (arr) => {
    const s = [...arr].sort((a, b) => a - b);
    const m = Math.floor(s.length / 2);
    return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
  };
  const funnelPages = Object.keys(pagePositions).sort((a, b) => median(pagePositions[a]) - median(pagePositions[b]));
  const totalSessions = sessions.length;
  const funnel = funnelPages.map((page, i) => {
    const count = pageSessionCount[page] || 0;
    const pct = totalSessions ? Math.round(count / totalSessions * 100) : 0;
    const prevCount = i === 0 ? count : (pageSessionCount[funnelPages[i - 1]] || 0);
    const dropPct = i === 0 ? 0 : (prevCount ? Math.round((prevCount - count) / prevCount * 100) : 0);
    return { page, sessions: count, pct, dropPct };
  });
  const MAX_INTERVAL_MS = 4 * 60 * 60 * 1000;
  const pageIntervals = {};
  for (const s of sessions) {
    const evs = events.filter(e => e.email === s.email &&
      new Date(e.occurred_at).getTime() >= new Date(s.startedAt).getTime() &&
      new Date(e.occurred_at).getTime() <= new Date(s.lastAt || s.startedAt).getTime() + 60000);
    for (let i = 0; i < evs.length - 1; i++) {
      const dt = Math.min(
        new Date(evs[i + 1].occurred_at).getTime() - new Date(evs[i].occurred_at).getTime(), MAX_INTERVAL_MS);
      if (dt < 0) continue;
      (pageIntervals[evs[i].page_url] ||= []).push(dt);
    }
  }
  const timeOnPage = Object.entries(pageIntervals)
    .filter(([, arr]) => arr.length >= 2)
    .map(([page, arr]) => ({ page, medianMs: Math.round(median(arr)), visits: arr.length }))
    .sort((a, b) => b.visits - a.visits);
  res.json({ funnel, journeys, timeOnPage });
}

async function memberOpenHandler(req, res) {
  // Authenticated member-view entry point (Task 6). A current org member opens a
  // prototype with their ACCOUNT identity (no explicit allowlist row needed):
  // seed a reviewer session bound to this prototype using the member's canonical
  // account email (which the effective-access resolver accepts via membership),
  // then hand off to the normal review shell. The server re-checks access on
  // every subsequent read, so a later removal ends access.
  const proto = await getOrgPrototype(req.params.id, req.orgId, 'id, share_token');
  if (!proto) return res.status(404).send('Not found.');
  const { rows: u } = await getDb().query('SELECT email FROM users WHERE id = $1', [req.userId]);
  req.session.customerEmail = ((u[0] && u[0].email) || '').toLowerCase();
  req.session.prototypeId = proto.id;
  // Mark this as an ACCOUNT-derived member view (not a legacy email-only reviewer
  // session). delivery re-validates the account session for a memberView before
  // serving, so these seeded fields can never outlive an expired/revoked/suspended
  // account and become an independent email-only review credential (plan §5).
  req.session.memberView = true;
  req.session.memberViewUserId = req.userId;
  res.redirect(`/p/${proto.share_token}/view`);
}

module.exports = {
  listPrototypesHandler, createPrototypeHandler, prototypeDetailHandler, prototypeSettingsHandler,
  createVersionHandler, publishVersionHandler, allowlistCountHandler,
  briefGetHandler, briefPreviewHandler, briefSaveHandler, briefDiscardHandler,
  briefPublishHandler, briefUnpublishHandler,
  deletePrototypeHandler, listCommentsHandler, replyCommentHandler, commentResolutionHandler,
  commentScreenshotHandler, clearCommentsHandler, deleteCommentHandler, accessLogHandler,
  previewHandler, listVersionsHandler, explanationsHandler, funnelsHandler, memberOpenHandler,
};
