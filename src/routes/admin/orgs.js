// src/routes/admin/orgs.js — org home/create/switch, invitations, tokens,
// members, rename, delete.
const { getDb } = require('../../db');
const orgs = require('../../services/orgs');
const config = require('../../config');
const apiTokens = require('../../services/tokens');
const storageCleanup = require('../../services/storageCleanup');
const reviewerSessions = require('../../services/reviewerSessions');
const { orgCreateLimiter } = require('../../middleware/rateLimit');
const { renderView, renderAdmin, escapeHtml, landingFor, rejectOrgMismatch } = require('./shared');

function register(router) {
  // ====================================================================
  // Global account routes (Task 2 / 3 / 4). These act BEFORE or ACROSS an active
  // org, so they guard on login only (requireLogin), not org membership.
  // ====================================================================

  // The create-or-join home. An org-less user lands here; a user with orgs can
  // also reach it to create another or switch. Renders their orgs + a create form.
  // `reason` surfaces a session-recovery message (e.g. the active org was deleted).
  router.get('/home', orgs.requireLogin, async (req, res) => {
    const list = await orgs.listUserOrgs(req.userId);
    const { rows: u } = await getDb().query('SELECT email FROM users WHERE id = $1', [req.userId]);
    const reason = req.query.reason === 'no-org'
      ? '<div class="alert">The organization you were working in is no longer available. Pick another or create one.</div>'
      : '';
    renderAdmin(res, 'admin-home.html', {
      email: escapeHtml(u[0] ? u[0].email : ''),
      orgsJson: JSON.stringify(list).replace(/</g, '\\u003c'),
      reason,
    });
  });

  // Create an org (self-serve). Validates the name and the account's canonical
  // email domain, creates the org (creator = admin), sets the active-org
  // preference, and redirects to the new org's canonical prototype list.
  router.post('/orgs', orgs.requireLogin, orgCreateLimiter, async (req, res) => {
    const name = (req.body.name || '').trim();
    const { rows: u } = await getDb().query('SELECT email FROM users WHERE id = $1', [req.userId]);
    const email = (u[0] && u[0].email) || '';
    const domain = email.split('@')[1] || '';
    const wantsJson = req.accepts(['html', 'json']) === 'json';
    const fail = (msg, status = 400) => wantsJson
      ? res.status(status).json({ error: msg })
      : res.status(status).send(renderView('admin-home.html', {
          email: escapeHtml(email),
          orgsJson: '[]',
          reason: `<div class="alert">${escapeHtml(msg)}</div>`,
          csrfToken: res.locals.csrfToken || '',
        }));
    if (!name) return fail('Organization name is required.');
    if (!config.allowedEmailDomains.includes(domain)) {
      return fail('Your account email domain is not permitted to create organizations.', 403);
    }
    const org = await orgs.createOrg(req.userId, name);
    req.session.activeOrgId = org.id;
    if (wantsJson) return res.status(201).json({ id: org.id, name: org.name, redirect: `/admin/orgs/${org.id}/prototypes` });
    res.redirect(`/admin/orgs/${org.id}/prototypes`);
  });

  // Switch the DEFAULT landing org preference (session.activeOrgId). Validated
  // through membership so a user can't set an org they don't belong to. Other tabs
  // keep their explicit URL org context — this only changes the default landing.
  router.post('/orgs/switch', orgs.requireLogin, async (req, res) => {
    const orgId = (req.body.orgId || '').trim();
    const m = await orgs.membership(req.userId, orgId);
    if (!m) return res.status(403).json({ error: 'No access to this organization.' });
    req.session.activeOrgId = orgId;
    // Switching the active account org clears reviewer state on this browser so a
    // review grant opened under one identity doesn't bleed into another (plan §7).
    await reviewerSessions.clearAll(req, res).catch(() => {});
    const wantsJson = req.accepts(['html', 'json']) === 'json';
    if (wantsJson) return res.json({ ok: true, redirect: `/admin/orgs/${orgId}/prototypes` });
    res.redirect(`/admin/orgs/${orgId}/prototypes`);
  });

  // Direct /admin lands an authenticated user without asking them to log in again.
  router.get('/', async (req, res) => {
    if (req.session && req.session.userId) return res.redirect(await landingFor(req));
    res.redirect('/admin/login');
  });

  // ====================================================================
  // Invitations (Task 4). The token identifies the org, so an org-less user can
  // accept. GET is public (logged-out visitors preserve a continuation through
  // auth); POST accept requires login + CSRF.
  // ====================================================================

  router.get('/invite/:token', async (req, res) => {
    const token = req.params.token;
    const { rows } = await getDb().query(
      `SELECT i.org_id, i.email, i.role, i.status, o.name AS org_name
         FROM org_invitations i JOIN organizations o ON o.id = i.org_id
        WHERE i.token = $1`, [token]);
    const inv = rows[0];
    const render = (vars) => renderAdmin(res, 'admin-invite.html', {
      orgName: '', role: '', inviteEmail: '', accountEmail: '', token: escapeHtml(token),
      state: 'ok', message: '', loggedIn: '', ...vars,
    });

    if (!inv) {
      return res.status(404).send(renderView('admin-invite.html', {
        csrfToken: res.locals.csrfToken || '', orgName: '', role: '', inviteEmail: '',
        accountEmail: '', token: escapeHtml(token), loggedIn: '', state: 'invalid',
        message: 'This invitation link is not valid. Ask an organization admin for a new one.',
      }));
    }
    const stateMsg = inv.status === 'accepted' ? 'This invitation has already been accepted.'
      : inv.status === 'revoked' ? 'This invitation has been revoked. Ask an admin to reissue it.'
      : '';
    const loggedIn = !!(req.session && req.session.userId);
    let accountEmail = '';
    if (loggedIn) {
      const { rows: u } = await getDb().query('SELECT email FROM users WHERE id = $1', [req.session.userId]);
      accountEmail = (u[0] && u[0].email) || '';
    } else {
      // Preserve the invitation continuation so signup/login returns here.
      req.session.continuation = `/admin/invite/${token}`;
    }
    render({
      orgName: escapeHtml(inv.org_name),
      role: escapeHtml(inv.role),
      inviteEmail: escapeHtml(inv.email),
      accountEmail: escapeHtml(accountEmail),
      loggedIn: loggedIn ? '1' : '',
      state: inv.status === 'pending' ? 'ok' : 'terminal',
      message: stateMsg,
    });
  });

  // Confirm an invitation (explicit POST action). requireLogin + CSRF. Sets the
  // active org only AFTER the accept commit, clears the continuation, and redirects
  // to the joined org's prototype list.
  router.post('/invite/:token/accept', orgs.requireLogin, async (req, res) => {
    const { rows: u } = await getDb().query('SELECT email FROM users WHERE id = $1', [req.userId]);
    const userEmail = (u[0] && u[0].email) || '';
    try {
      const { orgId } = await orgs.acceptInvite(req.userId, req.params.token, userEmail);
      req.session.activeOrgId = orgId;
      if (req.session.continuation === `/admin/invite/${req.params.token}`) {
        delete req.session.continuation;
      }
      const wantsJson = req.accepts(['html', 'json']) === 'json';
      if (wantsJson) return res.json({ ok: true, orgId, redirect: `/admin/orgs/${orgId}/prototypes` });
      res.redirect(`/admin/orgs/${orgId}/prototypes?joined=1`);
    } catch (err) {
      if (err instanceof orgs.InvalidInviteError) {
        return res.status(409).send(renderView('admin-invite.html', {
          csrfToken: res.locals.csrfToken || '', orgName: '', role: '', inviteEmail: '',
          accountEmail: escapeHtml(userEmail), token: escapeHtml(req.params.token), loggedIn: '1',
          state: 'invalid', message: escapeHtml(err.message),
        }));
      }
      throw err;
    }
  });
}

