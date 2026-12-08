
const fs = require('fs');
const path = require('path');

function escAttr(s) {
  return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

function sdkScript(protoId, email, contentType, versionCtx) {
  // data-content-type is emitted ONLY for markdown so the SDK can switch comment
  // mode to select-text-to-annotate; HTML prototypes keep click-to-pin and get
  // no attribute (absence = html).
  const ctAttr = contentType === 'markdown' ? ` data-content-type="markdown"` : '';
  // Version context (reviewer switcher). CSP-safe: data-attributes only, no inline
  // script. Omitted entirely when no context is supplied so output is unchanged.
  let vAttrs = '';
  if (versionCtx) {
    if (versionCtx.version != null) vAttrs += ` data-version="${escAttr(String(versionCtx.version))}"`;
    if (versionCtx.viewBase) vAttrs += ` data-view-base="${escAttr(versionCtx.viewBase)}"`;
    if (Array.isArray(versionCtx.versions)) vAttrs += ` data-versions="${escAttr(JSON.stringify(versionCtx.versions))}"`;
    // Session-bound CSRF token for the SDK's same-origin mutations. Lives only in
    // the trusted shell/app-origin document (never in the sandboxed /raw frame).
    if (versionCtx.csrfToken) vAttrs += ` data-csrf-token="${escAttr(versionCtx.csrfToken)}"`;
    // Review-brief bootstrap snapshot (review-brief plan §3). A JSON object:
    //   { revisionId, heading, bodyHtml, seen, autoOpen }
    // Carried in the TRUSTED shell document only — never the sandboxed iframe.
    // `autoOpen` is the server's decision (false on thread entry / when seen) so
    // a slow client can't surprise-open the panel over a running task.
    if (versionCtx.reviewBrief) vAttrs += ` data-review-brief="${escAttr(JSON.stringify(versionCtx.reviewBrief))}"`;
  }
  return `<script src="/sdk/anchor.js"></script>\n`
    + `<script src="/sdk/feedback.js" data-proto-id="${escAttr(protoId)}" data-email="${encodeURIComponent(email)}"${ctAttr}${vAttrs}></script>`;
}

// The tiny bridge injected into an HTML prototype served inside the shell iframe.
// Forwards clicks/navigation/geometry to the parent shell; carries no proto-id or
// email (the full SDK in the shell owns all state and API calls).
//
// The prototype runs at an OPAQUE origin (CSP `sandbox allow-scripts`), so its
// own `window.location.origin` is the string "null" and is useless as a target
// for postMessage back to the trusted shell. We therefore stamp the real shell
// origin onto the script tag as `data-shell-origin`; the bridge posts to the
// parent with THAT exact origin and accepts parent messages only from it.
function bridgeScript(shellOrigin) {
  const attr = shellOrigin ? ` data-shell-origin="${escAttr(shellOrigin)}"` : '';
  return `<script src="/sdk/frame-bridge.js"${attr}></script>`;
}

// Reviewer-shell design tokens, resolved to literal values for preview.js.
// The admin HTML preview runs preview.js INSIDE the sandboxed prototype document,
// which must not load /_base.css (its global element rules and un-prefixed tokens
// would restyle or collide with the prototype's own CSS). So the `--fb-*` aliases
// of the [reviewer-shell] block in src/views/_base.css (the single source) are
// resolved here against the base :root tokens and handed to preview.js as a
// data attribute; preview.js scopes them to its own pins/tooltip/marks.
const BASE_CSS_PATH = path.join(__dirname, '..', 'views', '_base.css');
let shellTokensCache = null;

function parseDecls(block, into) {
  const re = /(--[a-z0-9-]+)\s*:\s*([^;{}]+)(?:;|(?=}|$))/gi;
  let m;
  while ((m = re.exec(block))) into[m[1]] = m[2].trim();
  return into;
}

