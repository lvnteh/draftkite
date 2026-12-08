// public/admin/prototypes.js
// Classic script for admin-prototypes.html: top-level functions are the targets of the
// page's inline onclick handlers. Server data comes from #page-data (JSON).
const PAGE = JSON.parse(document.getElementById('page-data').textContent);
const CSRF = document.querySelector('meta[name=csrf-token]')?.content || '';
const ORG_ID = PAGE.orgId;
const ORG_ROLE = PAGE.orgRole;
const ORGS = PAGE.orgs;
const rows = PAGE.prototypes;
const BASE = `/admin/orgs/${ORG_ID}`;

// Admin-only chrome: reveal the API Tokens + Members links and the Upload button
// only for admins; a viewer sees a read-only list with an "Open" action (Task 6).
(function () {
  if (ORG_ROLE === 'admin') {
    const m = document.getElementById('members-link'); if (m) m.hidden = false;
    const u = document.getElementById('upload-trigger'); if (u) u.hidden = false;
  }
})();

// Org switcher menu
(function () {
  const btn = document.getElementById('org-switch-btn');
  const menu = document.getElementById('org-menu');
  if (!btn || !menu) return;
  function esc2(s){return String(s==null?'':s).replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;');}
  menu.innerHTML = ORGS.map(o => `
    <a href="/admin/orgs/${encodeURIComponent(o.id)}/prototypes" class="org-menu__item${o.id===ORG_ID?' is-current':''}">
      <span>${esc2(o.name)}${o.id===ORG_ID?' ✓':''}<br><span class="org-menu__id">${esc2(o.id)}</span></span>
      <span class="org-menu__role">${esc2(o.role)}</span>
    </a>`).join('') +
    `<a href="/admin/home" class="org-menu__new">+ New organization</a>`;
  btn.addEventListener('click', () => { menu.hidden = !menu.hidden; });
  document.addEventListener('click', (e) => { if (!btn.contains(e.target) && !menu.contains(e.target)) menu.hidden = true; });
})();

function fmtDate(iso) {
  return new Date(iso).toLocaleDateString('en-GB', { day:'2-digit', month:'short', year:'numeric' });
}

function esc(s) {
  return String(s).replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;').replace(/'/g,'&#39;').replace(/`/g,'&#96;');
}

function render() {
  const tbody = document.getElementById('tbody');
  if (!rows.length) {
    tbody.innerHTML = `<tr><td colspan="6">
      <div class="empty-state empty-state--lg">
        <svg xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24" stroke="currentColor"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="1.5" d="M9 12h6m-6 4h6m2 5H7a2 2 0 01-2-2V5a2 2 0 012-2h5.586a1 1 0 01.707.293l5.414 5.414a1 1 0 01.293.707V19a2 2 0 01-2 2z"/></svg>
        <h3>No prototypes yet</h3>
        <p>${ORG_ROLE === 'admin' ? 'Upload your first prototype to get started.' : 'No prototypes have been shared in this organization yet.'}</p>
      </div>
    </td></tr>`;
    return;
  }
  tbody.innerHTML = rows.map(r => `
    <tr onclick="location.href='${BASE}/prototypes/${r.id}'">
      <td><span class="proto-name">${esc(r.name)}</span></td>
      <td><span class="num">${r.allowlist_count}</span></td>
      <td><span class="num">${r.view_count}</span></td>
      <td><span class="num">${r.comment_count}</span></td>
      <td><span class="ts">${fmtDate(r.created_at)}</span></td>
      <td>
        <div class="actions-cell">
          <a class="copy-btn copy-btn--boxed" href="${BASE}/prototypes/${r.id}/open" target="_blank" onclick="event.stopPropagation()">Open</a>
          ${ORG_ROLE === 'admin' ? `<button class="btn btn-danger btn-sm" onclick="event.stopPropagation();del('${r.id}','${esc(r.name)}')">Delete</button>` : ''}
        </div>
      </td>
    </tr>
  `).join('');
}

// Upload panel
function openPanel() {
  // Always open on step 1 with a clean form (the panel is reused after an
  // upload advanced it to the add-reviewers step).
  document.getElementById('proto-name').value = '';
  document.getElementById('proto-file').value = '';
  document.getElementById('file-name').hidden = true;
  document.getElementById('file-zone-label').hidden = false;
  document.getElementById('upload-error').hidden = true;
  showReviewersStep(false);
  const el = document.getElementById('panel-backdrop');
  el.hidden = false;
  requestAnimationFrame(() => el.classList.add('open'));
  document.getElementById('proto-name').focus();
}

function closePanel() {
  const el = document.getElementById('panel-backdrop');
  el.classList.remove('open');
  el.addEventListener('transitionend', () => { el.hidden = true; }, { once: true });
}

document.getElementById('proto-file').addEventListener('change', function() {
  const fn = document.getElementById('file-name');
  const lbl = document.getElementById('file-zone-label');
  if (this.files[0]) {
    fn.textContent = this.files[0].name;
    fn.hidden = false;
    lbl.hidden = true;
  } else {
    fn.hidden = true;
    lbl.hidden = false;
  }
});

const fileZone = document.getElementById('file-zone');
fileZone.addEventListener('dragover', e => { e.preventDefault(); fileZone.classList.add('drag'); });
fileZone.addEventListener('dragleave', () => fileZone.classList.remove('drag'));
fileZone.addEventListener('drop', e => { e.preventDefault(); fileZone.classList.remove('drag'); });

async function submitUpload() {
  const name = document.getElementById('proto-name').value.trim();
  const file = document.getElementById('proto-file').files[0];
  const errorEl = document.getElementById('upload-error');
  const btn = document.getElementById('submit-btn');

  errorEl.hidden = true;

  if (!file) { errorEl.textContent = 'Please select an .html or .md file.'; errorEl.hidden = false; return; }
  if (!name) { errorEl.textContent = 'Please enter a name.'; errorEl.hidden = false; return; }

  const fd = new FormData();
  fd.append('name', name);
  fd.append('file', file);
  fd.append('expectedOrgId', ORG_ID);

  btn.disabled = true;
  btn.innerHTML = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 20 20" fill="currentColor" width="15" height="15"><path fill-rule="evenodd" d="M4 2a1 1 0 011 1v2.101a7.002 7.002 0 0111.601 2.566 1 1 0 11-1.885.666A5.002 5.002 0 005.999 7H9a1 1 0 010 2H4a1 1 0 01-1-1V3a1 1 0 011-1zm.008 9.057a1 1 0 011.276.61A5.002 5.002 0 0014.001 13H11a1 1 0 110-2h5a1 1 0 011 1v5a1 1 0 11-2 0v-2.101a7.002 7.002 0 01-11.601-2.566 1 1 0 01.61-1.276z"/></svg> Uploading…';

  try {
    const resp = await fetch(`${BASE}/prototypes`, { method: 'POST', headers: { Accept: 'application/json', 'x-csrf-token': CSRF, 'x-expected-org': ORG_ID }, body: fd, credentials: 'include' });
    if (!resp.ok) throw new Error('Upload failed');
    const { name: protoName, shareLink, id } = await resp.json();

    // Add row to the table without a reload.
    rows.unshift({ id, name: protoName, share_token: shareLink.split('/p/')[1], created_at: new Date().toISOString(), allowlist_count: 0, view_count: 0, comment_count: 0 });
    render();

    // Advance to step 2: funnel the user to the Sharing/Reviewers workflow on
    // the new prototype's Settings. They can add reviewers there, or skip.
    document.getElementById('upload-success').innerHTML = `<strong>${esc(protoName)}</strong> uploaded.`;
    document.getElementById('add-reviewers-btn').href = `${BASE}/prototypes/${id}#settings`;
    showReviewersStep(true);
  } catch {
    errorEl.textContent = 'Upload failed. Please try again.';
    errorEl.hidden = false;
  } finally {
    btn.disabled = false;
    btn.innerHTML = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 20 20" fill="currentColor" width="15" height="15"><path d="M10 3a1 1 0 01.707.293l4 4a1 1 0 01-1.414 1.414L11 6.414V13a1 1 0 11-2 0V6.414L6.707 8.707a1 1 0 01-1.414-1.414l4-4A1 1 0 0110 3z"/><path d="M3 15a1 1 0 011-1h12a1 1 0 110 2H4a1 1 0 01-1-1z"/></svg> Upload';
  }
}