async function createTokenHandler(req, res) {
  if (rejectOrgMismatch(req, res)) return;
  const { id, raw } = await apiTokens.createToken(req.userId || req.session.userId, (req.body.name || 'token').slice(0, 60), req.orgId);
  res.status(201).json({ id, token: raw });
}
async function listTokensHandler(req, res) { res.json(await apiTokens.listTokens(req.orgId)); }
async function revokeTokenHandler(req, res) {
  if (rejectOrgMismatch(req, res)) return;
  await apiTokens.revokeToken(req.params.tokenId, req.orgId);
  res.json({ ok: true });
}
// The standalone tokens page was folded into the org Settings (members) page.
// Keep the route as a redirect so old bookmarks / the MCP setup docs still land
// somewhere sensible (the API-tokens card lives on Settings now).
function tokensPageHandler(req, res) {
  res.redirect(`/admin/orgs/${req.orgId}/members`);
}

// --- Members, settings, org deletion (Task 4 / 5) ---

async function membersPageHandler(req, res) {
  const members = await orgs.listMembers(req.orgId);
  // Only PENDING invites are actionable; revoked/accepted ones are terminal and
  // would just pile up in the list (a fresh revoke/reissue would otherwise leave
  // its old row behind). Show pending only — revoking a row removes it from view.
  const invites = await orgs.listInvites(req.orgId, 'pending');
  const org = await orgs.getOrg(req.orgId);
  const counts = await orgs.countOrgResources(req.orgId);
  const nowIso = new Date().toISOString();
  // A pending invite past its expires_at shows as 'expired' (still reissue-able).
  // expires_at is the authoritative column (set at create/reissue); fall back to
  // created_at + 7d only for legacy rows issued before the column existed.
  const invRows = invites.map(i => {
    const exp = i.expires_at
      || new Date(new Date(i.created_at).getTime() + 7 * 24 * 60 * 60 * 1000).toISOString();
    const status = exp < nowIso ? 'expired' : 'pending';
    return {
      id: i.id, email: i.email, role: i.role, status,
      created_at: i.created_at, expires_at: exp,
      link: status === 'pending' ? `${config.baseUrl}/admin/invite/${i.token}` : null,
    };
  });
  renderAdmin(res, 'admin-members.html', {
    orgId: req.orgId,
    orgName: escapeHtml(org ? org.name : ''),
    orgNameJson: JSON.stringify(org ? org.name : '').replace(/</g, '\\u003c'),
    orgRole: req.orgRole,
    membersJson: JSON.stringify(members).replace(/</g, '\\u003c'),
    invitesJson: JSON.stringify(invRows).replace(/</g, '\\u003c'),
    counts: JSON.stringify(counts).replace(/</g, '\\u003c'),
    selfUserId: req.userId,
  });
}

