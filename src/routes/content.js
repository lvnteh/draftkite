// src/routes/content.js
// The separate CONTENT origin (config.contentOrigin). Serves uploaded prototype
// HTML, and nothing else of the app, under a sandbox that DOES include
// allow-same-origin. Because this origin is a different site from the app:
//   - the prototype can use its own storage and reach into its own nested
//     frames (e.g. Emarsys <vce-iframe> previews), like it does when opened
//     locally, while
//   - it still cannot read the app's cookies/DOM or make authenticated calls to
//     the app (the session cookie is host-only on the app domain).
// Access is the signed capability URL minted by the app (services/contentUrls).
const express = require('express');
const path = require('path');
const fs = require('fs');
const { getDb } = require('../db');
const storage = require('../services/storage');
const annotations = require('../services/annotations');
const markdown = require('../services/markdown');
const { injectBridge, injectPreview } = require('../services/inject');
const contentUrls = require('../services/contentUrls');

const router = express.Router();

// Same flags as the legacy sandbox plus allow-same-origin (safe only because
// this is a separate site). frame-ancestors pins who may embed the document.
function setContentHeaders(res, frameAncestors) {
  res.setHeader('Content-Security-Policy',
    `sandbox allow-scripts allow-forms allow-same-origin; frame-ancestors ${frameAncestors}`);
  res.removeHeader('X-Frame-Options'); // helmet's SAMEORIGIN would block the cross-origin shell
  res.setHeader('Referrer-Policy', 'no-referrer'); // never leak the capability URL to CDNs
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('X-Robots-Tag', 'noindex, nofollow');
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
}

function notFound(res, msg = 'Not found.') {
  res.setHeader('Cache-Control', 'no-store');
  return res.status(404).type('text').send(msg);
}

async function loadDocument(prototypeId, versionId) {
  const { rows: [proto] } = await getDb().query(
    'SELECT id, filename, content_type FROM prototypes WHERE id = $1', [prototypeId]);
  if (!proto) return null;
  let filename = proto.filename, contentType = proto.content_type || 'html';
  if (versionId) {
    const { rows: [v] } = await getDb().query(
      'SELECT filename, content_type FROM prototype_versions WHERE id = $1 AND prototype_id = $2',
      [versionId, prototypeId]);
    if (!v) return null;
    filename = v.filename; contentType = v.content_type || 'html';
  }
  if (path.basename(filename) !== filename) return null;
  const raw = await storage.getPrototype(filename);
  if (raw === null) return null;
  return { raw, contentType };
}

const MD_SHELL = path.join(__dirname, '..', 'views', 'markdown-shell.html');

router.get('/c/:token', async (req, res) => {
  const p = contentUrls.verify(req.params.token);
  if (!p) return notFound(res, 'This prototype link has expired. Reopen it from DraftKite.');
  const doc = await loadDocument(p.p, p.v);
  if (!doc) return notFound(res);

  if (p.k === 'frame') {
    if (doc.contentType === 'markdown' || !/^https?:\/\/[^/\s;]+$/.test(p.o || '')) return notFound(res);
    setContentHeaders(res, p.o);
    return res.send(injectBridge(doc.raw, p.o));
  }

  // k === 'preview': the admin's standalone preview tab (top-level, never framed).
  let html = doc.raw;
  if (doc.contentType === 'markdown') {
    html = fs.readFileSync(MD_SHELL, 'utf8').split('{{content}}').join(markdown.render(doc.raw).html);
  }
  const comments = await annotations.listComments(p.p, p.v || null);
  setContentHeaders(res, "'none'");
  return res.send(injectPreview(html, p.p, p.h || '', JSON.stringify(comments)));
});

module.exports = router;
