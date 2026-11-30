// src/services/threadQuery.js
// Shared thread lookup, original-version context resolution, and canonical
// thread-link generation. Used by the canonical thread page (routes/threads.js)
// and the cookie API so both surfaces agree on the same schema and URL shape.
//
// All reads scope root, reply, version, and prototype to the same prototype_id;
// no cross-prototype data is ever returned.
const { getDb } = require('../db');
const config = require('../config');

// Canonical thread URL shapes (plan §3):
//   /prototypes/:prototypeId/threads/:rootCommentId
//   /prototypes/:prototypeId/threads/:rootCommentId?reply=:replyId
function threadUrl(prototypeId, rootCommentId, replyId) {
  const base = `/prototypes/${prototypeId}/threads/${rootCommentId}`;
  return replyId ? `${base}?reply=${replyId}` : base;
}

// Build an ABSOLUTE thread URL from the validated application base URL (plan §3
// "Build absolute URLs from the validated application base URL"). Never trusts
// Host/x-forwarded-host at the link-generation call site.
function absoluteThreadUrl(prototypeId, rootCommentId, replyId) {
  let origin;
  try { origin = new URL(config.baseUrl).origin; } catch { origin = config.baseUrl; }
  return origin + threadUrl(prototypeId, rootCommentId, replyId);
}

// Positive-integer validation — no permissive parseInt coercion (plan §3).
function isValidId(id) {
  return typeof id === 'string' && id.length > 0 && id.length <= 64 && /^[A-Za-z0-9_-]+$/.test(id);
}

// Fetch the root comment for a thread. Returns null when:
//   - the id is invalid or not found
//   - the comment is a reply (parent_id is set)
//   - the comment belongs to a different prototype
// Never returns a reply as a root.
async function getRootComment(prototypeId, commentId) {
  if (!isValidId(prototypeId) || !isValidId(commentId)) return null;
  const { rows } = await getDb().query(
    `SELECT id, prototype_id, type, email, comment, created_at, tag, page_url,
            x_pct, y_pct, element_selector, element_label, element_tag, breadcrumb,
            anchor_quote, anchor_prefix, anchor_suffix, anchor_start, anchor_end,
            version_id, resolved_at,
            author_kind, author_user_id, author_invitation_id,
            screenshot_key, screenshot_thumb,
            original_version_id, original_version_number
       FROM comments
      WHERE id = $1 AND prototype_id = $2 AND parent_id IS NULL`,
    [commentId, prototypeId]
  );
  return rows[0] || null;
}

// Fetch a reply by id, validating it belongs to the given root and prototype.
// Returns null if missing, mismatched, or the id is invalid.
async function getReply(prototypeId, rootCommentId, replyId) {
  if (!isValidId(replyId)) return null;
  const { rows } = await getDb().query(
    `SELECT id, email, comment, created_at, author_kind
       FROM comments
      WHERE id = $1 AND parent_id = $2 AND prototype_id = $3`,
    [replyId, rootCommentId, prototypeId]
  );
  return rows[0] || null;
}

// Fetch the first page of replies for a root (up to `limit`, sorted asc).
// Also accepts an optional `includeId` to ensure a specific reply appears even
// when it is beyond the first page — the reply is appended when absent.
async function getReplies(prototypeId, rootCommentId, { limit = 20, cursor, includeId } = {}) {
  if (!isValidId(prototypeId) || !isValidId(rootCommentId)) return { replies: [], nextCursor: null };
  let rows;
  if (cursor && isValidId(cursor)) {
    // Cursor: created_at of the last seen reply (opaque, ISO string).
    const { rows: r } = await getDb().query(
      `SELECT id, email, comment, created_at, author_kind
         FROM comments
        WHERE parent_id = $1 AND prototype_id = $2 AND created_at > $3
        ORDER BY created_at ASC LIMIT $4`,
      [rootCommentId, prototypeId, cursor, limit + 1]
    );
    rows = r;
  } else {
    const { rows: r } = await getDb().query(
      `SELECT id, email, comment, created_at, author_kind
         FROM comments
        WHERE parent_id = $1 AND prototype_id = $2
        ORDER BY created_at ASC LIMIT $3`,
      [rootCommentId, prototypeId, limit + 1]
    );
    rows = r;
  }
  let nextCursor = null;
  if (rows.length > limit) {
    rows = rows.slice(0, limit);
    nextCursor = rows[rows.length - 1].created_at;
  }
  // If a specific reply was requested and is not in this page, fetch and append it.
  if (includeId && isValidId(includeId) && !rows.some(r => r.id === includeId)) {
    const { rows: extra } = await getDb().query(
      `SELECT id, email, comment, created_at, author_kind
         FROM comments
        WHERE id = $1 AND parent_id = $2 AND prototype_id = $3`,
      [includeId, rootCommentId, prototypeId]
    );
    if (extra[0]) rows.push(extra[0]);
  }
  return { replies: rows, nextCursor };
}

