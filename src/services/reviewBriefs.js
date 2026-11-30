// src/services/reviewBriefs.js
// Shared Review-brief service (2026-11-30 review-brief plan §6). ALL delivery,
// admin, cookie-API and v2 paths go through here so rendering, effective-version
// selection, no-op detection, publication/draft lifecycle and dismissal
// preferences cannot disagree between surfaces.
//
// Concepts (plan §4):
//   - An immutable `review_brief_revisions` row is the published/ready content.
//   - A `prototype_version_briefs` row binds ONE source version to a published
//     revision (nullable) and also holds that version's private draft.
//   - Publishing consumes the draft in the same transaction and binds a revision;
//     identical normalized content reuses the existing revision (no new welcome).
//   - A `review_brief_dismissals` row is one actor's "I saw revision R" preference.
const crypto = require('crypto');
const { nanoid } = require('nanoid');
const { getDb } = require('../db');
const markdown = require('./markdown');

const MAX_HEADING = 120;
const MAX_BODY_BYTES = 20 * 1024; // 20 KiB UTF-8

// Normalize for no-op comparison: CRLF→LF, strip a trailing newline run, trim
// outer whitespace. Internal Markdown formatting is preserved. A heading of ''
// and null compare equal (both "no heading").
function normalize(text) {
  if (text == null) return '';
  return String(text).replace(/\r\n/g, '\n').replace(/\s+$/g, '').replace(/^\s+/g, '');
}

// A revision's content identity = hash of normalized heading + body. Used so a
// republish of identical wording reuses the revision id (no redundant welcome),
// while a deliberate reversion to older wording still makes a NEW revision.
function contentHash(heading, body) {
  return crypto.createHash('sha256')
    .update(normalize(heading) + '\u0000' + normalize(body)).digest('hex');
}

// Validate author input. Throws { code:'INVALID_BRIEF' } with a message. A brief
// is publishable only with meaningful body content (a title alone is not enough).
function validateContent({ heading, body }, { requireBody = false } = {}) {
  const h = heading == null ? '' : String(heading);
  const b = body == null ? '' : String(body);
  if (h.length > MAX_HEADING) {
    const e = new Error(`Heading must be at most ${MAX_HEADING} characters.`); e.code = 'INVALID_BRIEF'; throw e;
  }
  if (Buffer.byteLength(b, 'utf8') > MAX_BODY_BYTES) {
    const e = new Error('Body is too long (max 20 KiB).'); e.code = 'INVALID_BRIEF'; throw e;
  }
  if (requireBody && !normalize(b)) {
    const e = new Error('A review brief needs body content to publish.'); e.code = 'INVALID_BRIEF'; throw e;
  }
  return { heading: h || null, body: b };
}

// Render a stored revision to a safe HTML fragment + its raw fields, for the
// reviewer panel and the admin preview (same renderer, so they cannot disagree).
function renderRevision(rev) {
  if (!rev) return null;
  return {
    revisionId: rev.id,
    heading: rev.heading || null,
    bodyMarkdown: rev.body,
    bodyHtml: markdown.renderBrief(rev.body).html,
    createdAt: rev.created_at,
  };
}

// --- Version-brief row helpers ------------------------------------------------

// Fetch the version-brief row for an exact version id (or null). Caller has
// already authorized prototype/version ownership.
async function getVersionBrief(client, versionId) {
  const db = client || getDb();
  const { rows } = await db.query(
    'SELECT * FROM prototype_version_briefs WHERE version_id = $1', [versionId]);
  return rows[0] || null;
}

// Ensure a version-brief row exists (counters at 0), creating it transactionally
// on first edit/inheritance. Returns the row. `prototypeId` must own `versionId`.
async function ensureVersionBrief(client, { versionId, prototypeId }) {
  const existing = await getVersionBrief(client, versionId);
  if (existing) return existing;
  await client.query(
    `INSERT INTO prototype_version_briefs (version_id, prototype_id, draft_revision, binding_revision)
     VALUES ($1,$2,0,0) ON CONFLICT (version_id) DO NOTHING`,
    [versionId, prototypeId]);
  return getVersionBrief(client, versionId);
}

// Resolve a version id from (prototypeId, versionNumber), scoped to the org via
// the prototype. Returns the version row or null.
async function versionRow(prototypeId, versionNumber) {
  const { rows } = await getDb().query(
    'SELECT id, version, status FROM prototype_versions WHERE prototype_id = $1 AND version = $2',
    [prototypeId, versionNumber]);
  return rows[0] || null;
}

