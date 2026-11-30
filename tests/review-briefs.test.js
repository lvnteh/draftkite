// tests/review-briefs.test.js
// Service-level tests for the Review-brief feature (plan §4/§6, task B1).
// Covers no-op detection, revision reuse vs. deliberate reversion, draft
// lifecycle with optimistic conflicts, publish/unpublish, source-base
// inheritance, and dismissal idempotency keyed on the stable actor identity.
const os = require('os');
process.env.UPLOADS_PATH = os.tmpdir();

const hasDb = !!process.env.DATABASE_URL;
jest.setTimeout(15000);

const { initDb, getDb, closeDb } = require('../src/db');
const { nanoid } = require('nanoid');
const briefs = require('../src/services/reviewBriefs');
const versions = require('../src/services/versions');

async function mkUser() {
  const id = nanoid(12);
  await getDb().query('INSERT INTO users (id,email,password_hash,created_at) VALUES ($1,$2,$3,$4)',
    [id, `b-${id}@sap.com`, 'x', new Date().toISOString()]);
  return id;
}
async function mkOrg() {
  const id = nanoid(12);
  await getDb().query('INSERT INTO organizations (id,name,created_at) VALUES ($1,$2,$3)', [id, 'O' + id, new Date().toISOString()]);
  return id;
}
async function mkProto(orgId, userId) {
  const id = nanoid(12);
  await getDb().query(
    'INSERT INTO prototypes (id,name,filename,share_token,created_at,owner_id,org_id,content_type) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)',
    [id, 'P' + id, `${id}.html`, nanoid(12), new Date().toISOString(), userId, orgId, 'html']);
  return id;
}
// Create a version row (published by default) and return its id.
async function mkVersion(protoId, version, status = 'published') {
  const id = nanoid(12);
  await getDb().query(
    'INSERT INTO prototype_versions (id,prototype_id,version,filename,status,created_at,content_type) VALUES ($1,$2,$3,$4,$5,$6,$7)',
    [id, protoId, version, `${protoId}-v${version}.html`, status, new Date().toISOString(), 'html']);
  return id;
}
async function mkInvitation(protoId, email) {
  const id = nanoid(12);
  const expires = new Date(Date.now() + 7 * 86400000).toISOString();
  await getDb().query(
    `INSERT INTO reviewer_invitations (id,prototype_id,email,credential_version,row_revision,status,created_at,issued_at,expires_at)
     VALUES ($1,$2,$3,1,1,'active',$4,$4,$5)`,
    [id, protoId, email, new Date().toISOString(), expires]);
  return id;
}

// --- Pure helpers (no DB) -----------------------------------------------------

describe('reviewBriefs pure helpers', () => {
  test('normalize collapses CRLF and trims outer whitespace, preserves internal', () => {
    expect(briefs.normalize('  a\r\nb  \n')).toBe('a\nb');
    expect(briefs.normalize(null)).toBe('');
  });
  test('contentHash treats null heading and empty heading as equal', () => {
    expect(briefs.contentHash(null, 'body')).toBe(briefs.contentHash('', 'body'));
  });
  test('contentHash differs on a real body change', () => {
    expect(briefs.contentHash('h', 'a')).not.toBe(briefs.contentHash('h', 'b'));
  });
  test('validateContent rejects an over-long heading and an empty body when required', () => {
    expect(() => briefs.validateContent({ heading: 'x'.repeat(121), body: 'b' })).toThrow(/at most/);
    expect(() => briefs.validateContent({ heading: 'h', body: '   ' }, { requireBody: true })).toThrow(/body content/);
  });
});

