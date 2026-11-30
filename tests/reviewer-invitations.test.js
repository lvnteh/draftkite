// tests/reviewer-invitations.test.js
// Service-level acceptance tests for personal reviewer invitations (plan §10).
// Covers: issue/addReviewerAndIssue, status computation, copy, replace/reissue/
// revoke/extend semantics, archiveExpired skip-on-conflict, revokeForLostAccess,
// encryption roundtrip, the reviewer-session grant (20-grant cap, fixed expiry).
//
// MUST set INVITATION_SECRET_KEY before requiring any src module (config reads it
// at require time) — issuance throws without it.
const os = require('os');
process.env.UPLOADS_PATH = os.tmpdir();
process.env.INVITATION_SECRET_KEY = require('crypto').randomBytes(32).toString('hex');

const hasDb = !!process.env.DATABASE_URL;

const { initDb, getDb, closeDb } = require('../src/db');
const { nanoid } = require('nanoid');
const ri = require('../src/services/reviewerInvitations');
const rs = require('../src/services/reviewerSessions');
const invitationCrypto = require('../src/services/invitationCrypto');

// Build a minimal org + admin user + prototype; returns ids.
async function seedProto({ orgId } = {}) {
  const now = new Date().toISOString();
  orgId = orgId || nanoid(12);
  await getDb().query(
    'INSERT INTO organizations (id, name, created_at) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING',
    [orgId, 'Org ' + orgId, now]);
  const protoId = nanoid(12);
  await getDb().query(
    'INSERT INTO prototypes (id, name, filename, share_token, created_at, org_id) VALUES ($1,$2,$3,$4,$5,$6)',
    [protoId, 'Proto', `${protoId}.html`, nanoid(12), now, orgId]);
  return { orgId, protoId };
}

async function seedAdmin(orgId) {
  const now = new Date().toISOString();
  const userId = nanoid(12);
  await getDb().query('INSERT INTO users (id,email,password_hash,created_at) VALUES ($1,$2,$3,$4)',
    [userId, `admin-${userId}@sap.com`, 'x', now]);
  await getDb().query(`INSERT INTO org_memberships (id,org_id,user_id,role,created_at) VALUES ($1,$2,$3,'admin',$4)`,
    [nanoid(12), orgId, userId, now]);
  return userId;
}

// Force a row into the past so computeStatus() reads it as expired.
async function expireRow(invitationId) {
  await getDb().query('UPDATE reviewer_invitations SET expires_at = $1 WHERE id = $2',
    [new Date(Date.now() - 60000).toISOString(), invitationId]);
}

