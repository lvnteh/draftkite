// public/admin/prototype-detail.js
// Admin prototype detail page (comments, versions, settings, reviewers,
// analytics). Classic script: its top-level functions are the targets of the
// page's inline onclick handlers. Server values come from #page-config.
const CSRF = document.querySelector('meta[name=csrf-token]')?.content || '';
const PAGE = document.getElementById('page-config').dataset;
const PROTO_ID = PAGE.protoId;
const ORG_ID = PAGE.orgId;
const ORG_ROLE = PAGE.orgRole;
const IS_ADMIN = ORG_ROLE === 'admin';
const BASE = `/admin/orgs/${ORG_ID}`;
const PBASE = `${BASE}/prototypes/${PROTO_ID}`;
// Declared up here: loadReviewerInvitations() runs during page init, before the
// reviewer section below is evaluated (a later `const` would be in its TDZ).
const RI_BASE = PBASE + '/reviewer-invitations';
const SHARE_TOKEN = PAGE.shareToken;
const PAGE_SIZE = 25;

// Copy the canonical thread link for a comment to the clipboard.
function copyThreadLink(commentId) {
  const url = location.origin + '/prototypes/' + encodeURIComponent(PROTO_ID) + '/threads/' + encodeURIComponent(commentId);
  if (navigator.clipboard && navigator.clipboard.writeText) {
    navigator.clipboard.writeText(url).then(() => {
      showToast('Thread link copied.');
    }).catch(() => showToast('Could not copy link.', true));
  } else {
    try {
      const ta = document.createElement('textarea');
      ta.value = url; ta.className = 'visually-hidden';
      document.body.appendChild(ta); ta.select(); document.execCommand('copy');
      document.body.removeChild(ta);
      showToast('Thread link copied.');
    } catch (_) { showToast('Could not copy link.', true); }
  }
}

function showToast(msg, isError) {
  let toast = document.getElementById('__admin-toast');
  if (!toast) {
    toast = document.createElement('div');
    toast.id = '__admin-toast';
    toast.className = 'snack';
    document.body.appendChild(toast);
  }
  toast.textContent = msg;
  toast.classList.toggle('is-error', !!isError);
  toast.classList.add('is-visible');
  clearTimeout(toast._t);
  toast._t = setTimeout(() => { toast.classList.remove('is-visible'); }, 2500);
}

// Tab switching
document.querySelectorAll('.tab').forEach(btn => {
  btn.addEventListener('click', () => {
    document.querySelectorAll('.tab').forEach(t => t.classList.remove('active'));
    document.querySelectorAll('.tab-panel').forEach(p => p.classList.remove('active'));
    btn.classList.add('active');
    document.getElementById('tab-' + btn.dataset.tab).classList.add('active');
    if (btn.dataset.tab === 'funnels') loadFunnels();
    if (btn.dataset.tab === 'explanations') loadExplanations();
    if (btn.dataset.tab === 'versions') loadVersions();
    if (btn.dataset.tab === 'brief') initBriefTab();
  });
});

