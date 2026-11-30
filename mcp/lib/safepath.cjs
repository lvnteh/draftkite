// mcp/lib/safepath.cjs
// Resolve a manifest-relative file key to an absolute path confined to the
// workspace (the directory containing the manifest). Rejects traversal, absolute
// paths, and symlinks that escape the workspace — so the MCP source tools can
// only read/write files inside the prototype repo (plan §7 source-basis safety).
const fs = require('fs');
const path = require('path');

function safeWorkspacePath(workspaceRoot, fileKey) {
  if (typeof fileKey !== 'string' || !fileKey) {
    const e = new Error('A file key is required.'); e.code = 'INVALID_PATH'; throw e;
  }
  // Canonicalize the workspace root so the symlink comparison below is done in
  // the same (real) namespace. Without this, a root that is itself under a
  // symlinked path (e.g. macOS /var -> /private/var, or a symlinked repo dir)
  // would make every file look like it "escapes" once realpath canonicalizes it.
  let realRoot;
  try { realRoot = fs.realpathSync(workspaceRoot); } catch { realRoot = path.resolve(workspaceRoot); }

  const resolved = path.resolve(realRoot, fileKey);
  const rel = path.relative(realRoot, resolved);
  if (rel === '' || rel.startsWith('..') || path.isAbsolute(rel)) {
    const e = new Error(`Refusing to access "${fileKey}": path escapes the workspace (${workspaceRoot}).`);
    e.code = 'PATH_ESCAPE';
    throw e;
  }
  // Reject a symlink whose real path leaves the workspace. Only checked when the
  // target exists; a not-yet-created file is allowed (the fs op surfaces its own error).
  try {
    const real = fs.realpathSync(resolved);
    const realRel = path.relative(realRoot, real);
    if (realRel.startsWith('..') || path.isAbsolute(realRel)) {
      const e = new Error(`Refusing to access "${fileKey}": resolves outside the workspace via a symlink.`);
      e.code = 'PATH_ESCAPE';
      throw e;
    }
  } catch (e) {
    if (e.code === 'PATH_ESCAPE') throw e;
    // ENOENT / stat error: fall through to the caller's fs op.
  }
  return resolved;
}

module.exports = { safeWorkspacePath };