// Toggle the panel between step 1 (upload form) and step 2 (add-reviewers
// funnel). Step 2 swaps the form + Upload/Cancel for the funnel + Add
// reviewers/Skip actions.
function showReviewersStep(on) {
  document.getElementById('upload-step').hidden = on;
  document.getElementById('reviewers-step').hidden = !on;
  document.getElementById('submit-btn').hidden = on;
  document.getElementById('cancel-btn').hidden = on;
  document.getElementById('add-reviewers-btn').hidden = !on;
  document.getElementById('skip-btn').hidden = !on;
}

// Delete confirm modal
let _modalCallback = null;
function del(id, name) {
  document.getElementById('modal-title').textContent = 'Delete prototype?';
  document.getElementById('modal-body').textContent = `"${name}" and all its data will be permanently deleted. This cannot be undone.`;
  _modalCallback = async () => {
    const resp = await fetch(`${BASE}/prototypes/` + id, { method: 'DELETE', headers: { 'x-csrf-token': CSRF, 'x-expected-org': ORG_ID }, credentials: 'include' });
    if (resp.status === 401) { location.href = '/admin/login'; return; }
    if (resp.status === 403) { alert('You do not have permission to delete this prototype.'); return; }
    if (!resp.ok && resp.status !== 404) { alert('Delete failed (HTTP ' + resp.status + ').'); return; }
    location.reload();
  };
  const el = document.getElementById('confirm-modal');
  el.hidden = false;
  requestAnimationFrame(() => el.classList.add('open'));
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

render();