// Deep-link support: open a specific tab from the URL hash (e.g. #settings),
// used by the upload flow to funnel a freshly uploaded prototype straight to
// the Reviewers (sharing) controls. Falls back silently for unknown hashes.
function openTabFromHash() {
  const name = (location.hash || '').replace(/^#/, '');
  if (!name) return;
  const tab = document.querySelector(`.tab[data-tab="${name}"]`);
  if (!tab) return;
  tab.click();
  // Bring the Reviewers section into view when landing on Settings.
  if (name === 'settings') {
    const anchor = document.getElementById('reviewer-invites');
    if (anchor) anchor.scrollIntoView({ behavior: 'smooth', block: 'start' });
  }
}
openTabFromHash();
window.addEventListener('hashchange', openTabFromHash);

if (location.search.includes('saved=1')) {
  document.getElementById('save-alert').hidden = false;
  setTimeout(() => { document.getElementById('save-alert').hidden = true; }, 3000);
}

function esc(s) {
  return String(s||'').replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;').replace(/'/g,'&#39;').replace(/`/g,'&#96;');
}

function fmtDate(iso) {
  return new Date(iso).toLocaleString('en-GB', { day:'2-digit', month:'short', year:'numeric', hour:'2-digit', minute:'2-digit' });
}

function tagBadge(tag) {
  if (!tag) return '';
  const label = tag.charAt(0).toUpperCase() + tag.slice(1);
  return `<span class="badge badge-${tag}">${label}</span>`;
}

function renderPager(containerId, infoId, total, page, onPage) {
  const pages = Math.ceil(total / PAGE_SIZE);
  const info = document.getElementById(infoId);
  const pager = document.getElementById(containerId);
  const pagination = pager.closest('.pagination');
  pagination.hidden = total === 0;
  if (total === 0) return;
  const start = (page - 1) * PAGE_SIZE + 1;
  const end = Math.min(page * PAGE_SIZE, total);
  info.textContent = start + '–' + end + ' of ' + total;
  let html = `<button class="pagination__btn" ${page<=1?'disabled':''} onclick="(${onPage})(${page-1})">‹</button>`;
  for (let p = Math.max(1,page-2); p <= Math.min(pages,page+2); p++) {
    html += `<button class="pagination__btn ${p===page?'active':''}" onclick="(${onPage})(${p})">${p}</button>`;
  }
  html += `<button class="pagination__btn" ${page>=pages?'disabled':''} onclick="(${onPage})(${page+1})">›</button>`;
  pager.innerHTML = html;
}

// Comments
let commentsPage = 1;
// commentId -> { thumb, xPct, yPct, label } for comments that have a screenshot.
const shotMeta = {};
// Bumped on every openShot so a late image load / safety-net timeout from a
// previous open can't resurrect a modal the admin has since closed or replaced.
let shotOpenToken = 0;
let commentType = '';
let commentVersion = '';
let commentState = 'open';
// Reply drafts typed in the table survive a reload of the list (e.g. after
// resolving another thread) — keyed by thread id.
const replyDrafts = {};

function commentFiltersActive() {
  return !!(commentType || commentVersion || commentState !== 'all');
}

function clearCommentFilters() {
  commentType = ''; commentVersion = ''; commentState = 'all';
  document.getElementById('type-filter').value = '';
  document.getElementById('comments-version-filter').value = '';
  document.getElementById('state-filter').value = 'all';
  loadComments(1);
}

function threadUrl(id) {
  return '/prototypes/' + encodeURIComponent(PROTO_ID) + '/threads/' + encodeURIComponent(id);
}

function statusBadge(r) {
  return r.resolved_at
    ? `<span class="badge badge-general" title="Resolved ${esc(fmtDate(r.resolved_at))}">resolved${r.resolved_in_version ? ' in v' + r.resolved_in_version : ''}</span>`
    : '<span class="badge badge-element">open</span>';
}

function commentsMessage(html) {
  document.getElementById('comments-body').innerHTML =
    `<tr><td colspan="7"><div class="empty-state">${html}</div></td></tr>`;
  document.getElementById('comments-pagination').hidden = true;
}

async function loadComments(page) {
  commentsPage = page;
  let resp;
  try {
    const filterValues = { state: commentState };
    if (commentType) filterValues.type = commentType;
    if (commentVersion) filterValues.version = commentVersion;
    resp = await fetch(PBASE + '/comments', {
      method: 'POST', headers: {'Content-Type':'application/json', 'x-csrf-token': CSRF},
      body: JSON.stringify({ pageSize: PAGE_SIZE, offset: (page-1)*PAGE_SIZE, sortingKey: 'created_at', sortingOrder: 'desc', filterValues })
    });
  } catch (e) {
    commentsMessage(`<p>Couldn't load comments — network error.</p><button class="btn btn-secondary btn-sm" onclick="loadComments(${page})">Retry</button>`);
    return;
  }
  if (resp.status === 401) { window.location.href = '/admin/login'; return; }
  if (resp.status === 403) { commentsMessage('<p>You no longer have access to this prototype’s comments.</p>'); return; }
  if (!resp.ok) {
    commentsMessage(`<p>Couldn't load comments (HTTP ${resp.status}).</p><button class="btn btn-secondary btn-sm" onclick="loadComments(${page})">Retry</button>`);
    return;
  }
  const {data, totalCount, openCount} = await resp.json();
  document.getElementById('stat-comments').textContent = openCount;

  // Stash per-comment screenshot metadata so openShot() can look it up by id.
  data.forEach(r => {
    if (r.hasScreenshot) {
      shotMeta[r.id] = {
        thumb: r.screenshot_thumb || null,
        xPct: r.screenshot_x_pct, yPct: r.screenshot_y_pct,
        label: r.element_label || r.comment || 'Comment',
        comment: r.comment || '',
        email: r.email || '',
        tag: r.tag || null,
        createdAt: r.created_at || null,
        elementLabel: r.element_label || null,
      };
    }
  });

  if (!data.length) {
    if (commentFiltersActive()) {
      commentsMessage('<p>No comments match these filters.</p><button class="btn btn-secondary btn-sm" onclick="clearCommentFilters()">Show all comments</button>');
    } else {
      commentsMessage('<svg xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24" stroke="currentColor"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="1.5" d="M8 12h.01M12 12h.01M16 12h.01M21 12c0 4.418-4.03 8-9 8a9.863 9.863 0 01-4.255-.949L3 20l1.395-3.72C3.512 15.042 3 13.574 3 12c0-4.418 4.03-8 9-8s9 3.582 9 8z"/></svg><p>No comments yet</p>');
    }
    return;
  }
  const tbody = document.getElementById('comments-body');
  tbody.innerHTML = data.map(r => {
    const replyCount = r.replies ? r.replies.length : 0;
    const replyBadge = replyCount > 0
      ? `<button type="button" class="reply-badge" onclick="toggleReplies('${r.id}')">${replyCount} ${replyCount === 1 ? 'reply' : 'replies'}</button>`
      : '';

    const replyRows = (r.replies || []).map(rep => `
      <tr class="reply-row" id="reply-row-${rep.id}">
        <td class="nowrap">${esc(rep.email)}</td>
        <td colspan="3"></td>
        <td class="comment-text">${esc(rep.comment)}</td>
        <td class="ts">${fmtDate(rep.created_at)}</td>
        <td class="nowrap">
          ${IS_ADMIN ? `<button class="btn btn-danger btn-xs" onclick="deleteComment('${rep.id}')">Delete</button>` : ''}
        </td>
      </tr>
    `).join('');

    const resolveBtn = IS_ADMIN
      ? (r.resolved_at
        ? `<button class="btn btn-secondary btn-xs" onclick="setResolution('${r.id}', 'reopen')">Reopen</button>`
        : `<button class="btn btn-secondary btn-xs" onclick="setResolution('${r.id}', 'resolve')">Resolve</button>`)
      : '';

    return `
      <tr id="comment-row-${r.id}">
        <td class="nowrap">${esc(r.email)}</td>
        <td><span class="badge badge-${r.type}">${r.type}</span></td>
        <td>${tagBadge(r.tag)} ${statusBadge(r)}</td>
        <td>${r.element_label ? `<strong>${esc(r.element_label)}</strong><br><span class="selector" title="${esc(r.element_selector||'')}">${esc(r.element_selector||'')}</span>` : '<span class="muted">—</span>'}</td>
        <td class="comment-text">${esc(r.comment)}${replyBadge}</td>
        <td class="ts">${fmtDate(r.created_at)}</td>
        <td>
          <span class="row-actions">
            <a class="btn btn-secondary btn-xs" href="${threadUrl(r.id)}" target="_blank" rel="noopener">Open thread</a>
            <button class="btn btn-secondary btn-xs" onclick="copyThreadLink('${r.id}')" aria-label="Copy thread link">Copy link</button>
            ${r.hasScreenshot ? `<button class="btn btn-secondary shot-btn" title="View screenshot" aria-label="View screenshot" onclick="openShot('${r.id}')">📷</button>` : ''}
            <button class="btn btn-secondary btn-xs" onclick="toggleReplyForm('${r.id}')">Reply</button>
            ${resolveBtn}
            ${IS_ADMIN ? `<button class="btn btn-danger btn-xs" onclick="deleteComment('${r.id}')">Delete</button>` : ''}
          </span>
        </td>
      </tr>
      ${replyRows}
      <tr class="reply-form-row" id="reply-form-${r.id}" ${replyDrafts[r.id] != null ? '' : 'hidden'}>
        <td colspan="7">
          <form class="reply-form" onsubmit="submitReply(event, '${r.id}')">
            <textarea class="input" rows="2" placeholder="Write a reply…" aria-label="Reply" oninput="replyDrafts['${r.id}']=this.value"
              onkeydown="if((event.metaKey||event.ctrlKey)&&event.key==='Enter'){event.preventDefault();this.form.requestSubmit();}">${esc(replyDrafts[r.id] || '')}</textarea>
            <span class="row-actions">
              <button type="submit" class="btn btn-primary btn-xs">Post reply</button>
              <button type="button" class="btn btn-secondary btn-xs" onclick="toggleReplyForm('${r.id}', true)">Cancel</button>
            </span>
          </form>
        </td>
      </tr>
    `;
  }).join('');
  renderPager('comments-pager', 'comments-info', totalCount, page, 'loadComments');
}

function toggleReplyForm(id, cancel) {
  const row = document.getElementById('reply-form-' + id);
  if (!row) return;
  if (cancel) {
    const ta = row.querySelector('textarea');
    if (ta.value.trim() && !confirm('Discard this reply?')) return;
    delete replyDrafts[id];
    ta.value = '';
    row.hidden = true;
    return;
  }
  row.hidden = !row.hidden;
  if (!row.hidden) {
    if (replyDrafts[id] == null) replyDrafts[id] = '';
    row.querySelector('textarea').focus();
  }
}

