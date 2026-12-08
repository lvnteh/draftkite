// src/services/annotations.js
// Shared, version-scoped persistence for both comments and explanations. One
// resolver (resolveViewedVersion) governs the read filter and the write stamp,
// so a reviewer can neither read nor stamp a draft's annotation set.
const { nanoid } = require('nanoid');
const { getDb } = require('../db');
const { extractPageContext, serializePageContext } = require('./pageContext');

// Shared tag vocabulary. Must stay in sync with the SDK's TAGS (public/sdk/feedback.js)
// and the API/MCP tag schema. `explanation` is a first-class tag: the composer offers
// it, so persistence must accept it rather than silently dropping it to null.
const VALID_TAGS = ['bug', 'copy', 'question', 'idea', 'explanation', 'other'];

// requestedVersion is an integer version NUMBER (query ?version / body.version),
// honored only when it names a PUBLISHED version of this prototype; otherwise we
// fall back to the live pointer. Returns { versionId } (row id) or { versionId:null }.
async function resolveViewedVersion(prototypeId, requestedVersion) {
  const { rows: protoRows } = await getDb().query(
    'SELECT published_version_id FROM prototypes WHERE id = $1', [prototypeId]);
  const pointer = protoRows[0] ? protoRows[0].published_version_id : null;
  if (requestedVersion != null) {
    const v = parseInt(requestedVersion, 10);
    if (!Number.isNaN(v)) {
      const { rows } = await getDb().query(
        `SELECT id FROM prototype_versions
         WHERE prototype_id = $1 AND version = $2 AND status = 'published'`,
        [prototypeId, v]);
      if (rows[0]) return { versionId: rows[0].id };
    }
  }
  return { versionId: pointer };
}

// Range (markdown text-selection) comments carry an anchor; element/general do not.
function serializeAnchorCols(type, anchor) {
  if (type !== 'range') return { quote: null, prefix: null, suffix: null, start: null, end: null };
  if (!anchor || !anchor.quote || !String(anchor.quote).trim()) {
    const e = new Error('Range comment requires an anchor quote.'); e.code = 'ANCHOR_REQUIRED'; throw e;
  }
  return {
    quote: String(anchor.quote),
    prefix: anchor.prefix != null ? String(anchor.prefix) : null,
    suffix: anchor.suffix != null ? String(anchor.suffix) : null,
    start: Number.isInteger(anchor.start) ? anchor.start : null,
    end: Number.isInteger(anchor.end) ? anchor.end : null,
  };
}

function anchorFromRow(row) {
  return row.anchor_quote ? {
    quote: row.anchor_quote,
    prefix: row.anchor_prefix || '',
    suffix: row.anchor_suffix || '',
    start: row.anchor_start ?? null,
    end: row.anchor_end ?? null,
  } : null;
}

async function listComments(prototypeId, versionId) {
  const { rows } = await getDb().query(
    `SELECT id, email, type, element_selector, element_label, comment, created_at, tag, x_pct, y_pct, page_url, parent_id,
            anchor_quote, anchor_prefix, anchor_suffix, anchor_start, anchor_end,
            resolved_at, resolved_in_version
     FROM comments
     WHERE prototype_id = $1 AND (version_id IS NOT DISTINCT FROM $2 OR version_id IS NULL)
     ORDER BY created_at ASC`,
    [prototypeId, versionId]);

  const parents = [];
  const replyMap = {};
  rows.forEach(r => {
    if (r.parent_id) {
      (replyMap[r.parent_id] ||= []).push({ id: r.id, email: r.email, comment: r.comment, created_at: r.created_at });
    } else {
      parents.push(r);
    }
  });
  return parents.map((r, i) => ({ ...r, order: i + 1, replies: replyMap[r.id] || [] }));
}

async function listExplanations(prototypeId, versionId) {
  const { rows } = await getDb().query(
    `SELECT id, element_selector, x_pct, y_pct, page_url, body, created_at, updated_at
     FROM explanations
     WHERE prototype_id = $1 AND version_id IS NOT DISTINCT FROM $2
     ORDER BY created_at ASC`,
    [prototypeId, versionId]);
  return rows;
}

