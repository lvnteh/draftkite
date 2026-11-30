// src/services/pageContext.js
// Normalized page-context extraction (plan §8). Represents a prototype's
// internal path/query/hash INDEPENDENTLY of the Draftkite delivery URL wrapper
// (/p/..., /review/..., /prototypes/.../threads/...).
//
// Contract:
//   - Strip Draftkite navigation parameters: version, thread, focus, reply, next,
//     invitation credentials (invitationId path segments, secret).
//   - Keep meaningful prototype routing parameters.
//   - Return null for unrecognized/external URLs rather than guessing.
//   - Never redirect to, fetch, or trust a recorded page_url for routing.
//   - legacy page_url is a compatibility field; derive context only for recognized
//     Draftkite delivery URL shapes.
//
// DRAFTKITE_NAV_PARAMS: query keys that belong to our wrapper, not the prototype.
const DRAFTKITE_NAV_PARAMS = new Set(['version', 'thread', 'focus', 'reply', 'next']);

// Recognized delivery path prefixes. A page_url MUST start with one of these
// to be considered a Draftkite delivery URL eligible for context extraction.
const DELIVERY_PREFIXES = ['/p/', '/review/'];

// Extract a normalized page-context value from a raw page_url string recorded
// by the SDK. Returns:
//   { path, query, hash }   — the prototype's internal navigation state
//   null                    — the URL is not a recognized Draftkite delivery path
//
// `path` is the internal path AFTER the delivery prefix (e.g. '' or '/screen/2').
// `query` is a URLSearchParams string with Draftkite nav params removed.
// `hash` is the fragment (empty string when absent).
function extractPageContext(rawUrl) {
  if (!rawUrl || typeof rawUrl !== 'string') return null;
  // Must be a recognized delivery path.
  if (!DELIVERY_PREFIXES.some(p => rawUrl.startsWith(p))) return null;

  let url;
  try {
    // Parse relative URLs using a dummy base so URL() accepts them.
    url = new URL(rawUrl, 'http://localhost');
  } catch {
    return null;
  }

  // Reject external URLs (the host should stay at the dummy base).
  if (url.hostname !== 'localhost') return null;

  const rawPath = url.pathname;
  // Strip the delivery prefix to get the prototype's internal path.
  let internalPath = '';
  for (const prefix of DELIVERY_PREFIXES) {
    if (rawPath.startsWith(prefix)) {
      // /p/:shareToken[/...] → strip /p/:shareToken; keep everything after.
      const rest = rawPath.slice(prefix.length); // 'shareToken' or 'shareToken/view'
      const slashIdx = rest.indexOf('/');
      internalPath = slashIdx === -1 ? '' : rest.slice(slashIdx);
      break;
    }
  }

  // Strip Draftkite nav params from the query string.
  const params = new URLSearchParams(url.search);
  for (const key of DRAFTKITE_NAV_PARAMS) params.delete(key);

  return {
    path: internalPath,
    query: params.toString(),
    hash: url.hash ? url.hash.slice(1) : '', // without leading '#'
  };
}

// Serialize a page context to a compact JSON object for JSONB storage. Returns
// null when ctx is null (so callers can pass extractPageContext's result directly).
function serializePageContext(ctx) {
  if (!ctx) return null;
  const obj = { path: ctx.path };
  if (ctx.query) obj.query = ctx.query;
  if (ctx.hash) obj.hash = ctx.hash;
  return obj;
}

// Build a human-readable location hint for display when the full context cannot
// be reconstructed (e.g. a legacy URL or missing anchor).
function locationHint(ctx) {
  if (!ctx) return null;
  const parts = [];
  if (ctx.path) parts.push(ctx.path);
  if (ctx.query) parts.push(`?${ctx.query}`);
  if (ctx.hash) parts.push(`#${ctx.hash}`);
  return parts.length ? parts.join('') : '/';
}

module.exports = { extractPageContext, serializePageContext, locationHint, DRAFTKITE_NAV_PARAMS };