async function submitReply(ev, id) {
  ev.preventDefault();
  const ta = ev.target.querySelector('textarea');
  const text = ta.value.trim();
  if (!text) return;
  const btn = ev.target.querySelector('button[type=submit]');
  btn.disabled = true;
  try {
    const resp = await fetch(`${PBASE}/comments/${encodeURIComponent(id)}/replies`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'x-csrf-token': CSRF },
      body: JSON.stringify({ text }),
    });
    if (resp.status === 401) { showToast('Your session expired — sign in again. Your reply is kept on this page.', true); return; }
    if (!resp.ok) {
      const j = await resp.json().catch(() => ({}));
      showToast(j.error || `Reply failed (HTTP ${resp.status}).`, true);
      return;
    }
    delete replyDrafts[id];
    showToast('Reply posted.');
    loadComments(commentsPage);
  } catch (e) {
    showToast('Reply failed — network error. Your text is kept.', true);
  } finally {
    btn.disabled = false;
  }
}

async function setResolution(id, action) {
  const resp = await fetch(`${PBASE}/comments/${encodeURIComponent(id)}/resolution`, {
    method: 'PUT', headers: { 'Content-Type': 'application/json', 'x-csrf-token': CSRF },
    body: JSON.stringify({ action }),
  }).catch(() => null);
  if (!resp) { showToast('Network error.', true); return; }
  if (resp.status === 401) { location.href = '/admin/login'; return; }
  if (!resp.ok) {
    const j = await resp.json().catch(() => ({}));
    showToast(j.error || `Update failed (HTTP ${resp.status}).`, true);
    return;
  }
  showToast(action === 'resolve' ? 'Marked resolved.' : 'Reopened.');
  loadComments(commentsPage);
}

document.getElementById('state-filter').addEventListener('change', e => {
  commentState = e.target.value;
  loadComments(1);
});

document.getElementById('type-filter').addEventListener('change', e => {
  commentType = e.target.value;
  loadComments(1);
});

document.getElementById('comments-version-filter').addEventListener('change', e => {
  commentVersion = e.target.value;
  loadComments(1);
});

// Populate a <select> with the prototype's versions (newest-first). Idempotent per element.
async function populateVersionSelect(selectId) {
  const sel = document.getElementById(selectId);
  if (!sel || sel.dataset.populated === '1') return;
  try {
    const resp = await fetch(PBASE + '/versions');
    if (!resp.ok) return;
    const rows = await resp.json();
    rows.forEach(v => {
      const opt = document.createElement('option');
      opt.value = v.version;
      opt.textContent = 'v' + v.version + (v.isCurrent ? ' (live)' : '');
      sel.appendChild(opt);
    });
    sel.dataset.populated = '1';
  } catch (e) { /* ignore */ }
}
populateVersionSelect('comments-version-filter');

// Access Log
let logPage = 1;

async function loadLog(page) {
  logPage = page;
  const resp = await fetch(PBASE + '/access-log', {
    method: 'POST', headers: {'Content-Type':'application/json', 'x-csrf-token': CSRF},
    body: JSON.stringify({ pageSize: PAGE_SIZE, offset: (page-1)*PAGE_SIZE })
  });
  const {data, totalCount} = await resp.json();
  document.getElementById('stat-views').textContent = totalCount;

  const tbody = document.getElementById('log-body');
  if (!data.length) {
    tbody.innerHTML = `<tr><td colspan="3"><div class="empty-state"><svg xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24" stroke="currentColor"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="1.5" d="M15 12a3 3 0 11-6 0 3 3 0 016 0z"/><path stroke-linecap="round" stroke-linejoin="round" stroke-width="1.5" d="M2.458 12C3.732 7.943 7.523 5 12 5c4.478 0 8.268 2.943 9.542 7-1.274 4.057-5.064 7-9.542 7-4.477 0-8.268-2.943-9.542-7z"/></svg><p>No views yet</p></div></td></tr>`;
    document.getElementById('log-pagination').hidden = true;
    return;
  }
  tbody.innerHTML = data.map(r => `
    <tr>
      <td class="nowrap">${esc(r.email)}</td>
      <td class="ts">${fmtDate(r.opened_at)}</td>
      <td class="ua-cell" title="${esc(r.user_agent||'')}">${esc(r.user_agent||'—')}</td>
    </tr>
  `).join('');
  renderPager('log-pager', 'log-info', totalCount, page, 'loadLog');
}

async function loadAllowlistCount() {
  const resp = await fetch(PBASE + '/allowlist-count');
  if (resp.ok) {
    const { count } = await resp.json();
    document.getElementById('stat-allowlist').textContent = count;
  }
}

function deleteProto() {
  showModal(
    'Delete this prototype?',
    'This prototype and all of its data — comments, versions and access logs — will be permanently deleted. This cannot be undone.',
    async () => {
      const resp = await fetch(PBASE, { method: 'DELETE', headers: { 'x-csrf-token': CSRF, 'x-expected-org': ORG_ID }, credentials: 'include' });
      if (resp.status === 401) { location.href = '/admin/login'; return; }
      if (resp.status === 403) { toast('You do not have permission to delete this prototype.', 'error'); return; }
      if (!resp.ok && resp.status !== 404) { toast('Delete failed (HTTP ' + resp.status + ').', 'error'); return; }
      location.href = BASE + '/prototypes';
    },
    { confirmLabel: 'Delete prototype' }
  );
}

// Role gating (Task 6 capability matrix): a viewer can read + comment but cannot
// upload/publish/manage, moderate others' comments, or edit explanations. Hide
// the admin-only controls from the page rendered for a viewer. The server still
// enforces every rule — this is UX, not the security boundary.
(function gateViewerUI() {
  if (ORG_ROLE === 'admin') return;
  const hide = (sel) => document.querySelectorAll(sel).forEach(el => { el.hidden = true; });
  // Settings: read-only for viewers.
  const form = document.getElementById('settings-form'); if (form) form.hidden = true;
  const dz = document.getElementById('danger-zone'); if (dz) dz.hidden = true;
  const vn = document.getElementById('settings-viewer-note'); if (vn) vn.hidden = false;
  // Reviewer-invitation management is admin-only; viewers may still see the
  // status table (loaded below) but not the create/lifecycle controls.
  const ric = document.getElementById('ri-admin-controls'); if (ric) ric.hidden = true;
  // Comment moderation + clear-all are admin-only.
  hide('[onclick^="clearAllComments"]');
  // Version upload form is already admin-gated by data-org-role below.
})();

loadComments(1);
loadLog(1);
loadAllowlistCount();
loadReviewerInvitations();
loadAutoAllowed();