(hasDb ? describe : describe.skip)('reviewerInvitations service', () => {
  beforeAll(async () => { await initDb(); });
  afterAll(async () => { await closeDb(); });

  describe('encryption', () => {
    test('key is configured and roundtrips', () => {
      expect(invitationCrypto.isConfigured()).toBe(true);
      const secret = 'a-very-secret-link-token-' + nanoid();
      const blob = invitationCrypto.encrypt(secret);
      expect(blob).not.toContain(secret);
      expect(invitationCrypto.decrypt(blob)).toBe(secret);
    });

    test('tampered ciphertext throws rather than returning garbage', () => {
      const blob = invitationCrypto.encrypt('hello');
      const [iv, tag, ct] = blob.split(':');
      // flip a byte in the ciphertext
      const bad = `${iv}:${tag}:${ct.slice(0, -2)}${ct.slice(-2) === 'ff' ? '00' : 'ff'}`;
      expect(() => invitationCrypto.decrypt(bad)).toThrow();
    });
  });

  describe('issue / addReviewerAndIssue', () => {
    test('addReviewerAndIssue creates one reviewer + invitation with a copyable link, no email sent', async () => {
      const { protoId, orgId } = await seedProto();
      const actor = await seedAdmin(orgId);
      const { invitation, secret, created } = await ri.addReviewerAndIssue({
        prototypeId: protoId, email: 'Alice@SAP.com', actorUserId: actor,
      });
      expect(created).toBe(true);
      expect(secret).toBeTruthy();
      expect(secret.length).toBeGreaterThanOrEqual(43); // 32 bytes base64url
      expect(invitation.email).toBe('alice@sap.com'); // normalized
      // allowlist row ensured
      const { rows } = await getDb().query(
        'SELECT 1 FROM allowlist WHERE prototype_id = $1 AND email = $2', [protoId, 'alice@sap.com']);
      expect(rows.length).toBe(1);
      // the secret itself is NOT stored in clear
      const { rows: inv } = await getDb().query('SELECT token_hash, secret_enc FROM reviewer_invitations WHERE id = $1', [invitation.id]);
      expect(inv[0].token_hash).not.toBe(secret);
      expect(inv[0].secret_enc).not.toContain(secret);
    });

    test('retry adding an existing active reviewer: no duplicate, no silent rotation', async () => {
      const { protoId, orgId } = await seedProto();
      const actor = await seedAdmin(orgId);
      const first = await ri.addReviewerAndIssue({ prototypeId: protoId, email: 'bob@sap.com', actorUserId: actor });
      const second = await ri.addReviewerAndIssue({ prototypeId: protoId, email: 'bob@sap.com', actorUserId: actor });
      expect(second.created).toBe(false);
      expect(second.secret).toBeNull(); // no new secret handed out
      expect(second.invitation.id).toBe(first.invitation.id);
      expect(second.invitation.credential_version).toBe(first.invitation.credential_version); // not rotated
      const { rows } = await getDb().query(
        `SELECT COUNT(*)::int AS n FROM reviewer_invitations WHERE prototype_id=$1 AND email='bob@sap.com'`, [protoId]);
      expect(rows[0].n).toBe(1);
    });

    test('findUsableBySecret matches the right secret and rejects the wrong one', async () => {
      const { protoId, orgId } = await seedProto();
      await seedAdmin(orgId);
      const { invitation, secret } = await ri.addReviewerAndIssue({ prototypeId: protoId, email: 'c@sap.com' });
      expect(await ri.findUsableBySecret(invitation.id, secret)).toBeTruthy();
      expect(await ri.findUsableBySecret(invitation.id, 'wrong-secret')).toBeNull();
      expect(await ri.findUsableBySecret('nope', secret)).toBeNull();
    });
  });

  describe('copy (repeat reveal)', () => {
    test('copyLink returns the SAME current URL without rotating the credential', async () => {
      const { protoId, orgId } = await seedProto();
      await seedAdmin(orgId);
      const { invitation, secret } = await ri.addReviewerAndIssue({ prototypeId: protoId, email: 'd@sap.com' });
      const copy = await ri.copyLink(invitation.id, protoId);
      expect(copy.path).toBe(ri.linkPath(invitation.id, secret));
      // credential version unchanged + link still usable
      const after = await ri.getById(invitation.id);
      expect(after.credential_version).toBe(invitation.credential_version);
      expect(await ri.findUsableBySecret(invitation.id, secret)).toBeTruthy();
    });

    test('copyLink throws NotFound after revoke (secret erased)', async () => {
      const { protoId, orgId } = await seedProto();
      await seedAdmin(orgId);
      const { invitation } = await ri.addReviewerAndIssue({ prototypeId: protoId, email: 'e@sap.com' });
      await ri.revoke({ invitationId: invitation.id, prototypeId: protoId, actorUserId: null });
      await expect(ri.copyLink(invitation.id, protoId)).rejects.toMatchObject({ code: 'NOT_FOUND' });
    });
  });

  describe('status computation', () => {
    test('active → expired → (via extend) active; revoked/archived win', async () => {
      const { protoId, orgId } = await seedProto();
      await seedAdmin(orgId);
      const { invitation } = await ri.addReviewerAndIssue({ prototypeId: protoId, email: 'f@sap.com' });
      expect(ri.computeStatus(await ri.getById(invitation.id))).toBe('active');

      await expireRow(invitation.id);
      expect(ri.computeStatus(await ri.getById(invitation.id))).toBe('expired');

      const current = await ri.getById(invitation.id);
      const extended = await ri.extend({
        invitationId: invitation.id, prototypeId: protoId, actorUserId: null,
        expiresAt: new Date(Date.now() + 86400000).toISOString(), expectedRevision: current.row_revision,
      });
      expect(ri.computeStatus(extended)).toBe('active');

      const revoked = await ri.revoke({ invitationId: invitation.id, prototypeId: protoId, actorUserId: null });
      expect(ri.computeStatus(revoked)).toBe('revoked');
    });

    test('isExpiredUnarchived is true for a revoked+past row, false once archived', async () => {
      const { protoId, orgId } = await seedProto();
      await seedAdmin(orgId);
      const { invitation } = await ri.addReviewerAndIssue({ prototypeId: protoId, email: 'g@sap.com' });
      await ri.revoke({ invitationId: invitation.id, prototypeId: protoId, actorUserId: null });
      await expireRow(invitation.id);
      const row = await ri.getById(invitation.id);
      expect(ri.isExpiredUnarchived(row)).toBe(true);
      // archive it (revoked+expired qualifies), then it's no longer in the expired set
      const archived = await ri.archive({ invitationId: invitation.id, prototypeId: protoId, actorUserId: null });
      expect(ri.isExpiredUnarchived(archived)).toBe(false);
      expect(ri.computeStatus(archived)).toBe('archived');
    });
  });

  describe('replace / revoke / reissue semantics', () => {
    test('replace mints a new secret, bumps credential_version, kills the old secret', async () => {
      const { protoId, orgId } = await seedProto();
      await seedAdmin(orgId);
      const { invitation, secret } = await ri.addReviewerAndIssue({ prototypeId: protoId, email: 'h@sap.com' });
      const before = await ri.getById(invitation.id);
      const { invitation: after, path } = await ri.replace({
        invitationId: invitation.id, prototypeId: protoId, actorUserId: null, expectedRevision: before.row_revision,
      });
      expect(after.credential_version).toBe(before.credential_version + 1);
      expect(await ri.findUsableBySecret(invitation.id, secret)).toBeNull(); // old dead
      const newSecret = path.split('/').pop();
      expect(await ri.findUsableBySecret(invitation.id, newSecret)).toBeTruthy(); // new works
    });

    test('replace with a stale revision is a STALE_ACTION conflict (no double rotation)', async () => {
      const { protoId, orgId } = await seedProto();
      await seedAdmin(orgId);
      const { invitation } = await ri.addReviewerAndIssue({ prototypeId: protoId, email: 'i@sap.com' });
      const v0 = (await ri.getById(invitation.id)).credential_version;
      await ri.replace({ invitationId: invitation.id, prototypeId: protoId, actorUserId: null, expectedRevision: 1 });
      // second caller still thinks revision is 1 → conflict
      await expect(ri.replace({ invitationId: invitation.id, prototypeId: protoId, actorUserId: null, expectedRevision: 1 }))
        .rejects.toMatchObject({ code: 'STALE_ACTION' });
      expect((await ri.getById(invitation.id)).credential_version).toBe(v0 + 1); // rotated exactly once
    });

    test('revoke erases the secret and marks revoked', async () => {
      const { protoId, orgId } = await seedProto();
      await seedAdmin(orgId);
      const { invitation, secret } = await ri.addReviewerAndIssue({ prototypeId: protoId, email: 'j@sap.com' });
      const revoked = await ri.revoke({ invitationId: invitation.id, prototypeId: protoId, actorUserId: null });
      expect(revoked.token_hash).toBeNull();
      expect(revoked.secret_enc).toBeNull();
      expect(await ri.findUsableBySecret(invitation.id, secret)).toBeNull();
    });

    test('reissue from revoked makes a NEW credential; old secret never reactivates', async () => {
      const { protoId, orgId } = await seedProto();
      await seedAdmin(orgId);
      const { invitation, secret } = await ri.addReviewerAndIssue({ prototypeId: protoId, email: 'k@sap.com' });
      const oldVersion = invitation.credential_version;
      await ri.revoke({ invitationId: invitation.id, prototypeId: protoId, actorUserId: null });
      const { invitation: reissued, path } = await ri.reissue({ invitationId: invitation.id, prototypeId: protoId, actorUserId: null });
      expect(ri.computeStatus(reissued)).toBe('active');
      expect(reissued.credential_version).toBeGreaterThan(oldVersion);
      expect(await ri.findUsableBySecret(invitation.id, secret)).toBeNull(); // old secret dead forever
      const newSecret = path.split('/').pop();
      expect(await ri.findUsableBySecret(invitation.id, newSecret)).toBeTruthy();
    });

    test('reissue on an active invitation is rejected (use replace instead)', async () => {
      const { protoId, orgId } = await seedProto();
      await seedAdmin(orgId);
      const { invitation } = await ri.addReviewerAndIssue({ prototypeId: protoId, email: 'l@sap.com' });
      await expect(ri.reissue({ invitationId: invitation.id, prototypeId: protoId, actorUserId: null }))
        .rejects.toMatchObject({ code: 'CONFLICT' });
    });

    test('extend / replace on a revoked invitation is rejected', async () => {
      const { protoId, orgId } = await seedProto();
      await seedAdmin(orgId);
      const { invitation } = await ri.addReviewerAndIssue({ prototypeId: protoId, email: 'm@sap.com' });
      await ri.revoke({ invitationId: invitation.id, prototypeId: protoId, actorUserId: null });
      await expect(ri.extend({ invitationId: invitation.id, prototypeId: protoId, actorUserId: null }))
        .rejects.toMatchObject({ code: 'CONFLICT' });
      await expect(ri.replace({ invitationId: invitation.id, prototypeId: protoId, actorUserId: null }))
        .rejects.toMatchObject({ code: 'CONFLICT' });
    });
  });

  describe('revokeForLostAccess', () => {
    test('removing the allowlist row (no membership) then revokeForLostAccess revokes the invitation', async () => {
      const { protoId, orgId } = await seedProto();
      await seedAdmin(orgId);
      // external reviewer (NOT an org member) — access comes solely from the allowlist row
      const { invitation } = await ri.addReviewerAndIssue({ prototypeId: protoId, email: 'ext@vendor.com' });
      expect(ri.computeStatus(await ri.getById(invitation.id))).toBe('active');
      await getDb().query('DELETE FROM allowlist WHERE prototype_id = $1 AND email = $2', [protoId, 'ext@vendor.com']);
      await ri.revokeForLostAccess({ prototypeId: protoId, email: 'ext@vendor.com', reason: 'allowlist-removed' });
      expect(ri.computeStatus(await ri.getById(invitation.id))).toBe('revoked');
      // an authorization-removed event is recorded
      const { rows } = await getDb().query(
        `SELECT event FROM reviewer_invitation_events WHERE invitation_id = $1 ORDER BY created_at`, [invitation.id]);
      expect(rows.map(r => r.event)).toEqual(expect.arrayContaining(['issue', 'revoke', 'authorization-removed']));
    });
  });

  describe('archiveExpired (bulk cleanup)', () => {
    test('archives still-expired rows, skips a row that is no longer expired, and refuses other-org rows', async () => {
      const { protoId, orgId } = await seedProto();
      await seedAdmin(orgId);
      const a = (await ri.addReviewerAndIssue({ prototypeId: protoId, email: 'exp1@sap.com' })).invitation;
      const b = (await ri.addReviewerAndIssue({ prototypeId: protoId, email: 'exp2@sap.com' })).invitation;
      await expireRow(a.id);
      await expireRow(b.id);
      // another admin extends `b` back to the future after the list loaded
      const bNow = await ri.getById(b.id);
      await ri.extend({ invitationId: b.id, prototypeId: protoId, actorUserId: null,
        expiresAt: new Date(Date.now() + 86400000).toISOString(), expectedRevision: bNow.row_revision });

      // a row from a DIFFERENT org must be refused
      const other = await seedProto();
      await seedAdmin(other.orgId);
      const foreign = (await ri.addReviewerAndIssue({ prototypeId: other.protoId, email: 'foreign@sap.com' })).invitation;
      await expireRow(foreign.id);

      const result = await ri.archiveExpired({ orgId, invitationIds: [a.id, b.id, foreign.id], actorUserId: null });
      expect(result.archived).toContain(a.id);
      expect(result.archived).not.toContain(b.id);
      expect(result.archived).not.toContain(foreign.id);
      const skippedById = Object.fromEntries(result.skipped.map(s => [s.id, s.reason]));
      expect(skippedById[b.id]).toBe('no-longer-expired');
      expect(skippedById[foreign.id]).toBe('not-in-org');
      // a is archived; b is still active
      expect(ri.computeStatus(await ri.getById(a.id))).toBe('archived');
      expect(ri.computeStatus(await ri.getById(b.id))).toBe('active');
    });

    test('expiredCountForOrg counts unarchived-past rows and excludes archived', async () => {
      const { protoId, orgId } = await seedProto();
      await seedAdmin(orgId);
      const a = (await ri.addReviewerAndIssue({ prototypeId: protoId, email: 'count1@sap.com' })).invitation;
      const b = (await ri.addReviewerAndIssue({ prototypeId: protoId, email: 'count2@sap.com' })).invitation;
      await expireRow(a.id);
      await expireRow(b.id);
      expect(await ri.expiredCountForOrg(orgId)).toBe(2);
      await ri.archive({ invitationId: a.id, prototypeId: protoId, actorUserId: null });
      expect(await ri.expiredCountForOrg(orgId)).toBe(1);
    });

    test('listForOrg filters: expired set includes a revoked+past row', async () => {
      const { protoId, orgId } = await seedProto();
      await seedAdmin(orgId);
      const a = (await ri.addReviewerAndIssue({ prototypeId: protoId, email: 'lo1@sap.com' })).invitation;
      await ri.revoke({ invitationId: a.id, prototypeId: protoId, actorUserId: null });
      await expireRow(a.id);
      const expired = await ri.listForOrg(orgId, { filter: 'expired' });
      expect(expired.map(v => v.id)).toContain(a.id);
    });
  });
});