// --- Draft lifecycle ----------------------------------------------------------

// Save (or clear) a version's private draft. Optimistic on draft_revision.
// Passing { heading, body } sets the draft; the draft_revision advances. Never
// changes reviewer-visible content. Throws STALE_ACTION on a revision mismatch.
async function saveDraft({ prototypeId, versionId, heading, body, expectedDraftRevision, actorUserId }) {
  const content = validateContent({ heading, body });
  const client = await getDb().connect();
  try {
    await client.query('BEGIN');
    const row = await ensureVersionBrief(client, { versionId, prototypeId });
    if (expectedDraftRevision != null && row.draft_revision !== expectedDraftRevision) {
      await client.query('ROLLBACK');
      const e = new Error('The draft changed since you loaded it.'); e.code = 'STALE_ACTION'; e.currentRevision = row.draft_revision; throw e;
    }
    await client.query(
      `UPDATE prototype_version_briefs
         SET draft_heading = $1, draft_body = $2, draft_revision = draft_revision + 1,
             updated_by = $3, updated_at = $4
       WHERE version_id = $5`,
      [content.heading, content.body, actorUserId || null, new Date().toISOString(), versionId]);
    await client.query('COMMIT');
    return getVersionBrief(null, versionId);
  } catch (e) {
    try { await client.query('ROLLBACK'); } catch { /* already rolled back */ }
    throw e;
  } finally {
    client.release();
  }
}

// Discard a specific observed draft revision (clears draft fields, advances the
// draft counter). Does not touch the published binding.
async function discardDraft({ prototypeId, versionId, expectedDraftRevision }) {
  const client = await getDb().connect();
  try {
    await client.query('BEGIN');
    const row = await ensureVersionBrief(client, { versionId, prototypeId });
    if (expectedDraftRevision != null && row.draft_revision !== expectedDraftRevision) {
      await client.query('ROLLBACK');
      const e = new Error('The draft changed since you loaded it.'); e.code = 'STALE_ACTION'; e.currentRevision = row.draft_revision; throw e;
    }
    await client.query(
      `UPDATE prototype_version_briefs
         SET draft_heading = NULL, draft_body = NULL, draft_revision = draft_revision + 1, updated_at = $1
       WHERE version_id = $2`,
      [new Date().toISOString(), versionId]);
    await client.query('COMMIT');
    return getVersionBrief(null, versionId);
  } catch (e) {
    try { await client.query('ROLLBACK'); } catch { /* already rolled back */ }
    throw e;
  } finally {
    client.release();
  }
}

// --- Publication / preparation ------------------------------------------------

// Publish (or prepare) the saved draft for a version. In ONE transaction:
//   - verify expected draft + binding revisions (optimistic conflict control),
//   - compute the draft's content hash,
//   - reuse an existing identical revision for this prototype, else insert a new
//     immutable revision (identical content ⇒ no new welcome),
//   - bind the version to that revision (advancing binding_revision only when the
//     bound revision actually changes),
//   - consume the draft (clear it, advance draft_revision) regardless.
// Returns { versionBrief, revision, bindingChanged }.
async function publish({ prototypeId, versionId, expectedDraftRevision, expectedBindingRevision, actorUserId }) {
  const client = await getDb().connect();
  try {
    await client.query('BEGIN');
    // Lock the row for the whole publish so concurrent admins serialize.
    const { rows: lockRows } = await client.query(
      'SELECT * FROM prototype_version_briefs WHERE version_id = $1 FOR UPDATE', [versionId]);
    let row = lockRows[0];
    if (!row) {
      await client.query(
        `INSERT INTO prototype_version_briefs (version_id, prototype_id, draft_revision, binding_revision) VALUES ($1,$2,0,0)`,
        [versionId, prototypeId]);
      ({ rows: [row] } = await client.query('SELECT * FROM prototype_version_briefs WHERE version_id = $1 FOR UPDATE', [versionId]));
    }
    if (expectedDraftRevision != null && row.draft_revision !== expectedDraftRevision) {
      await client.query('ROLLBACK');
      const e = new Error('The draft changed since you loaded it.'); e.code = 'STALE_ACTION'; e.currentRevision = row.draft_revision; throw e;
    }
    if (expectedBindingRevision != null && row.binding_revision !== expectedBindingRevision) {
      await client.query('ROLLBACK');
      const e = new Error('The published brief changed since you loaded it.'); e.code = 'STALE_ACTION'; e.currentRevision = row.binding_revision; throw e;
    }
    // Publishable content comes from the saved draft (body required).
    const content = validateContent({ heading: row.draft_heading, body: row.draft_body }, { requireBody: true });
    const hash = contentHash(content.heading, content.body);

    // Reuse an existing revision with identical content for this prototype.
    const { rows: existingRev } = await client.query(
      'SELECT id FROM review_brief_revisions WHERE prototype_id = $1 AND content_hash = $2 ORDER BY created_at DESC LIMIT 1',
      [prototypeId, hash]);
    let revisionId;
    if (existingRev[0]) {
      revisionId = existingRev[0].id;
    } else {
      revisionId = nanoid(14);
      await client.query(
        `INSERT INTO review_brief_revisions (id, prototype_id, heading, body, content_hash, author_user_id, created_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7)`,
        [revisionId, prototypeId, content.heading, content.body, hash, actorUserId || null, new Date().toISOString()]);
    }
    const bindingChanged = row.published_revision_id !== revisionId;
    await client.query(
      `UPDATE prototype_version_briefs
         SET published_revision_id = $1,
             binding_revision = binding_revision + CASE WHEN $2 THEN 1 ELSE 0 END,
             draft_heading = NULL, draft_body = NULL, draft_revision = draft_revision + 1,
             updated_by = $3, updated_at = $4
       WHERE version_id = $5`,
      [revisionId, bindingChanged, actorUserId || null, new Date().toISOString(), versionId]);
    await client.query('COMMIT');
    const { rows: revRows } = await getDb().query('SELECT * FROM review_brief_revisions WHERE id = $1', [revisionId]);
    return { versionBrief: await getVersionBrief(null, versionId), revision: revRows[0], bindingChanged };
  } catch (e) {
    try { await client.query('ROLLBACK'); } catch { /* already rolled back */ }
    throw e;
  } finally {
    client.release();
  }
}

