// mcp/lib/client.cjs
// HTTP wrapper over the deployed /api/v2 (and v1 fallback reads) surface.
// All methods return parsed JSON or raw bytes. Auth is a static bearer token.
// fetch/FormData/Blob are Node globals (>=18); fetchImpl is injectable for tests.
// Non-2xx responses throw a DraftkiteError carrying .status and the parsed .body.
const DEFAULT_TIMEOUT_MS = 30000;
const DEFAULT_MAX_BYTES = 50 * 1024 * 1024; // 50 MiB response size cap
const crypto = require('crypto');

// A v4-ish UUID for idempotency keys. Each mutation call generates one; the v2
// server stores the outcome under it so a lost response can be reconciled rather
// than blindly retried. (We do not auto-retry writes, so one key per call is
// correct; a caller that re-issues the SAME logical write should pass the same
// key to get replay semantics.)
function uuid() {
  return (crypto.randomUUID && crypto.randomUUID())
    || crypto.randomBytes(16).toString('hex');
}

class DraftkiteError extends Error {
  constructor(message, status, body) {
    super(message);
    this.name = 'DraftkiteError';
    this.status = status;
    this.body = body;
    this.code = (body && body.code) || null;
  }
}

class DraftkiteClient {
  constructor({ baseUrl, token, fetchImpl, timeoutMs, maxResponseBytes } = {}) {
    if (!token) throw new Error('A DRAFTKITE_TOKEN is required to talk to the remote.');
    this.baseUrl = String(baseUrl || '').replace(/\/+$/, '');
    this.token = token;
    this.fetch = fetchImpl || globalThis.fetch;
    this.timeoutMs = timeoutMs || DEFAULT_TIMEOUT_MS;
    this.maxResponseBytes = maxResponseBytes || DEFAULT_MAX_BYTES;
  }

  get _authHeader() { return { Authorization: `Bearer ${this.token}` }; }

  async _request(path, { method = 'GET', headers = {}, body, expectBinary = false } = {}) {
    const controller = typeof globalThis.AbortController !== 'undefined' ? new globalThis.AbortController() : null;
    const signal = controller ? controller.signal : undefined;
    const timer = controller ? setTimeout(() => controller.abort(), this.timeoutMs) : null;
    let res;
    try {
      res = await this.fetch(`${this.baseUrl}${path}`, {
        method,
        headers: { ...this._authHeader, ...headers },
        body,
        redirect: 'error', // never follow cross-origin redirects
        signal,
      });
    } catch (e) {
      if (timer) clearTimeout(timer);
      if (e.name === 'AbortError') throw new DraftkiteError(`Request timed out: ${method} ${path}`, 0, null);
      throw e;
    }
    if (timer) clearTimeout(timer);
    if (!res.ok) {
      let parsed = null;
      try { parsed = await res.json(); } catch { /* non-JSON error body */ }
      throw new DraftkiteError(
        `Request ${method} ${path} failed with ${res.status}`,
        res.status, parsed);
    }
    // Enforce the response-size cap. When the server declares Content-Length we
    // reject before reading the body; otherwise the body-reading helpers below
    // verify the actual length. This bounds memory from a hostile/huge response.
    const declared = res.headers.get('content-length');
    if (declared != null && Number(declared) > this.maxResponseBytes) {
      throw new DraftkiteError(
        `Response too large: ${declared} bytes exceeds cap of ${this.maxResponseBytes}.`,
        res.status, null);
    }
    return res;
  }