// Resolve the original-version context for a root comment.
// Returns one of:
//   { availability: 'available',       versionId, versionNumber, filename, contentType }
//   { availability: 'version_missing', versionId, versionNumber, filename: null, contentType: null }
//   { availability: 'content_missing', versionId, versionNumber, filename, contentType }
//   { availability: 'legacy_unknown' }
//
// Priority: use original_version_id snapshot when present. Fall back to version_id
// (live FK, may be null after deletion). Never falls back to live content.
async function resolveOriginalVersionContext(root) {
  // Use the immutable snapshot ID if present (plan §6 "original_version_id snapshot").
  const snapshotId = root.original_version_id || null;
  const snapshotNumber = root.original_version_number || null;
  const liveVersionId = root.version_id || null;

  const versionIdToUse = snapshotId || liveVersionId;
  if (!versionIdToUse) {
    // No version reference at all → legacy, unprovable history.
    return { availability: 'legacy_unknown' };
  }

  const { rows } = await getDb().query(
    `SELECT id, version, filename, content_type, status FROM prototype_versions WHERE id = $1`,
    [versionIdToUse]
  );
  const ver = rows[0];
  if (!ver) {
    // Row was deleted (or never existed); preserve the number if we have it.
    return {
      availability: 'version_missing',
      versionId: versionIdToUse,
      versionNumber: snapshotNumber,
      filename: null,
      contentType: null,
    };
  }
  // We have the version row. Reviewers only see published versions.
  if (ver.status !== 'published') {
    return {
      availability: 'version_missing',
      versionId: ver.id,
      versionNumber: ver.version,
      filename: null,
      contentType: null,
    };
  }
  return {
    availability: 'available',
    versionId: ver.id,
    versionNumber: ver.version,
    filename: ver.filename,
    contentType: ver.content_type || 'html',
  };
}

// Resolve a thread for the canonical thread page response.
// `commentId` may be a root or a reply — if it is a reply, normalizes to its root
// and sets replyId. Returns null when the prototype or thread is not found (the
// caller should return a controlled unavailable response).
//
// Returns:
//   {
//     root,          // full root row (or {unavailable:true} when deleted/unknown)
//     replyId,       // null | string (validated, belongs to this root)
//     replyMissing,  // true when a replyId was requested but not found
//     versionCtx,    // { availability, versionId?, versionNumber?, filename?, contentType? }
//     canonicalUrl,  // string
//     prototypeId,
//   }
async function resolveThread(prototypeId, commentId, { requestedReplyId } = {}) {
  if (!isValidId(prototypeId) || !isValidId(commentId)) return null;

  // Check if commentId is a reply; if so, normalize to its root.
  const { rows: check } = await getDb().query(
    `SELECT id, parent_id FROM comments WHERE id = $1 AND prototype_id = $2`,
    [commentId, prototypeId]
  );
  if (!check[0]) return null; // not found in this prototype
  let rootId = commentId;
  let normalizedReplyId = null;
  if (check[0].parent_id) {
    // Input was a reply — normalize to root, treat as an open-to-reply request.
    rootId = check[0].parent_id;
    normalizedReplyId = check[0].id;
  }

  const root = await getRootComment(prototypeId, rootId);
  if (!root) return null;

  // Requested reply (from ?reply= or normalized from input) must belong to this root.
  let replyId = null;
  let replyMissing = false;
  const wantedReply = requestedReplyId || normalizedReplyId;
  if (wantedReply) {
    if (!isValidId(wantedReply)) {
      replyMissing = true;
    } else {
      const reply = await getReply(prototypeId, rootId, wantedReply);
      if (reply) {
        replyId = reply.id;
      } else {
        replyMissing = true;
      }
    }
  }

  const versionCtx = await resolveOriginalVersionContext(root);
  const canonicalUrl = threadUrl(prototypeId, rootId, replyId);

  return { root, replyId, replyMissing, versionCtx, canonicalUrl, prototypeId };
}

module.exports = {
  isValidId,
  threadUrl,
  absoluteThreadUrl,
  getRootComment,
  getReply,
  getReplies,
  resolveOriginalVersionContext,
  resolveThread,
};
