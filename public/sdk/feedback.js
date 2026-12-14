// public/sdk/feedback.js
(function () {
  const script = document.currentScript;
  if (!script) return;
  const PROTO_ID = script.getAttribute('data-proto-id');
  const EMAIL = decodeURIComponent(script.getAttribute('data-email') || '');
  // Rendered-markdown docs annotate by selecting text (range comments); HTML
  // prototypes annotate by clicking an element (element pins). delivery.js sets
  // data-content-type="markdown" only for the former. This flips comment mode to
  // selection-only and keeps the text (I-beam) cursor instead of the crosshair.
  const IS_MARKDOWN = script.getAttribute('data-content-type') === 'markdown';
  // HTML prototypes use screenshot-anchored pins (viewport %, no DOM selector).
  // This avoids broken pins on dynamic elements (dialogs, Angular components, etc).
  const IS_HTML_PROTO = !IS_MARKDOWN;
  // Framed mode: the prototype renders inside a shell iframe and this SDK runs in
  // the PARENT shell. Prototype clicks/navigation arrive over postMessage (via
  // frame-bridge.js) instead of on this document. Only HTML prototypes are framed.
  const IS_FRAMED = script.getAttribute('data-framed') === '1';
  const PROTO_FRAME = IS_FRAMED ? document.getElementById('__fb-proto-frame') : null;
  // Session-bound CSRF token for same-origin mutations. Stamped into the trusted
  // shell/app-origin document by the server (delivery.js); echoed on every
  // state-changing fetch so the reviewerCsrf guard accepts it. The sandboxed
  // prototype never sees this value.
  const CSRF_TOKEN = script.getAttribute('data-csrf-token') || '';
  // Merge the CSRF header into a fetch's headers for mutation requests.
  function withCsrf(headers) {
    const h = Object.assign({}, headers || {});
    if (CSRF_TOKEN) h['x-csrf-token'] = CSRF_TOKEN;
    return h;
  }
  // In framed mode the "current page" is the iframe's URL, reported by the bridge,
  // not the shell's own location. Seeded on the bridge 'ready'/'page' messages.
  let framedHref = IS_FRAMED ? '' : null;

  // Versioned annotations: the viewed version (null when the delivery view omits
  // the attrs — half-deployed safety: behave exactly as today). VIEW_BASE drives
  // the switcher reload; VERSIONS lists the published versions for the switcher.
  let VERSION = script.getAttribute('data-version');
  VERSION = (VERSION == null || VERSION === '') ? null : parseInt(VERSION, 10);
  const VIEW_BASE = script.getAttribute('data-view-base') || '';
  let VERSIONS = [];
  try { VERSIONS = JSON.parse(script.getAttribute('data-versions') || '[]'); } catch (e) { VERSIONS = []; }

  // Review brief bootstrap (review-brief plan §3). Read from the SDK script tag
  // on delivery pages, or from the <body data-review-brief> on the thread page.
  // Shape: { revisionId, heading, bodyHtml, seen, autoOpen } | null. autoOpen is
  // the SERVER's decision (false on thread entry / when already seen), so a slow
  // client can never surprise-open the panel over a running review task.
  let REVIEW_BRIEF = null;
  try {
    REVIEW_BRIEF = JSON.parse(
      script.getAttribute('data-review-brief')
      || (document.body && document.body.getAttribute('data-review-brief'))
      || 'null');
  } catch (e) { REVIEW_BRIEF = null; }
  // Thread entry (canonical thread link → shell ?thread=<rootId>&reply=<replyId>).
  // When present the SDK opens that thread once comments load, and the review
  // brief does not auto-open (the discussion keeps priority).
  let THREAD_ENTRY = null;
  try {
    const qs = new URLSearchParams(location.search);
    const t = qs.get('thread');
    if (t && /^[A-Za-z0-9_-]{1,64}$/.test(t)) {
      const r = qs.get('reply');
      THREAD_ENTRY = { threadId: t, replyId: r && /^[A-Za-z0-9_-]{1,64}$/.test(r) ? r : null };
    }
  } catch (_) { THREAD_ENTRY = null; }
  // Session-scoped in-memory suppression: once dismissed this page load, don't
  // reopen automatically even if a server persist failed (plan §6).
  let briefDismissedThisLoad = false;

  // Reload the share URL at ?version=N (shared by the switcher and the
  // new-version notice so both navigate identically).
  function gotoVersion(v) {
    window.location.assign((VIEW_BASE || location.pathname) + '?version=' + encodeURIComponent(v));
  }

  function withVersion(url) {
    if (VERSION == null) return url;
    return url + (url.indexOf('?') === -1 ? '?' : '&') + 'version=' + VERSION;
  }

  const TAGS = ['bug', 'copy', 'question', 'idea', 'explanation', 'other'];
  const TAG_LABEL = { bug: 'Bug', copy: 'Copy', question: 'Question', idea: 'Idea', explanation: 'Explanation', other: 'Other' };
  // Pin/tag hues come from the design system: each tag maps to a modifier class
  // (`fb-tag--<tag>`) that sets the local `--fb-tag` custom property to the
  // `--fb-tag-<tag>` token (src/views/_base.css, [reviewer-shell] block, which
  // aliases the canonical --tag-* hues). Pins, chips, pills and range highlights
  // paint with `var(--fb-tag)`, so a "bug" is the same red everywhere.
  // `fallback` maps an unknown/missing tag to "other" (pins, sidebar dots).
  function tagCls(tag, fallback) {
    if (TAGS.indexOf(tag) !== -1) return 'fb-tag--' + tag;
    return fallback ? 'fb-tag--other' : '';
  }
  const CLUSTER_PX = 28;
  const EDIT_WINDOW_MS = 5 * 60 * 1000;

  // Every piece of SDK chrome lives inside a top-level container whose id starts
  // with "__fb-" (toolbar, comment/explain banners, pins, ranges, explains,
  // sidebar, draft/explain cards, toast — see the creation block ~L400-530).
  // A click or text-selection anywhere inside that chrome must NEVER be treated
  // as interacting with the prototype (which would drop a pin / open a draft
  // card, and — because our handlers run at capture phase with stopPropagation —
  // would also swallow the real control's click, e.g. a popover's Delete button).
  // Keying on the id-prefix keeps this drift-proof: the three handlers below
  // previously carried three separate, out-of-sync exclusion lists.
  const FB_UI_SELECTOR = '[id^="__fb-"]';
  function isOwnUi(target) {
    return !!(target && target.closest && target.closest(FB_UI_SELECTOR));
  }

  /* ── styles ──
     The reviewer shell is trusted DraftKite chrome and must read as the same
     product as the admin screens. Every color below is a `--fb-*` token defined
     ONCE in the shared design system (src/views/_base.css, [reviewer-shell]
     block, aliasing the base tokens). The shell documents (proto-shell,
     markdown-shell) link /_base.css; ensureDesignSystem() below adds the link on
     any other host page (e.g. the thread page) so the tokens always resolve.
     Selectors stay scoped to #__fb-* / .fb-* chrome, so no authored prototype or
     Markdown content is touched. Translucent whites/blacks (shadows, ghost pills
     on cobalt) remain literal rgba. */
  function ensureDesignSystem() {
    if (document.querySelector('link[rel="stylesheet"][href="/_base.css"]')) return;
    const link = document.createElement('link');
    link.rel = 'stylesheet';
    link.href = '/_base.css';
    document.head.insertBefore(link, document.head.firstChild);
  }
  const STYLE = `
    ${TAGS.map(t => `.fb-tag--${t} { --fb-tag: var(--fb-tag-${t}); }`).join('\n    ')}
    mark.__fb-mark { background: color-mix(in srgb, var(--fb-tag) 28%, transparent); color: inherit; border-radius: 2px; cursor: pointer; }
    #__fb-toolbar {
      position: fixed; top: 0; left: 0; right: 0; z-index: 2147483647;
      height: 44px; background: var(--fb-primary);
      display: flex; align-items: center; justify-content: space-between;
      padding: 0 16px; gap: 12px;
      font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif;
      font-size: 13px; box-shadow: 0 1px 3px rgba(0,0,0,.12);
    }
    #__fb-toolbar-left { display: flex; align-items: center; gap: 8px; min-width: 0; }
    .fb-toolbar-logo { fill: var(--fb-primary-ink); flex-shrink: 0; }
    .fb-noshrink { flex-shrink: 0; }
    #__fb-toolbar-title { font-weight: 600; font-size: 13px; color: var(--fb-primary-ink); }
    /* Comment-mode: the single toolbar tints to signal the mode (replaces the
       old separate full-width banner stripe). */
    body.__fb-comment-mode #__fb-toolbar { background: var(--fb-primary-active); }
    /* Inline comment-mode hint, shown only while commenting — folds the former
       banner's instruction into the toolbar so no second stripe is needed. */
    #__fb-toolbar-hint {
      display: none; align-items: center; gap: 6px;
      margin-left: 4px; padding-left: 12px;
      border-left: 1px solid rgba(255,255,255,.3);
      font-size: 12px; color: rgba(255,255,255,.92);
      white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
    }
    body.__fb-comment-mode #__fb-toolbar-hint { display: inline-flex; }
    #__fb-toolbar-hint kbd {
      font-family: inherit; font-size: 11px; line-height: 1;
      background: rgba(255,255,255,.2); border: 1px solid rgba(255,255,255,.35);
      border-radius: 4px; padding: 2px 5px;
    }
    #__fb-mode-switcher {
      display: inline-flex; border-radius: 8px; border: 1px solid rgba(255,255,255,.25);
      background: rgba(255,255,255,.15); padding: 2px; gap: 0;
    }
    .fb-mode-btn {
      display: inline-flex; align-items: center; gap: 5px;
      padding: 4px 12px; border-radius: 6px; border: none; cursor: pointer;
      font-size: 12px; font-weight: 500; background: none;
      color: rgba(255,255,255,.75); transition: background .15s, color .15s;
      font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif;
    }
    .fb-mode-btn:hover { color: var(--fb-primary-ink); }
    .fb-mode-btn.active-view    { background: var(--fb-surface); color: var(--fb-primary); box-shadow: 0 1px 3px rgba(0,0,0,.12); }
    .fb-mode-btn.active-comment { background: rgba(255,255,255,.25); color: var(--fb-primary-ink); box-shadow: 0 1px 3px rgba(0,0,0,.08); }

    /* Right-side toolbar cluster: mode switcher + the view-only hide-comments pill. */
    #__fb-toolbar-right { display: flex; align-items: center; gap: 10px; }

    /* Screenshot opt-in button (toolbar-right). Matches the pill styling of the
       mode switcher / hide toggle so it reads as native chrome. */
    #__fb-shot-btn {
      display: inline-flex; align-items: center; gap: 5px;
      padding: 4px 12px; height: 26px; border-radius: 6px;
      border: 1px solid rgba(255,255,255,.25); background: rgba(255,255,255,.15);
      color: var(--fb-primary-ink); cursor: pointer; font-size: 12px; font-weight: 500;
      font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif;
      transition: background .15s, opacity .15s; white-space: nowrap;
    }
    #__fb-shot-btn:hover { background: rgba(255,255,255,.25); }
    #__fb-shot-btn.active { background: var(--fb-surface); color: var(--fb-primary); }
    #__fb-shot-btn:disabled { opacity: .45; cursor: default; }

    /* Screenshot prompt: shown once when entering comment mode without screenshots
       enabled. Centered modal overlay so it reads as a deliberate gate, not a
       sidebar nudge. The reviewer can enable screenshots or skip. */
    #__fb-shot-prompt-backdrop {
      position: fixed; inset: 0; z-index: 2147483647;
      background: rgba(0,0,0,.35); display: none; align-items: center; justify-content: center;
    }
    #__fb-shot-prompt-backdrop.visible { display: flex; }
    #__fb-shot-prompt {
      width: 360px; background: var(--fb-surface); border-radius: 16px;
      padding: 24px; box-shadow: 0 16px 48px rgba(0,0,0,.22);
      font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif;
      font-size: 13px; line-height: 1.55; color: var(--fb-ink);
    }
    #__fb-shot-prompt-icon {
      width: 44px; height: 44px; border-radius: 12px;
      background: var(--fb-primary-tint); color: var(--fb-primary);
      display: flex; align-items: center; justify-content: center;
      margin-bottom: 14px;
    }
    #__fb-shot-prompt h4 { margin: 0 0 8px; font-size: 15px; font-weight: 700; }
    #__fb-shot-prompt p { margin: 0 0 18px; color: var(--fb-ink-soft); font-size: 13px; }
    #__fb-shot-prompt .fb-shot-prompt-actions { display: flex; flex-direction: column; gap: 8px; }
    #__fb-shot-prompt-enable {
      width: 100%; padding: 10px; border-radius: 8px; border: none;
      background: var(--fb-primary); color: var(--fb-primary-ink); font-size: 13px; font-weight: 600;
      cursor: pointer; font-family: inherit; display: flex; align-items: center; justify-content: center; gap: 6px;
    }
    #__fb-shot-prompt-enable:hover { background: var(--fb-primary-hover); }
    #__fb-shot-prompt-skip {
      width: 100%; padding: 9px; border-radius: 8px;
      border: 1px solid var(--fb-border-strong); background: none;
      color: var(--fb-ink-soft); font-size: 13px; font-weight: 500;
      cursor: pointer; font-family: inherit;
    }
    #__fb-shot-prompt-skip:hover { background: var(--fb-primary-tint); color: var(--fb-ink); }

    /* Review brief welcome panel (review-brief plan §2). A readable modal above
       the trusted shell; the prototype iframe/state underneath is untouched. */
    #__fb-brief-backdrop {
      position: fixed; inset: 0; z-index: 2147483647;
      background: rgba(0,0,0,.35); display: none; align-items: center; justify-content: center;
      padding: 20px;
    }
    #__fb-brief-backdrop.visible { display: flex; }
    #__fb-brief {
      width: 100%; max-width: 680px; max-height: 82vh; display: flex; flex-direction: column;
      background: var(--fb-surface); border-radius: 16px; box-shadow: 0 16px 48px rgba(0,0,0,.24);
      font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif;
      color: var(--fb-ink);
    }
    #__fb-brief-head {
      display: flex; align-items: flex-start; gap: 12px; padding: 20px 22px 12px;
      border-bottom: 1px solid var(--fb-border);
    }
    #__fb-brief-head .fb-brief-titles { flex: 1; min-width: 0; }
    #__fb-brief-kicker { font-size: 11px; font-weight: 700; letter-spacing: .04em; text-transform: uppercase; color: var(--fb-primary); }
    #__fb-brief-title { font-size: 17px; font-weight: 700; margin: 2px 0 0; line-height: 1.3; }
    #__fb-brief-meta { font-size: 12px; color: var(--fb-ink-soft); margin-top: 4px; }
    #__fb-brief-close {
      border: none; background: none; font-size: 22px; line-height: 1; cursor: pointer;
      color: var(--fb-ink-soft); padding: 2px 6px; border-radius: 6px;
    }
    #__fb-brief-close:hover { background: var(--fb-primary-tint); color: var(--fb-ink); }
    #__fb-brief-body { padding: 16px 22px; overflow-y: auto; font-size: 14px; line-height: 1.6; }
    #__fb-brief-body h1, #__fb-brief-body h2, #__fb-brief-body h3 { line-height: 1.3; margin: 1.1em 0 .4em; }
    #__fb-brief-body h1:first-child, #__fb-brief-body h2:first-child, #__fb-brief-body h3:first-child { margin-top: 0; }
    #__fb-brief-body ul, #__fb-brief-body ol { padding-left: 1.4em; }
    #__fb-brief-body a { color: var(--fb-primary-active); }
    #__fb-brief-body blockquote { margin: .6em 0; padding-left: 12px; border-left: 3px solid var(--fb-border); color: var(--fb-ink-soft); }
    #__fb-brief-foot { padding: 12px 22px 18px; display: flex; justify-content: flex-end; }
    #__fb-brief-start {
      padding: 10px 18px; border-radius: 8px; border: none;
      background: var(--fb-primary); color: var(--fb-primary-ink); font-size: 13px; font-weight: 600;
      cursor: pointer; font-family: inherit;
    }
    #__fb-brief-start:hover { background: var(--fb-primary-hover); }
    /* Sidebar "Review brief" button + its unseen dot. */
    #__fb-brief-btn {
      display: none; align-items: center; gap: 6px; margin-left: auto;
      border: 1px solid var(--fb-border-strong); background: var(--fb-surface); border-radius: 7px;
      padding: 4px 9px; font-size: 12px; font-weight: 600; color: var(--fb-ink);
      cursor: pointer; font-family: inherit; position: relative;
    }
    #__fb-brief-btn:hover { background: var(--fb-primary-tint); }
    #__fb-brief-btn.fb-has-brief { display: inline-flex; }
    #__fb-brief-btn .fb-brief-dot {
      display: none; width: 7px; height: 7px; border-radius: 50%; background: var(--fb-primary);
    }
    #__fb-brief-btn.fb-unseen .fb-brief-dot { display: inline-block; }
    @media (prefers-reduced-motion: reduce) { #__fb-brief-backdrop { transition: none; } }

    /* Screenshot opt-in notice: a small styled inline panel (not window.confirm),
       anchored under the toolbar on the right, explaining what capture does. */
    #__fb-shot-notice {
      position: fixed; top: 52px; right: 16px; z-index: 2147483646;
      width: 300px; background: var(--fb-surface); border: 1px solid var(--fb-border);
      border-radius: 12px; padding: 14px; box-shadow: 0 8px 24px rgba(0,0,0,.16);
      font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif;
      font-size: 12px; line-height: 1.5; color: var(--fb-ink); display: none;
    }
    #__fb-shot-notice.visible { display: block; }
    #__fb-shot-notice h4 { margin: 0 0 6px; font-size: 13px; font-weight: 600; }
    #__fb-shot-notice p { margin: 0 0 8px; color: var(--fb-ink-soft); }
    #__fb-shot-notice ul { margin: 0 0 10px; padding-left: 16px; color: var(--fb-ink-soft); }
    #__fb-shot-notice li { margin-bottom: 3px; }
    #__fb-shot-notice .fb-shot-actions { display: flex; gap: 6px; justify-content: flex-end; }
    #__fb-hide-toggle {
      position: fixed; bottom: 24px; right: calc(var(--fb-sidebar-w, 32px) + 12px);
      display: inline-flex; align-items: center; gap: 5px;
      padding: 6px 14px; height: 32px; border-radius: 20px;
      border: none; background: var(--fb-ink); color: var(--fb-primary-ink);
      cursor: pointer; font-size: 12px; font-weight: 500;
      font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif;
      box-shadow: 0 2px 8px rgba(0,0,0,.25);
      transition: background .15s, right .2s;
      z-index: 2147483644;
    }
    #__fb-hide-toggle:hover { background: var(--fb-ink-soft); }
    #__fb-hide-toggle.active { background: var(--fb-primary); }

    #__fb-version-switcher {
      appearance: none; -webkit-appearance: none; -moz-appearance: none;
      margin-left: 2px; padding: 4px 26px 4px 10px; height: 26px;
      border-radius: 6px; border: 1px solid rgba(255,255,255,.25);
      background-color: rgba(255,255,255,.15);
      background-image: url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='10' height='10' viewBox='0 0 24 24' fill='none' stroke='%23ffffff' stroke-width='3' stroke-linecap='round' stroke-linejoin='round'%3E%3Cpath d='M6 9l6 6 6-6'/%3E%3C/svg%3E");
      background-repeat: no-repeat; background-position: right 9px center; background-size: 10px;
      color: var(--fb-primary-ink); font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif;
      font-size: 12px; font-weight: 500; line-height: 1.4; cursor: pointer; outline: none;
      transition: background-color .15s, border-color .15s;
    }
    #__fb-version-switcher:hover { background-color: rgba(255,255,255,.25); }
    #__fb-version-switcher:focus-visible { border-color: rgba(255,255,255,.6); box-shadow: 0 0 0 2px rgba(255,255,255,.25); }
    #__fb-version-switcher option { color: var(--fb-ink); background: var(--fb-surface); font-weight: 500; }

    body.__fb-comment-mode { cursor: crosshair !important; }
    body.__fb-comment-mode * { cursor: crosshair !important; }
    body.__fb-comment-mode.__fb-draft-open,
    body.__fb-comment-mode.__fb-draft-open * { cursor: default !important; }
    body.__fb-comment-mode.__fb-draft-open [id^="__fb-"],
    body.__fb-comment-mode.__fb-draft-open [id^="__fb-"] * { cursor: auto !important; }
    /* Markdown docs annotate by selecting text, so keep the text (I-beam) cursor
       over the document body — but our own chrome keeps its normal pointer. */
    body.__fb-markdown.__fb-comment-mode,
    body.__fb-markdown.__fb-comment-mode .md-doc,
    body.__fb-markdown.__fb-comment-mode .md-doc * { cursor: text !important; }
    body.__fb-markdown.__fb-comment-mode [id^="__fb-"],
    body.__fb-markdown.__fb-comment-mode [id^="__fb-"] * { cursor: auto !important; }

    /* pin layer */
    #__fb-pins {
      position: fixed; top: 0; left: 0; width: 0; height: 0;
      pointer-events: none; z-index: 2147483639;
    }
    .fb-pin {
      position: absolute; width: 28px; height: 28px; border-radius: 50%;
      display: flex; align-items: center; justify-content: center;
      color: var(--fb-primary-ink); font-size: 12px; font-weight: 700;
      font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif;
      box-shadow: 0 2px 8px rgba(0,0,0,.25), 0 0 0 2px var(--fb-pin-halo);
      background: var(--fb-tag);
      cursor: pointer; pointer-events: auto;
      transform: translate(-50%,-50%);
    }
    .fb-pin:hover { transform: translate(-50%,-50%); }
    .fb-pin--draft { opacity: .8; animation: fb-pulse .8s ease-in-out infinite; }
    .fb-pin--focus { animation: fb-focus-pulse 1.2s ease-in-out 3; }
    .fb-pin--dim { opacity: .25; transition: opacity .3s; }
    .fb-cluster--dim { opacity: .25; transition: opacity .3s; }
    @keyframes fb-pulse { 0%,100% { transform: translate(-50%,-50%) scale(1); } 50% { transform: translate(-50%,-50%) scale(1.2); } }
    @keyframes fb-focus-pulse { 0%,100% { box-shadow: 0 2px 8px rgba(0,0,0,.25),0 0 0 2px var(--fb-pin-halo); } 50% { box-shadow: 0 2px 8px rgba(0,0,0,.25),0 0 0 8px var(--fb-primary-ring); } }

    .fb-cluster {
      position: absolute; width: 32px; height: 32px; border-radius: 50%;
      display: flex; align-items: center; justify-content: center;
      background: var(--fb-ink); color: var(--fb-primary-ink); font-size: 12px; font-weight: 700;
      font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif;
      box-shadow: 0 2px 8px rgba(0,0,0,.25), 0 0 0 2px var(--fb-pin-halo);
      cursor: pointer; pointer-events: auto; transform: translate(-50%,-50%);
    }
    .fb-cluster:hover { transform: translate(-50%,-50%); }
    .fb-cluster.fb-cluster--collapse { width: 10px; height: 10px; background: var(--fb-border-strong); }

    /* pin popover */
    .fb-popover {
      position: absolute; left: calc(100% + 8px); top: -4px;
      width: 280px; background: var(--fb-surface);
      border: 1px solid var(--fb-border); border-radius: 12px;
      padding: 12px; font-size: 12px; font-weight: 400; line-height: 1.5;
      font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif;
      box-shadow: 0 4px 16px rgba(0,0,0,.12);
      pointer-events: auto; z-index: 10;
    }
    .fb-popover__tag {
      display: inline-block; padding: 2px 8px; border-radius: 20px;
      font-size: 10px; font-weight: 700; text-transform: uppercase;
      letter-spacing: .04em; color: var(--fb-primary-ink); margin-bottom: 6px;
      background: var(--fb-tag);
    }
    .fb-popover__body { color: var(--fb-ink); white-space: pre-wrap; word-break: break-word; }
    .fb-popover__meta { font-size: 11px; color: var(--fb-ink-soft); margin-top: 4px; }
    .fb-popover__meta.fb-popover__quote { font-style: italic; margin-top: 0; margin-bottom: 6px; }
    .fb-popover__actions { display: flex; align-items: center; justify-content: space-between; margin-top: 8px; padding-top: 8px; border-top: 1px solid var(--fb-border); }
    .fb-popover__timer { font-size: 10px; color: var(--fb-ink-soft); }
    .fb-popover__btns { display: flex; gap: 4px; }
    .fb-icon-btn { display: inline-flex; align-items: center; justify-content: center; width: 24px; height: 24px; border: none; border-radius: 6px; cursor: pointer; background: none; color: var(--fb-ink-soft); }
    .fb-icon-btn:hover { background: var(--fb-primary-tint); color: var(--fb-ink); }
    .fb-icon-btn--danger:hover { background: var(--fb-danger-bg); color: var(--fb-danger); }
    .fb-popover textarea {
      width: 100%; resize: none; border: 1px solid var(--fb-border-strong); border-radius: 8px;
      padding: 6px 8px; font-size: 12px; font-family: inherit; outline: none;
      background: var(--fb-surface); color: var(--fb-ink); line-height: 1.4; margin-top: 6px;
    }
    .fb-popover textarea:focus { border-color: var(--fb-primary); box-shadow: 0 0 0 3px var(--fb-primary-ring); }
    .fb-popover__save { margin-top: 6px; display: flex; gap: 6px; justify-content: flex-end; }
    .fb-btn-sm {
      padding: 4px 12px; border-radius: 6px; font-size: 12px; font-weight: 600;
      cursor: pointer; border: none; font-family: inherit;
    }
    .fb-btn-primary { background: var(--fb-primary); color: var(--fb-primary-ink); }
    .fb-btn-primary:hover { background: var(--fb-primary-hover); }
    .fb-btn-primary:disabled { opacity: .5; cursor: default; }
    .fb-btn-ghost { background: none; color: var(--fb-ink-soft); border: 1px solid var(--fb-border-strong); }
    .fb-btn-ghost:hover { background: var(--fb-primary-tint); }

    /* draft card */
    #__fb-draft-card {
      position: fixed; right: 16px; top: 60px; width: 296px;
      transition: width .15s ease;
      background: var(--fb-surface); border: 1px solid var(--fb-border); border-radius: 12px;
      padding: 16px; box-shadow: 0 8px 24px rgba(0,0,0,.12);
      font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif;
      font-size: 13px; z-index: 2147483645; display: none;
    }
    #__fb-draft-card.has-shot { width: 480px; }
    #__fb-draft-card.visible { display: block; }
    .fb-draft-header { display: flex; align-items: center; justify-content: space-between; margin-bottom: 10px; }
    .fb-draft-title { font-weight: 600; font-size: 13px; color: var(--fb-ink); }
    .fb-draft-close { display: inline-flex; align-items: center; justify-content: center; width: 24px; height: 24px; border: none; border-radius: 6px; cursor: pointer; background: none; color: var(--fb-ink-soft); }
    .fb-draft-close:hover { background: var(--fb-primary-tint); }
    .fb-draft-selector { font-size: 11px; color: var(--fb-ink-soft); margin-bottom: 10px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .fb-tag-row { display: flex; flex-wrap: wrap; gap: 6px; margin-bottom: 10px; }
    .fb-tag-pill {
      padding: 3px 10px; border-radius: 20px; border: 1.5px solid; font-size: 11px;
      font-weight: 600; cursor: pointer; background: none; font-family: inherit;
      transition: background .12s, color .12s;
      border-color: var(--fb-tag); color: var(--fb-tag);
    }
    .fb-tag-pill.active { background: var(--fb-tag); color: var(--fb-primary-ink) !important; }
    #__fb-draft-textarea {
      width: 100%; resize: none; border: 1px solid var(--fb-border-strong); border-radius: 8px;
      padding: 8px 10px; font-size: 13px; font-family: inherit; outline: none;
      background: var(--fb-surface); color: var(--fb-ink); line-height: 1.5;
    }
    #__fb-draft-textarea:focus { border-color: var(--fb-primary); box-shadow: 0 0 0 3px var(--fb-primary-ring); }
    #__fb-draft-submit {
      margin-top: 10px; width: 100%; padding: 8px; border-radius: 8px; border: none;
      background: var(--fb-primary); color: var(--fb-primary-ink); font-size: 13px; font-weight: 600;
      cursor: pointer; font-family: inherit;
    }
    #__fb-draft-submit:hover { background: var(--fb-primary-hover); }
    #__fb-draft-submit:disabled { opacity: .5; cursor: default; }
    /* Draft screenshot preview (HTML prototypes) */
    #__fb-draft-shot-wrap { margin-bottom: 10px; border-radius: 8px; overflow: hidden; border: 1px solid var(--fb-border); background: var(--fb-surface-2); position: relative; line-height: 0; }
    #__fb-draft-shot-wrap img { display: block; width: 100%; height: auto; max-height: 320px; object-fit: cover; object-position: top; }
    #__fb-draft-shot-wrap.no-shot { display: none; }

    /* Click ripple — brief animated ring at click point, HTML proto comment mode */
    .fb-click-ripple {
      position: fixed; border-radius: 50%; pointer-events: none;
      border: 2.5px solid var(--fb-primary); z-index: 2147483646;
      transform: translate(-50%, -50%) scale(0);
      animation: fb-ripple .65s ease-out forwards;
    }
    @keyframes fb-ripple {
      0%   { transform: translate(-50%,-50%) scale(0); opacity: 1; width: 20px; height: 20px; }
      100% { transform: translate(-50%,-50%) scale(1); opacity: 0; width: 72px; height: 72px; }
    }

    /* toast */
    #__fb-toast {
      position: fixed; top: 16px; left: 50%; transform: translateX(-50%) translateY(-8px);
      z-index: 2147483647;
      background: var(--fb-success); color: var(--fb-primary-ink); border-radius: 8px; padding: 10px 16px;
      font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif;
      font-size: 13px; opacity: 0; transition: opacity .2s, transform .2s; pointer-events: none;
      box-shadow: 0 4px 12px rgba(0,0,0,.15);
    }
    #__fb-toast.visible { opacity: 1; transform: translateX(-50%) translateY(0); }
    #__fb-toast.fb-toast--error { background: var(--fb-danger); }

    .fb-popover__replies {
      margin-top: 8px; padding-top: 8px;
      border-top: 1px solid var(--fb-border);
      display: flex; flex-direction: column; gap: 6px;
    }
    .fb-popover__reply { font-size: 12px; line-height: 1.45; }
    .fb-popover__reply-email { font-weight: 600; color: var(--fb-primary-active); margin-right: 4px; }
    .fb-popover__reply-body { color: var(--fb-ink); }
    .fb-popover__reply-date { color: var(--fb-ink-soft); font-size: 11px; margin-left: 4px; }
    .fb-reply-form {
      margin-top: 8px; padding-top: 8px;
      border-top: 1px solid var(--fb-border);
      display: flex; gap: 6px; align-items: flex-start;
    }
    .fb-reply-input {
      flex: 1; resize: none; border: 1px solid var(--fb-border-strong); border-radius: 8px;
      padding: 5px 8px; font-size: 12px; font-family: inherit; outline: none;
      background: var(--fb-surface); color: var(--fb-ink); line-height: 1.4;
    }
    .fb-reply-input:focus { border-color: var(--fb-primary); box-shadow: 0 0 0 2px var(--fb-primary-ring); }
    .fb-reply-btn {
      padding: 5px 10px; border-radius: 6px; font-size: 12px; font-weight: 600;
      cursor: pointer; border: none; background: var(--fb-primary); color: var(--fb-primary-ink);
      font-family: inherit; white-space: nowrap;
    }
    .fb-reply-btn:hover { background: var(--fb-primary-hover); }
    .fb-reply-btn:disabled { opacity: .5; cursor: default; }

    /* ── sidebar ── */
    #__fb-sidebar {
      position: fixed; top: 44px; right: 0;
      height: calc(100vh - 44px);
      z-index: 2147483644;
      display: flex; flex-direction: column;
      background: var(--fb-surface); border-left: 1px solid var(--fb-border);
      font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif;
      transition: width .2s ease;
      box-shadow: -2px 0 8px rgba(0,0,0,.06);
    }
    #__fb-sidebar.expanded { width: 260px; }
    #__fb-sidebar.collapsed { width: 32px; overflow: hidden; }

    /* collapsed strip */
    #__fb-sidebar-strip {
      display: none; flex-direction: column; align-items: center;
      padding-top: 12px; gap: 8px; cursor: pointer; width: 32px; flex: 1;
    }
    #__fb-sidebar.collapsed #__fb-sidebar-strip { display: flex; }
    #__fb-sidebar.collapsed #__fb-sidebar-main { display: none; }
    #__fb-sidebar-badge {
      background: var(--fb-primary); color: var(--fb-primary-ink);
      font-size: 10px; font-weight: 700;
      padding: 2px 6px; border-radius: 10px;
    }
    #__fb-sidebar-strip-label {
      font-size: 9px; color: var(--fb-ink-soft); letter-spacing: .04em;
      writing-mode: vertical-rl; transform: rotate(180deg); font-weight: 500;
    }

    /* expanded main */
    #__fb-sidebar-main { display: flex; flex-direction: column; flex: 1; overflow: hidden; }
    #__fb-sidebar-tabs {
      display: flex; align-items: center; border-bottom: 1px solid var(--fb-border); flex-shrink: 0;
    }
    .fb-sidebar-tab {
      flex: 1; padding: 9px 6px; text-align: center;
      font-size: 11px; font-weight: 500; color: var(--fb-ink-soft);
      border-bottom: 2px solid transparent; cursor: pointer; border-top: none;
      border-left: none; border-right: none; background: none;
      font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif;
      white-space: nowrap;
    }
    .fb-sidebar-tab.active { font-weight: 600; color: var(--fb-primary); border-bottom-color: var(--fb-primary); }
    .fb-sidebar-tab-badge {
      display: inline-block; font-size: 9px; font-weight: 700;
      padding: 1px 6px; border-radius: 10px; margin-left: 3px;
    }
    .fb-sidebar-tab.active .fb-sidebar-tab-badge { background: var(--fb-primary); color: var(--fb-primary-ink); }
    .fb-sidebar-tab:not(.active) .fb-sidebar-tab-badge { background: var(--fb-border); color: var(--fb-ink-soft); }
    #__fb-sidebar-collapse {
      padding: 9px 8px; color: var(--fb-ink-soft); cursor: pointer; font-size: 14px;
      background: none; border: none; line-height: 1; flex-shrink: 0;
      font-family: inherit;
    }
    #__fb-sidebar-collapse:hover { color: var(--fb-ink); }
    #__fb-sidebar-strip #__fb-sidebar-collapse { transform: none; }

    /* panels */
    #__fb-sidebar-pins,
    #__fb-sidebar-general { display: none; flex-direction: column; flex: 1; overflow: hidden; }
    #__fb-sidebar-pins.active,
    #__fb-sidebar-general.active { display: flex; }

    /* pins list */
    #__fb-sidebar-pins-list { flex: 1; overflow-y: auto; padding: 8px; display: flex; flex-direction: column; gap: 6px; }
    .fb-sidebar-pin-row {
      padding: 8px 10px; border-radius: 8px; border: 1px solid var(--fb-border);
      cursor: pointer; background: var(--fb-surface);
    }
    .fb-sidebar-pin-row:hover { background: var(--fb-primary-faint); border-color: var(--fb-primary-ring); }
    .fb-sidebar-pin-row-head { display: flex; align-items: center; gap: 6px; margin-bottom: 4px; }
    .fb-sidebar-pin-dot {
      width: 20px; height: 20px; border-radius: 50%; flex-shrink: 0;
      display: flex; align-items: center; justify-content: center;
      color: var(--fb-primary-ink); font-size: 9px; font-weight: 700;
      box-shadow: 0 1px 3px rgba(0,0,0,.2), 0 0 0 1.5px var(--fb-pin-halo);
      background: var(--fb-tag);
    }
    .fb-sidebar-pin-email {
      font-size: 10px; font-weight: 600; color: var(--fb-primary-active);
      flex: 1; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
    }
    .fb-sidebar-pin-tag {
      font-size: 9px; font-weight: 700; text-transform: uppercase; letter-spacing: .04em;
      color: var(--fb-primary-ink); padding: 1px 5px; border-radius: 4px; flex-shrink: 0;
      background: var(--fb-tag);
    }
    .fb-sidebar-pin-body {
      font-size: 11px; color: var(--fb-ink); line-height: 1.4;
      overflow: hidden; display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical;
    }
    .fb-sidebar-pin-replies { font-size: 10px; color: var(--fb-ink-soft); margin-top: 3px; }
    .fb-sidebar-pin-replies--unresolved { font-style: italic; }
    .fb-sidebar-pin-avail {
      display: inline-flex; align-items: center; gap: 3px;
      margin-top: 4px; font-size: 10px; color: var(--fb-warning);
      background: var(--fb-warning-bg); border: 1px solid var(--fb-warning-border);
      border-radius: 4px; padding: 2px 6px; font-weight: 500;
    }
    .fb-sidebar-pin-row--unavailable { opacity: 0.85; }
    /* Inline thread shown in the sidebar when the target isn't on screen. */
    .fb-inline-thread { margin-top: 6px; border-top: 1px solid var(--fb-border); padding-top: 6px; }
    .fb-inline-thread__reply { font-size: 11px; line-height: 1.45; margin-top: 4px; }
    .fb-inline-thread__reply-email { font-weight: 600; color: var(--fb-primary-active); margin-right: 4px; }
    .fb-inline-thread__reply-date { color: var(--fb-ink-soft); font-size: 10px; margin-left: 4px; }
    .fb-inline-thread textarea {
      width: 100%; box-sizing: border-box; margin-top: 6px; resize: vertical;
      font: inherit; font-size: 11px; border: 1px solid var(--fb-border-strong);
      border-radius: 4px; padding: 4px 6px;
    }
    .fb-inline-thread textarea:focus { outline: none; border-color: var(--fb-primary); box-shadow: 0 0 0 3px var(--fb-primary-ring); }
    .fb-inline-thread__btn {
      margin-top: 4px; font-size: 10px; font-weight: 600; cursor: pointer;
      color: var(--fb-primary-ink); background: var(--fb-primary); border: none;
      border-radius: 4px; padding: 3px 10px;
    }
    .fb-inline-thread__btn:disabled { opacity: 0.5; cursor: default; }
    .fb-sidebar-empty {
      flex: 1; display: flex; align-items: center; justify-content: center;
      font-size: 12px; color: var(--fb-ink-faint); text-align: center; padding: 16px;
    }

    /* general tab */
    #__fb-sidebar-gen-list { flex: 1; overflow-y: auto; padding: 8px; display: flex; flex-direction: column; gap: 6px; }
    .fb-sidebar-gen-item {
      padding: 8px 10px; border-radius: 8px; border: 1px solid var(--fb-border);
    }
    .fb-sidebar-gen-email { font-size: 10px; font-weight: 600; color: var(--fb-primary-active); margin-bottom: 3px; }
    .fb-sidebar-gen-body { font-size: 11px; color: var(--fb-ink); line-height: 1.4; white-space: pre-wrap; word-break: break-word; }
    .fb-sidebar-gen-date { font-size: 10px; color: var(--fb-ink-soft); margin-top: 3px; }
    #__fb-sidebar-gen-form {
      padding: 8px; border-top: 1px solid var(--fb-border); flex-shrink: 0;
    }
    #__fb-sidebar-gen-input {
      width: 100%; box-sizing: border-box; resize: none;
      border: 1px solid var(--fb-border-strong); border-radius: 6px;
      padding: 6px 8px; font-size: 11px; font-family: inherit; outline: none;
      background: var(--fb-surface); color: var(--fb-ink); line-height: 1.4;
    }
    #__fb-sidebar-gen-input:focus { border-color: var(--fb-primary); box-shadow: 0 0 0 3px var(--fb-primary-ring); }
    #__fb-sidebar-gen-submit {
      margin-top: 6px; width: 100%; padding: 6px; border-radius: 6px; border: none;
      background: var(--fb-primary); color: var(--fb-primary-ink); font-size: 11px; font-weight: 600;
      cursor: pointer; font-family: inherit;
    }
    #__fb-sidebar-gen-submit:hover { background: var(--fb-primary-hover); }
    #__fb-sidebar-gen-submit:disabled { opacity: .5; cursor: default; }

    /* Copy thread link button (plan §4) */
    .fb-copy-thread-btn {
      display: inline-flex; align-items: center; gap: 3px;
      margin-top: 4px; font-size: 10px; font-weight: 500; color: var(--fb-primary-active);
      background: none; border: none; cursor: pointer; padding: 2px 0;
      font-family: inherit; opacity: 0.7;
    }
    .fb-copy-thread-btn:hover { opacity: 1; }
    /* Highlight a just-focused general comment item */
    .fb-sidebar-gen-item { transition: background .3s; }
    .fb-gen--highlight { background: var(--fb-primary-tint-2) !important; border-color: var(--fb-primary-ring) !important; }

    /* Keyboard focus for the div-based controls (pins, clusters, sidebar rows). */
    .fb-pin:focus-visible, .fb-cluster:focus-visible { outline: none; box-shadow: 0 2px 8px rgba(0,0,0,.25), 0 0 0 2px var(--fb-pin-halo), 0 0 0 5px var(--fb-primary-ring); }
    .fb-sidebar-pin-row:focus-visible { outline: none; border-color: var(--fb-primary); box-shadow: 0 0 0 3px var(--fb-primary-ring); }

    /* Draft composer: kept-draft status + explicit Discard. */
    #__fb-draft-status { display: none; font-size: 11px; color: var(--fb-ink-soft); margin: -4px 0 8px; }
    #__fb-draft-status.visible { display: block; }
    #__fb-draft-discard {
      display: none; margin-top: 6px; width: 100%; padding: 6px; border-radius: 8px;
      border: 1px solid var(--fb-border-strong); background: none; color: var(--fb-ink-soft);
      font-size: 12px; font-weight: 500; cursor: pointer; font-family: inherit;
    }
    #__fb-draft-discard:hover { background: var(--fb-danger-bg); color: var(--fb-danger); }
    #__fb-draft-discard.visible { display: block; }
    /* "Draft saved" dot on the Comment mode button while a kept draft exists. */
    .fb-mode-btn .fb-draft-dot { display: none; width: 6px; height: 6px; border-radius: 50%; background: var(--fb-primary-ink); }
    .fb-mode-btn.fb-has-draft .fb-draft-dot { display: inline-block; }

    /* Sidebar notices: load error / access error / new-version notice. */
    #__fb-sidebar-notices { flex-shrink: 0; display: flex; flex-direction: column; gap: 6px; padding: 0 8px; }
    #__fb-sidebar-notices:empty { display: none; }
    #__fb-sidebar-notices > :first-child { margin-top: 8px; }
    .fb-sidebar-notice {
      font-size: 11px; line-height: 1.45; border-radius: 8px; padding: 8px 10px;
      display: flex; align-items: flex-start; gap: 6px;
      color: var(--fb-ink); background: var(--fb-primary-tint-2); border: 1px solid var(--fb-primary-ring);
    }
    .fb-sidebar-notice--error { color: var(--fb-danger); background: var(--fb-danger-bg); border-color: var(--fb-danger); }
    .fb-sidebar-notice--warn { color: var(--fb-warning); background: var(--fb-warning-bg); border-color: var(--fb-warning-border); }
    .fb-sidebar-notice__body { flex: 1; min-width: 0; }
    .fb-sidebar-notice__link {
      background: none; border: none; padding: 0; margin-left: 2px; cursor: pointer;
      font: inherit; font-weight: 600; color: var(--fb-primary-active); text-decoration: underline;
    }
    .fb-sidebar-notice__btn {
      margin-top: 6px; display: inline-block; padding: 3px 10px; border-radius: 6px;
      border: 1px solid currentColor; background: var(--fb-surface); color: inherit;
      font: inherit; font-weight: 600; cursor: pointer;
    }
    .fb-sidebar-notice__btn:disabled { opacity: .5; cursor: default; }
    .fb-sidebar-notice__x {
      flex-shrink: 0; border: none; background: none; cursor: pointer; padding: 0 2px;
      font-size: 14px; line-height: 1; color: var(--fb-ink-soft);
    }
    .fb-sidebar-notice__x:hover { color: var(--fb-ink); }

    /* Bottom-sheet header (narrow screens only). */
    #__fb-sidebar-sheet-head { display: none; align-items: center; justify-content: space-between; padding: 8px 10px 6px 14px; border-bottom: 1px solid var(--fb-border); flex-shrink: 0; }
    #__fb-sidebar-sheet-title { font-size: 13px; font-weight: 600; color: var(--fb-ink); }
    #__fb-sidebar-sheet-close {
      display: inline-flex; align-items: center; justify-content: center; width: 32px; height: 32px;
      border: none; border-radius: 8px; background: none; color: var(--fb-ink-soft); cursor: pointer;
    }
    #__fb-sidebar-sheet-close:hover { background: var(--fb-primary-tint); color: var(--fb-ink); }
    #__fb-sheet-backdrop { display: none; position: fixed; inset: 0; background: rgba(0,0,0,.3); z-index: 2147483643; }

    /* ── narrow screens (< 768px; toggled by matchMedia in JS so the layout
       maths in layoutFrame/positionDraftCard agree with the CSS) ──
       The prototype keeps the full viewport width; the sidebar becomes a
       floating "Comments" pill when collapsed and a bottom sheet when open. */
    body.__fb-narrow #__fb-toolbar { padding: 0 8px; gap: 6px; }
    body.__fb-narrow #__fb-toolbar-hint { display: none !important; }
    /* Phones: icon-only brand + screenshot toggle so the mode switcher fits. */
    body.__fb-narrow #__fb-toolbar-title, body.__fb-narrow #__fb-shot-label { display: none; }
    body.__fb-narrow #__fb-sidebar { transition: none; }
    body.__fb-narrow #__fb-sidebar.collapsed {
      top: auto; bottom: 16px; right: 12px; width: auto; height: auto;
      border: 1px solid var(--fb-border); border-radius: 20px;
      box-shadow: 0 2px 8px rgba(0,0,0,.18);
    }
    body.__fb-narrow #__fb-sidebar.collapsed #__fb-sidebar-strip {
      flex-direction: row; padding: 8px 14px; width: auto; gap: 6px;
    }
    body.__fb-narrow #__fb-sidebar-strip-label { writing-mode: horizontal-tb; transform: none; font-size: 12px; color: var(--fb-ink); }
    body.__fb-narrow #__fb-sidebar.expanded {
      top: auto; bottom: 0; left: 0; right: 0; width: 100%;
      height: min(70vh, calc(100vh - 56px));
      border-left: none; border-top: 1px solid var(--fb-border);
      border-radius: 14px 14px 0 0; box-shadow: 0 -8px 24px rgba(0,0,0,.18);
      z-index: 2147483646;
    }
    body.__fb-narrow #__fb-sidebar.expanded #__fb-sidebar-sheet-head { display: flex; }
    body.__fb-narrow #__fb-sidebar-tabs #__fb-sidebar-collapse { display: none; }
    body.__fb-narrow.__fb-sheet-open #__fb-sheet-backdrop { display: block; }
    body.__fb-narrow #__fb-hide-toggle { right: auto; left: 12px; bottom: 16px; }
    body.__fb-narrow #__fb-draft-card { max-width: calc(100vw - 16px); box-sizing: border-box; }
    body.__fb-narrow .fb-popover { max-width: calc(100vw - 24px); }
  `;

  ensureDesignSystem();
  const styleEl = document.createElement('style');
  styleEl.textContent = STYLE;
  document.head.appendChild(styleEl);

  /* ── adjust body to not be hidden behind toolbar ── */
  // Framed mode sizes the iframe explicitly (layoutFrame) rather than padding the
  // shell body, so this padding is only for the in-document (markdown) layout.
  if (!IS_FRAMED) document.body.style.paddingTop = '44px';

  /* ── toolbar ── */
  const toolbar = document.createElement('div');
  toolbar.id = '__fb-toolbar';
  toolbar.innerHTML = `
    <div id="__fb-toolbar-left">
      <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" class="fb-toolbar-logo" width="18" height="18"><path d="M13.13 22.19L11.5 18.36C13.07 17.78 14.54 17 15.9 16.09L13.13 22.19M5.64 12.5L1.81 10.87L7.91 8.1C7 9.46 6.22 10.93 5.64 12.5M21.61 2.39C21.61 2.39 16.66 .269 11 5.93C8.81 8.12 7.5 10.53 6.65 12.64C6.37 13.39 6.56 14.21 7.11 14.77L9.24 16.89C9.79 17.45 10.61 17.63 11.36 17.35C13.5 16.53 15.88 15.19 18.07 13C23.73 7.34 21.61 2.39 21.61 2.39M14.54 9.46C13.76 8.68 13.76 7.41 14.54 6.63S16.59 5.85 17.37 6.63C18.14 7.41 18.15 8.68 17.37 9.46C16.59 10.24 15.32 10.24 14.54 9.46M8.88 16.53L7.47 15.12L8.88 16.53M6.24 22L9.88 18.36C9.54 18.27 9.21 18.12 8.91 17.91L4.83 22H6.24M2 22H3.41L8.18 17.24L6.76 15.83L2 20.59V22M2 19.17L6.09 15.09C5.88 14.79 5.73 14.46 5.64 14.12L2 17.76V19.17Z"/></svg>
      <span id="__fb-toolbar-title">DraftKite</span>
      <span id="__fb-toolbar-hint">
        <svg width="13" height="13" fill="none" stroke="currentColor" stroke-width="2" viewBox="0 0 24 24" class="fb-noshrink"><path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"/></svg>
        <span id="__fb-toolbar-hint-text"></span>
      </span>
    </div>
    <div id="__fb-toolbar-right">
      <button id="__fb-shot-btn" type="button" aria-label="Screenshots" title="Capture a screenshot of the shared view when you place a comment">
        <svg width="13" height="13" fill="none" stroke="currentColor" stroke-width="2" viewBox="0 0 24 24"><path d="M23 19a2 2 0 0 1-2 2H3a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h4l2-3h6l2 3h4a2 2 0 0 1 2 2z"/><circle cx="12" cy="13" r="4"/></svg>
        <span id="__fb-shot-label">Enable screenshots</span>
      </button>
      <div id="__fb-mode-switcher">
        <button class="fb-mode-btn active-view" data-mode="view">
          <svg width="13" height="13" fill="none" stroke="currentColor" stroke-width="2" viewBox="0 0 24 24"><path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z"/><circle cx="12" cy="12" r="3"/></svg>
          View
        </button>
        <button class="fb-mode-btn" data-mode="comment">
          <svg width="13" height="13" fill="none" stroke="currentColor" stroke-width="2" viewBox="0 0 24 24"><path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"/></svg>
          Comment<span class="fb-draft-dot" aria-hidden="true"></span>
        </button>
      </div>
    </div>
  `;
  document.body.insertBefore(toolbar, document.body.firstChild);

  // Version switcher: only when more than one published version exists. Reloads
  // the share URL with ?version=N (CSP-safe: addEventListener, no inline handler).
  if (VERSIONS.length > 1) {
    const toolbarLeft = toolbar.querySelector('#__fb-toolbar-left');
    const sel = document.createElement('select');
    sel.id = '__fb-version-switcher';
    VERSIONS.forEach(function (v) {
      const opt = document.createElement('option');
      opt.value = v.version;
      opt.textContent = 'v' + v.version + (v.isCurrent ? ' (live)' : '');
      if (VERSION != null && v.version === VERSION) opt.selected = true;
      sel.appendChild(opt);
    });
    sel.addEventListener('change', function () {
      gotoVersion(sel.value);
    });
    toolbarLeft.appendChild(sel);
  }

  // Comment-mode hint text lives inline in the toolbar (shown via the
  // body.__fb-comment-mode CSS). Wording depends on how this proto is annotated.
  const hintText = document.getElementById('__fb-toolbar-hint-text');
  if (hintText) {
    hintText.innerHTML = (IS_MARKDOWN
      ? 'Select any text to leave a comment · '
      : 'Click any element to leave a comment · ') + '<kbd>Esc</kbd> to exit';
  }
  // Tag the body so the markdown-only CSS (text cursor, selection-first) applies.
  if (IS_MARKDOWN) document.body.classList.add('__fb-markdown');

  /* ── pin layer ── */
  const pinContainer = document.createElement('div');
  pinContainer.id = '__fb-pins';
  document.body.appendChild(pinContainer);

  /* ── range highlight / gutter marker layer ── */
  const rangeLayer = document.createElement('div');
  rangeLayer.id = '__fb-ranges';
  rangeLayer.style.cssText = 'position:fixed;top:0;left:0;width:0;height:0;pointer-events:none;z-index:2147483637';
  document.body.appendChild(rangeLayer);

  /* ── sidebar ── */
  const sidebar = document.createElement('div');
  sidebar.id = '__fb-sidebar';
  sidebar.innerHTML = `
  <div id="__fb-sidebar-strip" title="Show comments">
    <button id="__fb-sidebar-collapse" type="button" aria-label="Show comments" aria-expanded="false">&#8250;</button>
    <span id="__fb-sidebar-badge">0</span>
    <span id="__fb-sidebar-strip-label">Comments</span>
  </div>
  <div id="__fb-sidebar-main">
    <div id="__fb-sidebar-sheet-head">
      <span id="__fb-sidebar-sheet-title">Comments</span>
      <button id="__fb-sidebar-sheet-close" type="button" aria-label="Close comments">
        <svg width="16" height="16" fill="none" stroke="currentColor" stroke-width="2.5" viewBox="0 0 24 24" aria-hidden="true"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg>
      </button>
    </div>
    <div id="__fb-sidebar-tabs">
      <button class="fb-sidebar-tab active" data-tab="pins">
        Pins <span class="fb-sidebar-tab-badge" id="__fb-pins-badge">0</span>
      </button>
      <button class="fb-sidebar-tab" data-tab="general">
        General <span class="fb-sidebar-tab-badge" id="__fb-gen-badge">0</span>
      </button>
      <button id="__fb-brief-btn" type="button" title="Review brief">
        <span class="fb-brief-dot"></span>Review brief
      </button>
      <button id="__fb-sidebar-collapse" type="button" aria-label="Collapse comments" aria-expanded="true">&#8250;</button>
    </div>
    <div id="__fb-sidebar-notices"></div>
    <div id="__fb-sidebar-pins" class="active">
      <div id="__fb-sidebar-pins-list"></div>
    </div>
    <div id="__fb-sidebar-general">
      <div id="__fb-sidebar-gen-list"></div>
      <div id="__fb-sidebar-gen-form">
        <textarea id="__fb-sidebar-gen-input" rows="3" placeholder="Add a general comment…"></textarea>
        <button id="__fb-sidebar-gen-submit">Post comment</button>
      </div>
    </div>
  </div>
`;
  document.body.appendChild(sidebar);

  // Narrow-screen bottom-sheet backdrop (only displayed via body.__fb-narrow.__fb-sheet-open).
  const sheetBackdrop = document.createElement('div');
  sheetBackdrop.id = '__fb-sheet-backdrop';
  document.body.appendChild(sheetBackdrop);

  /* ── hide-comments toggle ── */
  const hideToggleEl = document.createElement('button');
  hideToggleEl.id = '__fb-hide-toggle';
  hideToggleEl.type = 'button';
  hideToggleEl.setAttribute('aria-pressed', 'false');
  document.body.appendChild(hideToggleEl);
  // HTML prototypes have no on-canvas pins to show/hide — the toggle is irrelevant.
  if (IS_HTML_PROTO) hideToggleEl.style.display = 'none';

  /* ── draft card ── */
  const draftCard = document.createElement('div');
  draftCard.id = '__fb-draft-card';
  draftCard.innerHTML = `
    <div class="fb-draft-header">
      <span class="fb-draft-title">New comment</span>
      <button class="fb-draft-close" id="__fb-draft-close" type="button" aria-label="Close comment composer (your text is kept)" title="Close — your text is kept">
        <svg aria-hidden="true" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2.5" viewBox="0 0 24 24"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg>
      </button>
    </div>
    <div class="fb-draft-selector" id="__fb-draft-selector"></div>
    <div id="__fb-draft-shot-wrap" class="no-shot">
      <img id="__fb-draft-shot-img" alt="" />
    </div>
    <div class="fb-tag-row" id="__fb-tag-row">
      ${TAGS.map(t => `<button type="button" aria-pressed="false" class="fb-tag-pill ${tagCls(t)}" data-tag="${t}">${TAG_LABEL[t]}</button>`).join('')}
    </div>
    <div id="__fb-draft-status" role="status" aria-live="polite"></div>
    <textarea id="__fb-draft-textarea" rows="4" placeholder="What's your feedback?" aria-label="Comment text"></textarea>
    <button id="__fb-draft-submit" type="button" disabled title="Post comment (Ctrl/⌘+Enter)">Post comment</button>
    <button id="__fb-draft-discard" type="button">Discard draft</button>
  `;
  document.body.appendChild(draftCard);

  /* ── toast ── */
  const toast = document.createElement('div');
  toast.id = '__fb-toast';
  document.body.appendChild(toast);

  /* ── screenshot opt-in notice panel ── */
  // A styled inline panel (preferred over window.confirm) shown once, before the
  // first getDisplayMedia prompt, explaining what capture does. The Enable button
  // handler calls getDisplayMedia directly so the user gesture is preserved.
  const shotNotice = document.createElement('div');
  shotNotice.id = '__fb-shot-notice';
  shotNotice.innerHTML = `
    <h4>Enable screenshots?</h4>
    <p>When you place a comment, DraftKite will capture a screenshot of the view you're sharing, so the prototype owner sees exactly what you saw.</p>
    <ul>
      <li>Your browser will ask what to share — pick <strong>this tab</strong>, not your whole screen.</li>
      <li>A recording indicator stays visible while sharing is on.</li>
      <li>Avoid entering anything into the prototype you don't want preserved.</li>
    </ul>
    <div class="fb-shot-actions">
      <button class="fb-btn-sm fb-btn-ghost" id="__fb-shot-cancel">Not now</button>
      <button class="fb-btn-sm fb-btn-primary" id="__fb-shot-ok">Enable</button>
    </div>
  `;
  document.body.appendChild(shotNotice);

  // Centered modal prompt shown the first time a reviewer switches to comment mode
  // without screenshots enabled. Welcoming, not alarming — explains the value and
  // lets them opt in or skip. Only shown once per session.
  const shotPromptBackdrop = document.createElement('div');
  shotPromptBackdrop.id = '__fb-shot-prompt-backdrop';
  shotPromptBackdrop.innerHTML = `
    <div id="__fb-shot-prompt">
      <div id="__fb-shot-prompt-icon">
        <svg width="22" height="22" fill="none" stroke="currentColor" stroke-width="2" viewBox="0 0 24 24"><path d="M23 19a2 2 0 0 1-2 2H3a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h4l2-3h6l2 3h4a2 2 0 0 1 2 2z"/><circle cx="12" cy="13" r="4"/></svg>
      </div>
      <h4>Add a screenshot to your comment?</h4>
      <p>Enabling screenshots lets the prototype owner see the exact context of your feedback — what was on screen when you wrote it. This makes comments much easier to understand, especially on complex flows.</p>
      <div class="fb-shot-prompt-actions">
        <button id="__fb-shot-prompt-enable" type="button">
          <svg width="13" height="13" fill="none" stroke="currentColor" stroke-width="2" viewBox="0 0 24 24"><path d="M23 19a2 2 0 0 1-2 2H3a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h4l2-3h6l2 3h4a2 2 0 0 1 2 2z"/><circle cx="12" cy="13" r="4"/></svg>
          Enable screenshots
        </button>
        <button id="__fb-shot-prompt-skip" type="button">Continue without screenshots</button>
      </div>
    </div>
  `;
  document.body.appendChild(shotPromptBackdrop);

  // Review brief welcome panel. One component serves the auto-welcome, manual
  // reopen, and (admin) preview so the views cannot disagree (plan §1). The
  // body HTML is already sanitized server-side by the restricted brief renderer.
  const briefBackdrop = document.createElement('div');
  briefBackdrop.id = '__fb-brief-backdrop';
  briefBackdrop.setAttribute('role', 'dialog');
  briefBackdrop.setAttribute('aria-modal', 'true');
  briefBackdrop.setAttribute('aria-labelledby', '__fb-brief-title');
  briefBackdrop.innerHTML = `
    <div id="__fb-brief">
      <div id="__fb-brief-head">
        <div class="fb-brief-titles">
          <div id="__fb-brief-kicker"></div>
          <h2 id="__fb-brief-title"></h2>
          <div id="__fb-brief-meta"></div>
        </div>
        <button id="__fb-brief-close" type="button" aria-label="Close review brief">&times;</button>
      </div>
      <div id="__fb-brief-body"></div>
      <div id="__fb-brief-foot">
        <button id="__fb-brief-start" type="button">Start reviewing</button>
      </div>
    </div>`;
  document.body.appendChild(briefBackdrop);

  let briefFocusReturn = null; // element to restore focus to on close
  let briefUpdatedHeading = false;

  // Open the panel. `opts.updated` picks the "Review brief updated" heading.
  function openBrief(opts) {
    if (!REVIEW_BRIEF) return;
    briefFocusReturn = document.activeElement;
    const updated = (opts && opts.updated) || briefUpdatedHeading;
    document.getElementById('__fb-brief-kicker').textContent = updated ? 'Review brief updated' : 'Welcome to the prototype';
    document.getElementById('__fb-brief-title').textContent = REVIEW_BRIEF.heading || 'Review brief';
    const meta = document.getElementById('__fb-brief-meta');
    meta.textContent = (VERSION != null ? `Version ${VERSION}` : '') ;
    document.getElementById('__fb-brief-body').innerHTML = REVIEW_BRIEF.bodyHtml || '';
    const startBtn = document.getElementById('__fb-brief-start');
    startBtn.textContent = updated ? 'Continue reviewing' : 'Start reviewing';
    briefBackdrop.classList.add('visible');
    // Move focus into the dialog (the close control) without forcing scroll.
    setTimeout(() => { try { document.getElementById('__fb-brief-close').focus(); } catch (_) {} }, 0);
  }

  // Close the panel. `record=true` persists this actor's dismissal for the exact
  // revision; backdrop clicks pass record=false so a stray click is not a dismissal.
  function closeBrief(record) {
    if (!briefBackdrop.classList.contains('visible')) return;
    briefBackdrop.classList.remove('visible');
    briefUpdatedHeading = false;
    if (briefFocusReturn && briefFocusReturn.focus) { try { briefFocusReturn.focus(); } catch (_) {} }
    if (record && REVIEW_BRIEF && !briefDismissedThisLoad) {
      briefDismissedThisLoad = true;
      if (REVIEW_BRIEF) REVIEW_BRIEF.seen = true;
      updateBriefButton();
      // Fire-and-forget: a failed persist never blocks review (plan §6). The
      // in-memory suppression above already stops a re-open this page load.
      fetch(withVersion('/api/prototypes/' + PROTO_ID + '/versions/' + (VERSION != null ? VERSION : 0) + '/review-brief/dismiss'), {
        method: 'POST',
        credentials: 'include',
        headers: withCsrf({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({ revisionId: REVIEW_BRIEF.revisionId }),
      }).catch(() => {});
    }
  }

  // Reflect brief availability + unseen state on the sidebar button.
  function updateBriefButton() {
    const btn = document.getElementById('__fb-brief-btn');
    if (!btn) return;
    if (REVIEW_BRIEF) {
      btn.classList.add('fb-has-brief');
      btn.classList.toggle('fb-unseen', !REVIEW_BRIEF.seen);
    } else {
      btn.classList.remove('fb-has-brief', 'fb-unseen');
    }
  }

  // Wire controls. The backdrop click does NOT record a dismissal (plan §2).
  document.getElementById('__fb-brief-close').addEventListener('click', () => closeBrief(true));
  document.getElementById('__fb-brief-start').addEventListener('click', () => closeBrief(true));
  briefBackdrop.addEventListener('click', (e) => { if (e.target === briefBackdrop) closeBrief(false); });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && briefBackdrop.classList.contains('visible')) closeBrief(true);
  });
  const briefBtnEl = document.getElementById('__fb-brief-btn');
  if (briefBtnEl) briefBtnEl.addEventListener('click', () => openBrief({ updated: false }));

  /* ── helpers ── */
  // The reviewer's current page. In framed mode this is the iframe's URL (from the
  // bridge); otherwise it is the shell/document's own location.
  function currentHref() {
    return IS_FRAMED ? (framedHref || '') : location.href;
  }
  function currentPageKey() {
    if (IS_FRAMED) return pageKeyOf(framedHref || '');
    if (location.hash && location.hash.length > 1) return location.hash.slice(1);
    return location.pathname + location.search;
  }
  function pageKeyOf(url) {
    try {
      const u = new URL(url);
      if (u.hash && u.hash.length > 1) return u.hash.slice(1);
      return u.pathname + u.search;
    } catch (_) { return url; }
  }

  /* ── state ── */
  let mode = 'view';
  let commentsHidden = false; // View-tab toggle: hide on-canvas pins + range highlights for a clean read
  let pins = [];          // [{id,email,element_selector,comment,created_at,order,tag,x_pct,y_pct,page_url}]
  let generalComments = [];
  let sidebarExpanded = false;
  let pinPositions = {};  // {id: {x,y,visible}}
  let pinElements = {};   // {id: domElement} — persistent map for RAF repositioning
  let clusterElements = []; // cluster bubble elements for dimming
  let openPinId = null;
  let openClusterKey = null;
  let draft = null;       // {selector, xPct, yPct, tag}
  let rafId = null;
  let editingPinId = null;
  let unpinActive = null; // callback to close whichever pin is currently pinned open
  let reopenPinId = null; // set before loadPins(); consumed by renderPinEl to reopen the popover after re-render
  let navHistory = [];   // page URLs visited this session, for breadcrumb
  let rangeComments = [];        // [{id,email,comment,tag,anchor_quote,anchor_prefix,anchor_suffix,anchor_start,anchor_end,page_url,replies,created_at, order, __unresolved}]
  let rangeDraft = null;         // { anchor, tagSel } pending selection comment
  let suppressNextClick = false; // swallow the click that ends a selection mouseup
  let openRangePopoverEl = null; // the currently-open range popover element (one at a time)
  let now = Date.now();
  let loadError = null;          // null | 'auth' | 'generic' — last loadPins() failure
  let loadingPins = false;

  setInterval(() => { now = Date.now(); }, 1000);

  /* ── kept drafts (no silent loss of half-typed text) ──
     A composer that is closed while it holds non-whitespace text is KEPT, not
     discarded: mode switches, Esc, click-outside, sidebar/deep-link navigation
     all stash the text + tag + target, and reopening the composer for the same
     target (or re-entering Comment mode) restores it. Only a successful post or
     the explicit "Discard draft" button clears it. Reply / general composers are
     kept the same way, keyed by parent comment id.
     Mirrored to sessionStorage (per prototype + version + reviewer) so a reload
     doesn't lose it either. Screenshot bytes are NEVER persisted — the in-memory
     copy keeps `shot` for the current page load only. */
  const DRAFT_STORE_KEY = '__fb_drafts:' + PROTO_ID + ':' + (VERSION == null ? 'cur' : VERSION) + ':' + (EMAIL || 'anon');
  const GENERAL_REPLY_KEY = '__general__';
  let keptDrafts = {};   // { [targetKey]: {key,kind,text,tag,page,selector,xPct,yPct,anchor,label,ts, shot?} }
  let replyDrafts = {};  // { [parentId | '__general__']: text }
  try {
    const saved = JSON.parse(sessionStorage.getItem(DRAFT_STORE_KEY) || 'null');
    if (saved && typeof saved === 'object') {
      if (saved.comments && typeof saved.comments === 'object') keptDrafts = saved.comments;
      if (saved.replies && typeof saved.replies === 'object') replyDrafts = saved.replies;
    }
  } catch (_) {}
  function persistDrafts() {
    try {
      const comments = {};
      Object.keys(keptDrafts).forEach(k => {
        const d = Object.assign({}, keptDrafts[k]);
        delete d.shot; // never store screenshot bytes
        comments[k] = d;
      });
      if (!Object.keys(comments).length && !Object.keys(replyDrafts).length) sessionStorage.removeItem(DRAFT_STORE_KEY);
      else sessionStorage.setItem(DRAFT_STORE_KEY, JSON.stringify({ comments, replies: replyDrafts }));
    } catch (_) {}
    renderDraftIndicator();
  }
  // Stable key for "the same target". HTML prototypes have no DOM anchor (each
  // click is a screenshot point), so one kept draft per page is restored into
  // the next composer opened on that page.
  function draftKeyFor(d, rd) {
    const page = currentPageKey();
    if (rd && rd.anchor) return 'range:' + page + ':' + (rd.anchor.start == null ? '' : rd.anchor.start) + ':' + String(rd.anchor.quote || '').slice(0, 200);
    if (d && IS_HTML_PROTO) return 'html:' + page;
    if (d) return 'el:' + page + ':' + (d.selector || '');
    return null;
  }
  function draftTextarea() { return document.getElementById('__fb-draft-textarea'); }
  // Upsert (text present) or drop (blank) the kept draft for the open composer.
  function syncKeptDraft() {
    if (!draft && !rangeDraft) return null;
    const key = draftKeyFor(draft, rangeDraft);
    if (!key) return null;
    const text = draftTextarea().value;
    if (!text.trim()) { delete keptDrafts[key]; persistDrafts(); return null; }
    const rec = {
      key, text, ts: Date.now(), page: currentPageKey(),
      kind: rangeDraft ? 'range' : (IS_HTML_PROTO ? 'html' : 'el'),
      tag: rangeDraft ? (rangeDraft.tagSel || null) : (draft.tag || null),
      label: document.getElementById('__fb-draft-selector').textContent || '',
    };
    if (rangeDraft) rec.anchor = rangeDraft.anchor;
    else { rec.selector = draft.selector || null; rec.xPct = draft.xPct; rec.yPct = draft.yPct; if (draft.shot) rec.shot = draft.shot; }
    keptDrafts[key] = rec;
    persistDrafts();
    return rec;
  }
  function latestKeptDraftForPage() {
    const page = currentPageKey();
    return Object.values(keptDrafts)
      .filter(d => d && d.page === page && d.text && d.text.trim())
      .sort((a, b) => (b.ts || 0) - (a.ts || 0))[0] || null;
  }
  function renderDraftIndicator() {
    const btn = toolbar.querySelector('.fb-mode-btn[data-mode="comment"]');
    if (!btn) return;
    const has = Object.keys(keptDrafts).length > 0;
    btn.classList.toggle('fb-has-draft', has);
    btn.title = has ? 'Comment — you have an unsent draft' : '';
  }
  function setReplyDraft(id, text) {
    if (text && text.trim()) replyDrafts[id] = text; else delete replyDrafts[id];
    persistDrafts();
  }
  // Wire a reply/general textarea + its submit button: restore the kept text,
  // keep it on every keystroke, and submit with Cmd/Ctrl+Enter.
  function wireReplyComposer(input, btn, id, toggleBtn = true) {
    if (replyDrafts[id]) { input.value = replyDrafts[id]; if (toggleBtn) btn.disabled = !input.value.trim(); }
    input.addEventListener('input', () => { setReplyDraft(id, input.value); if (toggleBtn) btn.disabled = !input.value.trim(); });
    bindSubmitShortcut(input, btn);
  }
  function bindSubmitShortcut(input, btn) {
    input.addEventListener('keydown', e => {
      if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
        e.preventDefault(); e.stopPropagation();
        if (!btn.disabled) btn.click();
      }
    });
  }

  /* ── narrow-screen layout ── */
  // Below 768px the sidebar never auto-opens and, when opened, is a bottom
  // sheet over a full-width prototype. Re-evaluated on every breakpoint change.
  const NARROW_MQ = window.matchMedia ? window.matchMedia('(max-width: 767px)') : null;
  function isNarrow() { return !!(NARROW_MQ && NARROW_MQ.matches); }
  // Width the sidebar takes out of the layout (0 when it overlays, i.e. narrow).
  function sidebarInsetPx() { return isNarrow() ? 0 : (sidebarExpanded ? 260 : 32); }
  document.body.classList.toggle('__fb-narrow', isNarrow());

  /* ── keyboard activation for div-based controls ── */
  function makeKeyboardButton(el, label) {
    el.setAttribute('role', 'button');
    el.setAttribute('tabindex', '0');
    if (label) el.setAttribute('aria-label', label);
    el.addEventListener('keydown', e => {
      if (e.target !== el) return; // keys typed in nested inputs (reply box) are not activation
      if (e.key === 'Enter' || e.key === ' ' || e.key === 'Spacebar') {
        e.preventDefault();
        el.click();
      }
    });
  }

  // HTML prototypes have no element pins — hide the Pins tab and default to General.
  if (IS_HTML_PROTO) {
    document.getElementById('__fb-sidebar-tabs').style.display = 'none';
    document.getElementById('__fb-sidebar-pins').classList.remove('active');
    document.getElementById('__fb-sidebar-general').classList.add('active');
  }

  /* ── mode switching ── */
  const hideToggle = document.getElementById('__fb-hide-toggle');
  const EYE_SVG = '<svg width="13" height="13" fill="none" stroke="currentColor" stroke-width="2" viewBox="0 0 24 24"><path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z"/><circle cx="12" cy="12" r="3"/></svg>';
  const EYE_OFF_SVG = '<svg width="13" height="13" fill="none" stroke="currentColor" stroke-width="2" viewBox="0 0 24 24"><path d="M17.94 17.94A10.07 10.07 0 0 1 12 20c-7 0-11-8-11-8a18.45 18.45 0 0 1 5.06-5.94"/><path d="M9.9 4.24A9.12 9.12 0 0 1 12 4c7 0 11 8 11 8a18.5 18.5 0 0 1-2.16 3.19"/><line x1="1" y1="1" x2="23" y2="23"/></svg>';
  // The pill advertises the action it performs: when comments are showing it
  // offers to hide them (eye-off); when hidden it offers to show them (eye).
  function renderHideToggle() {
    hideToggle.classList.toggle('active', commentsHidden);
    hideToggle.setAttribute('aria-pressed', String(commentsHidden));
    hideToggle.innerHTML = (commentsHidden ? EYE_SVG : EYE_OFF_SVG)
      + (commentsHidden ? 'Show comments' : 'Hide comments');
  }

  function setMode(m) {
    mode = m;
    document.querySelectorAll('.fb-mode-btn').forEach(btn => {
      const bm = btn.dataset.mode;
      btn.className = 'fb-mode-btn' + (bm === m ? ` active-${m}` : '');
    });
    // The hide-comments pill only makes sense on the View tab, and only for
    // non-HTML prototypes (HTML protos have no on-canvas pins to show/hide).
    hideToggle.style.display = (!IS_HTML_PROTO && m === 'view') ? 'inline-flex' : 'none';
    document.body.classList.toggle('__fb-comment-mode', m === 'comment');
    // Tell the bridge whether to intercept prototype clicks and show the crosshair.
    postToFrame({ type: 'commentMode', on: m === 'comment' });
    if (IS_FRAMED) layoutFrame(); // keep the iframe width in sync on mode change
    if (m !== 'comment') closeDraft(); // keeps (stashes) any typed text — see closeDraft
    else if (!draft && !rangeDraft) resumeKeptDraft();
    renderPinLayer();
    renderRangeLayer();
  }

  // Re-entering Comment mode with a kept draft for this page reopens the
  // composer on that target with the text + tag restored.
  function resumeKeptDraft() {
    const rec = latestKeptDraftForPage();
    if (!rec) return;
    if (rec.kind === 'range') {
      if (IS_HTML_PROTO || !rec.anchor) return;
      rangeDraft = { anchor: rec.anchor, tagSel: rec.tag || null };
      draft = null;
      // Re-select the quoted text so the reviewer sees what they're annotating.
      try {
        const r = window.FBAnchor && window.FBAnchor.resolveAnchor(rec.anchor, document.body);
        const sel = window.getSelection && window.getSelection();
        if (r && sel) { sel.removeAllRanges(); sel.addRange(r); }
      } catch (_) {}
      openDraftCard(rec.label || null);
    } else {
      draft = { selector: rec.selector || null, xPct: rec.xPct, yPct: rec.yPct, tag: rec.tag || null, shot: rec.shot || null };
      rangeDraft = null;
      openDraftCard(rec.kind === 'el' ? (rec.selector || null) : null);
      if (rec.shot) showDraftShotPreview(rec.shot);
    }
  }

  renderHideToggle();
  renderDraftIndicator(); // reflect a draft kept from earlier this session (sessionStorage)
  hideToggle.addEventListener('click', () => {
    commentsHidden = !commentsHidden;
    renderHideToggle();
    renderPinLayer();
    renderRangeLayer();
  });

  toolbar.querySelectorAll('.fb-mode-btn').forEach(btn => {
    btn.addEventListener('click', () => {
      const target = btn.dataset.mode;
      // First time switching to comment mode without screenshots: show a welcoming
      // prompt explaining the value. The user can enable (then enter comment mode)
      // or skip (enter comment mode directly). After the first time, don't re-ask.
      if (target === 'comment' && SHOT_SUPPORTED && !captureEnabled() && !shotPromptShown) {
        shotPromptShown = true;
        shotPromptBackdrop.classList.add('visible');
        return;
      }
      setMode(target);
    });
  });

  document.addEventListener('keydown', e => {
    if (e.key === 'Escape') {
      if (shotPromptBackdrop.classList.contains('visible')) {
        shotPromptBackdrop.classList.remove('visible');
        return;
      }
      if (openRangePopoverEl) { closeRangePopover(); return; }
      if (unpinActive) { unpinActive(); unpinActive = null; return; }
      if (draft || rangeDraft) { closeDraft(); return; }
      if (isNarrow() && sidebarExpanded) { setSidebarExpanded(false); return; }
      if (mode !== 'view') setMode('view');
    }
  });

  /* ── load pins ── */
  // A failed load must never look like "no comments": non-OK / network errors
  // set loadError, which renderSidebar shows as an inline error (Retry), or an
  // access message for 401/403 (retrying can't help there).
  async function loadPins() {
    loadingPins = true;
    try {
      const resp = await fetch(withVersion('/api/comments/' + PROTO_ID), { credentials: 'include' });
      if (!resp.ok) {
        setLoadError(resp.status === 401 || resp.status === 403 ? 'auth' : 'generic');
      } else {
        const all = await resp.json();
        if (!Array.isArray(all)) throw new Error('bad payload');
        loadError = null;
        pins = all.filter(c => c.element_selector);
        rangeComments = all.filter(c => c.type === 'range' && c.anchor_quote);
        generalComments = all.filter(c => !c.element_selector && c.type !== 'range' && !c.parent_id);
        rangeComments.forEach((c, i) => { c.order = i + 1; });
        requestAnimationFrame(() => requestAnimationFrame(() => {
          renderPinLayer();
          renderRangeLayer();
          renderSidebar();
          if (focusId) focusPin(focusId);
        }));
      }
    } catch (e) {
      setLoadError('generic');
    } finally {
      loadingPins = false;
    }
  }

  function setLoadError(kind) {
    loadError = kind;
    loadingPins = false;
    // Make the error visible on desktop when the reviewer has no stored
    // preference (narrow screens keep the sheet closed; the pill shows "!").
    if (!isNarrow() && !sidebarExpanded && readSidebarPref() === null) setSidebarExpanded(true, false);
    renderSidebar();
  }

  function readSidebarPref() {
    try { return localStorage.getItem('__fb_sidebar_' + PROTO_ID); } catch (_) { return null; }
  }

  function setSidebarExpanded(expanded, persist = true) {
    sidebarExpanded = expanded;
    sidebar.classList.toggle('expanded', expanded);
    sidebar.classList.toggle('collapsed', !expanded);
    document.body.classList.toggle('__fb-sheet-open', expanded && isNarrow());
    sidebar.querySelectorAll('#__fb-sidebar-collapse').forEach(b => b.setAttribute('aria-expanded', String(expanded)));
    // Narrow: the sheet overlays the prototype, so it takes no layout width.
    const sidebarW = sidebarInsetPx() + 'px';
    document.body.style.setProperty('--fb-sidebar-w', sidebarW);
    // A sheet toggle on a phone must not overwrite the desktop preference.
    if (isNarrow()) persist = false;
    if (IS_FRAMED) {
      // Framed: resize the iframe instead of padding the body. This makes the
      // sidebar (and toolbar/banner) a hard boundary the prototype cannot cross.
      layoutFrame();
    } else {
      document.body.style.paddingRight = sidebarW;
    }
    if (persist) {
      try { localStorage.setItem('__fb_sidebar_' + PROTO_ID, expanded ? '1' : '0'); } catch (_) {}
    }
  }

  // Position/size the prototype iframe within the shell so it fills the area below
  // the toolbar and left of the sidebar. Only used in framed mode. The toolbar is a
  // fixed 44px in every mode (the comment hint is inline, not a separate stripe).
  function layoutFrame() {
    if (!PROTO_FRAME) return;
    const sidebarW = sidebarInsetPx(); // 0 on narrow screens: the iframe stays 100vw
    const topOffset = 44; // toolbar height
    PROTO_FRAME.style.top = topOffset + 'px';
    PROTO_FRAME.style.height = 'calc(100vh - ' + topOffset + 'px)';
    PROTO_FRAME.style.width = 'calc(100vw - ' + sidebarW + 'px)';
  }

  function renderSidebar() {
    const currentPage = currentPageKey();
    const pagePins = pins.filter(p =>
      !p.page_url || pageKeyOf(p.page_url) === currentPage
    );
    const pageRanges = rangeComments.filter(c =>
      !c.page_url || pageKeyOf(c.page_url) === currentPage
    );
    const pinsTabCount = pagePins.length + pageRanges.length;
    const totalCount = IS_HTML_PROTO ? generalComments.length : pinsTabCount + generalComments.length;

    // Auto-open when comments exist — desktop only; narrow screens never
    // auto-open (the sheet would cover the prototype) and an error state keeps
    // the sidebar as setLoadError left it.
    if (readSidebarPref() === null && !isNarrow() && !loadError) {
      setSidebarExpanded(totalCount > 0, false);
    }

    renderSidebarNotices();

    document.getElementById('__fb-pins-badge').textContent = pinsTabCount;
    document.getElementById('__fb-gen-badge').textContent = generalComments.length;
    document.getElementById('__fb-sidebar-badge').textContent = loadError ? '!' : totalCount;

    // With a load error the lists stay empty rather than claiming "no comments".
    const emptyPins = loadError ? '' : '<div class="fb-sidebar-empty">No pins on this page yet.</div>';
    const emptyGen = loadError ? '' : '<div class="fb-sidebar-empty">No general comments yet.</div>';

    const pinsList = document.getElementById('__fb-sidebar-pins-list');
    pinsList.innerHTML = '';
    if (pinsTabCount === 0) {
      pinsList.innerHTML = emptyPins;
    } else {
      pagePins.forEach(p => {
        const avail = p.__avail || 'located';
        const row = document.createElement('div');
        row.className = 'fb-sidebar-pin-row' + (avail !== 'located' ? ' fb-sidebar-pin-row--unavailable' : '');
        row.setAttribute('data-pin-id', p.id);
        const tagHtml = p.tag
          ? `<span class="fb-sidebar-pin-tag ${tagCls(p.tag, true)}">${TAG_LABEL[p.tag] || p.tag}</span>`
          : '';
        const repliesHtml = (p.replies && p.replies.length)
          ? `<div class="fb-sidebar-pin-replies">${p.replies.length} repl${p.replies.length === 1 ? 'y' : 'ies'}</div>`
          : '';
        // Honest availability messaging: absence is not deletion, and a hidden
        // target is distinguished from one that isn't in this view at all.
        const availHtml = avail === 'hidden'
          ? `<div class="fb-sidebar-pin-avail">⚠ Target is hidden in this view</div>`
          : avail === 'absent'
            ? `<div class="fb-sidebar-pin-avail">⚠ Target isn't available in this view</div>`
            : '';
        row.innerHTML = `
          <div class="fb-sidebar-pin-row-head">
            <div class="fb-sidebar-pin-dot ${tagCls(p.tag, true)}">${p.order}</div>
            <span class="fb-sidebar-pin-email">${escHtml(p.email)}</span>
            ${tagHtml}
          </div>
          <div class="fb-sidebar-pin-body">${escHtml(p.comment)}</div>
          ${repliesHtml}
          ${availHtml}
          <button class="fb-copy-thread-btn" title="Copy thread link" aria-label="Copy thread link">
            <svg width="11" height="11" fill="none" stroke="currentColor" stroke-width="2" viewBox="0 0 24 24"><rect x="9" y="9" width="13" height="13" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></svg>
            Copy link
          </button>
        `;
        row.querySelector('.fb-copy-thread-btn').addEventListener('click', e => {
          e.stopPropagation();
          copyThreadLink(p.id);
        });
        // Clicking the row opens the thread. When the target is on screen this
        // also locates the live pin (prior behaviour); when it isn't, the thread
        // opens inline in the sidebar — so reading/replying never depends on
        // reproducing the interaction that reveals the element.
        row.addEventListener('click', () => openThread(p.id));
        makeKeyboardButton(row, 'Open comment ' + p.order + ' by ' + (p.email || 'reviewer'));
        pinsList.appendChild(row);
      });

      pageRanges.forEach(c => {
        const row = document.createElement('div');
        row.className = 'fb-sidebar-pin-row';
        const tagHtml = c.tag
          ? `<span class="fb-sidebar-pin-tag ${tagCls(c.tag, true)}">${TAG_LABEL[c.tag] || c.tag}</span>`
          : '';
        const repliesHtml = (c.replies && c.replies.length)
          ? `<div class="fb-sidebar-pin-replies">${c.replies.length} repl${c.replies.length === 1 ? 'y' : 'ies'}</div>`
          : '';
        const unresolvedHtml = c.__unresolved
          ? `<div class="fb-sidebar-pin-replies fb-sidebar-pin-replies--unresolved">text no longer present</div>`
          : '';
        row.innerHTML = `
          <div class="fb-sidebar-pin-row-head">
            <div class="fb-sidebar-pin-dot ${tagCls(c.tag, true)}">${c.order || ''}</div>
            <span class="fb-sidebar-pin-email">${escHtml(c.email)}</span>
            ${tagHtml}
          </div>
          <div class="fb-sidebar-pin-body">${escHtml(c.comment)}</div>
          ${repliesHtml}
          ${unresolvedHtml}
          <button class="fb-copy-thread-btn" title="Copy thread link" aria-label="Copy thread link">
            <svg width="11" height="11" fill="none" stroke="currentColor" stroke-width="2" viewBox="0 0 24 24"><rect x="9" y="9" width="13" height="13" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></svg>
            Copy link
          </button>
        `;
        row.setAttribute('data-pin-id', c.id);
        row.querySelector('.fb-copy-thread-btn').addEventListener('click', e => {
          e.stopPropagation();
          copyThreadLink(c.id);
        });
        row.addEventListener('click', () => {
          if (mode === 'comment') setMode('view');
          const mark = document.querySelector(`mark.__fb-mark[data-range-id="${c.id}"]`);
          if (mark) { mark.scrollIntoView({ behavior: 'smooth', block: 'center' }); openRangePopover(c, mark); }
        });
        makeKeyboardButton(row, 'Open comment ' + (c.order || '') + ' by ' + (c.email || 'reviewer'));
        pinsList.appendChild(row);
      });
    }

    const genList = document.getElementById('__fb-sidebar-gen-list');
    genList.innerHTML = '';
    if (generalComments.length === 0) {
      genList.innerHTML = emptyGen;
    } else {
      generalComments.forEach(c => {
        const item = document.createElement('div');
        item.className = 'fb-sidebar-gen-item';
        item.setAttribute('data-gen-id', c.id);
        const date = new Date(c.created_at).toLocaleDateString('en-GB', { day: '2-digit', month: 'short', year: 'numeric' });
        item.innerHTML = `
          <div class="fb-sidebar-gen-email">${escHtml(c.email)}</div>
          <div class="fb-sidebar-gen-body">${escHtml(c.comment)}</div>
          <div class="fb-sidebar-gen-date">${date}</div>
          <button class="fb-copy-thread-btn" title="Copy thread link" aria-label="Copy thread link">
            <svg width="11" height="11" fill="none" stroke="currentColor" stroke-width="2" viewBox="0 0 24 24"><rect x="9" y="9" width="13" height="13" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></svg>
            Copy link
          </button>
        `;
        item.querySelector('.fb-copy-thread-btn').addEventListener('click', e => {
          e.stopPropagation();
          copyThreadLink(c.id);
        });
        genList.appendChild(item);
      });
    }
  }

  // Notices at the top of the sidebar: load/access errors and the
  // new-version notice. Rebuilt on every renderSidebar.
  const VNOTICE_KEY = '__fb_vnotice_' + PROTO_ID + '_' + VERSION;
  function versionNoticeInfo() {
    if (VERSION == null || VERSIONS.length < 2) return null;
    const live = VERSIONS.find(v => v.isCurrent);
    if (!live || live.version !== VERSION) return null; // only on the latest published version
    const older = VERSIONS.filter(v => v.version < VERSION).sort((a, b) => b.version - a.version);
    if (!older.length) return null;
    // Forward-compatible: if the server ever adds per-version open-comment
    // counts to data-versions, mention them; otherwise fall back to the
    // version list alone.
    const countOf = v => (typeof v.openCommentCount === 'number' ? v.openCommentCount
      : typeof v.commentCount === 'number' ? v.commentCount : null);
    const counts = older.map(countOf);
    const known = counts.every(c => c !== null);
    const total = known ? counts.reduce((a, b) => a + b, 0) : null;
    if (known && total === 0) return null; // nothing left behind on earlier versions
    const target = known ? (older.find(v => countOf(v) > 0) || older[0]) : older[0];
    return { prev: target.version, total };
  }
  function renderSidebarNotices() {
    const box = document.getElementById('__fb-sidebar-notices');
    if (!box) return;
    box.innerHTML = '';
    if (loadError) {
      const n = document.createElement('div');
      n.setAttribute('role', 'alert');
      const body = document.createElement('div');
      body.className = 'fb-sidebar-notice__body';
      if (loadError === 'auth') {
        n.className = 'fb-sidebar-notice fb-sidebar-notice--warn';
        body.textContent = "Couldn't load comments — your session may have expired or you no longer have access to this prototype. Reload the page or open your invitation link again.";
      } else {
        n.className = 'fb-sidebar-notice fb-sidebar-notice--error';
        body.appendChild(document.createTextNode("Couldn't load comments."));
        body.appendChild(document.createElement('br'));
        const retry = document.createElement('button');
        retry.type = 'button';
        retry.className = 'fb-sidebar-notice__btn';
        retry.textContent = loadingPins ? 'Retrying…' : 'Retry';
        retry.disabled = loadingPins;
        retry.addEventListener('click', e => {
          e.stopPropagation();
          retry.disabled = true;
          retry.textContent = 'Retrying…';
          loadPins();
        });
        body.appendChild(retry);
      }
      n.appendChild(body);
      box.appendChild(n);
    }
    const vi = versionNoticeInfo();
    let dismissed = false;
    try { dismissed = localStorage.getItem(VNOTICE_KEY) === '1'; } catch (_) {}
    if (vi && !dismissed) {
      const n = document.createElement('div');
      n.className = 'fb-sidebar-notice';
      const body = document.createElement('div');
      body.className = 'fb-sidebar-notice__body';
      body.appendChild(document.createTextNode(
        vi.total
          ? 'This is version ' + VERSION + '. There ' + (vi.total === 1 ? 'is 1 open comment' : 'are ' + vi.total + ' open comments') + ' on earlier versions —'
          : 'New version ' + VERSION + ' since v' + vi.prev + '. Comments on earlier versions aren\'t shown here —'));
      const link = document.createElement('button');
      link.type = 'button';
      link.className = 'fb-sidebar-notice__link';
      link.textContent = 'view v' + vi.prev;
      link.addEventListener('click', e => { e.stopPropagation(); gotoVersion(vi.prev); });
      body.appendChild(link);
      const x = document.createElement('button');
      x.type = 'button';
      x.className = 'fb-sidebar-notice__x';
      x.setAttribute('aria-label', 'Dismiss version notice');
      x.innerHTML = '&times;';
      x.addEventListener('click', e => {
        e.stopPropagation();
        try { localStorage.setItem(VNOTICE_KEY, '1'); } catch (_) {}
        n.remove();
      });
      n.appendChild(body);
      n.appendChild(x);
      box.appendChild(n);
    }
  }

  document.getElementById('__fb-sidebar-tabs').addEventListener('click', e => {
    const tabBtn = e.target.closest('.fb-sidebar-tab');
    if (!tabBtn) return;
    const tab = tabBtn.dataset.tab;
    document.querySelectorAll('.fb-sidebar-tab').forEach(b => b.classList.toggle('active', b.dataset.tab === tab));
    document.getElementById('__fb-sidebar-pins').classList.toggle('active', tab === 'pins');
    document.getElementById('__fb-sidebar-general').classList.toggle('active', tab === 'general');
  });

  sidebar.addEventListener('click', e => {
    if (e.target.closest('#__fb-sidebar-sheet-close')) { setSidebarExpanded(false); return; }
    if (e.target.closest('#__fb-sidebar-collapse') || e.target.closest('#__fb-sidebar-strip')) {
      setSidebarExpanded(!sidebarExpanded);
    }
  });
  sheetBackdrop.addEventListener('click', () => setSidebarExpanded(false));

  // Breakpoint changes: entering narrow collapses an open desktop sidebar (it
  // would otherwise become a sheet covering the prototype); leaving narrow
  // restores the stored desktop preference / auto-open rule.
  function onBreakpointChange() {
    const narrow = isNarrow();
    document.body.classList.toggle('__fb-narrow', narrow);
    if (narrow) {
      setSidebarExpanded(false, false);
    } else {
      const pref = readSidebarPref();
      if (pref !== null) setSidebarExpanded(pref === '1', false);
      else setSidebarExpanded(sidebarExpanded, false);
      renderSidebar();
    }
    if (IS_FRAMED) layoutFrame();
    if (draft || rangeDraft) positionDraftCard();
  }
  if (NARROW_MQ) {
    if (NARROW_MQ.addEventListener) NARROW_MQ.addEventListener('change', onBreakpointChange);
    else if (NARROW_MQ.addListener) NARROW_MQ.addListener(onBreakpointChange);
  }

  wireReplyComposer(
    document.getElementById('__fb-sidebar-gen-input'),
    document.getElementById('__fb-sidebar-gen-submit'),
    GENERAL_REPLY_KEY, false);

  document.getElementById('__fb-sidebar-gen-submit').addEventListener('click', async () => {
    const input = document.getElementById('__fb-sidebar-gen-input');
    const submitBtn = document.getElementById('__fb-sidebar-gen-submit');
    const text = input.value.trim();
    if (!text) return;
    submitBtn.disabled = true;
    submitBtn.textContent = 'Posting…';
    try {
      // General comments have no element anchor, so capture with no pin point
      // (frame-relative xPct/yPct sent as null → owner-side draws at centre).
      const shot = captureScreenshot(null, null);
      const payload = { type: 'general', comment: text };
      if (shot) payload.screenshot = shot;
      await postComment(payload);
      input.value = '';
      setReplyDraft(GENERAL_REPLY_KEY, '');
      await loadPins();
    } catch (_) {
      showToast('Failed to post comment.', true);
    }
    submitBtn.disabled = false;
    submitBtn.textContent = 'Post comment';
  });

  // Open a comment's thread. Works for ALL supported comment types (element/pin,
  // general, range) regardless of whether the anchor is currently visible.
  // `options.replyId` scrolls to a specific reply inside the thread.
  //
  // For element pins: when the target is on-screen use the live popover (existing
  // behaviour); when hidden/absent open inline in the sidebar row.
  // For general comments: switch to the General tab and highlight the item.
  // For range comments: scroll to the highlight if present; fall back to inline.
  // Any type opens the sidebar when collapsed.
  function openThread(id, options) {
    const replyId = options && options.replyId;
    // Open the sidebar first so the content is visible.
    if (!sidebarExpanded) setSidebarExpanded(true);

    const pin = pins.find(p => p.id === id);
    if (pin) {
      const avail = pin.__avail || 'located';
      if (avail === 'located' && pinElements[id]) {
        if (mode === 'comment') setMode('view');
        focusPin(id);
        setTimeout(() => {
          const pinEl = pinElements[id];
          if (pinEl) pinEl.click();
        }, 50);
        return;
      }
      renderInlineThread(id, true);
      return;
    }

    const gen = generalComments.find(c => c.id === id);
    if (gen) {
      // Switch to General tab and highlight the item.
      document.querySelectorAll('.fb-sidebar-tab').forEach(b => b.classList.toggle('active', b.dataset.tab === 'general'));
      document.getElementById('__fb-sidebar-pins').classList.remove('active');
      document.getElementById('__fb-sidebar-general').classList.add('active');
      requestAnimationFrame(() => {
        const el = document.querySelector(`.fb-sidebar-gen-item[data-gen-id="${id}"]`);
        if (el) {
          el.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
          el.classList.add('fb-gen--highlight');
          setTimeout(() => el.classList.remove('fb-gen--highlight'), 2000);
        }
      });
      return;
    }

    const range = rangeComments.find(c => c.id === id);
    if (range) {
      if (mode === 'comment') setMode('view');
      const mark = document.querySelector(`mark.__fb-mark[data-range-id="${id}"]`);
      if (mark) {
        mark.scrollIntoView({ behavior: 'smooth', block: 'center' });
        openRangePopover(range, mark);
      } else {
        // Anchor not on this page — open inline in the Pins tab sidebar row.
        const row = document.querySelector(`.fb-sidebar-pin-row[data-pin-id="${id}"]`);
        if (row) renderInlineThread(id, true);
      }
      return;
    }
  }

  // Copy the canonical thread link for comment `id` to the clipboard and show
  // a brief toast. Works for all comment types. The link is built from the
  // current document origin so it matches the app's BASE_URL in production.
  function copyThreadLink(id, replyId) {
    const path = '/prototypes/' + encodeURIComponent(PROTO_ID) + '/threads/' + encodeURIComponent(id)
      + (replyId ? '?reply=' + encodeURIComponent(replyId) : '');
    const url = location.origin + path;
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(url)
        .then(() => showToast('Thread link copied.'))
        .catch(() => { showToast('Could not copy link.', true); });
    } else {
      // Fallback for older browsers.
      try {
        const ta = document.createElement('textarea');
        ta.value = url; ta.style.position = 'fixed'; ta.style.opacity = '0';
        document.body.appendChild(ta); ta.select();
        document.execCommand('copy');
        document.body.removeChild(ta);
        showToast('Thread link copied.');
      } catch (_) { showToast('Could not copy link.', true); }
    }
  }

  // Expand/collapse an inline read+reply thread inside a sidebar row. Scoped to
  // read and reply; edit/delete stay on the live pin (reached via Locate once
  // the target is on screen), so we don't duplicate the edit-window UI here.
  // forceOpen=false toggles (sidebar row click); forceOpen=true always (re-)opens,
  // used after a reply reload so the thread doesn't toggle shut on the fresh row.
  function renderInlineThread(id, forceOpen = false) {
    const row = document.querySelector(`.fb-sidebar-pin-row[data-pin-id="${id}"]`);
    if (!row) return;
    const existing = row.querySelector('.fb-inline-thread');
    if (existing) {
      if (forceOpen) existing.remove(); // rebuild below with the latest replies
      else { existing.remove(); return; } // plain toggle off
    }
    const pin = pins.find(p => p.id === id);
    if (!pin) return;

    const repliesHtml = (pin.replies || []).map(r => {
      const rDate = new Date(r.created_at).toLocaleDateString('en-GB', { day: '2-digit', month: 'short' });
      return `<div class="fb-inline-thread__reply">
        <span class="fb-inline-thread__reply-email">${escHtml(r.email)}</span>
        <span>${escHtml(r.comment)}</span>
        <span class="fb-inline-thread__reply-date">· ${rDate}</span>
      </div>`;
    }).join('');

    const wrap = document.createElement('div');
    wrap.className = 'fb-inline-thread';
    wrap.innerHTML = `
      ${repliesHtml}
      <textarea rows="2" placeholder="Reply…"></textarea>
      <button class="fb-inline-thread__btn" disabled>Reply</button>
    `;
    wrap.addEventListener('click', e => e.stopPropagation());
    const ta = wrap.querySelector('textarea');
    const btn = wrap.querySelector('.fb-inline-thread__btn');
    ta.setAttribute('aria-label', 'Reply');
    wireReplyComposer(ta, btn, id);
    btn.addEventListener('click', async () => {
      const text = ta.value.trim();
      if (!text) return;
      btn.disabled = true;
      btn.textContent = 'Posting…';
      try {
        await postComment({ type: 'reply', comment: text, parentId: id });
        setReplyDraft(id, '');
        showToast('Reply posted.');
        await loadPins();
        // loadPins defers its renderSidebar by a double rAF, so re-open the
        // thread after that rebuild (matching nesting) and force it open — the
        // fresh row has no thread yet, and we must not toggle it shut.
        requestAnimationFrame(() => requestAnimationFrame(() => renderInlineThread(id, true)));
      } catch (_) {
        showToast('Failed to post reply.', true);
        btn.disabled = false;
        btn.textContent = 'Reply';
      }
    });
    row.appendChild(wrap);
  }

  function focusPin(id, attempts = 0) {
    const pin = pinElements[id];
    // Bounded retry: if the pin never materialises (target not rendered), give
    // up rather than reschedule forever.
    if (!pin) { if (attempts < 60) requestAnimationFrame(() => focusPin(id, attempts + 1)); return; }
    Object.entries(pinElements).forEach(([pid, el]) => {
      if (pid !== id) el.classList.add('fb-pin--dim');
    });
    clusterElements.forEach(el => el.classList.add('fb-cluster--dim'));
    pin.classList.add('fb-pin--focus');
    const pos = pinPositions[id];
    if (pos) window.scrollTo({ top: Math.max(0, pos.y - window.innerHeight / 2), behavior: 'smooth' });
    pin.addEventListener('animationend', () => {
      pin.classList.remove('fb-pin--focus');
      Object.values(pinElements).forEach(el => el.classList.remove('fb-pin--dim'));
      clusterElements.forEach(el => el.classList.remove('fb-cluster--dim'));
    }, { once: true });
  }

  /* ── pin position polling ── */
  // A pin's target can be in one of three states, which the sidebar renders
  // differently and which govern whether a live pin is drawn:
  //   'located' — resolved and actually rendered (a pin is shown)
  //   'hidden'  — resolved but not rendered (display:none, collapsed, zero-box)
  //   'absent'  — selector resolves to nothing (or throws)
  // Absence is NOT treated as deletion: the element may simply not exist in the
  // current interaction state. The thread stays openable in every state.
  function isRendered(el) {
    // offsetParent is null for display:none (and fixed-position edge cases,
    // which we then confirm via the box). visibility:hidden keeps layout boxes
    // but must not count as rendered. Resolve computed style once — this runs
    // for every pin on every animation frame, so avoid duplicate style reads.
    const cs = getComputedStyle(el);
    if (el.offsetParent === null && cs.position !== 'fixed') return false;
    if (cs.visibility === 'hidden' || cs.display === 'none') return false;
    const r = el.getBoundingClientRect();
    return r.width > 0 || r.height > 0;
  }

  function recomputePositions() {
    const map = {};
    let availChanged = false;
    const setAvail = (p, next) => {
      if (p.__avail !== next) { p.__avail = next; availChanged = true; }
    };
    pins.forEach(p => {
      if (!p.element_selector) { map[p.id] = { x: 0, y: 0, visible: false }; setAvail(p, 'absent'); return; }
      if (p.page_url && pageKeyOf(p.page_url) !== currentPageKey()) {
        // Off-page: not a target-availability judgement, so leave __avail as-is.
        map[p.id] = { x: 0, y: 0, visible: false };
        return;
      }
      try {
        const el = document.querySelector(p.element_selector);
        if (!el) {
          map[p.id] = { x: 0, y: 0, visible: false };
          setAvail(p, 'absent');
          return;
        }
        if (!isRendered(el)) {
          map[p.id] = { x: 0, y: 0, visible: false };
          setAvail(p, 'hidden');
          return;
        }
        setAvail(p, 'located');
        const r = el.getBoundingClientRect();
        const ox = typeof p.x_pct === 'number' ? p.x_pct : 0.5;
        const oy = typeof p.y_pct === 'number' ? p.y_pct : 0.5;
        map[p.id] = { visible: true, x: r.left + r.width * ox, y: r.top + r.height * oy };
      } catch (_) {
        map[p.id] = { x: 0, y: 0, visible: false };
        setAvail(p, 'absent');
      }
    });
    if (draft?.selector) {
      try {
        const el = document.querySelector(draft.selector);
        if (el) {
          const r = el.getBoundingClientRect();
          map['__draft__'] = { visible: true, x: r.left + r.width * draft.xPct, y: r.top + r.height * draft.yPct };
        }
      } catch (_) {}
    }

    // If the set of visible pins changed, rebuild the DOM
    const prevVisible = new Set(Object.keys(pinElements));
    const nextVisible = new Set(Object.entries(map).filter(([, v]) => v.visible).map(([k]) => k));
    const visibilityChanged = prevVisible.size !== nextVisible.size ||
      [...nextVisible].some(id => !prevVisible.has(id));

    pinPositions = map;

    if (visibilityChanged) {
      renderPinLayer();
    } else {
      // Directly update positions of existing pin DOM elements
      Object.entries(pinElements).forEach(([id, el]) => {
        const pos = map[id];
        if (!pos) return;
        el.style.left = pos.x + 'px';
        el.style.top = pos.y + 'px';
        el.style.display = pos.visible ? '' : 'none';
      });
    }

    if (availChanged) renderSidebar();

    repositionRangeMarkers();
    rafId = requestAnimationFrame(recomputePositions);
  }

  document.addEventListener('visibilitychange', () => {
    if (document.hidden) { if (rafId) { cancelAnimationFrame(rafId); rafId = null; } }
    else if (!rafId) rafId = requestAnimationFrame(recomputePositions);
  });

  /* ── clustering ── */
  function buildClusters(visibleItems) {
    const used = new Array(visibleItems.length).fill(false);
    const clusters = [];
    for (let i = 0; i < visibleItems.length; i++) {
      if (used[i]) continue;
      const group = [visibleItems[i]];
      used[i] = true;
      for (let j = i + 1; j < visibleItems.length; j++) {
        if (used[j]) continue;
        const dx = visibleItems[j].pos.x - visibleItems[i].pos.x;
        const dy = visibleItems[j].pos.y - visibleItems[i].pos.y;
        if (Math.hypot(dx, dy) < CLUSTER_PX) { group.push(visibleItems[j]); used[j] = true; }
      }
      const cx = group.reduce((s, g) => s + g.pos.x, 0) / group.length;
      const cy = group.reduce((s, g) => s + g.pos.y, 0) / group.length;
      clusters.push({ x: cx, y: cy, members: group });
    }
    return clusters;
  }

  /* ── render ── */
  function renderPinLayer() {
    pinContainer.innerHTML = '';
    pinElements = {};
    clusterElements = [];
    if (mode === 'view' && commentsHidden) return;

    const visibleItems = pins
      .map((p, i) => ({ pin: p, idx: i + 1, pos: pinPositions[p.id] }))
      .filter(x => x.pos?.visible);

    const clusters = buildClusters(visibleItems);

    clusters.forEach(c => {
      const key = c.members.map(m => m.pin.id).join('|');
      if (c.members.length === 1) {
        renderPinEl(c.members[0], c.x, c.y);
      } else if (openClusterKey === key) {
        const radius = 28;
        c.members.forEach((m, i) => {
          const angle = (i / c.members.length) * Math.PI * 2 - Math.PI / 2;
          renderPinEl(m, c.x + Math.cos(angle) * radius, c.y + Math.sin(angle) * radius);
        });
        const collapseBtn = document.createElement('div');
        collapseBtn.className = 'fb-cluster fb-cluster--collapse';
        collapseBtn.style.cssText = `left:${c.x}px;top:${c.y}px`;
        collapseBtn.addEventListener('click', () => { openClusterKey = null; renderPinLayer(); });
        makeKeyboardButton(collapseBtn, 'Collapse comment group');
        pinContainer.appendChild(collapseBtn);
        clusterElements.push(collapseBtn);
      } else {
        const btn = document.createElement('div');
        btn.className = 'fb-cluster';
        btn.textContent = c.members.length;
        btn.style.cssText = `left:${c.x}px;top:${c.y}px`;
        btn.addEventListener('click', () => { openClusterKey = key; renderPinLayer(); });
        makeKeyboardButton(btn, c.members.length + ' comments here — expand');
        pinContainer.appendChild(btn);
        clusterElements.push(btn);
      }
    });

    // draft pin
    if (draft && pinPositions['__draft__']?.visible) {
      const pos = pinPositions['__draft__'];
      const dPin = document.createElement('div');
      dPin.className = 'fb-pin fb-pin--draft ' + tagCls(draft.tag, true);
      dPin.style.cssText = `left:${pos.x}px;top:${pos.y}px`;
      pinContainer.appendChild(dPin);
      pinElements['__draft__'] = dPin;
    }
  }

  function renderPinEl(item, x, y) {
    const pin = item.pin;

    const btn = document.createElement('div');
    btn.className = 'fb-pin ' + tagCls(pin.tag, true);
    btn.textContent = item.idx;
    btn.style.cssText = `left:${x}px;top:${y}px`;
    btn.dataset.pinId = pin.id;
    makeKeyboardButton(btn, 'Comment ' + item.idx + ' by ' + (pin.email || 'reviewer') + (pin.tag ? ' (' + (TAG_LABEL[pin.tag] || pin.tag) + ')' : ''));

    pinElements[pin.id] = btn;

    const ageMs = now - new Date(pin.created_at).getTime();
    const canEdit = pin.email === EMAIL && ageMs < EDIT_WINDOW_MS;

    // popover
    let popoverEl = null;
    let hideTimer = null;
    const cancelHide = () => { if (hideTimer) { clearTimeout(hideTimer); hideTimer = null; } };
    const scheduleHide = () => { if (pinned) return; cancelHide(); hideTimer = setTimeout(() => { if (!pinned) hidePopover(); }, 120); };

    const showPopover = () => {
      cancelHide();
      if (popoverEl) return;
      openPinId = pin.id;
      btn.style.zIndex = '1';
      popoverEl = document.createElement('div');
      popoverEl.className = 'fb-popover';
      popoverEl.addEventListener('mouseenter', cancelHide);
      popoverEl.addEventListener('mouseleave', e => {
        if (pinned) return;
        if (e.relatedTarget && btn.contains(e.relatedTarget)) return;
        scheduleHide();
      });

      const tagHtml = pin.tag
        ? `<div class="fb-popover__tag ${tagCls(pin.tag)}">${TAG_LABEL[pin.tag]}</div>`
        : '';

      const timeStr = new Date(pin.created_at).toLocaleDateString('en-GB', { day: '2-digit', month: 'short' });

      if (editingPinId === pin.id) {
        popoverEl.innerHTML = `${tagHtml}
          <textarea rows="3">${escHtml(pin.comment)}</textarea>
          <div class="fb-popover__save">
            <button class="fb-btn-sm fb-btn-ghost" id="__pop-cancel">Cancel</button>
            <button class="fb-btn-sm fb-btn-primary" id="__pop-save">Save</button>
          </div>`;
        btn.appendChild(popoverEl);
        popoverEl.querySelector('#__pop-cancel').onclick = () => { editingPinId = null; hidePopover(); };
        const saveBtn = popoverEl.querySelector('#__pop-save');
        const ta = popoverEl.querySelector('textarea');
        saveBtn.onclick = async () => {
          const newBody = ta.value.trim();
          if (!newBody) return;
          await updateComment(pin.id, newBody);
        };
      } else {
        const actionsHtml = canEdit ? `
          <div class="fb-popover__actions">
            <span class="fb-popover__timer">${formatRemaining(EDIT_WINDOW_MS - ageMs)} left to edit</span>
            <div class="fb-popover__btns">
              <button type="button" class="fb-icon-btn" id="__pop-edit" title="Edit" aria-label="Edit comment">
                <svg width="12" height="12" fill="none" stroke="currentColor" stroke-width="2" viewBox="0 0 24 24"><path d="M11 4H4a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-7"/><path d="M18.5 2.5a2.121 2.121 0 0 1 3 3L12 15l-4 1 1-4 9.5-9.5z"/></svg>
              </button>
              <button type="button" class="fb-icon-btn fb-icon-btn--danger" id="__pop-del" title="Delete" aria-label="Delete comment">
                <svg width="12" height="12" fill="none" stroke="currentColor" stroke-width="2" viewBox="0 0 24 24"><polyline points="3 6 5 6 21 6"/><path d="M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6"/><path d="M10 11v6"/><path d="M14 11v6"/></svg>
              </button>
            </div>
          </div>` : '';

        const repliesHtml = (pin.replies || []).map(r => {
          const rDate = new Date(r.created_at).toLocaleDateString('en-GB', { day: '2-digit', month: 'short' });
          return `<div class="fb-popover__reply">
            <span class="fb-popover__reply-email">${escHtml(r.email)}</span>
            <span class="fb-popover__reply-body">${escHtml(r.comment)}</span>
            <span class="fb-popover__reply-date">· ${rDate}</span>
          </div>`;
        }).join('');

        const repliesBlock = (pin.replies && pin.replies.length)
          ? `<div class="fb-popover__replies">${repliesHtml}</div>`
          : '';

        popoverEl.innerHTML = `${tagHtml}
          <div class="fb-popover__body">${escHtml(pin.comment)}</div>
          <div class="fb-popover__meta">${escHtml(pin.email)} · ${timeStr}</div>
          ${actionsHtml}
          ${repliesBlock}
          <div class="fb-reply-form">
            <textarea class="fb-reply-input" rows="1" placeholder="Reply…" aria-label="Reply"></textarea>
            <button class="fb-reply-btn" disabled>Reply</button>
          </div>`;

        btn.appendChild(popoverEl);

        // Flip popover left if it would overflow the right edge (accounting for sidebar width)
        const popRect = popoverEl.getBoundingClientRect();
        const sidebarW = sidebarInsetPx();
        if (popRect.right > window.innerWidth - sidebarW - 8) {
          popoverEl.style.left = 'auto';
          popoverEl.style.right = 'calc(100% + 8px)';
        }
        // Flip up if it would overflow the bottom edge
        if (popRect.bottom > window.innerHeight - 8) {
          popoverEl.style.top = 'auto';
          popoverEl.style.bottom = '-4px';
        }

        if (canEdit) {
          popoverEl.querySelector('#__pop-edit').onclick = e => {
            e.stopPropagation();
            editingPinId = pin.id;
            hidePopover();
            showPopover();
          };
          popoverEl.querySelector('#__pop-del').onclick = async e => {
            e.stopPropagation();
            await deleteComment(pin.id);
          };
        }

        const replyInput = popoverEl.querySelector('.fb-reply-input');
        const replyBtn   = popoverEl.querySelector('.fb-reply-btn');
        // Kept per thread: hover-out / outside-click / Esc close the popover but
        // the half-typed reply comes back when it reopens.
        wireReplyComposer(replyInput, replyBtn, pin.id);

        replyBtn.addEventListener('click', async e => {
          e.stopPropagation();
          const text = replyInput.value.trim();
          if (!text) return;
          replyBtn.disabled = true;
          replyBtn.textContent = 'Posting…';
          try {
            await postComment({ type: 'reply', comment: text, parentId: pin.id });
            setReplyDraft(pin.id, '');
            showToast('Reply posted.');
            reopenPinId = pin.id;
            await loadPins();
            // reopenPinId is consumed by renderPinEl after re-render
          } catch (_) {
            showToast('Failed to post reply.', true);
            replyBtn.disabled = false;
            replyBtn.textContent = 'Reply';
          }
        });
      }
    };

    const hidePopover = () => {
      if (popoverEl) { popoverEl.remove(); popoverEl = null; }
      btn.style.zIndex = '';
      if (openPinId === pin.id) openPinId = null;
      pinned = false;
      if (unpinActive === doHide) unpinActive = null;
    };
    const doHide = hidePopover;

    let pinned = false;

    btn.addEventListener('mouseenter', showPopover);
    btn.addEventListener('mouseleave', e => {
      if (pinned) return;
      if (e.relatedTarget && (btn.contains(e.relatedTarget) || (popoverEl && popoverEl.contains(e.relatedTarget)))) return;
      scheduleHide();
    });
    btn.addEventListener('click', e => {
      e.stopPropagation();
      if (pinned) return; // already pinned, let outside-click handler close
      pinned = true;
      if (unpinActive && unpinActive !== doHide) unpinActive();
      unpinActive = doHide;
      showPopover();
    });

    pinContainer.appendChild(btn);

    // If this pin was just replied to, reopen its popover after re-render
    if (reopenPinId === pin.id) {
      reopenPinId = null;
      setTimeout(showPopover, 0);
    }
  }

  /* ── range highlight rendering ── */
  function renderRangeLayer() {
    // unwrap previous marks
    document.querySelectorAll('mark.__fb-mark').forEach(m => {
      const parent = m.parentNode; if (!parent) return;
      while (m.firstChild) parent.insertBefore(m.firstChild, m);
      parent.removeChild(m);
      parent.normalize && parent.normalize();
    });
    rangeLayer.innerHTML = '';
    if (mode === 'view' && commentsHidden) return;

    rangeComments.forEach(c => {
      if (c.page_url && pageKeyOf(c.page_url) !== currentPageKey()) return;
      const anchor = { quote: c.anchor_quote, prefix: c.anchor_prefix, suffix: c.anchor_suffix, start: c.anchor_start, end: c.anchor_end };
      const range = window.FBAnchor && window.FBAnchor.resolveAnchor(anchor, document.body);
      if (!range) { c.__unresolved = true; return; }
      c.__unresolved = false;
      const tagClass = tagCls(c.tag, true);
      // Wrap the highlight as one <mark> per intersecting text node. A single
      // surroundContents() throws on any multi-text-node range — which rendered
      // markdown produces constantly (a word next to **bold** / `code` / a link
      // spans two text nodes) — leaving the text un-highlighted AND the pin
      // unable to track it on scroll. Per-node marks never throw.
      const marks = (window.FBAnchor && window.FBAnchor.wrapRange(range, document.body, () => {
        const mark = document.createElement('mark');
        // Translucent tag tint (mark.__fb-mark rule) so the text stays readable.
        mark.className = '__fb-mark ' + tagClass;
        mark.dataset.rangeId = c.id;
        return mark;
      })) || [];
      marks.forEach(mark => mark.addEventListener('click', ev => { ev.stopPropagation(); openRangePopover(c, mark); }));
      // Position the pin off the LAST mark (end of the highlighted run); fall back
      // to the raw range if nothing could be wrapped (e.g. quote resolved but every
      // slice was un-wrappable — rare).
      const posTarget = marks.length ? marks[marks.length - 1] : range;
      const pos = window.FBAnchor && window.FBAnchor.markerPos(posTarget);
      if (!pos) return;
      const marker = document.createElement('div');
      marker.className = 'fb-pin ' + tagClass;
      marker.textContent = c.order || '';
      marker.style.cssText = `position:fixed;left:${pos.left}px;top:${pos.top}px;pointer-events:auto`;
      marker.dataset.rangeMarker = c.id;
      marker.addEventListener('click', ev => { ev.stopPropagation(); openRangePopover(c, marker); });
      makeKeyboardButton(marker, 'Comment ' + (c.order || '') + ' by ' + (c.email || 'reviewer'));
      rangeLayer.appendChild(marker);
    });
  }

  function repositionRangeMarkers() {
    rangeComments.forEach(c => {
      if (c.__unresolved) return;
      if (c.page_url && pageKeyOf(c.page_url) !== currentPageKey()) return;
      // A highlight may be several <mark>s (one per text node); the pin sits off
      // the END of the run, so track the LAST mark for this range.
      const marks = document.querySelectorAll(`mark.__fb-mark[data-range-id="${c.id}"]`);
      const mark = marks.length ? marks[marks.length - 1] : null;
      const marker = rangeLayer.querySelector(`[data-range-marker="${c.id}"]`);
      if (mark && marker) {
        const pos = window.FBAnchor && window.FBAnchor.markerPos(mark);
        if (pos) { marker.style.left = pos.left + 'px'; marker.style.top = pos.top + 'px'; }
      }
    });
  }

  // The currently-open range popover element (only one open at a time).
  function closeRangePopover() {
    if (openRangePopoverEl) { openRangePopoverEl.remove(); openRangePopoverEl = null; }
  }

  function openRangePopover(c, anchorEl) {
    closeRangePopover();
    // Close any pinned pin popover too, so only one thing is open.
    if (unpinActive) { unpinActive(); unpinActive = null; }

    const ageMs = now - new Date(c.created_at).getTime();
    const canEdit = c.email === EMAIL && ageMs < EDIT_WINDOW_MS;

    const pop = document.createElement('div');
    pop.className = 'fb-popover';
    pop.style.cssText = 'position:fixed;left:0;top:0';
    openRangePopoverEl = pop;

    function renderView() {
      const tagHtml = c.tag
        ? `<div class="fb-popover__tag ${tagCls(c.tag)}">${TAG_LABEL[c.tag]}</div>`
        : '';
      const timeStr = new Date(c.created_at).toLocaleDateString('en-GB', { day: '2-digit', month: 'short' });

      const actionsHtml = canEdit ? `
        <div class="fb-popover__actions">
          <span class="fb-popover__timer">${formatRemaining(EDIT_WINDOW_MS - ageMs)} left to edit</span>
          <div class="fb-popover__btns">
            <button type="button" class="fb-icon-btn" id="__rpop-edit" title="Edit" aria-label="Edit comment">
              <svg width="12" height="12" fill="none" stroke="currentColor" stroke-width="2" viewBox="0 0 24 24"><path d="M11 4H4a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-7"/><path d="M18.5 2.5a2.121 2.121 0 0 1 3 3L12 15l-4 1 1-4 9.5-9.5z"/></svg>
            </button>
            <button type="button" class="fb-icon-btn fb-icon-btn--danger" id="__rpop-del" title="Delete" aria-label="Delete comment">
              <svg width="12" height="12" fill="none" stroke="currentColor" stroke-width="2" viewBox="0 0 24 24"><polyline points="3 6 5 6 21 6"/><path d="M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6"/><path d="M10 11v6"/><path d="M14 11v6"/></svg>
            </button>
          </div>
        </div>` : '';

      const repliesHtml = (c.replies || []).map(r => {
        const rDate = new Date(r.created_at).toLocaleDateString('en-GB', { day: '2-digit', month: 'short' });
        return `<div class="fb-popover__reply">
          <span class="fb-popover__reply-email">${escHtml(r.email)}</span>
          <span class="fb-popover__reply-body">${escHtml(r.comment)}</span>
          <span class="fb-popover__reply-date">· ${rDate}</span>
        </div>`;
      }).join('');
      const repliesBlock = (c.replies && c.replies.length)
        ? `<div class="fb-popover__replies">${repliesHtml}</div>`
        : '';

      const quoteBlock = c.anchor_quote
        ? `<div class="fb-popover__meta fb-popover__quote">“${escHtml(String(c.anchor_quote).slice(0, 80))}${String(c.anchor_quote).length > 80 ? '…' : ''}”</div>`
        : '';

      pop.innerHTML = `${tagHtml}
        ${quoteBlock}
        <div class="fb-popover__body">${escHtml(c.comment)}</div>
        <div class="fb-popover__meta">${escHtml(c.email)} · ${timeStr}</div>
        ${actionsHtml}
        ${repliesBlock}
        <div class="fb-reply-form">
          <textarea class="fb-reply-input" rows="1" placeholder="Reply…" aria-label="Reply"></textarea>
          <button class="fb-reply-btn" disabled>Reply</button>
        </div>`;

      if (canEdit) {
        pop.querySelector('#__rpop-edit').onclick = ev => { ev.stopPropagation(); renderEdit(); position(); };
        pop.querySelector('#__rpop-del').onclick = async ev => {
          ev.stopPropagation();
          closeRangePopover();
          await deleteComment(c.id);
        };
      }

      const replyInput = pop.querySelector('.fb-reply-input');
      const replyBtn = pop.querySelector('.fb-reply-btn');
      wireReplyComposer(replyInput, replyBtn, c.id);
      replyBtn.addEventListener('click', async ev => {
        ev.stopPropagation();
        const text = replyInput.value.trim();
        if (!text) return;
        replyBtn.disabled = true;
        replyBtn.textContent = 'Posting…';
        try {
          await postComment({ type: 'reply', comment: text, parentId: c.id });
          setReplyDraft(c.id, '');
          showToast('Reply posted.');
          closeRangePopover();
          await loadPins();
        } catch (_) {
          showToast('Failed to post reply.', true);
          replyBtn.disabled = false;
          replyBtn.textContent = 'Reply';
        }
      });
    }

    function renderEdit() {
      const tagHtml = c.tag
        ? `<div class="fb-popover__tag ${tagCls(c.tag)}">${TAG_LABEL[c.tag]}</div>`
        : '';
      pop.innerHTML = `${tagHtml}
        <textarea rows="3">${escHtml(c.comment)}</textarea>
        <div class="fb-popover__save">
          <button class="fb-btn-sm fb-btn-ghost" id="__rpop-cancel">Cancel</button>
          <button class="fb-btn-sm fb-btn-primary" id="__rpop-save">Save</button>
        </div>`;
      pop.querySelector('#__rpop-cancel').onclick = ev => { ev.stopPropagation(); renderView(); position(); };
      const saveBtn = pop.querySelector('#__rpop-save');
      const ta = pop.querySelector('textarea');
      saveBtn.onclick = async ev => {
        ev.stopPropagation();
        const newBody = ta.value.trim();
        if (!newBody) return;
        closeRangePopover();
        await updateComment(c.id, newBody);
      };
    }

    function position() {
      const r = anchorEl.getBoundingClientRect();
      const sidebarW = sidebarInsetPx();
      pop.style.left = (r.right + 8) + 'px';
      pop.style.top = Math.max(48, r.top) + 'px';
      const pr = pop.getBoundingClientRect();
      if (pr.right > window.innerWidth - sidebarW - 8) {
        pop.style.left = Math.max(8, r.left - pr.width - 8) + 'px';
      }
      if (pr.bottom > window.innerHeight - 8) {
        pop.style.top = Math.max(48, window.innerHeight - pr.height - 8) + 'px';
      }
    }

    pop.addEventListener('click', ev => ev.stopPropagation());
    renderView();
    rangeLayer.appendChild(pop);
    position();
  }

  function spawnRipple(x, y) {
    const el = document.createElement('div');
    el.className = 'fb-click-ripple';
    el.style.left = x + 'px';
    el.style.top = y + 'px';
    document.body.appendChild(el);
    setTimeout(() => { try { el.remove(); } catch (_) {} }, 700);
  }

  // Handle a comment-mode click on an HTML prototype. Coordinates are in this
  // (shell) document's viewport space. In framed mode the caller has already
  // translated the iframe-local click point into shell-viewport px. Captures a
  // screenshot (with a marker at the click point) and opens the draft card.
  function handleProtoClick(vx, vy) {
    // A draft is a modal step: while its card is open, a click on the prototype
    // (which is what reached us here — the card itself is our own UI and never
    // routes through this path) means "dismiss and go back to plain comment
    // mode", NOT "start another comment". Without this guard a second click
    // captured a fresh screenshot while the first draft card was still on screen,
    // nesting a screenshot-in-a-screenshot. Closing keeps us in comment mode.
    if (draft || rangeDraft) { closeDraft(); return; }
    spawnRipple(vx, vy);
    const shot = captureScreenshot(vx, vy);
    draft = { selector: null, xPct: null, yPct: null, tag: null, shot };
    rangeDraft = null;
    openDraftCard(null);
    showDraftShotPreview(shot);
  }


  /* ── text-selection → range comment ── */
  document.addEventListener('mouseup', () => {
    if (mode !== 'comment') return;
    if (IS_HTML_PROTO) return; // HTML prototypes use click-to-comment, not text selection
    // A draft is already open (modal step): don't let a fresh selection start a
    // competing range draft. The open card is the only active surface until it's
    // resolved (Post / Cancel / Esc / click-out).
    if (draft || rangeDraft) return;
    const sel = window.getSelection();
    if (!sel || sel.isCollapsed || !sel.rangeCount) return;
    const range = sel.getRangeAt(0);
    const anc = range.commonAncestorContainer;
    const ancEl = anc.nodeType === 1 ? anc : anc.parentElement;
    if (isOwnUi(ancEl)) return;
    const anchor = window.FBAnchor && window.FBAnchor.serializeSelection(range, document.body);
    if (!anchor) return;
    rangeDraft = { anchor, tagSel: null };
    draft = null;
    // A drag-selection is normally followed by a click event we must swallow (so it
    // doesn't also drop an element pin). But a pure drag sometimes fires no click at
    // all — so self-expire the flag on the next tick to avoid eating an unrelated
    // later click. The synthetic click (if any) fires before this timeout.
    suppressNextClick = true;
    setTimeout(() => { suppressNextClick = false; }, 0);
    openDraftCard('“' + anchor.quote.slice(0, 60) + (anchor.quote.length > 60 ? '…' : '') + '”');
    // Keep the browser selection visible so the user sees exactly what they're
    // annotating; it is cleared in closeDraft() (on Post or Cancel), not here.
    // The saved highlight <mark> is rendered by renderRangeLayer once posted.
  });

  document.addEventListener('click', e => {
    if (mode !== 'comment') return;
    // Never intercept clicks on our own UI (toolbar, banners, pins, sidebar,
    // draft card, range/pin popovers + their Delete/Edit buttons, tag pills…).
    // This MUST run before the suppress guard so a selection's trailing state can
    // never swallow a click on the draft card's Post button.
    if (isOwnUi(e.target)) return;
    // A draft/range-draft is a modal step. A click out here (not on our own UI)
    // dismisses it and returns to plain comment mode rather than starting a
    // second comment — mirrors handleProtoClick's guard for the framed path and
    // prevents nesting a new capture on top of the open draft card.
    if (draft || rangeDraft) { e.preventDefault(); e.stopPropagation(); closeDraft(); return; }
    // Swallow the click that ends a text-selection drag (so it doesn't also drop
    // an element pin). Only consumed for document clicks, never the UI clicks above.
    if (suppressNextClick) { suppressNextClick = false; e.preventDefault(); e.stopPropagation(); return; }

    // A text selection (range comment) always wins over dropping an element pin —
    // but only for markdown docs. HTML prototypes ignore text selections entirely.
    if (!IS_HTML_PROTO) {
      const sel = window.getSelection();
      const inLiveSelection = sel && !sel.isCollapsed && sel.rangeCount &&
        !isOwnUi((sel.anchorNode && sel.anchorNode.nodeType === 1 ? sel.anchorNode : (sel.anchorNode && sel.anchorNode.parentElement)));
      if (rangeDraft || inLiveSelection) {
        e.preventDefault(); e.stopPropagation();
        if (!rangeDraft && inLiveSelection) {
          // No draft yet (e.g. selection carried over from view mode without a
          // mouseup in comment mode): build the range draft from the live selection.
          const anchor = window.FBAnchor && window.FBAnchor.serializeSelection(sel.getRangeAt(0), document.body);
          if (anchor) { rangeDraft = { anchor, tagSel: null }; draft = null; openDraftCard('”' + anchor.quote.slice(0, 60) + (anchor.quote.length > 60 ? '…' : '') + '”'); }
        }
        return;
      }
    }

    // Markdown documents annotate by selection only — a bare click never drops a
    // free-floating element pin (which would “float” while scrolling since the
    // rendered doc has no meaningful element to anchor to).
    if (IS_MARKDOWN) { e.preventDefault(); e.stopPropagation(); return; }

    e.preventDefault(); e.stopPropagation();

    if (IS_HTML_PROTO) {
      // Non-framed HTML proto (legacy path): clientX/Y are already in this
      // document's viewport space.
      handleProtoClick(e.clientX, e.clientY);
      return;
    }

    const el = e.target;
    const selector = getCssSelector(el);
    const rect = el.getBoundingClientRect();
    const xPct = rect.width ? Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width)) : 0.5;
    const yPct = rect.height ? Math.max(0, Math.min(1, (e.clientY - rect.top) / rect.height)) : 0.5;

    draft = { selector, xPct, yPct, tag: null };
    rangeDraft = null;
    openDraftCard(selector);
  }, true);

  function openDraftCard(selector) {
    const selectorEl = document.getElementById('__fb-draft-selector');
    selectorEl.textContent = selector || '';
    selectorEl.style.display = selector ? '' : 'none';
    // Reset screenshot preview — will be populated by showDraftShotPreview if applicable.
    const shotWrap = document.getElementById('__fb-draft-shot-wrap');
    shotWrap.className = 'no-shot';
    document.getElementById('__fb-draft-shot-img').src = '';
    // Restore a kept draft for this same target (text + tag), else start clean.
    const kept = keptDrafts[draftKeyFor(draft, rangeDraft)] || null;
    const keptText = kept && kept.text && kept.text.trim() ? kept.text : '';
    const keptTag = keptText && kept.tag && TAGS.indexOf(kept.tag) !== -1 ? kept.tag : null;
    document.getElementById('__fb-draft-textarea').value = keptText;
    document.getElementById('__fb-draft-submit').disabled = !keptText.trim();
    if (draft) draft.tag = keptTag;
    if (rangeDraft) rangeDraft.tagSel = keptTag;
    renderTagPills(keptTag);
    setDraftStatus(keptText ? 'Draft restored.' : '');
    renderDiscardBtn();
    draftCard.classList.add('visible');
    document.body.classList.add('__fb-draft-open');
    positionDraftCard();
    document.getElementById('__fb-draft-textarea').focus();
  }

  // Show the screenshot thumbnail in the draft card, or a hint to enable screenshots.
  function showDraftShotPreview(shot) {
    const shotWrap = document.getElementById('__fb-draft-shot-wrap');
    const shotImg  = document.getElementById('__fb-draft-shot-img');
    if (!shot || !shot.dataUrl) {
      shotWrap.className = 'no-shot';
      shotImg.src = '';
      return;
    }
    shotImg.onload = () => { draftCard.classList.add('has-shot'); positionDraftCard(); };
    shotImg.src = shot.dataUrl;
    shotWrap.className = '';
  }

  // Place the draft card next to what's being annotated instead of pinned to the
  // top-right corner (far from the user's eyes/selection). Anchor rect: the live
  // text selection for a range comment, else the clicked element for an element
  // pin. Prefer sitting to the RIGHT of the anchor; flip to the LEFT if it would
  // collide with the sidebar; clamp within the toolbar/​viewport so it's never cut
  // off. Falls back to the old top-right slot when there's no usable anchor.
  function positionDraftCard() {
    let rect = null;
    const sel = window.getSelection && window.getSelection();
    if (rangeDraft && sel && sel.rangeCount && !sel.isCollapsed) {
      rect = sel.getRangeAt(0).getBoundingClientRect();
    } else if (draft && draft.selector) {
      try { const el = document.querySelector(draft.selector); if (el) rect = el.getBoundingClientRect(); } catch (_) {}
    }
    const cardW = draftCard.offsetWidth || (draftCard.classList.contains('has-shot') ? 480 : 296);
    const cardH = draftCard.offsetHeight || 260;
    const sidebarW = sidebarInsetPx();
    const GAP = 12, TOP_MIN = 52, MARGIN = 8;
    if (!rect || (rect.width === 0 && rect.height === 0)) {
      // No anchor — keep the historical top-right placement.
      draftCard.style.left = 'auto';
      draftCard.style.right = (sidebarW + MARGIN) + 'px';
      draftCard.style.top = '60px';
      return;
    }
    const maxRight = window.innerWidth - sidebarW - MARGIN;
    let left = rect.right + GAP;
    if (left + cardW > maxRight) left = rect.left - GAP - cardW; // flip left
    if (left < MARGIN) left = MARGIN;                            // clamp left
    left = Math.min(left, maxRight - cardW);
    let top = rect.top;
    top = Math.max(TOP_MIN, Math.min(top, window.innerHeight - cardH - MARGIN));
    draftCard.style.right = 'auto';
    draftCard.style.left = Math.round(left) + 'px';
    draftCard.style.top = Math.round(top) + 'px';
  }

  function renderTagPills(active) {
    document.querySelectorAll('.fb-tag-pill').forEach(p => {
      const on = p.dataset.tag === active;
      p.classList.toggle('active', on);
      p.setAttribute('aria-pressed', String(on));
    });
  }
  function setDraftStatus(msg) {
    const el = document.getElementById('__fb-draft-status');
    el.textContent = msg || '';
    el.classList.toggle('visible', !!msg);
  }
  function renderDiscardBtn() {
    document.getElementById('__fb-draft-discard').classList.toggle('visible', !!draftTextarea().value.trim());
  }

  // The X closes but KEEPS typed text (restored on reopen); Discard drops it.
  document.getElementById('__fb-draft-close').addEventListener('click', () => closeDraft());
  document.getElementById('__fb-draft-discard').addEventListener('click', () => closeDraft({ discard: true }));

  document.getElementById('__fb-draft-textarea').addEventListener('input', e => {
    document.getElementById('__fb-draft-submit').disabled = !e.target.value.trim();
    setDraftStatus('');
    renderDiscardBtn();
    syncKeptDraft(); // keep sessionStorage current so a reload doesn't lose it
  });
  bindSubmitShortcut(document.getElementById('__fb-draft-textarea'), document.getElementById('__fb-draft-submit'));

  document.getElementById('__fb-tag-row').addEventListener('click', e => {
    const pill = e.target.closest('.fb-tag-pill');
    if (!pill || (!draft && !rangeDraft)) return;
    const t = pill.dataset.tag;
    const next = pill.classList.contains('active') ? null : t;
    renderTagPills(next);
    if (draft) draft.tag = next;
    if (rangeDraft) rangeDraft.tagSel = next;
    syncKeptDraft();
  });

  document.getElementById('__fb-draft-submit').addEventListener('click', async () => {
    const text = document.getElementById('__fb-draft-textarea').value.trim();
    if (!text) return;
    const btn = document.getElementById('__fb-draft-submit');
    btn.disabled = true;
    btn.textContent = 'Posting…';
    try {
      if (rangeDraft) {
        await postComment({ type: 'range', comment: text, pageUrl: location.href, tag: rangeDraft.tagSel || null, anchor: rangeDraft.anchor, breadcrumb: navHistory });
      } else if (draft) {
        let shot, payload;
        if (IS_HTML_PROTO) {
          // HTML proto: general comment with screenshot, no DOM selector or pin.
          shot = draft.shot;
          payload = {
            type: 'general',
            comment: text,
            pageUrl: currentHref(),
            tag: draft.tag,
          };
        } else {
          // Non-HTML prototype: capture at submit time anchored to the element.
          shot = captureForElement(draft.selector, draft.xPct, draft.yPct);
          payload = {
            type: 'element',
            element: { selector: draft.selector, label: '', tagName: '' },
            comment: text,
            pageUrl: location.href,
            tag: draft.tag,
            xPct: draft.xPct,
            yPct: draft.yPct,
            breadcrumb: navHistory,
          };
        }
        if (shot) payload.screenshot = shot;
        const result = await postComment(payload);
        closeDraft({ discard: true }); // posted: the kept draft is spent
        await loadPins();
        // Text always saved; warn honestly when the screenshot could not be.
        if (result && result.warning === 'screenshot_not_saved') {
          showToast('Comment saved, but the screenshot could not be saved.', true);
        } else {
          showToast('Comment added.');
        }
        return;
      } else {
        btn.disabled = false;
        btn.textContent = 'Post comment';
        return;
      }
      closeDraft({ discard: true });
      await loadPins();
      showToast('Comment added.');
    } catch (_) {
      showToast('Failed to post comment.', true);
      btn.disabled = false;
      btn.textContent = 'Post comment';
    }
  });

  // Close the composer. Default: any non-whitespace text is KEPT (stashed per
  // target, restored on reopen) — mode switch, Esc, click-out, X and sidebar
  // navigation all land here. `{ discard: true }` (explicit Discard, or after a
  // successful post) drops the kept draft instead.
  function closeDraft(opts) {
    const discard = !!(opts && opts.discard);
    if (draft || rangeDraft) {
      const key = draftKeyFor(draft, rangeDraft);
      if (discard) {
        if (key) { delete keptDrafts[key]; persistDrafts(); }
      } else if (syncKeptDraft()) {
        showToast('Draft kept — reopen the comment to continue.');
      }
    }
    setDraftStatus('');
    draftTextarea().value = '';
    renderDiscardBtn();
    draft = null;
    rangeDraft = null;
    draftCard.classList.remove('visible');
    document.body.classList.remove('__fb-draft-open');
    // Restore the submit button to its resting state (it is left on "Posting…"
    // / disabled after a successful post) so the next draft opens clean.
    const submit = document.getElementById('__fb-draft-submit');
    if (submit) { submit.disabled = true; submit.textContent = 'Post comment'; }
    // Reset screenshot preview so it doesn't flash on the next open.
    const shotWrap = document.getElementById('__fb-draft-shot-wrap');
    if (shotWrap) { shotWrap.className = 'no-shot'; document.getElementById('__fb-draft-shot-img').src = ''; }
    draftCard.classList.remove('has-shot');
    // Drop the text selection now that the draft is resolved (posted or cancelled).
    const sel = window.getSelection && window.getSelection();
    if (sel && sel.removeAllRanges && !sel.isCollapsed) sel.removeAllRanges();
  }

  /* ── api helpers ── */
  async function postComment(payload) {
    const resp = await fetch('/api/comments', {
      method: 'POST',
      headers: withCsrf({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({ prototypeId: PROTO_ID, email: EMAIL, version: VERSION, ...payload }),
      credentials: 'include',
    });
    if (!resp.ok) throw new Error('HTTP ' + resp.status);
    return resp.json();
  }

  async function updateComment(id, comment) {
    const resp = await fetch('/api/comments/' + id, {
      method: 'PATCH',
      headers: withCsrf({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({ comment }),
      credentials: 'include',
    });
    if (!resp.ok) throw new Error('HTTP ' + resp.status);
    editingPinId = null;
    showToast('Comment updated.');
    await loadPins();
  }

  async function deleteComment(id) {
    const resp = await fetch('/api/comments/' + id, {
      method: 'DELETE',
      headers: withCsrf(),
      credentials: 'include',
    });
    if (!resp.ok) throw new Error('HTTP ' + resp.status);
    showToast('Comment deleted.');
    await loadPins();
  }

  // Computed --fb-marker (screenshot crosshair) — read once, on first capture.
  let markerColorCache = '';
  function markerColor() {
    if (!markerColorCache) markerColorCache = getComputedStyle(document.documentElement).getPropertyValue('--fb-marker').trim();
    return markerColorCache;
  }

  /* ── toast ── */
  function showToast(msg, isError) {
    toast.textContent = msg;
    toast.classList.toggle('fb-toast--error', !!isError);
    toast.classList.add('visible');
    setTimeout(() => toast.classList.remove('visible'), 2500);
  }

  /* ── screenshot capture (opt-in, consented getDisplayMedia) ── */
  // Completely inert unless the reviewer opts in. We ask for the display stream
  // ONCE (from the Enable button's click handler — a user gesture is required),
  // keep the MediaStream alive for the session, and grab a still frame per pin by
  // drawing the live video to a canvas. On decline/stop/unsupported we silently
  // fall back to posting comments with no screenshot field.
  const SHOT_SUPPORTED = !!(navigator.mediaDevices && navigator.mediaDevices.getDisplayMedia);
  let captureStream = null;      // the live MediaStream once enabled (null = off)
  let captureVideo = null;       // hidden <video> fed by captureStream
  let shotNoticeShown = false;   // only show the explanatory notice once per session
  let shotPromptShown = false;   // only prompt once when first entering comment mode
  const shotBtn = document.getElementById('__fb-shot-btn');
  const shotLabel = document.getElementById('__fb-shot-label');

  function captureEnabled() { return !!captureStream; }

  function renderShotBtn() {
    if (!SHOT_SUPPORTED) {
      shotBtn.disabled = true;
      shotBtn.title = 'Screenshots not supported in this browser.';
      shotLabel.textContent = 'Screenshots off';
      return;
    }
    const on = captureEnabled();
    shotBtn.classList.toggle('active', on);
    shotLabel.textContent = on ? 'Screenshots on' : 'Enable screenshots';
    shotBtn.title = on
      ? 'Screenshots on — comments capture the shared view. Stop sharing from the browser bar to turn off.'
      : 'Capture a screenshot of the shared view when you place a comment';
  }

  // Tear down the session capture: called when the user stops the share from the
  // browser bar (track 'ended'), or if the stream dies. Leaves commenting intact.
  function teardownCapture() {
    try {
      if (captureStream) captureStream.getTracks().forEach(t => { try { t.stop(); } catch (_) {} });
    } catch (_) {}
    captureStream = null;
    if (captureVideo) { try { captureVideo.srcObject = null; captureVideo.remove(); } catch (_) {} captureVideo = null; }
    renderShotBtn();
  }

  // Must be invoked synchronously from a user gesture (click handler) — do not
  // await anything before calling getDisplayMedia or the gesture is lost.
  async function enableCapture() {
    if (!SHOT_SUPPORTED || captureEnabled()) return;
    let stream;
    try {
      stream = await navigator.mediaDevices.getDisplayMedia({
        video: { frameRate: 5, displaySurface: 'browser' },
        audio: false,
        preferCurrentTab: true,
        selfBrowserSurface: 'include',
      });
    } catch (_) {
      // Decline (NotAllowedError) or any failure: gentle toast, stay off, no re-prompt loop.
      showToast('Screenshots not enabled.');
      renderShotBtn();
      return;
    }
    captureStream = stream;
    // When the user stops sharing from the browser bar, the track ends — drop the
    // stream so subsequent pins post without a screenshot. No error surfaced.
    stream.getVideoTracks().forEach(t => { t.onended = teardownCapture; });

    captureVideo = document.createElement('video');
    captureVideo.id = '__fb-shot-video';
    captureVideo.muted = true;
    captureVideo.playsInline = true;
    captureVideo.style.cssText = 'position:fixed;width:1px;height:1px;opacity:0;pointer-events:none;left:-9999px;top:-9999px';
    captureVideo.srcObject = stream;
    document.body.appendChild(captureVideo);
    try { await captureVideo.play(); } catch (_) {}
    renderShotBtn();
    showToast('Screenshots on.');
  }

  // Hide ALL of DraftKite's own chrome (ids start with "__fb-") for a single frame
  // grab so the capture shows the prototype, not our overlay. Mirrors the intent
  // of the commentsHidden toggle but is exhaustive and synchronous. Returns a
  // restore() that puts every element's inline visibility back. The framed-mode
  // prototype iframe is itself a "__fb-" element but holds the content we WANT in
  // the shot, so it is explicitly preserved.
  function hideOwnChrome() {
    const nodes = document.querySelectorAll(FB_UI_SELECTOR);
    const restores = [];
    nodes.forEach(n => {
      if (n === PROTO_FRAME) return; // never hide the prototype itself
      restores.push([n, n.style.visibility]);
      n.style.visibility = 'hidden';
    });
    return function restore() {
      restores.forEach(([n, v]) => { n.style.visibility = v; });
    };
  }

  // Grab a still frame from the live capture stream, optionally cropped to the
  // prototype iframe (framed mode), with a marker drawn at the click point.
  // `vx`/`vy` are the click anchor in shell-viewport (client) px, or null.
  //
  // Returns the screenshot payload field, or null on any failure / capture-off.
  // NEVER throws — the caller must be able to post the comment regardless.
  //
  // Coordinate mapping (approximate, documented assumption): getDisplayMedia of a
  // tab yields a frame whose intrinsic size (videoWidth/Height) corresponds to the
  // shared surface ≈ the viewport. We scale viewport px by
  // (videoWidth / innerWidth, videoHeight / innerHeight) to land in frame space,
  // then (framed mode) crop that frame to the iframe's on-screen rectangle so the
  // saved image is the prototype alone.
  function captureScreenshot(vx, vy) {
    if (!captureEnabled() || !captureVideo) return null;
    const restore = hideOwnChrome();
    try {
      const vw = captureVideo.videoWidth;
      const vh = captureVideo.videoHeight;
      if (!vw || !vh) return null;
      if (!(window.innerWidth > 0) || !(window.innerHeight > 0)) return null;

      // Viewport px → frame px scale. getDisplayMedia of a tab yields a frame whose
      // intrinsic size corresponds to the shared surface ≈ the viewport.
      const sx = vw / window.innerWidth;
      const sy = vh / window.innerHeight;

      // In framed mode, crop the captured frame to just the prototype iframe's
      // on-screen rectangle so the screenshot is the prototype alone — no toolbar
      // strip, no sidebar, no blank margin. Non-framed capture keeps the full frame.
      let cropX = 0, cropY = 0, cropW = vw, cropH = vh;
      if (IS_FRAMED && PROTO_FRAME) {
        const r = PROTO_FRAME.getBoundingClientRect();
        cropX = Math.max(0, Math.round(r.left * sx));
        cropY = Math.max(0, Math.round(r.top * sy));
        cropW = Math.max(1, Math.min(vw - cropX, Math.round(r.width * sx)));
        cropH = Math.max(1, Math.min(vh - cropY, Math.round(r.height * sy)));
      }

      const canvas = document.createElement('canvas');
      canvas.width = cropW;
      canvas.height = cropH;
      const ctx = canvas.getContext('2d');
      if (!ctx) return null;
      // Draw only the crop region of the source frame onto the (crop-sized) canvas.
      ctx.drawImage(captureVideo, cropX, cropY, cropW, cropH, 0, 0, cropW, cropH);

      // Marker coordinates, relative to the crop origin.
      let xPct = null, yPct = null;
      if (typeof vx === 'number' && typeof vy === 'number') {
        const fx = vx * sx - cropX;
        const fy = vy * sy - cropY;
        // Canvas 2D takes literal colors (CSS var() does not resolve here), so the
        // design-system --fb-marker token is read as its computed value.
        const MARKER = markerColor();
        // Outer ring
        ctx.beginPath();
        ctx.arc(fx, fy, 36, 0, 2 * Math.PI);
        ctx.strokeStyle = MARKER;
        ctx.lineWidth = 4;
        ctx.stroke();
        // Inner filled dot
        ctx.beginPath();
        ctx.arc(fx, fy, 9, 0, 2 * Math.PI);
        ctx.fillStyle = MARKER;
        ctx.fill();
        // Cross hair lines — long arms reaching toward the ring from each side.
        ctx.strokeStyle = MARKER;
        ctx.lineWidth = 3;
        ctx.beginPath(); ctx.moveTo(fx - 54, fy); ctx.lineTo(fx - 42, fy); ctx.stroke();
        ctx.beginPath(); ctx.moveTo(fx + 42, fy); ctx.lineTo(fx + 54, fy); ctx.stroke();
        ctx.beginPath(); ctx.moveTo(fx, fy - 54); ctx.lineTo(fx, fy - 42); ctx.stroke();
        ctx.beginPath(); ctx.moveTo(fx, fy + 42); ctx.lineTo(fx, fy + 54); ctx.stroke();
        xPct = Math.max(0, Math.min(1, fx / cropW));
        yPct = Math.max(0, Math.min(1, fy / cropH));
      }

      const dataUrl = canvas.toDataURL('image/png');
      return { dataUrl, w: cropW, h: cropH, xPct, yPct };
    } catch (_) {
      return null;
    } finally {
      restore();
    }
  }

  // Compute the pin's viewport-anchor (client px) from an element selector plus
  // the within-element xPct/yPct, then capture. Returns the screenshot field or
  // null. Used for element pins.
  function captureForElement(selector, elXPct, elYPct) {
    if (!captureEnabled()) return null;
    let vx = null, vy = null;
    try {
      const el = selector ? document.querySelector(selector) : null;
      if (el) {
        const r = el.getBoundingClientRect();
        const ox = typeof elXPct === 'number' ? elXPct : 0.5;
        const oy = typeof elYPct === 'number' ? elYPct : 0.5;
        vx = r.left + r.width * ox;
        vy = r.top + r.height * oy;
      }
    } catch (_) {}
    return captureScreenshot(vx, vy);
  }

  if (!SHOT_SUPPORTED) {
    renderShotBtn();
  } else {
    renderShotBtn();
    // Button click: first time, show the explanatory notice; thereafter the
    // notice's Enable button (still a user gesture) runs getDisplayMedia.
    shotBtn.addEventListener('click', () => {
      if (captureEnabled()) {
        // Already on — let the user turn it off from the toolbar too.
        teardownCapture();
        showToast('Screenshots off.');
        return;
      }
      if (!shotNoticeShown) {
        shotNoticeShown = true;
        shotNotice.classList.add('visible');
        return;
      }
      // Notice already seen earlier this session: enable directly from this gesture.
      enableCapture();
    });
    document.getElementById('__fb-shot-ok').addEventListener('click', () => {
      shotNotice.classList.remove('visible');
      enableCapture(); // still synchronous from this click → gesture preserved
    });
    document.getElementById('__fb-shot-cancel').addEventListener('click', () => {
      shotNotice.classList.remove('visible');
    });

    // Comment-mode screenshot prompt handlers. The Enable button runs
    // enableCapture() synchronously (preserving the user gesture), then enters
    // comment mode. Skip closes the modal and enters comment mode without screenshots.
    // Clicking the backdrop (outside the card) also skips and enters comment mode.
    document.getElementById('__fb-shot-prompt-enable').addEventListener('click', () => {
      shotPromptBackdrop.classList.remove('visible');
      enableCapture(); // synchronous gesture — getDisplayMedia fires immediately
      setMode('comment');
    });
    document.getElementById('__fb-shot-prompt-skip').addEventListener('click', () => {
      shotPromptBackdrop.classList.remove('visible');
      setMode('comment');
    });
    shotPromptBackdrop.addEventListener('click', (e) => {
      if (e.target === shotPromptBackdrop) {
        shotPromptBackdrop.classList.remove('visible');
        setMode('comment');
      }
    });
  }

  /* ── helpers ── */
  // Build the most stable selector we can for `el`. Preference order, most to
  // least stable: an author-provided data-draftkite-id (legacy alias
  // data-protolab-id still accepted), a native id, then a structural path
  // anchored at the nearest id'd / data-draftkite-id'd ancestor, falling back to
  // tag + first class + :nth-of-type. The positional fallback can match a
  // different element after dynamic insertion/reordering, which is why the
  // stable anchors are tried first.
  function stableAnchor(node) {
    if (!node.getAttribute) return node.id ? '#' + CSS.escape(node.id) : null;
    // Prefer the new attribute; fall back to the legacy one so prototypes that
    // already use data-protolab-id keep their stable anchors.
    const dk = node.getAttribute('data-draftkite-id');
    if (dk) return '[data-draftkite-id="' + CSS.escape(dk) + '"]';
    const pid = node.getAttribute('data-protolab-id');
    if (pid) return '[data-protolab-id="' + CSS.escape(pid) + '"]';
    if (node.id) return '#' + CSS.escape(node.id);
    return null;
  }

  // Returns the most distinctive single class from a node's classList, or null.
  // Skips Angular-generated, utility, and very-short classes.
  function pickDistinctiveClass(node) {
    const rawClass = typeof node.className === 'string'
      ? node.className
      : (node.className && node.className.baseVal) || '';
    return rawClass.trim().split(/\s+/).find(c =>
      c.length >= 4 && c.length < 60 &&
      !/^(ng-|cdk-|mat-|p-|v-|data-v-|css-|sc-|_)/.test(c)
    ) || null;
  }

  // Heuristic: is this element an ephemeral overlay (dialog / modal / popover /
  // drawer / tooltip) that may not be in the DOM when the page is at rest?
  function isOverlayRoot(node) {
    const tag = node.tagName && node.tagName.toLowerCase();
    if (tag === 'dialog') return true;
    const rawClass = typeof node.className === 'string'
      ? node.className
      : (node.className && node.className.baseVal) || '';
    return /modal|dialog|overlay|drawer|popover|lightbox|tooltip|flyout|panel--open/i.test(rawClass) ||
      node.getAttribute('role') === 'dialog' ||
      node.getAttribute('aria-modal') === 'true';
  }

  function getCssSelector(el) {
    const self = stableAnchor(el);
    if (self) return self;
    const parts = [];
    let node = el;
    // Track the nearest overlay ancestor so we can anchor to it when no stable
    // id exists — this prevents the selector matching a different element once
    // the overlay is removed from the DOM.
    let overlayAnchor = null;
    while (node && node !== document.body) {
      let part = node.tagName.toLowerCase();
      const rawClass = typeof node.className === 'string' ? node.className : (node.className && node.className.baseVal) || '';
      const first = rawClass.trim().split(/\s+/).find(c => c.length > 0 && c.length < 40);
      if (first) part += '.' + CSS.escape(first);
      const siblings = node.parentElement
        ? Array.from(node.parentElement.children).filter(c => c.tagName === node.tagName)
        : [];
      if (siblings.length > 1) part += `:nth-of-type(${siblings.indexOf(node) + 1})`;
      parts.unshift(part);
      // If this node's parent has a stable anchor, anchor the path there and stop.
      const parent = node.parentElement;
      if (parent && parent !== document.body) {
        const anchor = stableAnchor(parent);
        if (anchor) {
          parts.unshift(anchor);
          return parts.join(' > ');
        }
        // Record the nearest overlay ancestor we pass through.
        if (!overlayAnchor && isOverlayRoot(parent)) {
          overlayAnchor = parent;
        }
      }
      node = parent;
    }
    // If we're inside an overlay but found no stable anchor, prepend the overlay
    // node as an extra ancestor segment. The selector then only resolves while
    // that overlay element exists in the DOM, preventing false matches on the
    // base page after the overlay is closed/destroyed.
    if (overlayAnchor) {
      let overlayPart = overlayAnchor.tagName.toLowerCase();
      const cls = pickDistinctiveClass(overlayAnchor);
      if (cls) overlayPart += '.' + CSS.escape(cls);
      parts.unshift(overlayPart);
    }
    return parts.join(' > ');
  }

  function formatRemaining(ms) {
    const s = Math.max(0, Math.floor(ms / 1000));
    return `${Math.floor(s / 60)}:${(s % 60).toString().padStart(2, '0')}`;
  }

  function escHtml(s) {
    return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  }

  // close pinned popover on outside click
  document.addEventListener('click', e => {
    if (!e.target.closest('.fb-pin') && !e.target.closest('.fb-popover')) {
      if (unpinActive) { unpinActive(); unpinActive = null; }
      openPinId = null;
    }
    if (openRangePopoverEl && !e.target.closest('.fb-popover') && !e.target.closest('mark.__fb-mark') && !e.target.closest('[data-range-marker]')) {
      closeRangePopover();
    }
  });

  /* ── navigation tracking ── */
  let _lastNavUrl = '';
  function recordNav() {
    const url = currentPageKey();
    if (url === _lastNavUrl) return;
    _lastNavUrl = url;
    navHistory.push(url);
    fetch('/api/nav', {
      method: 'POST',
      headers: withCsrf({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({ prototypeId: PROTO_ID, email: EMAIL || 'local@test.com', pageUrl: url }),
      credentials: 'include',
    }).catch(() => {});
    // Clear pins from the previous page immediately; the RAF loop will show
    // pins for the new page once the SPA has rendered its new DOM elements.
    renderPinLayer();
    renderRangeLayer();
    renderSidebar();
  }

  if (!IS_FRAMED) {
    // Non-framed: the prototype shares this document, so patch its history and
    // listen for its navigation events directly. (In framed mode the bridge
    // reports navigation over postMessage and drives recordNav from there.)
    ['pushState', 'replaceState'].forEach(method => {
      const orig = history[method];
      history[method] = function (...args) {
        orig.apply(this, args);
        window.dispatchEvent(new Event('fb-nav'));
      };
    });
    window.addEventListener('popstate', recordNav);
    window.addEventListener('hashchange', recordNav);
    window.addEventListener('fb-nav', recordNav);
    recordNav(); // record initial page
  }

  /* ── boot ── */
  const focusId = new URLSearchParams(location.search).get('focus') || '';

  // Framed-mode plumbing: talk to the prototype bridge over postMessage.
  //
  // The prototype iframe runs at an OPAQUE origin (CSP `sandbox allow-scripts`,
  // deliberately NO allow-same-origin). An opaque origin has no nameable value —
  // postMessage(..., 'null') does NOT target it — so the only way to reach the
  // child is targetOrigin '*'. That is acceptable ONLY because we restrict what
  // we ever send to non-sensitive PRESENTATION commands (here: the comment-mode
  // toggle). We never post anything secret, authenticated, or actionable to the
  // child, so a '*' target leaking to some other document would reveal nothing.
  const FRAME_PRESENTATION_TYPES = { commentMode: true };
  // The origin the prototype frame presents. Legacy: the frame is served from
  // this app's own origin with an opaque sandbox, so it presents "null". With a
  // separate content origin (CONTENT_ORIGIN) the frame is a real, nameable
  // origin on ANOTHER site — then we expect exactly that origin and can target
  // it precisely instead of '*'. A frame on our own origin is never trusted as
  // such (it would mean allow-same-origin on the app origin).
  const FRAME_ORIGIN = (function () {
    if (!PROTO_FRAME) return 'null';
    try {
      const o = new URL(PROTO_FRAME.getAttribute('src') || '', location.href).origin;
      return o && o !== 'null' && o !== location.origin ? o : 'null';
    } catch (_) { return 'null'; }
  })();
  function postToFrame(msg) {
    if (!IS_FRAMED || !PROTO_FRAME || !PROTO_FRAME.contentWindow) return;
    // Defence-in-depth: refuse to broadcast anything that isn't a known
    // presentation command, so this choke point can't be repurposed to ship
    // sensitive data to a wildcard target.
    if (!msg || !FRAME_PRESENTATION_TYPES[msg.type]) return;
    try {
      PROTO_FRAME.contentWindow.postMessage(Object.assign({ __fb: true }, msg), FRAME_ORIGIN === 'null' ? '*' : FRAME_ORIGIN);
    } catch (_) {}
  }

  if (IS_FRAMED) {
    window.addEventListener('message', (e) => {
      // Trust gate (both conditions required):
      //   1. The message must originate from OUR iframe's window — a sibling
      //      window, a popup, or window.top cannot spoof this.
      //   2. The origin must be the frame's expected origin: the opaque "null"
      //      of the legacy sandbox, or the separate content origin. The
      //      prototype can NEVER present the app origin, so anything claiming
      //      it here is a forgery and is rejected.
      if (!PROTO_FRAME || e.source !== PROTO_FRAME.contentWindow) return;
      if (e.origin !== FRAME_ORIGIN) return;
      const d = e.data;
      if (!d || d.__fb !== true || typeof d.type !== 'string') return;
      // EVERY field below is treated as untrusted attacker-controlled input.
      if (d.type === 'click') {
        // Prototype click in comment mode. Coordinates are iframe-local; translate
        // to shell-viewport space by adding the iframe's on-screen offset (it sits
        // below the toolbar and flush-left), since the screenshot frame and
        // the ripple/marker geometry are all in shell-viewport px. Reject any
        // non-finite or out-of-frame coordinate before acting on it.
        if (mode !== 'comment') return;
        const r = PROTO_FRAME.getBoundingClientRect();
        const x = Number(d.x), y = Number(d.y);
        if (!Number.isFinite(x) || !Number.isFinite(y)) return;
        if (x < 0 || y < 0 || x > r.width + 1 || y > r.height + 1) return;
        handleProtoClick(x + r.left, y + r.top);
      } else if (d.type === 'ready' || d.type === 'page') {
        // A page URL the bridge reports. Bound its length and require an http(s)
        // (or relative) shape — never act on a javascript:/data: string, and
        // never let an unbounded blob through to navHistory / the nav endpoint.
        if (typeof d.href === 'string' && isSafeFrameHref(d.href)) {
          framedHref = d.href;
          recordNav();
        }
        if (d.type === 'ready') {
          // Bridge just (re)loaded — resend current comment-mode state so a
          // navigation inside the iframe doesn't lose the crosshair/intercept.
          postToFrame({ type: 'commentMode', on: mode === 'comment' });
        }
      }
      // Any other type (including the old 'geom') is ignored: the shell drives a
      // fixed set of presentation/navigation ops and performs NO arbitrary action
      // on the child's behalf — there is no fetch/eval/navigate path from here.
    });
    layoutFrame();
    window.addEventListener('resize', layoutFrame);
  }

  // Accept only bounded, http(s)/relative hrefs from the untrusted frame. Rejects
  // javascript:, data:, blob:, overly long strings, and anything unparseable.
  function isSafeFrameHref(href) {
    if (typeof href !== 'string' || href.length === 0 || href.length > 2048) return false;
    try {
      const u = new URL(href, location.href);
      return u.protocol === 'http:' || u.protocol === 'https:';
    } catch (_) {
      return false;
    }
  }

  loadPins();
  rafId = requestAnimationFrame(recomputePositions);
  const _storedSidebar = readSidebarPref();
  if (_storedSidebar !== null && !isNarrow()) {
    setSidebarExpanded(_storedSidebar === '1');
  } else {
    // No preference yet, or a narrow screen (which always starts collapsed —
    // the sheet would cover the prototype). Not persisted.
    setSidebarExpanded(false, false);
  }

  // Thread entry boot (plan §4): when the URL carries ?thread=<id>,
  // open the requested thread after comments load. Runs after loadPins() so
  // the comment list is available.
  (function bootThreadPage() {
    // Canonical thread links redirect into the shell with ?thread=<root>&reply=<id>.
    const threadData = THREAD_ENTRY;
    if (!threadData || !threadData.threadId) return;
    // Wait for loadPins() to populate the lists, then open the thread.
    // A minimal poll (bounded) is simpler and reliable across all comment types.
    let attempts = 0;
    function tryOpen() {
      const id = threadData.threadId;
      const found = pins.some(p => p.id === id)
        || generalComments.some(c => c.id === id)
        || rangeComments.some(c => c.id === id);
      if (found) {
        openThread(id, { replyId: threadData.replyId || null });
        // Announce the opened thread for screen readers.
        const liveRegion = document.createElement('div');
        liveRegion.setAttribute('role', 'status');
        liveRegion.setAttribute('aria-live', 'polite');
        liveRegion.style.cssText = 'position:absolute;width:1px;height:1px;overflow:hidden;clip:rect(0,0,0,0)';
        liveRegion.textContent = 'Thread opened.';
        document.body.appendChild(liveRegion);
        return;
      }
      if (++attempts < 60) requestAnimationFrame(tryOpen);
    }
    // Delay one frame to let loadPins() settle.
    requestAnimationFrame(() => requestAnimationFrame(tryOpen));
  })();

  // Review brief boot (plan §3). Always reflect the sidebar button. Auto-open the
  // welcome ONLY on a normal review entry (the server set autoOpen) and never on
  // a thread entry (?thread present) — there the discussion keeps priority
  // and the brief stays available via the sidebar button with an unseen dot.
  (function bootReviewBrief() {
    updateBriefButton();
    if (!REVIEW_BRIEF) return;
    const onThreadPage = !!THREAD_ENTRY;
    if (REVIEW_BRIEF.autoOpen && !REVIEW_BRIEF.seen && !onThreadPage && !briefDismissedThisLoad) {
      // Open before any comment-mode screenshot prompt (the reviewer hasn't
      // entered comment mode yet on a fresh entry, so this naturally precedes it).
      openBrief({ updated: false });
    }
  })();
})();