  // Read a response body as text, enforcing the byte cap on the actual payload.
  async _text(res, path) {
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.length > this.maxResponseBytes) {
      throw new DraftkiteError(
        `Response too large: ${buf.length} bytes exceeds cap of ${this.maxResponseBytes}.`,
        res.status, null);
    }
    return buf.toString('utf8');
  }

  // Read a response body as bytes, enforcing the byte cap on the actual payload.
  async _bytes(res) {
    const ab = await res.arrayBuffer();
    if (ab.byteLength > this.maxResponseBytes) {
      throw new DraftkiteError(
        `Response too large: ${ab.byteLength} bytes exceeds cap of ${this.maxResponseBytes}.`,
        res.status, null);
    }
    return ab;
  }

  async _json(path, opts) {
    return (await this._request(path, opts)).json();
  }

  // --- v2 reads ----------------------------------------------------------------

  async context() {
    return this._json('/api/v2/context');
  }

  async list() {
    const data = await this._json('/api/v2/prototypes');
    return data.prototypes || data; // v2 returns { prototypes: [...] }
  }

  async getPrototype(id) {
    return this._json(`/api/v2/prototypes/${id}`);
  }

  async feedback(id, { state = 'open', cursor, limit } = {}) {
    const params = new URLSearchParams({ state });
    if (cursor) params.set('cursor', cursor);
    if (limit) params.set('limit', String(limit));
    return this._json(`/api/v2/prototypes/${id}/threads?${params}`);
  }

  async thread(id, threadId) {
    return this._json(`/api/v2/prototypes/${id}/threads/${threadId}`);
  }

  async threadReplies(id, threadId, { cursor, limit } = {}) {
    const params = new URLSearchParams();
    if (cursor) params.set('cursor', cursor);
    if (limit) params.set('limit', String(limit));
    const q = params.toString();
    return this._json(`/api/v2/prototypes/${id}/threads/${threadId}/replies${q ? '?' + q : ''}`);
  }

  async threadContext(id, threadId) {
    return this._json(`/api/v2/prototypes/${id}/threads/${threadId}/context`);
  }

  async threadScreenshot(id, threadId) {
    const res = await this._request(`/api/v2/prototypes/${id}/threads/${threadId}/screenshot`);
    return this._bytes(res);
  }

  async sourceV2(id, version) {
    const q = version != null ? `?version=${encodeURIComponent(version)}` : '';
    const res = await this._request(`/api/v2/prototypes/${id}/source${q}`);
    return {
      bytes: await this._text(res),
      versionId: res.headers.get('x-draftkite-version-id'),
      version: res.headers.get('x-draftkite-version'),
      sha256: res.headers.get('x-draftkite-source-sha256'),
      contentType: res.headers.get('x-draftkite-content-type') || 'html',
    };
  }

  async versions(id) {
    return this._json(`/api/v2/prototypes/${id}/versions`);
  }

  // --- v2 writes ---------------------------------------------------------------

  async pushVersionV2(id, { buffer, filename, note, sourceBaseVersion, sourceBaseSha256, addressThreadIds, idempotencyKey } = {}) {
    const form = new FormData();
    const isMd = /\.(md|markdown)$/i.test(filename || '');
    const mime = isMd ? 'text/markdown' : 'text/html';
    form.append('file', new Blob([buffer], { type: mime }), filename || 'prototype.html');
    if (note != null && note !== '') form.append('note', String(note));
    if (sourceBaseVersion != null) form.append('sourceBaseVersion', String(sourceBaseVersion));
    if (sourceBaseSha256 != null) form.append('sourceBaseSha256', String(sourceBaseSha256));
    if (Array.isArray(addressThreadIds) && addressThreadIds.length > 0) {
      form.append('addressThreadIds', JSON.stringify(addressThreadIds));
    }
    return this._json(`/api/v2/prototypes/${id}/versions`, {
      method: 'POST', body: form,
      headers: { 'Idempotency-Key': idempotencyKey || uuid() },
    });
  }

  async publishV2(id, version, { publicationRevision, idempotencyKey } = {}) {
    const payload = { version };
    if (publicationRevision != null) payload.publicationRevision = publicationRevision;
    return this._json(`/api/v2/prototypes/${id}/publication`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', 'Idempotency-Key': idempotencyKey || uuid() },
      body: JSON.stringify(payload),
    });
  }

  async resolveThread(id, threadId, { action, addressedVersion, expectedRevision, idempotencyKey } = {}) {
    return this._json(`/api/v2/prototypes/${id}/threads/${threadId}/resolution`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', 'Idempotency-Key': idempotencyKey || uuid() },
      body: JSON.stringify({ action, addressedVersion, expectedRevision }),
    });
  }

  async addReply(id, threadId, text, { idempotencyKey } = {}) {
    return this._json(`/api/v2/prototypes/${id}/threads/${threadId}/replies`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Idempotency-Key': idempotencyKey || uuid() },
      body: JSON.stringify({ text }),
    });
  }

  // --- v2 review brief ---------------------------------------------------------

  async briefGet(id, version, { draft } = {}) {
    const path = draft
      ? `/api/v2/prototypes/${id}/versions/${version}/review-brief/draft`
      : `/api/v2/prototypes/${id}/versions/${version}/review-brief`;
    return this._json(path);
  }

  async briefSave(id, version, { heading, body, expectedDraftRevision, idempotencyKey } = {}) {
    return this._json(`/api/v2/prototypes/${id}/versions/${version}/review-brief/draft`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', 'Idempotency-Key': idempotencyKey || uuid() },
      body: JSON.stringify({ heading, body, expectedDraftRevision }),
    });
  }

  async briefPublish(id, version, { expectedDraftRevision, expectedBindingRevision, idempotencyKey } = {}) {
    return this._json(`/api/v2/prototypes/${id}/versions/${version}/review-brief/publication`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', 'Idempotency-Key': idempotencyKey || uuid() },
      body: JSON.stringify({ expectedDraftRevision, expectedBindingRevision }),
    });
  }

  async briefDiscard(id, version, { expectedDraftRevision, idempotencyKey } = {}) {
    return this._json(`/api/v2/prototypes/${id}/versions/${version}/review-brief/draft`, {
      method: 'DELETE',
      headers: { 'Content-Type': 'application/json', 'Idempotency-Key': idempotencyKey || uuid() },
      body: JSON.stringify({ expectedDraftRevision }),
    });
  }

  async briefUnpublish(id, version, { expectedBindingRevision, idempotencyKey } = {}) {
    return this._json(`/api/v2/prototypes/${id}/versions/${version}/review-brief/publication`, {
      method: 'DELETE',
      headers: { 'Content-Type': 'application/json', 'Idempotency-Key': idempotencyKey || uuid() },
      body: JSON.stringify({ expectedBindingRevision }),
    });
  }

  // --- v2 invitation -----------------------------------------------------------

  async listInvitations(id) {
    return this._json(`/api/v2/prototypes/${id}/reviewer-invitations`);
  }

  async getInvitationLink(id, invitationId) {
    return this._json(`/api/v2/prototypes/${id}/reviewer-invitations/${invitationId}/link`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}',
    });
  }

  // --- legacy v1 fallback (read-only) ------------------------------------------

  async feedbackV1(id) {
    return this._json(`/api/v1/prototypes/${id}/feedback`);
  }
}

// DraftkiteClient is the canonical export; ProtoshareClient is a legacy alias
// kept during the rename transition so older imports keep resolving.
module.exports = { DraftkiteClient, ProtoshareClient: DraftkiteClient, DraftkiteError };