(hasDb ? describe : describe.skip)('reviewerSessions grants', () => {
  beforeAll(async () => { await initDb(); });
  afterAll(async () => { await closeDb(); });

  // Fake req/res that persist the reviewer cookie between calls (mimics a browser).
  function makeBrowser() {
    let cookieVal;
    return {
      req() { return { headers: cookieVal ? { cookie: `${rs.COOKIE_NAME}=${cookieVal}` } : {} }; },
      res() { return { cookie: (name, val) => { if (name === rs.COOKIE_NAME) cookieVal = val; }, clearCookie: () => { cookieVal = undefined; } }; },
      get sid() { return cookieVal; },
    };
  }

  test('establishGrant sets a grant with expiry = min(now+14d, invitation expiry); resolveGrant returns it', async () => {
    const { protoId, orgId } = await seedProto();
    await seedAdmin(orgId);
    const { invitation } = await ri.addReviewerAndIssue({ prototypeId: protoId, email: 'sess1@sap.com' });

    const b = makeBrowser();
    await rs.establishGrant(b.req(), b.res(), { invitation });
    const resolved = await rs.resolveGrant(b.req(), protoId);
    expect(resolved).toBeTruthy();
    expect(resolved.invitation.id).toBe(invitation.id);
    expect(resolved.email).toBe('sess1@sap.com');

    // grant expiry is bounded by now+14d and the invitation expiry (invitation
    // default is 14d so grant ≈ invitation expiry here)
    const { rows } = await getDb().query(
      'SELECT g.expires_at FROM reviewer_grants g WHERE g.prototype_id = $1', [protoId]);
    const grantMs = new Date(rows[0].expires_at).getTime();
    const invMs = new Date(invitation.expires_at).getTime();
    const capMs = Date.now() + 14 * 86400000;
    expect(grantMs).toBeLessThanOrEqual(Math.min(invMs, capMs) + 2000);
  });

  test('grant expiry is capped by a short invitation window', async () => {
    const { protoId, orgId } = await seedProto();
    await seedAdmin(orgId);
    // 1-day window → grant must expire ~1 day out, not 14
    const { invitation } = await ri.addReviewerAndIssue({ prototypeId: protoId, email: 'short@sap.com', windowDays: 1 });
    const b = makeBrowser();
    await rs.establishGrant(b.req(), b.res(), { invitation });
    const { rows } = await getDb().query('SELECT expires_at FROM reviewer_grants WHERE prototype_id = $1', [protoId]);
    const grantMs = new Date(rows[0].expires_at).getTime();
    expect(grantMs).toBeLessThanOrEqual(new Date(invitation.expires_at).getTime() + 1000);
    expect(grantMs).toBeLessThan(Date.now() + 2 * 86400000); // well under 14d
  });

  test('replace kills the existing grant on the next resolveGrant (credential version bump)', async () => {
    const { protoId, orgId } = await seedProto();
    await seedAdmin(orgId);
    const { invitation } = await ri.addReviewerAndIssue({ prototypeId: protoId, email: 'rep@sap.com' });
    const b = makeBrowser();
    await rs.establishGrant(b.req(), b.res(), { invitation });
    expect(await rs.resolveGrant(b.req(), protoId)).toBeTruthy();
    const cur = await ri.getById(invitation.id);
    await ri.replace({ invitationId: invitation.id, prototypeId: protoId, actorUserId: null, expectedRevision: cur.row_revision });
    expect(await rs.resolveGrant(b.req(), protoId)).toBeNull(); // old-version grant denied
  });

  test('revoke kills the grant on the next resolveGrant', async () => {
    const { protoId, orgId } = await seedProto();
    await seedAdmin(orgId);
    const { invitation } = await ri.addReviewerAndIssue({ prototypeId: protoId, email: 'rev@sap.com' });
    const b = makeBrowser();
    await rs.establishGrant(b.req(), b.res(), { invitation });
    await ri.revoke({ invitationId: invitation.id, prototypeId: protoId, actorUserId: null });
    expect(await rs.resolveGrant(b.req(), protoId)).toBeNull();
  });

  test('losing effective access (allowlist removed, no membership) denies the grant', async () => {
    const { protoId, orgId } = await seedProto();
    await seedAdmin(orgId);
    const { invitation } = await ri.addReviewerAndIssue({ prototypeId: protoId, email: 'extsess@vendor.com' });
    const b = makeBrowser();
    await rs.establishGrant(b.req(), b.res(), { invitation });
    expect(await rs.resolveGrant(b.req(), protoId)).toBeTruthy();
    await getDb().query('DELETE FROM allowlist WHERE prototype_id = $1 AND email = $2', [protoId, 'extsess@vendor.com']);
    expect(await rs.resolveGrant(b.req(), protoId)).toBeNull();
  });

  test('a second prototype grant does not evict the first (multi-grant)', async () => {
    const { orgId } = await seedProto();
    await seedAdmin(orgId);
    const p1 = await seedProto({ orgId });
    const p2 = await seedProto({ orgId });
    const inv1 = (await ri.addReviewerAndIssue({ prototypeId: p1.protoId, email: 'multi@sap.com' })).invitation;
    const inv2 = (await ri.addReviewerAndIssue({ prototypeId: p2.protoId, email: 'multi@sap.com' })).invitation;
    const b = makeBrowser();
    await rs.establishGrant(b.req(), b.res(), { invitation: inv1 });
    await rs.establishGrant(b.req(), b.res(), { invitation: inv2 });
    expect(await rs.resolveGrant(b.req(), p1.protoId)).toBeTruthy();
    expect(await rs.resolveGrant(b.req(), p2.protoId)).toBeTruthy();
  });

  test('the 20-grant cap evicts the oldest grant when exceeded', async () => {
    const { orgId } = await seedProto();
    await seedAdmin(orgId);
    const b = makeBrowser();
    const protoIds = [];
    // Establish MAX_GRANTS+1 grants across distinct prototypes.
    for (let i = 0; i < rs.MAX_GRANTS + 1; i++) {
      const p = await seedProto({ orgId });
      protoIds.push(p.protoId);
      const inv = (await ri.addReviewerAndIssue({ prototypeId: p.protoId, email: `cap${i}@sap.com` })).invitation;
      await rs.establishGrant(b.req(), b.res(), { invitation: inv });
    }
    // total grants in this session must be capped at MAX_GRANTS
    const session = await rs.getSession(b.req());
    const { rows } = await getDb().query('SELECT COUNT(*)::int AS n FROM reviewer_grants WHERE session_id = $1', [session.id]);
    expect(rows[0].n).toBe(rs.MAX_GRANTS);
    // the FIRST (oldest) prototype's grant was evicted; the LAST survives
    expect(await rs.resolveGrant(b.req(), protoIds[0])).toBeNull();
    expect(await rs.resolveGrant(b.req(), protoIds[protoIds.length - 1])).toBeTruthy();
  });

  test('establishGrant rotates the session id (fixation defense) but keeps grants', async () => {
    const { protoId, orgId } = await seedProto();
    await seedAdmin(orgId);
    const { invitation } = await ri.addReviewerAndIssue({ prototypeId: protoId, email: 'rot@sap.com' });
    const b = makeBrowser();
    await rs.establishGrant(b.req(), b.res(), { invitation });
    const firstSid = b.sid;
    // re-entering rotates the sid
    await rs.establishGrant(b.req(), b.res(), { invitation });
    expect(b.sid).not.toBe(firstSid);
    expect(await rs.resolveGrant(b.req(), protoId)).toBeTruthy();
  });

  test('clearGrant drops one prototype; clearAll drops everything', async () => {
    const { orgId } = await seedProto();
    await seedAdmin(orgId);
    const p1 = await seedProto({ orgId });
    const p2 = await seedProto({ orgId });
    const inv1 = (await ri.addReviewerAndIssue({ prototypeId: p1.protoId, email: 'clr@sap.com' })).invitation;
    const inv2 = (await ri.addReviewerAndIssue({ prototypeId: p2.protoId, email: 'clr@sap.com' })).invitation;
    const b = makeBrowser();
    await rs.establishGrant(b.req(), b.res(), { invitation: inv1 });
    await rs.establishGrant(b.req(), b.res(), { invitation: inv2 });
    await rs.clearGrant(b.req(), b.res(), p1.protoId);
    expect(await rs.resolveGrant(b.req(), p1.protoId)).toBeNull();
    expect(await rs.resolveGrant(b.req(), p2.protoId)).toBeTruthy();
    await rs.clearAll(b.req(), b.res());
    // cookie cleared → no session
    expect(await rs.resolveGrant(b.req(), p2.protoId)).toBeNull();
  });
});
