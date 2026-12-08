// mcp/lib/client.cjs
// Read-only HTTP client over the deployed /api/v2 surface. Auth is a static
// bearer token. fetch is a Node global (>=18) and injectable for tests.
//
// Every request is bounded: one timeout covers the whole exchange (headers AND
// body), and bodies are read incrementally with a byte cap so a huge or chunked
// response cannot exhaust memory. Non-2xx responses throw a DraftkiteError
// carrying .status, .code and the parsed body.
const DEFAULT_TIMEOUT_MS = 30000;
const DEFAULT_MAX_BYTES = 20 * 1024 * 1024; // 20 MiB

class DraftkiteError extends Error {
  constructor(message, status, body) {
    super(message);
    this.name = 'DraftkiteError';
    this.status = status;
    this.body = body;
    this.code = (body && body.code) || null;
  }
}

async function readCapped(res, maxBytes) {
  const declared = res.headers.get('content-length');
  if (declared != null && Number(declared) > maxBytes) {
    throw new DraftkiteError(`Response too large: ${declared} bytes exceeds cap of ${maxBytes}.`, res.status, null);
  }
  if (!res.body || typeof res.body.getReader !== 'function') {
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.length > maxBytes) throw new DraftkiteError(`Response too large: exceeds cap of ${maxBytes}.`, res.status, null);
    return buf;
  }
  const reader = res.body.getReader();
  const chunks = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      try { await reader.cancel(); } catch { /* already closed */ }
      throw new DraftkiteError(`Response too large: exceeds cap of ${maxBytes}.`, res.status, null);
    }
    chunks.push(Buffer.from(value));
  }
  return Buffer.concat(chunks);
}

class DraftkiteClient {
  constructor({ baseUrl, token, fetchImpl, timeoutMs, maxResponseBytes } = {}) {
    if (!token) throw new Error('DRAFTKITE_TOKEN is required.');
    if (!baseUrl) throw new Error('DRAFTKITE_URL is required.');
    this.baseUrl = String(baseUrl).replace(/\/+$/, '');
    this.token = token;
    this.fetch = fetchImpl || globalThis.fetch;
    this.timeoutMs = timeoutMs || DEFAULT_TIMEOUT_MS;
    this.maxResponseBytes = maxResponseBytes || DEFAULT_MAX_BYTES;
  }

  // GET path → Buffer + headers. Timeout spans the full request including body.
  async _get(path) {
    const controller = new globalThis.AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      const res = await this.fetch(`${this.baseUrl}${path}`, {
        method: 'GET',
        headers: { Authorization: `Bearer ${this.token}` },
        redirect: 'error', // never follow redirects with the bearer token
        signal: controller.signal,
      });
      const buf = await readCapped(res, this.maxResponseBytes);
      if (!res.ok) {
        let parsed = null;
        try { parsed = JSON.parse(buf.toString('utf8')); } catch { /* non-JSON error body */ }
        const detail = parsed && parsed.message ? `: ${parsed.message}` : '';
        throw new DraftkiteError(`GET ${path} failed with ${res.status}${detail}`, res.status, parsed);
      }
      return { buf, headers: res.headers };
    } catch (e) {
      if (e.name === 'AbortError') throw new DraftkiteError(`Request timed out: GET ${path}`, 0, null);
      throw e;
    } finally {
      clearTimeout(timer);
    }
  }

  async _json(path) {
    const { buf } = await this._get(path);
    try {
      return JSON.parse(buf.toString('utf8'));
    } catch {
      throw new DraftkiteError(`GET ${path} returned invalid JSON`, 200, null);
    }
  }

  context() { return this._json('/api/v2/context'); }

  async list() {
    const out = [];
    let cursor = null;
    do {
      const q = cursor ? `?cursor=${encodeURIComponent(cursor)}` : '';
      const page = await this._json(`/api/v2/prototypes${q}`);
      out.push(...(page.prototypes || []));
      cursor = page.nextCursor || null;
    } while (cursor);
    return out;
  }

  getPrototype(id) { return this._json(`/api/v2/prototypes/${encodeURIComponent(id)}`); }

  threadsPage(id, { state = 'all', cursor, limit } = {}) {
    const params = new URLSearchParams({ state });
    if (cursor) params.set('cursor', cursor);
    if (limit) params.set('limit', String(limit));
    return this._json(`/api/v2/prototypes/${encodeURIComponent(id)}/threads?${params}`);
  }

  // Follow nextCursor until exhausted (bounded by maxThreads).
  async allThreads(id, { state = 'all', maxThreads = 2000 } = {}) {
    const threads = [];
    let cursor = null;
    do {
      const page = await this.threadsPage(id, { state, cursor, limit: 100 });
      threads.push(...(page.threads || []));
      cursor = page.nextCursor || null;
    } while (cursor && threads.length < maxThreads);
    return { threads, truncated: !!cursor };
  }

  thread(id, threadId) {
    return this._json(`/api/v2/prototypes/${encodeURIComponent(id)}/threads/${encodeURIComponent(threadId)}`);
  }

  async screenshot(id, threadId) {
    const { buf, headers } = await this._get(
      `/api/v2/prototypes/${encodeURIComponent(id)}/threads/${encodeURIComponent(threadId)}/screenshot`);
    return { bytes: buf, mimeType: headers.get('content-type') || 'image/png' };
  }
}

module.exports = { DraftkiteClient, DraftkiteError };
