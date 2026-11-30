// tests/mcp-safepath.test.js
// Workspace-containment guard for MCP source file I/O (plan §7). Ensures the
// source tools can only touch files inside the manifest's directory.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { safeWorkspacePath } = require('../mcp/lib/safepath.cjs');

let root, realRoot;
beforeAll(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'ws-'));
  // The guard returns canonical paths; compare against the canonicalized root
  // (macOS /var -> /private/var makes the raw root non-canonical).
  realRoot = fs.realpathSync(root);
  fs.writeFileSync(path.join(root, 'checkout.html'), '<h1>ok</h1>');
});
afterAll(() => { fs.rmSync(root, { recursive: true, force: true }); });

test('a plain mapped file resolves inside the workspace', () => {
  const p = safeWorkspacePath(root, 'checkout.html');
  expect(p).toBe(path.join(realRoot, 'checkout.html'));
});

test('a nested relative path inside the workspace is allowed', () => {
  const p = safeWorkspacePath(root, 'sub/dir/page.html');
  expect(p).toBe(path.join(realRoot, 'sub/dir/page.html'));
});

test('traversal with ../ is rejected', () => {
  expect(() => safeWorkspacePath(root, '../escape.html')).toThrow(/escapes the workspace/);
  try { safeWorkspacePath(root, '../../etc/passwd'); } catch (e) { expect(e.code).toBe('PATH_ESCAPE'); }
});

test('an absolute path is rejected', () => {
  expect(() => safeWorkspacePath(root, '/etc/passwd')).toThrow(/escapes the workspace/);
});

test('the workspace root itself (empty relative) is rejected', () => {
  expect(() => safeWorkspacePath(root, '.')).toThrow(/escapes the workspace/);
});

test('an empty/invalid key is rejected', () => {
  expect(() => safeWorkspacePath(root, '')).toThrow();
  expect(() => safeWorkspacePath(root, null)).toThrow();
});

test('a symlink pointing outside the workspace is rejected', () => {
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'outside-'));
  fs.writeFileSync(path.join(outside, 'secret.txt'), 'top secret');
  const linkName = 'leak.html';
  try {
    fs.symlinkSync(path.join(outside, 'secret.txt'), path.join(root, linkName));
  } catch {
    // Symlink creation may be unavailable in some sandboxes; skip if so.
    return;
  }
  try {
    expect(() => safeWorkspacePath(root, linkName)).toThrow(/symlink/);
  } finally {
    fs.unlinkSync(path.join(root, linkName));
    fs.rmSync(outside, { recursive: true, force: true });
  }
});

test('a not-yet-created file inside the workspace is allowed (for writes)', () => {
  const p = safeWorkspacePath(root, 'brand-new.html');
  expect(p).toBe(path.join(realRoot, 'brand-new.html'));
});
