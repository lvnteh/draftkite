// src/services/contentUrls.js
// Signed, short-lived URLs for the separate content origin (config.contentOrigin).
//
// The content origin is a different site from the app, so the visitor's
// DraftKite session cookie never reaches it. Instead, the app (which HAS just
// authorized the visitor) mints a capability URL naming exactly one prototype
// version, what to render, and which shell origin may embed it. The token is an
// HMAC over that payload with a key derived from SESSION_SECRET; it expires.
//
// Token = base64url(JSON payload) "." base64url(HMAC-SHA256)
//   payload: { k: 'frame'|'preview', p: prototypeId, v: versionId|null,
//              o: shellOrigin, h: highlightCommentId?, e: expiry (unix s) }
const crypto = require('crypto');
const config = require('../config');

const FRAME_TTL_S = 4 * 60 * 60;   // the review iframe (reloads mint a new one)
const PREVIEW_TTL_S = 30 * 60;     // admin "Preview" tab

let keyCache = null;
function key() {
  if (!keyCache) {
    keyCache = Buffer.from(crypto.hkdfSync('sha256', String(config.sessionSecret), 'draftkite', 'content-url-v1', 32));
  }
  return keyCache;
}

const b64u = (buf) => Buffer.from(buf).toString('base64url');

function sign(payload) {
  const body = b64u(JSON.stringify(payload));
  const mac = crypto.createHmac('sha256', key()).update(body).digest();
  return `${body}.${b64u(mac)}`;
}

// Returns the payload, or null when malformed / tampered / expired.
function verify(token, now = Date.now()) {
  if (typeof token !== 'string' || token.length > 2048) return null;
  const dot = token.indexOf('.');
  if (dot <= 0) return null;
  const body = token.slice(0, dot);
  let given;
  try { given = Buffer.from(token.slice(dot + 1), 'base64url'); } catch { return null; }
  const want = crypto.createHmac('sha256', key()).update(body).digest();
  if (given.length !== want.length || !crypto.timingSafeEqual(given, want)) return null;
  let p;
  try { p = JSON.parse(Buffer.from(body, 'base64url').toString('utf8')); } catch { return null; }
  if (!p || (p.k !== 'frame' && p.k !== 'preview') || typeof p.p !== 'string' || typeof p.e !== 'number') return null;
  if (p.e * 1000 < now) return null;
  return p;
}

function enabled() { return !!config.contentOrigin; }

function frameUrl({ prototypeId, versionId, shellOrigin }) {
  const e = Math.floor(Date.now() / 1000) + FRAME_TTL_S;
  return `${config.contentOrigin}/c/${sign({ k: 'frame', p: prototypeId, v: versionId || null, o: shellOrigin, e })}`;
}

function previewUrl({ prototypeId, versionId, highlightId }) {
  const e = Math.floor(Date.now() / 1000) + PREVIEW_TTL_S;
  return `${config.contentOrigin}/c/${sign({ k: 'preview', p: prototypeId, v: versionId || null, h: highlightId || '', o: '', e })}`;
}

// Is this request addressed to the content origin's host?
function isContentHost(req) {
  if (!config.contentOrigin) return false;
  return req.hostname === new URL(config.contentOrigin).hostname;
}

// The review shell's prototype <iframe>: on the content origin when configured
// (with allow-same-origin, which is safe there because it is another site), else
// the legacy same-origin /raw URL with an opaque sandbox.
function shellFrame({ prototypeId, versionId, shellOrigin, legacySrc }) {
  if (!enabled()) return { src: legacySrc, sandbox: 'allow-scripts allow-forms' };
  return { src: frameUrl({ prototypeId, versionId, shellOrigin }), sandbox: 'allow-scripts allow-forms allow-same-origin' };
}

module.exports = { enabled, shellFrame, frameUrl, previewUrl, verify, isContentHost, _sign: sign };
