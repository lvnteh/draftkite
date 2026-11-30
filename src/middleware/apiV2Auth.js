// src/middleware/apiV2Auth.js
// Bearer auth for /api/v2/*. Extends v1 auth with:
//   - Scope enforcement via requireScope(scope) factory
//   - Explicit 401 JSON errors with stable codes
//   - req.tokenScopes set after auth
const { resolveToken } = require('../services/tokens');

// Shared v2 error response format.
function apiError(res, status, code, message, details) {
  const body = { code, message };
  if (details) body.details = details;
  return res.status(status).json(body);
}

async function apiV2Auth(req, res, next) {
  try {
    const header = req.headers.authorization || '';
    const match = header.match(/^Bearer\s+(.+)$/i);
    if (!match) return apiError(res, 401, 'AUTH_REQUIRED', 'Bearer token required.');
    const resolved = await resolveToken(match[1].trim());
    if (!resolved) return apiError(res, 401, 'AUTH_INVALID', 'Invalid or revoked token.');
    req.userId = resolved.userId;
    req.tokenId = resolved.tokenId;
    req.orgId = resolved.orgId;
    req.tokenScopes = resolved.scopes;
    next();
  } catch (err) {
    console.error('apiV2Auth error:', err);
    apiError(res, 500, 'SERVER_ERROR', 'Internal server error.');
  }
}

// Middleware factory: require a specific scope. Must be used AFTER apiV2Auth.
function requireScope(scope) {
  return (req, res, next) => {
    if (!req.tokenScopes || !req.tokenScopes.includes(scope)) {
      return apiError(res, 403, 'INSUFFICIENT_SCOPE', `Token requires scope: ${scope}.`, { required: scope });
    }
    next();
  };
}

module.exports = { apiV2Auth, requireScope, apiError };
