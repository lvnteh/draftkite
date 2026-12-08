// src/services/versions.js
// Prototype version lifecycle. A push creates a DRAFT (never touches the
// published pointer); publish promotes a draft to the version the share link
// serves. All functions assume ownership has already been checked by the caller.
const { nanoid } = require('nanoid');
const { getDb } = require('../db');
const reviewBriefs = require('./reviewBriefs');

// Highest version number for a prototype (0 if none — shouldn't happen post-backfill).
async function latestVersion(prototypeId) {
  const { rows } = await getDb().query(
    'SELECT COALESCE(MAX(version), 0) AS max FROM prototype_versions WHERE prototype_id = $1',
    [prototypeId]
  );
  return parseInt(rows[0].max, 10);
}

// Create a new draft version with the next number. Sets prototypes.draft_version_id.
// contentType ('html' | 'markdown') records how this version's file must render;
// defaults to 'html' so existing callers are unaffected.
// sourceSha256 (optional) is the hex SHA-256 of the uploaded bytes.
// addressThreadIds (optional) are root comment IDs to associate (proposed fix).
// All three operations (version row, pointer update, thread associations) run in ONE
// transaction so there is never a pointer with no row or orphaned associations.
async function createDraft(prototypeId, filename, note, contentType = 'html', { sourceSha256, addressThreadIds, baseVersion } = {}) {
  const client = await getDb().connect();
  try {
    await client.query('BEGIN');
    // Lock the prototype row to serialize concurrent pushes cleanly.
    const { rows: pRows } = await client.query(
      'SELECT id FROM prototypes WHERE id = $1 FOR UPDATE', [prototypeId]);
    if (!pRows[0]) { await client.query('ROLLBACK'); return null; }

    const { rows: maxRows } = await client.query(
      'SELECT COALESCE(MAX(version), 0) AS max FROM prototype_versions WHERE prototype_id = $1',
      [prototypeId]);
    const latest = parseInt(maxRows[0].max, 10);

    // Conflict check: baseVersion provided but doesn't match latest.
    if (baseVersion != null && !Number.isNaN(parseInt(baseVersion, 10))) {
      const base = parseInt(baseVersion, 10);
      if (base !== latest) {
        const e = new Error('Prototype changed since you pulled.');
        e.code = 'CONFLICT';
        e.currentVersion = latest;
        await client.query('ROLLBACK');
        throw e;
      }
    }

    const version = latest + 1;
    const id = nanoid(12);
    await client.query(
      `INSERT INTO prototype_versions (id, prototype_id, version, filename, status, note, created_at, content_type, source_sha256)
       VALUES ($1,$2,$3,$4,'draft',$5,$6,$7,$8)`,
      [id, prototypeId, version, filename, note || null, new Date().toISOString(), contentType, sourceSha256 || null]);
    await client.query('UPDATE prototypes SET draft_version_id = $1 WHERE id = $2', [id, prototypeId]);

    // Associate proposed thread IDs (must all be root comments on this prototype).
    if (Array.isArray(addressThreadIds) && addressThreadIds.length > 0) {
      for (const threadId of addressThreadIds) {
        // Validate: must be a root (no parent_id) on this prototype.
        const { rows: tRows } = await client.query(
          'SELECT id FROM comments WHERE id = $1 AND prototype_id = $2 AND parent_id IS NULL',
          [threadId, prototypeId]);
        if (!tRows[0]) {
          const e = new Error(`Thread ${threadId} not found or is not a root comment on this prototype.`);
          e.code = 'INVALID_THREAD';
          await client.query('ROLLBACK');
          throw e;
        }
        await client.query(
          'INSERT INTO prototype_version_threads (id, version_id, thread_id, created_at) VALUES ($1,$2,$3,$4)',
          [nanoid(12), id, threadId, new Date().toISOString()]);
      }
    }

    // Inherit the review brief bound to the declared source base, in the SAME
    // transaction (review-brief plan §4). Only a PUBLISHED binding is copied;
    // unpublished draft wording is never inherited. No base ⇒ inherits nothing.
    await reviewBriefs.inheritOnCreate(client, {
      prototypeId, newVersionId: id, baseVersionNumber: baseVersion != null ? parseInt(baseVersion, 10) : null,
    });

    await client.query('COMMIT');
    return { id, version, status: 'draft' };
  } catch (e) {
    try { await client.query('ROLLBACK'); } catch { /* ignore */ }
    throw e;
  } finally {
    client.release();
  }
}