// Live org-members list (read-only JSON) for the prototype Sharing tab's
// "Automatically allowed (org members)" section. Reuses orgs.listMembers so the
// list always reflects current membership rather than a page-render snapshot.
// requireOrgParam (not admin-only): any org member may see who else is in the org.
async function orgMembersJsonHandler(req, res) {
  const members = await orgs.listMembers(req.orgId);
  res.setHeader('Cache-Control', 'no-store');
  res.json({ members: members.map(m => ({ email: m.email, role: m.role })) });
}

async function inviteCreateHandler(req, res) {
  if (rejectOrgMismatch(req, res)) return;
  const email = (req.body.email || '').trim().toLowerCase();
  const role = req.body.role === 'admin' ? 'admin' : 'viewer';
  const domain = email.split('@')[1] || '';
  if (!email) return res.status(400).json({ error: 'An email is required.' });
  if (!config.allowedEmailDomains.includes(domain)) {
    return res.status(400).json({ error: 'That email domain is not permitted.' });
  }
  // Refuse inviting someone who is already a member.
  const { rows: already } = await getDb().query(
    `SELECT 1 FROM org_memberships m JOIN users u ON u.id = m.user_id
      WHERE m.org_id = $1 AND LOWER(u.email) = $2`, [req.orgId, email]);
  if (already.length) return res.status(409).json({ error: 'That person is already a member.' });
  try {
    const inv = await orgs.createInvite(req.userId, req.orgId, email, role);
    res.status(201).json({ id: inv.id, email: inv.email, role: inv.role, link: `${config.baseUrl}/admin/invite/${inv.token}` });
  } catch (e) {
    if (e.code === 'INVITE_EXISTS') return res.status(409).json({ error: 'A pending invitation for that email already exists.' });
    throw e;
  }
}

