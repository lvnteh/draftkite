// tests/fixtures.js
// Test-only data helpers. Production code always creates a version on upload,
// but many suites INSERT prototype rows directly; ensurePublishedV1() gives
// such rows the published v1 (and stamps their unversioned comments with it)
// that the app expects. Call it after inserting fixture prototypes.
const { nanoid } = require('nanoid');
const { getDb } = require('../src/db');

async function ensurePublishedV1() {
  const db = await getDb().connect();
  try {
    await _ensure(db);
  } finally {
    db.release();
  }
}

// Invariant repair: every prototype has at least a published v1. Uploads always
// create a version, so in practice this only fires for rows inserted directly
// (test fixtures rely on it). Cheap NOT EXISTS probe when there is nothing to do.
// Stamps that prototype's unversioned comments with the new v1.
async function _ensure(db) {
  const { rows: unversioned } = await db.query(`
    SELECT p.id, p.filename FROM prototypes p
    WHERE NOT EXISTS (SELECT 1 FROM prototype_versions v WHERE v.prototype_id = p.id)
  `);
  for (const p of unversioned) {
    await db.query('BEGIN');
    try {
      const { rows } = await db.query(
        `INSERT INTO prototype_versions (id, prototype_id, version, filename, status, created_at)
         VALUES ($1, $2, 1, $3, 'published', $4)
         ON CONFLICT (prototype_id, version) DO NOTHING
         RETURNING id`,
        [nanoid(12), p.id, p.filename, new Date().toISOString()]);
      const vId = rows[0] ? rows[0].id : (await db.query(
        'SELECT id FROM prototype_versions WHERE prototype_id = $1 AND version = 1', [p.id])).rows[0].id;
      await db.query('UPDATE prototypes SET published_version_id = $1 WHERE id = $2', [vId, p.id]);
      await db.query(
        'UPDATE comments SET version_id = $1 WHERE prototype_id = $2 AND version_id IS NULL', [vId, p.id]);
      await db.query('COMMIT');
    } catch (e) {
      await db.query('ROLLBACK');
      throw e;
    }
  }
}

// One-time data migration for version-scoped annotations. Stamps every reply
// with its parent's version (new replies created by the pre-fix path carry
// NULL), then clears all legacy prototype-scoped explanations (Option A: no
// version reference survives). Idempotent; safe to re-run.
async function runAnnotationVersionBackfill(db) {
  await db.query(`
    UPDATE comments c SET version_id = p.version_id
    FROM comments p
    WHERE c.parent_id = p.id AND c.version_id IS NULL AND p.version_id IS NOT NULL
  `);
  await db.query(`DELETE FROM explanations WHERE version_id IS NULL`);
}

module.exports = { ensurePublishedV1, runAnnotationVersionBackfill };