// Remove the published brief from ONE version (unbind). Keeps the immutable
// revision as history and leaves other versions' bindings untouched. Optimistic
// on binding_revision. A saved draft (if any) is preserved.
async function unpublish({ prototypeId, versionId, expectedBindingRevision }) {
  const client = await getDb().connect();
  try {
    await client.query('BEGIN');
    const { rows } = await client.query(
      'SELECT * FROM prototype_version_briefs WHERE version_id = $1 FOR UPDATE', [versionId]);
    const row = rows[0];
    if (!row || !row.published_revision_id) {
      await client.query('ROLLBACK');
      const e = new Error('No published brief to remove on this version.'); e.code = 'NOT_FOUND'; throw e;
    }
    if (expectedBindingRevision != null && row.binding_revision !== expectedBindingRevision) {
      await client.query('ROLLBACK');
      const e = new Error('The published brief changed since you loaded it.'); e.code = 'STALE_ACTION'; e.currentRevision = row.binding_revision; throw e;
    }
    await client.query(
      `UPDATE prototype_version_briefs
         SET published_revision_id = NULL, binding_revision = binding_revision + 1, updated_at = $1
       WHERE version_id = $2`,
      [new Date().toISOString(), versionId]);
    await client.query('COMMIT');
    return getVersionBrief(null, versionId);
  } catch (e) {
    try { await client.query('ROLLBACK'); } catch { /* already rolled back */ }
    throw e;
  } finally {
    client.release();
  }
}

// Inheritance at draft creation (plan §4): copy the SOURCE BASE version's bound
// published revision onto the newly created version's row, in the SAME tx as the
// version insert. Call from versions.createDraft with its open client. Never
// copies unpublished draft wording; if the base has no published brief, inherits
// none. `baseVersionNumber` is the declared source base (null for a first upload).
async function inheritOnCreate(client, { prototypeId, newVersionId, baseVersionNumber }) {
  if (baseVersionNumber == null) return;
  const { rows: baseV } = await client.query(
    'SELECT id FROM prototype_versions WHERE prototype_id = $1 AND version = $2', [prototypeId, baseVersionNumber]);
  if (!baseV[0]) return;
  const { rows: baseBrief } = await client.query(
    'SELECT published_revision_id FROM prototype_version_briefs WHERE version_id = $1', [baseV[0].id]);
  const inherited = baseBrief[0] && baseBrief[0].published_revision_id;
  if (!inherited) return;
  await client.query(
    `INSERT INTO prototype_version_briefs (version_id, prototype_id, published_revision_id, draft_revision, binding_revision)
     VALUES ($1,$2,$3,0,0)
     ON CONFLICT (version_id) DO UPDATE SET published_revision_id = EXCLUDED.published_revision_id`,
    [newVersionId, prototypeId, inherited]);
}