// Live, read-only org-members list ("Automatically allowed"). Fetched from org
// management so it always reflects current membership (not a page snapshot).
async function loadAutoAllowed(){
  const box=document.getElementById('auto-allowed');
  if(!box) return;
  try{
    const r=await fetch(`${BASE}/members.json`,{credentials:'include'});
    if(!r.ok){ box.innerHTML='<span class="auto-allowed__empty">Couldn’t load org members.</span>'; return; }
    const { members }=await r.json();
    if(!members || !members.length){ box.innerHTML='<span class="auto-allowed__empty">No org members yet.</span>'; return; }
    box.innerHTML=members.map(m=>`<span class="auto-allowed__chip">${esc(m.email)}<span class="auto-allowed__role">${esc(m.role)}</span></span>`).join('');
  }catch(e){ box.innerHTML='<span class="auto-allowed__empty">Couldn’t load org members.</span>'; }
}

// --- Reviewer invitations (personal links) ---------------------------------
function riRel(iso){
  if(!iso) return '';
  const d=new Date(iso).getTime(), diff=d-Date.now(), abs=Math.abs(diff), day=86400000;
  if(abs<day){ const h=Math.round(abs/3600000)||1; const u=h<=1?'an hour':h+' hours'; return diff<0?u+' ago':'in '+u; }
  const days=Math.round(abs/day); const u=days===1?'a day':days+' days'; return diff<0?u+' ago':'in '+u;
}
function riFmt(iso){ return iso?new Date(iso).toLocaleDateString('en-GB',{day:'2-digit',month:'short',year:'numeric'}):null; }
function riStatusCell(v){
  const label={active:'Active',expired:'Expired',revoked:'Revoked',archived:'Archived'}[v.status]||v.status;
  const cls={active:'badge-accepted',expired:'badge-expired',revoked:'badge-revoked',archived:'badge-revoked'}[v.status]||'';
  let r='',date='';
  if(v.status==='expired'){ date=riFmt(v.expiresAt); r='Expired '+riRel(v.expiresAt); }
  else if(v.status==='active'){ date=riFmt(v.expiresAt); r='Expires '+riRel(v.expiresAt); }
  else if(v.status==='revoked'){ date=riFmt(v.revokedAt); r='Revoked'; }
  else if(v.status==='archived'){ date=riFmt(v.archivedAt); r='Archived'; }
  return `<span class="badge ${cls}">${esc(label)}</span>`
    + (date?`<div class="status-rel">${esc(r)} · ${esc(date)}</div>`:'');
}
async function loadReviewerInvitations(){
  const body=document.getElementById('ri-body');
  try{
    const r=await fetch(RI_BASE,{credentials:'include'});
    if(!r.ok){ body.innerHTML='<tr><td colspan="5" class="text-danger">Could not load invitations.</td></tr>'; return; }
    const { invitations }=await r.json();
    if(!invitations.length){ body.innerHTML='<tr><td colspan="5" class="text-muted">No reviewer invitations yet.</td></tr>'; return; }
    body.innerHTML=invitations.map(v=>{
      const opened=v.firstOpenedAt?riFmt(v.firstOpenedAt):'<span class="muted">Never opened</span>';
      const active=v.lastActivityAt?riFmt(v.lastActivityAt):'<span class="muted">—</span>';
      let actions='';
      if(IS_ADMIN){
        const rev=v.rowRevision;
        if(v.status==='active'){
          actions=`<button class="btn btn-secondary btn-sm" onclick="riCopy('${esc(v.id)}')">Copy</button>
            <button class="btn btn-secondary btn-sm" onclick="riExtend('${esc(v.id)}',${rev})">Extend</button>
            <button class="btn btn-secondary btn-sm" onclick="riReplace('${esc(v.id)}',${rev})">Replace</button>
            <button class="btn btn-danger btn-sm" onclick="riRevoke('${esc(v.id)}',${rev})">Revoke</button>`;
        } else if(v.status==='expired'){
          actions=`<button class="btn btn-secondary btn-sm" onclick="riExtend('${esc(v.id)}',${rev})">Extend</button>
            <button class="btn btn-danger btn-sm" onclick="riRevoke('${esc(v.id)}',${rev})">Revoke</button>`;
        } else { // revoked or archived
          actions=`<button class="btn btn-secondary btn-sm" onclick="riReissue('${esc(v.id)}',${rev})">Reissue</button>`;
        }
      }
      return `<tr id="ri-${esc(v.id)}">
        <td>${esc(v.email)}</td>
        <td>${riStatusCell(v)}</td>
        <td>${opened}</td>
        <td>${active}</td>
        <td><div class="row-actions">${actions}</div></td>
      </tr>`;
    }).join('');
  }catch(e){ body.innerHTML='<tr><td colspan="5" class="text-danger">Could not load invitations.</td></tr>'; }
}
function riShowLink(link,label){
  document.getElementById('ri-link-label').textContent=label||'Invitation link (copy and send it yourself)';
  document.getElementById('ri-link-value').value=link;
  document.getElementById('ri-link-box').hidden=false;
}
function riCopyToClipboard(){
  const el=document.getElementById('ri-link-value'); el.select();
  navigator.clipboard.writeText(el.value).catch(()=>{});
}
async function riPost(url,body){
  const r=await fetch(url,{method:'POST',headers:{'Content-Type':'application/json','x-csrf-token':CSRF,'x-expected-org':ORG_ID},
    credentials:'include',body:JSON.stringify({...(body||{}),expectedOrgId:ORG_ID})});
  const data=await r.json().catch(()=>({}));
  return { ok:r.ok, status:r.status, data };
}
async function riCreate(){
  const email=document.getElementById('ri-email').value.trim();
  const days=parseInt(document.getElementById('ri-days').value,10);
  const msg=document.getElementById('ri-msg'); msg.textContent=''; msg.className='inline-msg';
  if(!email){ msg.textContent='Enter an email.'; msg.className='inline-msg is-err'; return; }
  const { ok,data }=await riPost(RI_BASE,{email,windowDays:(days>0?days:undefined)});
  if(!ok){ msg.textContent=data.error||'Failed.'; msg.className='inline-msg is-err'; return; }
  if(data.link){ riShowLink(data.link); msg.textContent='Invitation ready.'; msg.className='inline-msg is-ok'; }
  else { msg.textContent='This reviewer already has an active invitation — use Copy in the table.'; msg.className='inline-msg is-warn'; }
  document.getElementById('ri-email').value='';
  loadReviewerInvitations();
}
async function riCopy(id){
  const { ok,data }=await riPost(RI_BASE+'/'+id+'/copy',{});
  if(!ok){ alert(data.error||'Could not copy link.'); return; }
  riShowLink(data.link,'Invitation link (unchanged — existing sessions still valid)');
}
async function riExtend(id,rev){
  const { ok,data }=await riPost(RI_BASE+'/'+id+'/extend',{expectedRevision:rev});
  if(!ok){ alert(data.error||'Could not extend.'); }
  loadReviewerInvitations();
}
async function riReplace(id,rev){
  if(!confirm('Replace this link? The old link and any sessions opened with it stop working immediately.')) return;
  const { ok,data }=await riPost(RI_BASE+'/'+id+'/replace',{expectedRevision:rev});
  if(!ok){ alert(data.error||'Could not replace.'); loadReviewerInvitations(); return; }
  riShowLink(data.link,'New invitation link (old link now invalid)');
  loadReviewerInvitations();
}
async function riRevoke(id,rev){
  if(!confirm('Revoke this invitation? Its link and sessions stop working. Comments and history are kept.')) return;
  const { ok,data }=await riPost(RI_BASE+'/'+id+'/revoke',{expectedRevision:rev});
  if(!ok){ alert(data.error||'Could not revoke.'); }
  loadReviewerInvitations();
}
async function riReissue(id,rev){
  if(!confirm('Issue a brand-new link for this reviewer? The old credential never reactivates.')) return;
  const { ok,data }=await riPost(RI_BASE+'/'+id+'/reissue',{expectedRevision:rev});
  if(!ok){ alert(data.error||'Could not reissue.'); loadReviewerInvitations(); return; }
  riShowLink(data.link,'New invitation link');
  loadReviewerInvitations();
}

