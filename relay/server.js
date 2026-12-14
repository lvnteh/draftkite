// relay/server.js — DraftKite CONTENT relay.
//
// Railway gives each service a single *.up.railway.app address, but DraftKite
// needs a second, separate site for uploaded prototype content (see
// src/routes/content.js). This tiny service owns that second address and
// forwards ONLY prototype-content requests to DraftKite over Railway's private
// network, telling DraftKite which public host they arrived on.
//
//   GET /c/<signed-token>  and  GET /sdk/*   → forwarded
//   GET /health                               → answered here (Railway healthcheck)
//   anything else                             → 404 (never forwarded)
//
// Env: TARGET_HOST (e.g. protolab.railway.internal), TARGET_PORT (8080),
//      PUBLIC_HOST (this service's public domain), PORT (set by Railway).
'use strict';
const http = require('http');

const TARGET_HOST = process.env.TARGET_HOST;
const TARGET_PORT = Number(process.env.TARGET_PORT || 8080);
const PUBLIC_HOST = process.env.PUBLIC_HOST || process.env.RAILWAY_PUBLIC_DOMAIN;
if (!TARGET_HOST || !PUBLIC_HOST) {
  console.error('relay: TARGET_HOST and PUBLIC_HOST (or RAILWAY_PUBLIC_DOMAIN) are required');
  process.exit(1);
}

const ALLOWED = /^\/(c\/[A-Za-z0-9_.-]+|sdk\/[A-Za-z0-9_./-]+)(\?.*)?$/;

http.createServer((req, res) => {
  if (req.url === '/health') { res.writeHead(200, { 'Content-Type': 'text/plain' }); return res.end('ok'); }
  if ((req.method !== 'GET' && req.method !== 'HEAD') || !ALLOWED.test(req.url) || req.url.includes('..')) {
    res.writeHead(404, { 'Content-Type': 'text/plain' }); return res.end('Not found.');
  }
  const headers = {
    accept: req.headers.accept || '*/*',
    'accept-encoding': req.headers['accept-encoding'] || '',
    'accept-language': req.headers['accept-language'] || '',
    'user-agent': req.headers['user-agent'] || '',
    host: `${TARGET_HOST}:${TARGET_PORT}`,
    'x-forwarded-host': PUBLIC_HOST,
    'x-forwarded-proto': 'https',
    // Railway's edge appends the client IP last; DraftKite trusts one hop.
    'x-forwarded-for': req.headers['x-forwarded-for'] || req.socket.remoteAddress || '',
  };
  const upstream = http.request({ host: TARGET_HOST, port: TARGET_PORT, method: req.method, path: req.url, headers, timeout: 30000 }, (up) => {
    const out = { ...up.headers };
    delete out['set-cookie']; // the content site never carries cookies
    res.writeHead(up.statusCode || 502, out);
    up.pipe(res);
  });
  upstream.on('timeout', () => upstream.destroy(new Error('upstream timeout')));
  upstream.on('error', (e) => {
    console.error('relay upstream error:', e.code || e.message);
    if (!res.headersSent) res.writeHead(502, { 'Content-Type': 'text/plain' });
    res.end('Bad gateway.');
  });
  req.pipe(upstream);
}).listen(Number(process.env.PORT || 8080), '::', () => console.log('content relay listening'));