// --- Reviewer-facing resolution + dismissal -----------------------------------

// The published brief bound to an exact version id (rendered), or null. Reviewers
// only ever see a published binding — never a draft, never another version's brief.
async function resolvePublishedForVersion(versionId) {
  const { rows } = await getDb().query(
    `SELECT r.* FROM prototype_version_briefs vb
       JOIN review_brief_revisions r ON r.id = vb.published_revision_id
      WHERE vb.version_id = $1`, [versionId]);
  return rows[0] ? renderRevision(rows[0]) : null;
}

// Has this actor dismissed this exact revision? actor is one of:
//   { kind:'account', userId }  |  { kind:'invited_reviewer', invitationId }
// Legacy/other actors have no persistent record (caller uses session scope).
async function hasDismissed(revisionId, actor) {
  if (!revisionId || !actor) return false;
  if (actor.kind === 'account' && actor.userId) {
    const { rows } = await getDb().query(
      'SELECT 1 FROM review_brief_dismissals WHERE revision_id = $1 AND account_user_id = $2', [revisionId, actor.userId]);
    return rows.length > 0;
  }
  if (actor.kind === 'invited_reviewer' && actor.invitationId) {
    const { rows } = await getDb().query(
      'SELECT 1 FROM review_brief_dismissals WHERE revision_id = $1 AND invitation_id = $2', [revisionId, actor.invitationId]);
    return rows.length > 0;
  }
  return false;
}

// Idempotently record that `actor` dismissed `revisionId`. The revision must be a
// published/ready revision of `prototypeId` (validated by the caller/route). A
// legacy or anonymous actor is a no-op here (session-scoped suppression instead).
// Returns true if a persistent record exists after the call.
async function recordDismissal({ prototypeId, revisionId, actor }) {
  // Validate the revision belongs to this prototype.
  const { rows: rev } = await getDb().query(
    'SELECT id FROM review_brief_revisions WHERE id = $1 AND prototype_id = $2', [revisionId, prototypeId]);
  if (!rev[0]) { const e = new Error('Unknown brief revision for this prototype.'); e.code = 'NOT_FOUND'; throw e; }

  const now = new Date().toISOString();
  if (actor && actor.kind === 'account' && actor.userId) {
    await getDb().query(
      `INSERT INTO review_brief_dismissals (id, prototype_id, revision_id, account_user_id, first_dismissed_at, last_dismissed_at)
       VALUES ($1,$2,$3,$4,$5,$5)
       ON CONFLICT (revision_id, account_user_id) WHERE account_user_id IS NOT NULL
       DO UPDATE SET last_dismissed_at = EXCLUDED.last_dismissed_at`,
      [nanoid(14), prototypeId, revisionId, actor.userId, now]);
    return true;
  }
  if (actor && actor.kind === 'invited_reviewer' && actor.invitationId) {
    await getDb().query(
      `INSERT INTO review_brief_dismissals (id, prototype_id, revision_id, invitation_id, first_dismissed_at, last_dismissed_at)
       VALUES ($1,$2,$3,$4,$5,$5)
       ON CONFLICT (revision_id, invitation_id) WHERE invitation_id IS NOT NULL
       DO UPDATE SET last_dismissed_at = EXCLUDED.last_dismissed_at`,
      [nanoid(14), prototypeId, revisionId, actor.invitationId, now]);
    return true;
  }
  return false; // legacy/anonymous: nothing persisted
}

// The reviewer bootstrap snapshot for a served version + actor. Shape is shared
// by delivery/review/thread bootstraps and the cookie read endpoint:
//   { revisionId, heading, bodyHtml, createdAt, seen } | null
// `seen` is whether this actor already dismissed this exact revision. The caller
// decides auto-open (normal entry & !seen) vs indicator-only (thread/preview).
async function briefSnapshotForVersion({ versionId, actor }) {
  const brief = await resolvePublishedForVersion(versionId);
  if (!brief) return null;
  const seen = await hasDismissed(brief.revisionId, actor);
  return { ...brief, seen };
}

module.exports = {
  MAX_HEADING, MAX_BODY_BYTES,
  normalize, contentHash, validateContent, renderRevision,
  getVersionBrief, ensureVersionBrief, versionRow,
  saveDraft, discardDraft, publish, unpublish, inheritOnCreate,
  resolvePublishedForVersion, hasDismissed, recordDismissal, briefSnapshotForVersion,
};