// Promote a version to published: flip its status, point the prototype at it,
// clear the draft pointer if it was this version. Throws {code:'CONFLICT'} if
// the version doesn't exist or is already published.
// publicationRevision (optional): if provided, must match the current
// prototypes.publication_revision or throws {code:'PUBLICATION_CHANGED'}.
async function publish(prototypeId, version, { publicationRevision } = {}) {
  const { rows } = await getDb().query(
    'SELECT id, status FROM prototype_versions WHERE prototype_id = $1 AND version = $2',
    [prototypeId, version]
  );
  // Both not-found and already-published map to 409 CONFLICT at the route layer
  // (a publish that can't proceed), by design — the messages distinguish them.
  if (!rows[0]) { const e = new Error('Version not found.'); e.code = 'CONFLICT'; throw e; }
  if (rows[0].status === 'published') { const e = new Error('Already published.'); e.code = 'CONFLICT'; throw e; }
  const vId = rows[0].id;
  const client = await getDb().connect();
  try {
    await client.query('BEGIN');
    // Lock and recheck publication_revision if provided.
    const { rows: pRows } = await client.query(
      'SELECT publication_revision FROM prototypes WHERE id = $1 FOR UPDATE', [prototypeId]);
    if (publicationRevision != null && pRows[0] && pRows[0].publication_revision !== publicationRevision) {
      const e = new Error('Publication changed since you loaded it.');
      e.code = 'PUBLICATION_CHANGED';
      e.currentRevision = pRows[0].publication_revision;
      await client.query('ROLLBACK');
      throw e;
    }
    await client.query(`UPDATE prototype_versions SET status = 'published' WHERE id = $1`, [vId]);
    await client.query(
      `UPDATE prototypes SET published_version_id = $1,
         draft_version_id = CASE WHEN draft_version_id = $1 THEN NULL ELSE draft_version_id END,
         publication_revision = publication_revision + 1
       WHERE id = $2`,
      [vId, prototypeId]
    );
    await client.query('COMMIT');
  } catch (e) {
    await client.query('ROLLBACK');
    throw e;
  } finally {
    client.release();
  }
  return { version, status: 'published' };
}

// Admin go-live control. Unlike publish(), this NEVER 409s on an
// already-published version — it re-points published_version_id so an admin can
// switch back to any earlier published version. A draft is promoted to published.
async function setPublished(prototypeId, version, { publicationRevision } = {}) {
  const { rows } = await getDb().query(
    'SELECT id, status FROM prototype_versions WHERE prototype_id = $1 AND version = $2',
    [prototypeId, version]);
  if (!rows[0]) { const e = new Error('Version not found.'); e.code = 'CONFLICT'; throw e; }
  const vId = rows[0].id;
  const promoted = rows[0].status === 'draft';
  const client = await getDb().connect();
  try {
    await client.query('BEGIN');
    const { rows: pRows } = await client.query(
      'SELECT publication_revision FROM prototypes WHERE id = $1 FOR UPDATE', [prototypeId]);
    if (publicationRevision != null && pRows[0] && pRows[0].publication_revision !== publicationRevision) {
      const e = new Error('Publication changed since you loaded it.');
      e.code = 'PUBLICATION_CHANGED';
      e.currentRevision = pRows[0].publication_revision;
      await client.query('ROLLBACK');
      throw e;
    }
    if (promoted) await client.query(`UPDATE prototype_versions SET status = 'published' WHERE id = $1`, [vId]);
    await client.query(
      `UPDATE prototypes SET published_version_id = $1,
         draft_version_id = CASE WHEN draft_version_id = $1 THEN NULL ELSE draft_version_id END,
         publication_revision = publication_revision + 1
       WHERE id = $2`,
      [vId, prototypeId]);
    await client.query('COMMIT');
  } catch (e) {
    await client.query('ROLLBACK');
    throw e;
  } finally {
    client.release();
  }
  return { version, status: 'published', promoted, publishedVersionId: vId };
}

