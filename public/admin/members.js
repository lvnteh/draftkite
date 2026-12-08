// public/admin/members.js
// Classic script for admin-members.html: top-level functions are the targets of the
// page's inline onclick handlers. Server data comes from #page-data (JSON).
const PAGE = JSON.parse(document.getElementById('page-data').textContent);
const CSRF = document.querySelector('meta[name=csrf-token]').content || '';
const ORG_ID = PAGE.orgId;
const ORG_NAME = PAGE.orgName;
const SELF = PAGE.selfUserId;
const MEMBERS = PAGE.members;
const INVITES = PAGE.invites;
const COUNTS = PAGE.counts;
function esc(s){return String(s==null?'':s).replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;');}
function fmt(iso){return iso?new Date(iso).toLocaleDateString('en-GB',{day:'2-digit',month:'short',year:'numeric'}):'—';}

document.getElementById('delete-counts').textContent =
  `Deleting removes ${COUNTS.prototypes} prototype(s), ${COUNTS.tokens} API token(s), and ${COUNTS.members} membership(s), plus every version, comment, and screenshot. This cannot be undone.`;

function renderMembers(list){
  const b = document.getElementById('members-body');
  if(!list.length){ b.innerHTML='<tr><td colspan="4">No members.</td></tr>'; return; }
  b.innerHTML = list.map(m => {
    const isSelf = m.user_id === SELF;
    const toggle = m.role === 'admin'
      ? `<button class="btn btn-secondary btn-sm" onclick="setRole('${esc(m.user_id)}','viewer')">Demote to viewer</button>`
      : `<button class="btn btn-secondary btn-sm" onclick="setRole('${esc(m.user_id)}','admin')">Promote to admin</button>`;
    return `<tr id="m-${esc(m.user_id)}">
      <td>${esc(m.email)}${isSelf?' <span class="badge badge-blue">you</span>':''}</td>
      <td><span class="badge badge-blue">${esc(m.role)}</span></td>
      <td>${fmt(m.created_at)}</td>
      <td><div class="row-actions">${toggle}
        <button class="btn btn-danger btn-sm" onclick="removeMember('${esc(m.user_id)}')">Remove</button></div></td>
    </tr>`;
  }).join('');
}
function renderInvites(list){
  const b = document.getElementById('invites-body');
  if(!list.length){ b.innerHTML='<tr><td colspan="5">No invitations.</td></tr>'; return; }
  b.innerHTML = list.map(i => {
    const actions = i.status === 'pending' || i.status === 'expired'
      ? `<button class="btn btn-secondary btn-sm" onclick="reissue('${esc(i.id)}')">Reissue</button>
         <button class="btn btn-danger btn-sm" onclick="revoke('${esc(i.id)}')">Revoke</button>`
      : '';
    const link = i.link
      ? `<div class="invite-link"><a class="link" href="${esc(i.link)}" title="${esc(i.link)}">${esc(i.link)}</a><button class="icon-btn" title="Copy link" aria-label="Copy link" onclick="copyLink('${esc(i.link)}',this)"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="9" y="9" width="13" height="13" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></svg></button></div>`
      : '—';
    return `<tr id="i-${esc(i.id)}">
      <td>${esc(i.email)}</td><td><span class="badge badge-blue">${esc(i.role)}</span></td>
      <td><span class="badge badge-${esc(i.status)}">${esc(i.status)}</span></td>
      <td>${link}</td>
      <td class="text-right"><div class="row-actions row-actions--end">${actions}</div></td>
    </tr>`;
  }).join('');
}
renderMembers(MEMBERS); renderInvites(INVITES);

function copyLink(l, btn){
  navigator.clipboard.writeText(l);
  if(!btn) return;
  const prev = btn.innerHTML;
  btn.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M20 6 9 17l-5-5"/></svg>';
  btn.classList.add('is-copied');
  setTimeout(()=>{ btn.innerHTML = prev; btn.classList.remove('is-copied'); }, 1400);
}
async function post(url, body){
  const r = await fetch(url, {method:'POST',headers:{'Content-Type':'application/json','x-csrf-token':CSRF},
    body: JSON.stringify({ ...body, expectedOrgId: ORG_ID })});
  return r;
}
async function setRole(userId, role){
  const r = await post(`/admin/orgs/${ORG_ID}/members/${userId}/role`, { role });
  if(r.ok){ location.reload(); }
  else { const e = await r.json().catch(()=>({})); alert(e.error || ('HTTP '+r.status)); }
}
async function removeMember(userId){
  if(!confirm('Remove this member? Their API tokens for this org are revoked.')) return;
  const r = await post(`/admin/orgs/${ORG_ID}/members/${userId}/remove`, {});
  if(r.ok){ const j = await r.json(); if(j.redirect){ location.href=j.redirect; return; } location.reload(); }
  else { const e = await r.json().catch(()=>({})); alert(e.error || ('HTTP '+r.status)); }
}
document.getElementById('invite-btn').addEventListener('click', async () => {
  const email = document.getElementById('invite-email').value.trim();
  const role = document.getElementById('invite-role').value;
  const msg = document.getElementById('invite-msg');
  msg.className='inline-msg'; msg.textContent='';
  const r = await post(`/admin/orgs/${ORG_ID}/members/invite`, { email, role });
  const j = await r.json().catch(()=>({}));
  if(r.ok){ msg.className='inline-msg is-ok'; msg.textContent='Invite created.'; setTimeout(()=>location.reload(), 700); }
  else { msg.className='inline-msg is-err'; msg.textContent = j.error || ('HTTP '+r.status); }
});
async function revoke(id){
  const r = await post(`/admin/orgs/${ORG_ID}/members/invite/${id}/revoke`, {});
  if(r.ok) location.reload(); else alert('Failed');
}
async function reissue(id){
  const r = await post(`/admin/orgs/${ORG_ID}/members/invite/${id}/reissue`, {});
  if(r.ok) location.reload(); else { const e = await r.json().catch(()=>({})); alert(e.error||'Failed'); }
}
document.getElementById('rename-btn').addEventListener('click', async () => {
  const name = document.getElementById('rename-name').value.trim();
  const msg = document.getElementById('rename-msg'); msg.className='inline-msg'; msg.textContent='';
  const r = await post(`/admin/orgs/${ORG_ID}/rename`, { name });
  const j = await r.json().catch(()=>({}));
  if(r.ok){ msg.className='inline-msg is-ok'; msg.textContent='Saved.'; }
  else { msg.className='inline-msg is-err'; msg.textContent=j.error||('HTTP '+r.status); }
});
document.getElementById('delete-btn').addEventListener('click', async () => {
  const confirmName = document.getElementById('delete-confirm').value;
  const msg = document.getElementById('delete-msg'); msg.className='inline-msg'; msg.textContent='';
  const r = await fetch(`/admin/orgs/${ORG_ID}`, {method:'DELETE',headers:{'Content-Type':'application/json','x-csrf-token':CSRF},
    body: JSON.stringify({ confirmName, expectedOrgId: ORG_ID })});
  const j = await r.json().catch(()=>({}));
  if(r.ok){ location.href = j.redirect || '/admin/home'; }
  else { msg.className='inline-msg is-err'; msg.textContent = j.error || ('HTTP '+r.status); }
});

// ── API tokens (moved here from the standalone tokens page) ──────────────────
function fmtDateTime(iso){return iso?new Date(iso).toLocaleString('en-GB',{day:'2-digit',month:'short',year:'numeric',hour:'2-digit',minute:'2-digit'}):'—';}
async function loadTokens(){
  const resp = await fetch(`/admin/orgs/${ORG_ID}/tokens`, { credentials:'include' });
  if(!resp.ok){ document.getElementById('tokens-body').innerHTML='<tr><td colspan="4">Unable to load tokens.</td></tr>'; return; }
  const rows = await resp.json();
  const b = document.getElementById('tokens-body');
  if(!rows.length){ b.innerHTML='<tr><td colspan="4">No tokens yet. Generate one above.</td></tr>'; return; }
  b.innerHTML = rows.map(t => `
    <tr id="tok-${esc(t.id)}">
      <td><strong>${esc(t.name)}</strong> <span class="text-mono ts">${esc(t.id)}</span></td>
      <td class="ts">${fmtDateTime(t.created_at)}</td>
      <td class="ts">${fmtDateTime(t.last_used_at)}</td>
      <td class="text-right"><button class="btn btn-danger btn-sm" onclick="revokeToken('${esc(t.id)}','${esc(t.name)}')">Revoke</button></td>
    </tr>`).join('');
}
document.getElementById('token-gen-btn').addEventListener('click', async () => {
  const nameEl = document.getElementById('token-name');
  const name = nameEl.value.trim() || 'token';
  const resp = await fetch(`/admin/orgs/${ORG_ID}/tokens`, {
    method:'POST',
    headers:{'Content-Type':'application/x-www-form-urlencoded','x-csrf-token':CSRF,'x-expected-org':ORG_ID},
    credentials:'include',
    body:'name='+encodeURIComponent(name)+'&expectedOrgId='+encodeURIComponent(ORG_ID) });
  if(!resp.ok){ alert('Failed to generate token.'); return; }
  const { token } = await resp.json();
  document.getElementById('reveal-value').textContent = token;
  document.getElementById('reveal').hidden = false;
  nameEl.value = '';
  loadTokens();
});
function copyToken(ev){
  navigator.clipboard.writeText(document.getElementById('reveal-value').textContent);
  ev.target.textContent = 'Copied!';
  setTimeout(()=>ev.target.textContent='Copy',1600);
}
async function revokeToken(id, name){
  if(!confirm(`Revoke token "${name}"? Any client using it will stop working immediately.`)) return;
  const resp = await fetch(`/admin/orgs/${ORG_ID}/tokens/`+encodeURIComponent(id), {
    method:'DELETE', headers:{'x-csrf-token':CSRF,'x-expected-org':ORG_ID}, credentials:'include' });
  if(resp.ok) document.getElementById('tok-'+id)?.remove();
  loadTokens();
}
loadTokens();
