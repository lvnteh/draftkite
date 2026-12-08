// tests/schema-baseline.test.js
//
// Guards the baseline schema + migration runner in src/db.js:
//   - initDb() is idempotent and records the baseline in schema_migrations;
//   - re-running it does not change the catalog (no per-boot DROP/ADD churn);
//   - every FK carries the intended ON DELETE / ON UPDATE behaviour.
const hasDb = !!process.env.DATABASE_URL;
jest.setTimeout(20000);

const { initDb, getDb, closeDb } = require('../src/db');

// conname -> [confdeltype, confupdtype] (a = no action, c = cascade, n = set null, r = restrict)
const EXPECTED_FKS = {
  access_log_prototype_fk: ['c', 'a'],
  account_security_events_user_id_fkey: ['c', 'a'],
  account_sessions_user_id_fkey: ['c', 'a'],
  allowlist_prototype_id_fkey: ['c', 'a'],
  api_tokens_org_id_fkey: ['a', 'a'],
  api_tokens_user_id_fkey: ['c', 'a'],
  comments_author_invitation_id_fkey: ['n', 'a'],
  comments_author_user_id_fkey: ['n', 'a'],
  comments_parent_id_fkey: ['c', 'a'],
  comments_prototype_fk: ['c', 'a'],
  comments_version_fk: ['n', 'a'],
  explanations_prototype_id_fkey: ['c', 'a'],
  explanations_version_fk: ['n', 'a'],
  nav_events_prototype_fk: ['c', 'a'],
  org_invitations_invited_by_fkey: ['n', 'a'],
  org_invitations_org_id_fkey: ['c', 'a'],
  org_memberships_org_id_fkey: ['c', 'a'],
  org_memberships_user_id_fkey: ['c', 'a'],
  prototype_version_briefs_prototype_id_fkey: ['c', 'a'],
  prototype_version_briefs_published_revision_id_fkey: ['r', 'a'],
  prototype_version_briefs_updated_by_fkey: ['n', 'a'],
  prototype_version_briefs_version_id_fkey: ['c', 'a'],
  prototype_version_threads_thread_id_fkey: ['c', 'a'],
  prototype_version_threads_version_id_fkey: ['c', 'a'],
  prototype_versions_prototype_id_fkey: ['c', 'a'],
  prototypes_draft_ver_fk: ['n', 'a'],
  prototypes_org_id_fkey: ['a', 'a'],
  prototypes_owner_id_fkey: ['a', 'a'],
  prototypes_pub_ver_fk: ['n', 'a'],
  review_brief_dismissals_account_user_id_fkey: ['c', 'a'],
  review_brief_dismissals_invitation_id_fkey: ['c', 'a'],
  review_brief_dismissals_prototype_id_fkey: ['c', 'a'],
  review_brief_dismissals_revision_id_fkey: ['c', 'a'],
  review_brief_revisions_author_user_id_fkey: ['n', 'a'],
  review_brief_revisions_prototype_id_fkey: ['c', 'a'],
  reviewer_grants_invitation_id_fkey: ['c', 'a'],
  reviewer_grants_prototype_id_fkey: ['c', 'a'],
  reviewer_grants_session_id_fkey: ['c', 'c'],
  reviewer_invitation_events_actor_user_id_fkey: ['n', 'a'],
  reviewer_invitation_events_invitation_id_fkey: ['c', 'a'],
  reviewer_invitations_created_by_fkey: ['n', 'a'],
  reviewer_invitations_prototype_id_fkey: ['c', 'a'],
};

// Catalog fingerprint: constraints (with OIDs, so a DROP+re-ADD shows up),
// columns, and indexes of the public schema.
async function snapshot(db) {
  const { rows: cons } = await db.query(`
    SELECT c.oid::text AS oid, conname, pg_get_constraintdef(c.oid) AS def
      FROM pg_constraint c JOIN pg_namespace n ON n.oid = c.connamespace
     WHERE n.nspname = 'public' ORDER BY conname`);
  const { rows: cols } = await db.query(`
    SELECT table_name, column_name, ordinal_position, data_type, is_nullable, column_default
      FROM information_schema.columns WHERE table_schema = 'public'
     ORDER BY table_name, ordinal_position`);
  const { rows: idx } = await db.query(`
    SELECT indexname, indexdef FROM pg_indexes WHERE schemaname = 'public' ORDER BY indexname`);
  return { cons, cols, idx };
}

(hasDb ? describe : describe.skip)('schema baseline + migration runner', () => {
  beforeAll(async () => { await initDb(); });
  afterAll(async () => { await closeDb(); });

  test('records the baseline in schema_migrations', async () => {
    const { rows } = await getDb().query(
      "SELECT 1 FROM schema_migrations WHERE name = 'baseline-2026-12'");
    expect(rows).toHaveLength(1);
  });

  test('re-running initDb leaves the catalog untouched (no constraint churn)', async () => {
    const before = await snapshot(getDb());
    await initDb();
    await initDb();
    const after = await snapshot(getDb());
    expect(after).toEqual(before);
  });

  test('every foreign key has the intended delete/update behaviour', async () => {
    const { rows } = await getDb().query(`
      SELECT conname, confdeltype, confupdtype
        FROM pg_constraint c JOIN pg_namespace n ON n.oid = c.connamespace
       WHERE n.nspname = 'public' AND contype = 'f'`);
    const actual = Object.fromEntries(rows.map((r) => [r.conname, [r.confdeltype, r.confupdtype]]));
    expect(actual).toEqual(EXPECTED_FKS);
  });

  test('org_id is mandatory on tenant-scoped tables', async () => {
    const { rows } = await getDb().query(`
      SELECT table_name, is_nullable FROM information_schema.columns
       WHERE table_schema = 'public' AND column_name = 'org_id'
         AND table_name IN ('prototypes', 'api_tokens')`);
    expect(rows).toHaveLength(2);
    for (const r of rows) expect(r.is_nullable).toBe('NO');
  });
});