// The storage filename the share link should serve = the published version's file.
async function resolvePublishedFile(prototypeId) {
  const { rows } = await getDb().query(
    `SELECT v.filename FROM prototypes p
     JOIN prototype_versions v ON v.id = p.published_version_id
     WHERE p.id = $1`,
    [prototypeId]
  );
  return rows[0] ? rows[0].filename : null;
}

// Like resolvePublishedFile but also returns how the file should render.
// Returns null when there is no published version.
async function resolvePublished(prototypeId) {
  const { rows } = await getDb().query(
    `SELECT v.filename, v.content_type FROM prototypes p
     JOIN prototype_versions v ON v.id = p.published_version_id
     WHERE p.id = $1`,
    [prototypeId]
  );
  return rows[0] ? { filename: rows[0].filename, contentType: rows[0].content_type || 'html' } : null;
}

// The version id a comment made "now" should be stamped with = published version.
async function publishedVersionId(prototypeId) {
  const { rows } = await getDb().query('SELECT published_version_id FROM prototypes WHERE id = $1', [prototypeId]);
  return rows[0] ? rows[0].published_version_id : null;
}

async function listPublishedVersions(prototypeId) {
  const { rows } = await getDb().query(
    `SELECT v.version, v.note, v.created_at, v.content_type,
            COALESCE(v.id = p.published_version_id, false) AS is_current,
            (SELECT COUNT(*) FROM comments c
              WHERE c.version_id = v.id AND c.parent_id IS NULL AND c.resolved_at IS NULL) AS open_count
     FROM prototype_versions v JOIN prototypes p ON p.id = v.prototype_id
     WHERE v.prototype_id = $1 AND v.status = 'published'
     ORDER BY v.version DESC`, [prototypeId]);
  return rows.map(r => ({
    version: r.version, note: r.note, createdAt: r.created_at,
    contentType: r.content_type || 'html', isCurrent: r.is_current,
    openCommentCount: parseInt(r.open_count, 10) || 0,
  }));
}

async function listAllVersions(prototypeId) {
  const { rows } = await getDb().query(
    `SELECT v.id, v.version, v.status, v.note, v.created_at, v.content_type, v.source_sha256,
            COALESCE(v.id = p.published_version_id, false) AS is_current
     FROM prototype_versions v JOIN prototypes p ON p.id = v.prototype_id
     WHERE v.prototype_id = $1 ORDER BY v.version DESC`, [prototypeId]);
  return rows.map(r => ({
    id: r.id, version: r.version, status: r.status, note: r.note, createdAt: r.created_at,
    contentType: r.content_type || 'html', isCurrent: r.is_current, isDraft: r.status === 'draft',
    sourceSha256: r.source_sha256 || null,
  }));
}

// The version NUMBER of the current published pointer (null when none). Used to
// label the default (no ?version) view's switcher; a null is fine — the switcher
// hides when there is <= 1 published version.
async function publishedVersionNumber(prototypeId) {
  const { rows } = await getDb().query(
    `SELECT pv.version FROM prototypes p
     JOIN prototype_versions pv ON pv.id = p.published_version_id
     WHERE p.id = $1`, [prototypeId]);
  return rows[0] ? rows[0].version : null;
}

async function resolvePublishedVersion(prototypeId, version) {
  const v = parseInt(version, 10);
  if (Number.isNaN(v)) return null;
  const { rows } = await getDb().query(
    `SELECT id, version, filename, content_type FROM prototype_versions
     WHERE prototype_id = $1 AND version = $2 AND status = 'published'`,
    [prototypeId, v]);
  return rows[0]
    ? { id: rows[0].id, version: rows[0].version, filename: rows[0].filename, contentType: rows[0].content_type || 'html' }
    : null;
}

module.exports = { latestVersion, createDraft, publish, setPublished, resolvePublishedFile, resolvePublished, publishedVersionId, publishedVersionNumber, listPublishedVersions, listAllVersions, resolvePublishedVersion };