// Funnels
let funnelsLoaded = false;

function fmtDuration(ms) {
  const s = Math.round(ms / 1000);
  if (s < 60) return s + 's';
  return Math.floor(s / 60) + 'm ' + String(s % 60).padStart(2, '0') + 's';
}

function renderFunnelTable(data, uniqueOnly) {
  const body = document.getElementById('funnel-body');
  if (!data.funnel.length) {
    body.innerHTML = '<tr><td colspan="4" class="tbl-empty">No pages tracked yet.</td></tr>';
    return;
  }
  const maxSessions = data.funnel[0].sessions || 1;
  body.innerHTML = data.funnel.map((row, i) => {
    const count = uniqueOnly
      ? new Set(data.journeys.filter(j => j.pages.includes(row.page)).map(j => j.email)).size
      : row.sessions;
    const pct = maxSessions ? Math.round(count / maxSessions * 100) : 0;
    const dropClass = row.dropPct > 30 ? 'text-danger' : 'text-muted';
    return `<tr>
      <td><code class="text-xs">${esc(row.page)}</code></td>
      <td>${count}</td>
      <td>
        <div class="funnel-bar-cell">
          <div class="funnel-bar" data-pct="${pct}"></div>
          <span>${pct}%</span>
        </div>
      </td>
      <td class="${i === 0 ? 'muted' : dropClass}">${i === 0 ? '—' : row.dropPct + '%'}</td>
    </tr>`;
  }).join('');
  // Bar width is data-driven, so it's set as a runtime property, not markup.
  body.querySelectorAll('.funnel-bar').forEach(bar => { bar.style.width = bar.dataset.pct + '%'; });
}