async function inviteRevokeHandler(req, res) {
  if (rejectOrgMismatch(req, res)) return;
  const { revoked } = await orgs.revokeInvite(req.userId, req.orgId, req.params.inviteId);
  res.json({ ok: true, revoked });
}

async function inviteReissueHandler(req, res) {
  if (rejectOrgMismatch(req, res)) return;
  try {
    const inv = await orgs.reissueInvite(req.userId, req.orgId, req.params.inviteId);
    res.json({ id: inv.id, email: inv.email, role: inv.role, link: `${config.baseUrl}/admin/invite/${inv.token}` });
  } catch (e) {
    if (e instanceof orgs.InvalidInviteError) return res.status(409).json({ error: e.message });
    throw e;
  }
}

async function setMemberRoleHandler(req, res) {
  if (rejectOrgMismatch(req, res)) return;
  const role = req.body.role === 'admin' ? 'admin' : 'viewer';
  try {
    const result = await orgs.setRole(req.userId, req.orgId, req.params.userId, role);
    res.json({ ok: true, ...result });
  } catch (e) {
    if (e instanceof orgs.LastAdminError) return res.status(409).json({ error: e.message, code: e.code });
    throw e;
  }
}

async function removeMemberHandler(req, res) {
  if (rejectOrgMismatch(req, res)) return;
  try {
    const result = await orgs.removeMember(req.userId, req.orgId, req.params.userId);
    // If an admin removed THEMSELVES, their active org is gone — steer them home.
    const redirect = req.params.userId === req.userId ? '/admin/home' : null;
    res.json({ ok: true, ...result, redirect });
  } catch (e) {
    if (e instanceof orgs.LastAdminError) return res.status(409).json({ error: e.message, code: e.code });
    throw e;
  }
}

async function renameOrgHandler(req, res) {
  if (rejectOrgMismatch(req, res)) return;
  try {
    const result = await orgs.renameOrg(req.userId, req.orgId, req.body.name);
    res.json({ ok: true, ...result });
  } catch (e) {
    if (e instanceof orgs.NotAuthorizedError) return res.status(403).json({ error: e.message });
    return res.status(400).json({ error: e.message });
  }
}

async function deleteOrgHandler(req, res) {
  if (rejectOrgMismatch(req, res)) return;
  try {
    const result = await orgs.deleteOrg(req.userId, req.orgId, req.body.confirmName);
    // Move the actor to a remaining org, or /admin/home after the commit.
    const remaining = await orgs.listUserOrgs(req.userId);
    const redirect = remaining.length ? `/admin/orgs/${remaining[0].id}/prototypes` : '/admin/home';
    if (req.session.activeOrgId === req.orgId) {
      req.session.activeOrgId = remaining.length ? remaining[0].id : null;
    }
    // Best-effort immediate drain of the enqueued cleanup (also drained by the
    // periodic runner). Goes through drainGuarded so it respects the no-overlap
    // latch. Never blocks the response on storage.
    storageCleanup.drainGuarded().catch(() => {});
    res.json({ ok: true, ...result, redirect });
  } catch (e) {
    if (e instanceof orgs.NotAuthorizedError) return res.status(403).json({ error: e.message });
    if (e.code === 'DELETE_NAME_MISMATCH') return res.status(409).json({ error: e.message, code: e.code });
    throw e;
  }
}

module.exports = {
  register,
  createTokenHandler, listTokensHandler, revokeTokenHandler, tokensPageHandler,
  membersPageHandler, orgMembersJsonHandler, inviteCreateHandler, inviteRevokeHandler,
  inviteReissueHandler, setMemberRoleHandler, removeMemberHandler, renameOrgHandler,
  deleteOrgHandler,
};