function resolveShellTokens(css) {
  const noComments = css.replace(/\/\*[\s\S]*?\*\//g, '');
  const base = {};
  // Every top-level `:root{...}` block (theme variants use other selectors).
  const rootRe = /(^|[}\s]):root\s*\{([^}]*)\}/g;
  let m;
  while ((m = rootRe.exec(noComments))) parseDecls(m[2], base);
  const startTag = '/* --- [reviewer-shell]';
  const endTag = '/* --- [/reviewer-shell] --- */';
  const a = css.indexOf(startTag), b = css.indexOf(endTag);
  if (a === -1 || b === -1 || b < a) return {};
  const shell = parseDecls(css.slice(a, b).replace(/\/\*[\s\S]*?\*\//g, ''), {});
  const resolve = (v, depth) => v.replace(/var\(\s*(--[a-z0-9-]+)\s*\)/gi, (_, name) => {
    const next = base[name];
    return next == null || depth > 8 ? '' : resolve(next, depth + 1);
  });
  const out = {};
  Object.keys(shell).forEach(k => {
    if (!/^--fb-[a-z0-9-]+$/.test(k)) return;
    const v = resolve(shell[k], 0).trim();
    if (v && !/[;{}<>"]/.test(v)) out[k] = v;
  });
  return out;
}

function shellTokens() {
  if (shellTokensCache) return shellTokensCache;
  try { shellTokensCache = resolveShellTokens(fs.readFileSync(BASE_CSS_PATH, 'utf8')); } catch { shellTokensCache = {}; }
  return shellTokensCache;
}

function previewScript(protoId, highlightId, commentsJson) {
  return `<script src="/sdk/anchor.js"></script>\n`
    + `<script src="/sdk/preview.js" data-proto-id="${escAttr(protoId)}" data-highlight-comment="${escAttr(highlightId)}" data-comments="${escAttr(commentsJson)}" data-tokens="${escAttr(JSON.stringify(shellTokens()))}"></script>`;
}

function matchesAt(html, pos, needle) {
  // Case-insensitive match without creating a lowercased copy (avoids index drift with multi-byte chars)
  if (pos + needle.length > html.length) return false;
  for (let i = 0; i < needle.length; i++) {
    if (html[pos + i].toLowerCase() !== needle[i]) return false;
  }
  return true;
}

function scanHtml(html) {
  const len = html.length;
  let i = 0;
  let lastHeadClose = -1;
  let lastBodyClose = -1;

  while (i < len) {
    if (html[i] !== '<') { i++; continue; }

    // Opening <script ...> tag — skip its body to avoid matching tags inside JS strings
    if (matchesAt(html, i + 1, 'script') &&
        (html[i + 7] === '>' || html[i + 7] === ' ' || html[i + 7] === '\n' ||
         html[i + 7] === '\r' || html[i + 7] === '\t' || html[i + 7] === '/')) {
      const tagEnd = html.indexOf('>', i);
      if (tagEnd === -1) break;
      if (html[tagEnd - 1] === '/') { i = tagEnd + 1; continue; } // self-closing
      i = tagEnd + 1;
      while (i < len) {
        if (html[i] === '<' && matchesAt(html, i + 1, '/script>')) {
          i += 9; break;
        }
        if (html[i] === '"' || html[i] === "'" || html[i] === '`') {
          const q = html[i++];
          while (i < len) {
            if (html[i] === '\\') { i += 2; continue; }
            if (html[i] === q) { i++; break; }
            if (q === '`' && html[i] === '$' && html[i + 1] === '{') {
              let depth = 1; i += 2;
              while (i < len && depth > 0) {
                if (html[i] === '{') depth++;
                else if (html[i] === '}') depth--;
                i++;
              }
              continue;
            }
            i++;
          }
          continue;
        }
        i++;
      }
      continue;
    }

    if (matchesAt(html, i + 1, '/head>')) lastHeadClose = i;
    if (matchesAt(html, i + 1, '/body>')) lastBodyClose = i;

    i++;
  }

  return { lastHeadClose, lastBodyClose };
}

function injectSdk(html, protoId, email, contentType, versionCtx) {
  const { lastBodyClose } = scanHtml(html);
  const sdkTag = sdkScript(protoId, email, contentType, versionCtx);
  if (lastBodyClose !== -1) {
    return html.slice(0, lastBodyClose) + `\n${sdkTag}\n` + html.slice(lastBodyClose);
  }
  return html + `\n${sdkTag}\n`;
}

function injectBridge(html, shellOrigin) {
  const { lastBodyClose } = scanHtml(html);
  const tag = bridgeScript(shellOrigin);
  if (lastBodyClose !== -1) {
    return html.slice(0, lastBodyClose) + `\n${tag}\n` + html.slice(lastBodyClose);
  }
  return html + `\n${tag}\n`;
}

// Build the SDK <script> tag(s) for the shell page. Same attributes as the
// in-document injection, plus data-framed="1" so the SDK listens for prototype
// clicks over postMessage instead of on its own document.
function shellSdkTag(protoId, email, versionCtx) {
  const base = sdkScript(protoId, email, 'html', versionCtx);
  return base.replace('<script src="/sdk/feedback.js"', '<script src="/sdk/feedback.js" data-framed="1"');
}

function injectPreview(html, protoId, highlightId, commentsJson) {
  const { lastBodyClose } = scanHtml(html);
  const tag = previewScript(protoId, highlightId, commentsJson);
  if (lastBodyClose !== -1) {
    return html.slice(0, lastBodyClose) + `\n${tag}\n` + html.slice(lastBodyClose);
  }
  return html + `\n${tag}\n`;
}

module.exports = { injectSdk, injectBridge, injectPreview, shellSdkTag, resolveShellTokens };