function renderFunnels(data) {
  document.getElementById('funnels-loading').hidden = true;
  if (!data.funnel.length && !data.journeys.length) {
    document.getElementById('funnels-empty').hidden = false;
    return;
  }
  const content = document.getElementById('funnels-content');
  content.hidden = false;

  renderFunnelTable(data, false);
  document.getElementById('funnel-unique').addEventListener('change', e => {
    renderFunnelTable(data, e.target.checked);
  });

  // Journeys
  const jList = document.getElementById('journeys-list');
  if (!data.journeys.length) {
    jList.innerHTML = '<p class="note-line">No sessions recorded yet.</p>';
  } else {
    jList.innerHTML = data.journeys.map(j => {
      const pages = j.pages.map(p => `<code class="page-chip">${esc(p)}</code>`).join(' <span class="journey__arrow">→</span> ');
      const pin = j.hadComment ? ' <span title="Had comment">📌</span>' : '';
      const ts = new Date(j.startedAt).toLocaleString('en-GB', { day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit' });
      return `<div class="journey">
        <span class="journey__email">${esc(j.email)}</span>
        <span class="journey__time">${ts}</span>
        <span class="journey__pages">${pages}${pin}</span>
      </div>`;
    }).join('');
  }

  // Time on page
  const tBody = document.getElementById('time-body');
  if (!data.timeOnPage.length) {
    tBody.innerHTML = '<tr><td colspan="3" class="tbl-empty">Not enough data yet.</td></tr>';
  } else {
    tBody.innerHTML = data.timeOnPage.map(r => `
      <tr>
        <td><code class="text-xs">${esc(r.page)}</code></td>
        <td>${fmtDuration(r.medianMs)}</td>
        <td>${r.visits}</td>
      </tr>
    `).join('');
  }
}

async function deleteComment(commentId) {
  showModal(
    'Delete comment?',
    'This comment will be permanently removed and cannot be recovered.',
    async () => {
      // Invariant: check the response status BEFORE removing the visible row, and
      // distinguish 401 / 403 / 404 / 409 so the UI never hides a row the server
      // refused to delete.
      const resp = await fetch(PBASE + '/comments/' + commentId, { method: 'DELETE', headers: { 'x-csrf-token': CSRF, 'x-expected-org': ORG_ID }, credentials: 'include' });
      if (resp.status === 401) { location.href = '/admin/login'; return; }
      if (resp.status === 403) { toast('You do not have permission to delete this comment.', 'error'); return; }
      if (resp.status === 404) { toast('That comment no longer exists.', 'error'); loadComments(commentsPage); return; }
      if (!resp.ok) { toast('Delete failed (HTTP ' + resp.status + ').', 'error'); return; }
      (document.getElementById('comment-row-' + commentId) || document.getElementById('reply-row-' + commentId))?.remove();
      loadComments(commentsPage);
    }
  );
}

async function clearAllComments() {
  showModal(
    'Clear all comments?',
    'Every comment on this prototype will be permanently deleted. This cannot be undone.',
    async () => {
      const resp = await fetch(PBASE + '/comments', { method: 'DELETE', headers: { 'x-csrf-token': CSRF, 'x-expected-org': ORG_ID }, credentials: 'include' });
      if (resp.status === 401) { location.href = '/admin/login'; return; }
      if (resp.status === 403) { toast('You do not have permission to clear comments.', 'error'); return; }
      if (!resp.ok && resp.status !== 404) { toast('Failed (HTTP ' + resp.status + ').', 'error'); return; }
      loadComments(1);
    }
  );
}

let _modalCallback = null;
const MODAL_ICON = {
  danger: { cls: 'modal__icon', svg: '<svg xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24" stroke="currentColor" stroke-width="2"><path stroke-linecap="round" stroke-linejoin="round" d="M12 9v3.75m-9.303 3.376c-.866 1.5.217 3.374 1.948 3.374h14.71c1.73 0 2.813-1.874 1.948-3.374L13.949 3.378c-.866-1.5-3.032-1.5-3.898 0L2.697 16.126zM12 15.75h.007v.008H12v-.008z"/></svg>' },
  primary: { cls: 'modal__icon modal__icon--primary', svg: '<svg xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24" stroke="currentColor" stroke-width="2"><path stroke-linecap="round" stroke-linejoin="round" d="M9 12.75L11.25 15 15 9.75M21 12a9 9 0 11-18 0 9 9 0 0118 0z"/></svg>' },
};

// Styled confirm dialog. opts.danger (default true) picks the red destructive
// treatment; pass {danger:false} for a neutral/affirmative action.
function showModal(title, body, onConfirm, opts = {}) {
  const danger = opts.danger !== false;
  const icon = danger ? MODAL_ICON.danger : MODAL_ICON.primary;
  document.getElementById('modal-title').textContent = title;
  document.getElementById('modal-body').textContent = body;
  const iconEl = document.querySelector('#confirm-modal .modal__icon');
  iconEl.className = icon.cls;
  iconEl.innerHTML = icon.svg;
  const confirmBtn = document.getElementById('modal-confirm');
  confirmBtn.textContent = opts.confirmLabel || (danger ? 'Delete' : 'Confirm');
  confirmBtn.className = danger ? 'btn btn-danger btn-danger-solid' : 'btn btn-primary';
  _modalCallback = onConfirm;
  const el = document.getElementById('confirm-modal');
  el.hidden = false;
  requestAnimationFrame(() => el.classList.add('open'));
}

// Non-blocking styled notification, replacing native alert() calls.
function toast(message, type = 'success') {
  let host = document.getElementById('toast-host');
  if (!host) {
    host = document.createElement('div');
    host.id = 'toast-host';
    host.className = 'toast-host';
    document.body.appendChild(host);
  }
  const t = document.createElement('div');
  t.className = 'toast toast-' + type;
  t.textContent = message;
  host.appendChild(t);
  requestAnimationFrame(() => t.classList.add('show'));
  setTimeout(() => {
    t.classList.remove('show');
    t.addEventListener('transitionend', () => t.remove(), { once: true });
  }, 3200);
}
function closeModal() {
  const el = document.getElementById('confirm-modal');
  el.classList.remove('open');
  el.addEventListener('transitionend', () => { el.hidden = true; }, { once: true });
}
document.getElementById('modal-confirm').addEventListener('click', async () => {
  closeModal();
  if (_modalCallback) await _modalCallback();
  _modalCallback = null;
});

// ── Screenshot lightbox ──
// Opens the saved capture for a comment with the pin drawn on top. Uses the
// inline thumbnail when the backend sent one (small images), otherwise loads
// the full image from the owner/admin-gated route. Pin position is stored as a
// fraction of the captured frame, so we place it as a percentage of the
// rendered image box (works regardless of the display scaling).
function openShot(commentId) {
  const meta = shotMeta[commentId];
  if (!meta) return;
  const backdrop = document.getElementById('shot-modal');
  const img = document.getElementById('shot-img');
  const pin = document.getElementById('shot-pin');
  document.getElementById('shot-caption').textContent = 'Comment';
  pin.hidden = true;

  // Populate the side panel with the comment text, author, tag and timestamp.
  document.getElementById('shot-side-email').textContent = meta.email || '';
  document.getElementById('shot-side-tag').innerHTML = tagBadge(meta.tag);
  const elEl = document.getElementById('shot-side-element');
  if (meta.elementLabel) { elEl.textContent = meta.elementLabel; elEl.hidden = false; }
  else { elEl.hidden = true; }
  const commentEl = document.getElementById('shot-side-comment');
  commentEl.textContent = meta.comment || '(no comment text)';
  commentEl.classList.toggle('is-empty', !meta.comment);
  document.getElementById('shot-side-date').textContent = meta.createdAt ? fmtDate(meta.createdAt) : '';

  const placePin = () => {
    if (meta.xPct == null || meta.yPct == null) { pin.hidden = true; return; }
    // Pin position is data-driven: set as runtime properties.
    pin.style.left = (meta.xPct * 100) + '%';
    pin.style.top = (meta.yPct * 100) + '%';
    pin.hidden = false;
  };

  // Reveal the modal only once the screenshot has loaded, so the lightbox opens
  // straight into the full side-by-side layout instead of flashing a collapsed
  // comment-only box while the image is still fetching. A guard keeps it to a
  // single reveal; a slow/failed image still shows (via onerror / timeout).
  let revealed = false;
  const myToken = ++shotOpenToken;
  const reveal = () => {
    if (revealed || myToken !== shotOpenToken) return;
    revealed = true;
    backdrop.hidden = false;
    requestAnimationFrame(() => backdrop.classList.add('open'));
  };
  img.onload = () => { placePin(); reveal(); };
  img.onerror = () => {
    document.getElementById('shot-caption').textContent = 'Comment — image unavailable';
    reveal();
  };
  // Prefer the inline thumbnail; fall back to the gated full-image route.
  img.src = meta.thumb || (PBASE + '/comments/' + commentId + '/screenshot');
  // A cached / data-URL image can be decoded synchronously, so `load` may have
  // already fired (or won't) — place the pin and reveal immediately in that case.
  if (img.complete && img.naturalWidth > 0) { placePin(); reveal(); }
  // Safety net: never leave the admin staring at nothing if the image hangs.
  setTimeout(reveal, 4000);
}
function closeShot() {
  shotOpenToken++; // invalidate any pending reveal from the open we're closing
  const el = document.getElementById('shot-modal');
  el.classList.remove('open');
  el.addEventListener('transitionend', () => {
    el.hidden = true;
    document.getElementById('shot-img').src = '';
  }, { once: true });
}

async function loadFunnels() {
  if (funnelsLoaded) return;
  try {
    const resp = await fetch(PBASE + '/funnels');
    if (!resp.ok) throw new Error('HTTP ' + resp.status);
    renderFunnels(await resp.json());
    funnelsLoaded = true;
  } catch (e) {
    document.getElementById('funnels-loading').textContent = 'Failed to load. Click Funnels tab to retry.';
  }
}

// Explanations tab
let explanationsLoaded = false;
let adminExplanations = [];
let explVersion = '';

document.getElementById('explanations-version').addEventListener('change', e => {
  explVersion = e.target.value;
  explanationsLoaded = false;
  loadExplanations();
});

async function loadExplanations() {
  populateVersionSelect('explanations-version');
  if (explanationsLoaded) return;
  try {
    const resp = await fetch(PBASE + '/explanations' + (explVersion ? '?version=' + explVersion : ''));
    if (!resp.ok) throw new Error('HTTP ' + resp.status);
    adminExplanations = await resp.json();
    renderExplanations();
    explanationsLoaded = true;
  } catch (e) {
    document.getElementById('explanations-body').innerHTML =
      `<tr><td colspan="4" class="tbl-empty">Failed to load explanations.</td></tr>`;
  }
}

function renderExplanations() {
  const tbody = document.getElementById('explanations-body');
  if (!adminExplanations.length) {
    tbody.innerHTML = `<tr><td colspan="4">
      <div class="empty-state">
        <svg xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24" stroke="currentColor"><circle cx="12" cy="12" r="10" stroke-width="1.5"/><line x1="12" y1="8" x2="12" y2="12" stroke-width="1.5"/><line x1="12" y1="16" x2="12.01" y2="16" stroke-width="1.5"/></svg>
        <p>No explanations yet. Open the prototype in Explain mode to add some.</p>
      </div>
    </td></tr>`;
    return;
  }
  tbody.innerHTML = adminExplanations.map(ex => `
    <tr id="exp-row-${ex.id}">
      <td><span class="selector" title="${esc(ex.element_selector)}">${esc(ex.element_selector)}</span></td>
      <td class="comment-text">${esc(ex.body.length > 80 ? ex.body.slice(0, 80) + '…' : ex.body)}</td>
      <td class="ts">${esc(ex.page_url || '—')}</td>
      <td class="nowrap"><span class="row-actions">
        ${IS_ADMIN ? `<button class="btn btn-secondary btn-xs" onclick="editExplanation('${ex.id}')">Edit</button>
        <button class="btn btn-danger btn-xs" onclick="deleteExplanation('${ex.id}')">Delete</button>` : ''}
      </span></td>
    </tr>
    <tr id="exp-edit-row-${ex.id}" hidden>
      <td colspan="4" class="edit-cell">
        <textarea class="input" id="exp-edit-ta-${ex.id}" rows="4">${esc(ex.body)}</textarea>
        <div class="row-actions">
          <button class="btn btn-primary btn-sm" onclick="saveExplanationEdit('${ex.id}')">Save</button>
          <button class="btn btn-secondary btn-sm" onclick="cancelExplanationEdit('${ex.id}')">Cancel</button>
        </div>
      </td>
    </tr>
  `).join('');
}

function editExplanation(id) {
  document.getElementById('exp-edit-row-' + id).hidden = false;
  document.getElementById('exp-row-' + id).hidden = true;
}

function cancelExplanationEdit(id) {
  document.getElementById('exp-edit-row-' + id).hidden = true;
  document.getElementById('exp-row-' + id).hidden = false;
}

async function saveExplanationEdit(id) {
  const body = document.getElementById('exp-edit-ta-' + id).value.trim();
  if (!body) return;
  const resp = await fetch('/api/explanations/' + id, {
    method: 'PATCH', headers: { 'Content-Type': 'application/json', 'x-csrf-token': CSRF },
    body: JSON.stringify({ body }),
  });
  if (!resp.ok) {
    toast('Failed to save. Please try again.', 'error');
    return;
  }
  const idx = adminExplanations.findIndex(e => e.id === id);
  if (idx !== -1) adminExplanations[idx].body = body;
  renderExplanations();
  toast('Explanation saved.');
}

function deleteExplanation(id) {
  const ex = adminExplanations.find(e => e.id === id);
  const selector = ex ? ex.element_selector : '';
  showModal(
    'Delete explanation?',
    `The explanation for "${selector}" will be permanently removed.`,
    async () => {
      const resp = await fetch('/api/explanations/' + id, { method: 'DELETE', headers: { 'x-csrf-token': CSRF }, credentials: 'include' });
      if (resp.status === 403) { toast('Only admins can delete explanations.', 'error'); return; }
      if (!resp.ok && resp.status !== 404) { toast('Delete failed (HTTP ' + resp.status + ').', 'error'); return; }
      adminExplanations = adminExplanations.filter(e => e.id !== id);
      renderExplanations();
    }
  );
}

function toggleReplies(parentId) {
  const parent = document.getElementById('comment-row-' + parentId);
  if (!parent) return;
  let el = parent.nextElementSibling;
  while (el && el.classList.contains('reply-row')) {
    el.hidden = !el.hidden;
    el = el.nextElementSibling;
  }
}

// Versions tab
let versionsLoaded = false;

// Reveal the upload form only for admins (data-org-role rendered server-side).
(function () {
  const form = document.getElementById('version-upload-form');
  if (form && form.dataset.orgRole === 'admin') form.hidden = false;
})();

document.getElementById('version-file')?.addEventListener('change', (e) => {
  const f = e.target.files[0];
  document.getElementById('version-file-name').textContent = f ? f.name : 'No file selected';
  document.getElementById('version-upload-msg').textContent = '';
});

document.getElementById('version-upload-btn')?.addEventListener('click', async () => {
  const fileInput = document.getElementById('version-file');
  const f = fileInput.files[0];
  const msg = document.getElementById('version-upload-msg');
  if (!f) { msg.textContent = 'Choose a file first.'; return; }
  msg.textContent = '';
  const fd = new FormData();
  fd.append('file', f);
  fd.append('note', document.getElementById('version-note').value || '');
  const resp = await fetch(PBASE + '/versions',
    { method: 'POST', headers: { 'x-csrf-token': CSRF }, body: fd, credentials: 'include' });
  if (resp.status === 201) {
    fileInput.value = '';
    document.getElementById('version-file-name').textContent = 'No file selected';
    document.getElementById('version-note').value = '';
    versionsLoaded = false; await loadVersions();
    toast('New version uploaded as a draft.');
  } else {
    const e = await resp.json().catch(() => ({}));
    msg.textContent = e.error || ('HTTP ' + resp.status);
  }
});

function publishVersion(n) {
  showModal(
    'Make v' + n + ' live?',
    'Version ' + n + ' will become the live version shown to all reviewers. Earlier versions stay available in the history.',
    async () => {
      const resp = await fetch(PBASE + '/publish',
        { method: 'POST', headers: { 'Content-Type': 'application/json', 'x-csrf-token': CSRF },
          body: JSON.stringify({ version: n }), credentials: 'include' });
      if (resp.ok) { versionsLoaded = false; await loadVersions(); toast('v' + n + ' is now live.'); }
      else toast('Could not publish v' + n + ' (HTTP ' + resp.status + ').', 'error');
    },
    { danger: false, confirmLabel: 'Make live' }
  );
}

async function loadVersions() {
  if (versionsLoaded) return;
  try {
    const resp = await fetch(PBASE + '/versions');
    if (!resp.ok) throw new Error('HTTP ' + resp.status);
    const rows = await resp.json();
    const tbody = document.getElementById('versions-body');
    if (!rows.length) {
      tbody.innerHTML = `<tr><td colspan="5" class="tbl-empty">No versions yet.</td></tr>`;
      versionsLoaded = true;
      return;
    }
    tbody.innerHTML = rows.map(v => {
      const badge = v.isCurrent
        ? '<span class="badge badge-general">live</span>'
        : v.isDraft
          ? '<span class="badge badge-element">draft</span>'
          : '<span class="badge badge-other">published</span>';
      const canPreview = IS_ADMIN || !v.isDraft;
      const preview = canPreview
        ? `<a class="btn btn-secondary btn-xs" href="${PBASE}/preview?version=${v.version}" target="_blank" rel="noopener">Preview</a>` : '';
      const publish = (IS_ADMIN && !v.isCurrent)
        ? `<button class="btn btn-secondary btn-xs" onclick="publishVersion(${v.version})">${v.isDraft ? 'Publish' : 'Set live'}</button>` : '';
      const action = `<span class="row-actions">${preview}${publish}</span>`;
      return `<tr>
        <td><strong>v${v.version}</strong></td>
        <td>${badge}</td>
        <td class="comment-text">${esc(v.note || '—')}</td>
        <td class="ts">${fmtDate(v.createdAt)}</td>
        <td>${action}</td>
      </tr>`;
    }).join('');
    versionsLoaded = true;
  } catch (e) {
    document.getElementById('versions-body').innerHTML =
      `<tr><td colspan="5" class="tbl-empty">Failed to load versions.</td></tr>`;
  }
}

// --- Review brief editor --------------------------------------------------
const STARTER_OUTLINE = `## About this prototype
We are exploring a simpler way to configure a campaign.

## Goal of this review
Can you complete setup without needing an explanation from the team?

## Please focus on
- Try creating a campaign and enabling advanced delivery.
- Tell us which labels or steps are unclear.
- Leave feedback where you get stuck.

## Out of scope / known limitations
Visual polish and live data are not part of this review. Some buttons are placeholders.`;

let briefTabInit = false;
let briefState = { version: null, draftRevision: 0, bindingRevision: 0, publishedRevisionId: null };

async function initBriefTab() {
  if (!IS_ADMIN) {
    document.getElementById('brief-readonly').hidden = false;
    return;
  }
  if (briefTabInit) return;
  briefTabInit = true;
  // Populate the version selector from the versions list.
  let rows = [];
  try { rows = await (await fetch(PBASE + '/versions')).json(); } catch { /* leave empty */ }
  const sel = document.getElementById('brief-version');
  sel.innerHTML = rows.map(v => {
    const label = v.isCurrent ? 'live' : (v.isDraft ? 'draft' : 'published');
    return `<option value="${v.version}">v${v.version} · ${label}</option>`;
  }).join('') || '<option value="">No versions</option>';
  sel.onchange = loadBrief;
  document.getElementById('brief-body').addEventListener('input', updateBriefCount);
  document.getElementById('brief-outline-btn').onclick = () => {
    const ta = document.getElementById('brief-body');
    if (!ta.value.trim() || confirm('Replace the current body with the starter outline?')) { ta.value = STARTER_OUTLINE; updateBriefCount(); }
  };
  document.getElementById('brief-preview-btn').onclick = previewBrief;
  document.getElementById('brief-save-btn').onclick = () => briefWrite('save');
  document.getElementById('brief-publish-btn').onclick = () => briefWrite('publish');
  document.getElementById('brief-discard-btn').onclick = () => briefWrite('discard');
  document.getElementById('brief-unpublish-btn').onclick = () => briefWrite('unpublish');
  if (rows.length) loadBrief();
}

function briefVersionBase() {
  return `${PBASE}/versions/${encodeURIComponent(briefState.version)}/review-brief`;
}
function updateBriefCount() {
  const bytes = new Blob([document.getElementById('brief-body').value]).size;
  const el = document.getElementById('brief-bodycount');
  el.textContent = `${bytes} / 20480 bytes`;
  el.classList.toggle('is-over', bytes > 20480);
}

async function loadBrief() {
  const sel = document.getElementById('brief-version');
  briefState.version = sel.value;
  if (!briefState.version) return;
  document.getElementById('brief-editor').hidden = false;
  document.getElementById('brief-preview').hidden = true;
  try {
    const data = await (await fetch(briefVersionBase())).json();
    briefState.draftRevision = data.draftRevision;
    briefState.bindingRevision = data.bindingRevision;
    briefState.publishedRevisionId = data.publishedRevisionId;
    document.getElementById('brief-heading').value = data.draft.heading || '';
    document.getElementById('brief-body').value = data.draft.body || '';
    updateBriefCount();
    const pub = data.published;
    document.getElementById('brief-unpublish-btn').hidden = !data.publishedRevisionId;
    document.getElementById('brief-published-note').textContent = pub
      ? `Published: revision ${pub.revisionId.slice(0, 8)}… (updated ${fmtDate(pub.createdAt)}). Reviewers of v${data.version} see this.`
      : 'No published brief on this version yet.';
    document.getElementById('brief-status').textContent = '';
  } catch (e) {
    document.getElementById('brief-status').textContent = 'Failed to load brief.';
  }
}

async function previewBrief() {
  try {
    const r = await fetch(briefVersionBase() + '/preview', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-csrf-token': CSRF, 'x-expected-org': ORG_ID },
      credentials: 'include',
      body: JSON.stringify({ heading: document.getElementById('brief-heading').value, body: document.getElementById('brief-body').value }),
    });
    const data = await r.json();
    if (!r.ok) { toast(data.error || 'Preview failed', 'error'); return; }
    const box = document.getElementById('brief-preview');
    box.innerHTML = (data.heading ? `<h3 class="brief-preview__heading">${esc(data.heading)}</h3>` : '') + data.bodyHtml;
    box.hidden = false;
  } catch { toast('Preview failed', 'error'); }
}

async function briefWrite(action) {
  const base = briefVersionBase();
  let method, url, body;
  if (action === 'save') {
    method = 'PUT'; url = base + '/draft';
    body = { heading: document.getElementById('brief-heading').value, body: document.getElementById('brief-body').value, expectedDraftRevision: briefState.draftRevision };
  } else if (action === 'discard') {
    if (!confirm('Discard the unsaved draft for this version?')) return;
    method = 'DELETE'; url = base + '/draft'; body = { expectedDraftRevision: briefState.draftRevision };
  } else if (action === 'publish') {
    method = 'PUT'; url = base + '/publication';
    body = { expectedDraftRevision: briefState.draftRevision, expectedBindingRevision: briefState.bindingRevision };
  } else if (action === 'unpublish') {
    if (!confirm('Remove the published brief from this version? Other versions are unaffected.')) return;
    method = 'DELETE'; url = base + '/publication'; body = { expectedBindingRevision: briefState.bindingRevision };
  }
  try {
    const r = await fetch(url, {
      method,
      headers: { 'Content-Type': 'application/json', 'x-csrf-token': CSRF, 'x-expected-org': ORG_ID },
      credentials: 'include',
      body: JSON.stringify(body),
    });
    const data = await r.json().catch(() => ({}));
    if (r.status === 409) { toast('Changed since you loaded it — reloading.', 'error'); await loadBrief(); return; }
    if (r.status === 422) { toast(data.error || 'Invalid brief', 'error'); return; }
    if (!r.ok) { toast(data.error || 'Action failed', 'error'); return; }
    // Success: the publish response says whether it was a prepare (unpublished version).
    if (action === 'publish') toast(data.prepared ? 'Brief prepared for this version.' : 'Brief published.');
    else if (action === 'save') toast('Draft saved.');
    else if (action === 'discard') toast('Draft discarded.');
    else if (action === 'unpublish') toast('Published brief removed.');
    await loadBrief();
  } catch { toast('Action failed', 'error'); }
}