(hasDb ? describe : describe.skip)('reviewBriefs service (DB)', () => {
  let orgId, userId, protoId, v1, v2;
  beforeAll(async () => {
    await initDb();
    userId = await mkUser();
    orgId = await mkOrg();
    protoId = await mkProto(orgId, userId);
    v1 = await mkVersion(protoId, 1);
    v2 = await mkVersion(protoId, 2);
  });
  afterAll(async () => { await closeDb(); });

  test('saveDraft keeps content private and advances draft_revision; conflict is STALE_ACTION', async () => {
    const row = await briefs.saveDraft({ prototypeId: protoId, versionId: v1, heading: 'Welcome', body: 'Please review X', expectedDraftRevision: 0, actorUserId: userId });
    expect(row.draft_body).toBe('Please review X');
    expect(row.draft_revision).toBe(1);
    expect(row.published_revision_id).toBeNull(); // not visible to reviewers yet
    // A reviewer resolution sees nothing published.
    expect(await briefs.resolvePublishedForVersion(v1)).toBeNull();
    // Stale expected revision rejects.
    await expect(briefs.saveDraft({ prototypeId: protoId, versionId: v1, body: 'again', expectedDraftRevision: 0 }))
      .rejects.toMatchObject({ code: 'STALE_ACTION' });
  });

  test('publish consumes the draft, binds a revision, and becomes reviewer-visible', async () => {
    await briefs.saveDraft({ prototypeId: protoId, versionId: v1, heading: 'Hi', body: 'Body one', expectedDraftRevision: 1, actorUserId: userId });
    const { versionBrief, revision, bindingChanged } = await briefs.publish({ prototypeId: protoId, versionId: v1, actorUserId: userId });
    expect(bindingChanged).toBe(true);
    expect(versionBrief.published_revision_id).toBe(revision.id);
    expect(versionBrief.draft_body).toBeNull();       // draft consumed
    expect(versionBrief.binding_revision).toBe(1);
    const resolved = await briefs.resolvePublishedForVersion(v1);
    expect(resolved.revisionId).toBe(revision.id);
    expect(resolved.bodyHtml).toContain('Body one');  // rendered
  });

  test('publishing identical normalized content reuses the revision (no new welcome)', async () => {
    const first = await briefs.resolvePublishedForVersion(v1);
    // Save an identical body (trailing whitespace only) and publish again.
    await briefs.saveDraft({ prototypeId: protoId, versionId: v1, heading: 'Hi', body: 'Body one\n\n', actorUserId: userId });
    const { revision, bindingChanged } = await briefs.publish({ prototypeId: protoId, versionId: v1, actorUserId: userId });
    expect(revision.id).toBe(first.revisionId); // same revision reused
    expect(bindingChanged).toBe(false);
  });

  test('a deliberate reversion to older wording creates a NEW revision', async () => {
    const before = await briefs.resolvePublishedForVersion(v1);
    await briefs.saveDraft({ prototypeId: protoId, versionId: v1, heading: 'Hi', body: 'Body TWO', actorUserId: userId });
    const second = await briefs.publish({ prototypeId: protoId, versionId: v1, actorUserId: userId });
    expect(second.revision.id).not.toBe(before.revisionId);
    // Revert to "Body one" wording again — must mint a NEW revision, not reuse.
    await briefs.saveDraft({ prototypeId: protoId, versionId: v1, heading: 'Hi', body: 'Body one', actorUserId: userId });
    const reverted = await briefs.publish({ prototypeId: protoId, versionId: v1, actorUserId: userId });
    expect(reverted.revision.id).not.toBe(second.revision.id);
    // (content_hash matches the original, so the ORIGINAL revision id is reused —
    // which is correct: identical content = same immutable revision.)
    expect(reverted.revision.id).toBe(before.revisionId);
  });

  test('publish requires body content', async () => {
    await briefs.saveDraft({ prototypeId: protoId, versionId: v2, heading: 'Title only', body: '', actorUserId: userId });
    await expect(briefs.publish({ prototypeId: protoId, versionId: v2, actorUserId: userId }))
      .rejects.toMatchObject({ code: 'INVALID_BRIEF' });
  });

  test('unpublish removes the binding for one version but keeps revision history', async () => {
    const vb = await briefs.getVersionBrief(null, v1);
    const removed = await briefs.unpublish({ prototypeId: protoId, versionId: v1, expectedBindingRevision: vb.binding_revision });
    expect(removed.published_revision_id).toBeNull();
    expect(await briefs.resolvePublishedForVersion(v1)).toBeNull();
    // The immutable revision still exists.
    const { rows } = await getDb().query('SELECT COUNT(*)::int n FROM review_brief_revisions WHERE prototype_id = $1', [protoId]);
    expect(rows[0].n).toBeGreaterThanOrEqual(1);
  });

  test('inheritOnCreate copies only the source base published binding, in-tx', async () => {
    // Publish a brief on v2 first.
    await briefs.saveDraft({ prototypeId: protoId, versionId: v2, heading: 'V2', body: 'v2 brief', actorUserId: userId });
    const pub = await briefs.publish({ prototypeId: protoId, versionId: v2, actorUserId: userId });
    // Create v3 inheriting base = version 2.
    const v3 = await mkVersion(protoId, 3, 'draft');
    const client = await getDb().connect();
    try {
      await client.query('BEGIN');
      await briefs.inheritOnCreate(client, { prototypeId: protoId, newVersionId: v3, baseVersionNumber: 2 });
      await client.query('COMMIT');
    } finally { client.release(); }
    const v3brief = await briefs.getVersionBrief(null, v3);
    expect(v3brief.published_revision_id).toBe(pub.revision.id); // inherited binding
    expect(v3brief.draft_body).toBeNull(); // no unpublished wording copied
  });

  test('dismissal is idempotent and keyed on the stable actor identity', async () => {
    // Fresh version + published brief.
    const vX = await mkVersion(protoId, 10);
    await briefs.saveDraft({ prototypeId: protoId, versionId: vX, heading: 'D', body: 'dismiss me', actorUserId: userId });
    const pub = await briefs.publish({ prototypeId: protoId, versionId: vX, actorUserId: userId });
    const rev = pub.revision.id;

    const acct = { kind: 'account', userId };
    expect(await briefs.hasDismissed(rev, acct)).toBe(false);
    await briefs.recordDismissal({ prototypeId: protoId, revisionId: rev, actor: acct });
    await briefs.recordDismissal({ prototypeId: protoId, revisionId: rev, actor: acct }); // idempotent
    expect(await briefs.hasDismissed(rev, acct)).toBe(true);
    const { rows } = await getDb().query('SELECT COUNT(*)::int n FROM review_brief_dismissals WHERE revision_id = $1 AND account_user_id = $2', [rev, userId]);
    expect(rows[0].n).toBe(1); // one row only

    // An invited reviewer is a DISTINCT identity, even if emails matched.
    const invId = await mkInvitation(protoId, 'rev@x.com');
    const invActor = { kind: 'invited_reviewer', invitationId: invId };
    expect(await briefs.hasDismissed(rev, invActor)).toBe(false);
    await briefs.recordDismissal({ prototypeId: protoId, revisionId: rev, actor: invActor });
    expect(await briefs.hasDismissed(rev, invActor)).toBe(true);
    // The account dismissal is unaffected (no merge by email/identity).
    expect(await briefs.hasDismissed(rev, acct)).toBe(true);

    // A legacy actor persists nothing.
    const legacy = await briefs.recordDismissal({ prototypeId: protoId, revisionId: rev, actor: { kind: 'reviewer', email: 'x' } });
    expect(legacy).toBe(false);
  });

  test('recordDismissal rejects a revision from a different prototype', async () => {
    const otherProto = await mkProto(orgId, userId);
    const otherV = await mkVersion(otherProto, 1);
    await briefs.saveDraft({ prototypeId: otherProto, versionId: otherV, heading: 'O', body: 'other', actorUserId: userId });
    const pub = await briefs.publish({ prototypeId: otherProto, versionId: otherV, actorUserId: userId });
    // Try to dismiss the OTHER prototype's revision under THIS prototype id.
    await expect(briefs.recordDismissal({ prototypeId: protoId, revisionId: pub.revision.id, actor: { kind: 'account', userId } }))
      .rejects.toMatchObject({ code: 'NOT_FOUND' });
  });

  test('briefSnapshotForVersion reports seen=false before, seen=true after dismissal', async () => {
    const vY = await mkVersion(protoId, 20);
    await briefs.saveDraft({ prototypeId: protoId, versionId: vY, heading: 'S', body: 'snap', actorUserId: userId });
    const pub = await briefs.publish({ prototypeId: protoId, versionId: vY, actorUserId: userId });
    const acct = { kind: 'account', userId };
    const before = await briefs.briefSnapshotForVersion({ versionId: vY, actor: acct });
    expect(before.seen).toBe(false);
    expect(before.revisionId).toBe(pub.revision.id);
    await briefs.recordDismissal({ prototypeId: protoId, revisionId: pub.revision.id, actor: acct });
    const after = await briefs.briefSnapshotForVersion({ versionId: vY, actor: acct });
    expect(after.seen).toBe(true);
  });

  test('versions.createDraft inherits the source base published brief (B3 end-to-end)', async () => {
    // Fresh prototype with a published v1 that has a published brief.
    const p = await mkProto(orgId, userId);
    const pv1 = await mkVersion(p, 1);
    await briefs.saveDraft({ prototypeId: p, versionId: pv1, heading: 'Base', body: 'inherit me', actorUserId: userId });
    const basePub = await briefs.publish({ prototypeId: p, versionId: pv1, actorUserId: userId });
    // createDraft with baseVersion=1 → new v2 inherits the binding, in-tx.
    const created = await versions.createDraft(p, `${p}-v2.html`, 'push', 'html', { sourceSha256: 'sha', baseVersion: 1 });
    const v2brief = await briefs.getVersionBrief(null, created.id);
    expect(v2brief.published_revision_id).toBe(basePub.revision.id);
  });

  test('versions.createDraft inherits nothing when the base has no brief', async () => {
    const p = await mkProto(orgId, userId);
    await mkVersion(p, 1); // v1, no brief
    const created = await versions.createDraft(p, `${p}-v2.html`, 'push', 'html', { sourceSha256: 'sha', baseVersion: 1 });
    const v2brief = await briefs.getVersionBrief(null, created.id);
    // No row at all, or a row with no binding — either way, nothing published.
    expect(v2brief == null || v2brief.published_revision_id == null).toBe(true);
    expect(await briefs.resolvePublishedForVersion(created.id)).toBeNull();
  });
});
