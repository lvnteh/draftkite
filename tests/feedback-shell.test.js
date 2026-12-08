// tests/feedback-shell.test.js
// Source-level guards for the reviewer feedback shell (public/sdk/feedback.js):
// kept drafts, narrow-screen layout, visible load errors, new-version notice,
// keyboard a11y. The SDK is a browser IIFE (no DOM in this jest env), so these
// assert the wiring exists rather than exercising it.
const fs = require('fs');
const path = require('path');
const src = fs.readFileSync(path.join(__dirname, '..', 'public', 'sdk', 'feedback.js'), 'utf8');

describe('kept drafts', () => {
  test('closeDraft keeps typed text unless explicitly discarded', () => {
    expect(src).toMatch(/function closeDraft\(opts\)/);
    expect(src).toMatch(/discard = !!\(opts && opts\.discard\)/);
    expect(src).toMatch(/__fb-draft-discard/);
    expect(src).toMatch(/closeDraft\(\{ discard: true \}\)/);
  });
  test('drafts persist to sessionStorage without screenshot bytes', () => {
    expect(src).toMatch(/sessionStorage\.setItem\(DRAFT_STORE_KEY/);
    expect(src).toMatch(/delete d\.shot/);
    expect(src).toMatch(/DRAFT_STORE_KEY = '__fb_drafts:' \+ PROTO_ID/);
  });
  test('reply composers are kept and Cmd/Ctrl+Enter submits', () => {
    expect(src).toMatch(/wireReplyComposer\(replyInput, replyBtn, pin\.id\)/);
    expect(src).toMatch(/wireReplyComposer\(replyInput, replyBtn, c\.id\)/);
    expect(src).toMatch(/e\.metaKey \|\| e\.ctrlKey/);
  });
});

describe('narrow screens', () => {
  test('uses a 768px breakpoint and an overlay sidebar that takes no width', () => {
    expect(src).toMatch(/matchMedia\('\(max-width: 767px\)'\)/);
    expect(src).toMatch(/function sidebarInsetPx\(\) \{ return isNarrow\(\) \? 0/);
    expect(src).toMatch(/body\.__fb-narrow #__fb-sidebar\.expanded/);
    expect(src).toMatch(/aria-label="Close comments"/);
  });
  test('never auto-opens the sidebar on narrow screens', () => {
    expect(src).toMatch(/readSidebarPref\(\) === null && !isNarrow\(\) && !loadError/);
  });
});

describe('load errors', () => {
  test('non-OK and thrown loads surface an error instead of an empty list', () => {
    expect(src).toMatch(/resp\.status === 401 \|\| resp\.status === 403 \? 'auth' : 'generic'/);
    expect(src).toMatch(/Couldn't load comments/);
    expect(src).not.toMatch(/\} catch \(e\) \{\}\n  \}\n\n  function setSidebarExpanded/);
  });
});

describe('new-version notice', () => {
  test('only on the live version, dismissible, links via the shared version navigation', () => {
    expect(src).toMatch(/live\.version !== VERSION/);
    expect(src).toMatch(/Dismiss version notice/);
    expect(src).toMatch(/gotoVersion\(vi\.prev\)/);
    expect(src).toMatch(/gotoVersion\(sel\.value\)/);
  });
});

describe('keyboard a11y', () => {
  test('pins, clusters, range markers and sidebar rows are keyboard buttons', () => {
    expect(src).toMatch(/function makeKeyboardButton\(el, label\)/);
    expect((src.match(/makeKeyboardButton\(/g) || []).length).toBeGreaterThanOrEqual(7);
    expect(src).toMatch(/aria-label="Edit comment"/);
    expect(src).toMatch(/aria-label="Delete comment"/);
  });
});