async function createComment(prototypeId, versionId, fields) {
  const id = nanoid(12);
  const email = fields.email || 'local@test.com';
  // Author identity is derived server-side by the route (account user id + kind),
  // NEVER from the request body. A reply carries the same author stamping path.
  const authorUserId = fields.authorUserId || null;
  const authorKind = fields.authorKind || null;
  // Stable invited-reviewer identity (survives link replacement). NULL for every
  // other author kind.
  const authorInvitationId = fields.authorInvitationId || null;
  if (fields.parentId) {
    await getDb().query(
      `INSERT INTO comments (id, prototype_id, email, type, comment, created_at, parent_id, version_id, author_user_id, author_kind, author_invitation_id)
       VALUES ($1,$2,$3,'reply',$4,$5,$6,$7,$8,$9,$10)`,
      [id, prototypeId, email, fields.comment.trim(), new Date().toISOString(), fields.parentId, versionId, authorUserId, authorKind, authorInvitationId]);
    return { id };
  }
  const anchorCols = serializeAnchorCols(fields.type, fields.anchor);
  // Screenshot columns are pre-computed by the ROUTE (decode + putImage + thumb
  // sizing live there, keeping storage concerns out of this persistence helper).
  // All six are null for a no-capture / legacy comment. We only persist what the
  // caller already resolved — this helper never touches object storage.

  // Original-version snapshot (plan §6): stamp at creation from the validated
  // versionId. Join to get the version number so the snapshot survives row deletion.
  let originalVersionId = null;
  let originalVersionNumber = null;
  if (versionId) {
    const { rows: vr } = await getDb().query(
      'SELECT version FROM prototype_versions WHERE id = $1', [versionId]);
    if (vr[0]) {
      originalVersionId = versionId;
      originalVersionNumber = vr[0].version;
    }
  }

  // Normalized page context (plan §8): derived from page_url at write time.
  const pageCtx = serializePageContext(extractPageContext(fields.pageUrl || null));

  await getDb().query(
    `INSERT INTO comments
       (id, prototype_id, email, type, element_selector, element_label, element_tag,
        breadcrumb, comment, page_url, created_at, tag, x_pct, y_pct, version_id,
        anchor_quote, anchor_prefix, anchor_suffix, anchor_start, anchor_end,
        screenshot_key, screenshot_thumb, screenshot_w, screenshot_h, screenshot_x_pct, screenshot_y_pct,
        author_user_id, author_kind, author_invitation_id,
        original_version_id, original_version_number, page_context)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$24,$25,$26,$27,$28,$29,$30,$31,$32)`,
    [
      id, prototypeId, email, fields.type,
      fields.element?.selector || null,
      fields.element?.label || null,
      fields.element?.tagName || null,
      fields.breadcrumb ? JSON.stringify(fields.breadcrumb) : null,
      fields.comment.trim(),
      fields.pageUrl || null,
      new Date().toISOString(),
      VALID_TAGS.includes(fields.tag) ? fields.tag : null,
      typeof fields.xPct === 'number' ? fields.xPct : null,
      typeof fields.yPct === 'number' ? fields.yPct : null,
      versionId,
      anchorCols.quote, anchorCols.prefix, anchorCols.suffix, anchorCols.start, anchorCols.end,
      fields.screenshotKey || null,
      fields.screenshotThumb || null,
      Number.isInteger(fields.screenshotW) ? fields.screenshotW : null,
      Number.isInteger(fields.screenshotH) ? fields.screenshotH : null,
      typeof fields.screenshotXPct === 'number' ? fields.screenshotXPct : null,
      typeof fields.screenshotYPct === 'number' ? fields.screenshotYPct : null,
      authorUserId, authorKind, authorInvitationId,
      originalVersionId, originalVersionNumber,
      pageCtx ? JSON.stringify(pageCtx) : null,
    ]);
  return { id };
}

async function createExplanation(prototypeId, versionId, fields) {
  const id = nanoid(12);
  const now = new Date().toISOString();
  await getDb().query(
    `INSERT INTO explanations (id, prototype_id, element_selector, x_pct, y_pct, page_url, body, created_at, updated_at, version_id)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
    [id, prototypeId, fields.elementSelector,
     typeof fields.xPct === 'number' ? fields.xPct : null,
     typeof fields.yPct === 'number' ? fields.yPct : null,
     fields.pageUrl || null, fields.body.trim(), now, now, versionId]);
  return { id };
}

// Resolve or reopen a root thread. "Resolved in" records the version that was
// live when it was resolved (null when nothing is published). Returns the
// updated row, or null when the thread does not exist on this prototype.
async function setResolution(prototypeId, threadId, action) {
  if (action !== 'resolve' && action !== 'reopen') {
    const e = new Error('action must be "resolve" or "reopen".'); e.code = 'BAD_ACTION'; throw e;
  }
  const { rows } = action === 'resolve'
    ? await getDb().query(
      `UPDATE comments c SET resolved_at = $3,
              resolved_in_version = (SELECT v.version FROM prototypes p
                                     JOIN prototype_versions v ON v.id = p.published_version_id
                                     WHERE p.id = c.prototype_id),
              revision = revision + 1
       WHERE c.id = $1 AND c.prototype_id = $2 AND c.parent_id IS NULL
       RETURNING c.id, c.resolved_at, c.resolved_in_version`,
      [threadId, prototypeId, new Date().toISOString()])
    : await getDb().query(
      `UPDATE comments SET resolved_at = NULL, resolved_in_version = NULL, revision = revision + 1
       WHERE id = $1 AND prototype_id = $2 AND parent_id IS NULL
       RETURNING id, resolved_at, resolved_in_version`,
      [threadId, prototypeId]);
  return rows[0] || null;
}

module.exports = {
  resolveViewedVersion, serializeAnchorCols, anchorFromRow,
  listComments, listExplanations, createComment, createExplanation, setResolution,
};
