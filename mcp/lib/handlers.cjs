// mcp/lib/handlers.cjs
// MCP tool handlers for Draftkite v2. Each is async (ctx, args) => result where
// result.text is a human-readable summary and result.structured is schema-validated
// JSON for agents. ctx bundles the injected client, loaded manifest, and I/O helpers.
const crypto = require('crypto');
const manifestLib = require('./manifest.cjs');

const QUOTE_MAX = 120;
function previewQuote(quote) {
  const q = String(quote).replace(/\s+/g, ' ').trim();
  return q.length > QUOTE_MAX ? q.slice(0, QUOTE_MAX - 1) + '…' : q;
}

function sha256OfBuffer(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

async function list(ctx) {
  const items = await ctx.client.list();
  if (!items.length) return { text: 'No prototypes found for this token.', structured: { prototypes: [] } };
  const lines = items.map(p => {
    const pub = p.publishedVersion != null ? `published v${p.publishedVersion}` : 'no published version';
    const draft = p.draftVersion != null ? `, draft v${p.draftVersion}` : '';
    return `• ${p.name} [${p.id}] — ${pub}${draft}\n  ${p.shareLink || ''}`;
  });
  return { text: lines.join('\n'), structured: { prototypes: items } };
}

// --- pull --------------------------------------------------------------------

async function pull(ctx, { file_or_id, state = 'open' }) {
  const id = manifestLib.resolveId(ctx.manifest, file_or_id);
  const data = await ctx.client.feedback(id, { state });
  const threads = data.threads || [];
  const lines = [];
  lines.push(`Feedback for prototype [${id}] — state:${state}`);
  lines.push('');
  lines.push(`Threads (${threads.length}${!data.complete ? '+' : ''}${data.nextCursor ? ', more available' : ''}):`);
  if (!threads.length) lines.push('  (none)');
  for (const t of threads) {
    const tag = t.tag ? `[${t.tag}] ` : '';
    const status = t.state === 'addressed' ? '✓addressed' : 'open';
    const ov = t.originalVersion != null ? `v${t.originalVersion}` : '?';
    let loc = '';
    if (t.element) loc = ` @ ${t.element.selector}`;
    else if (t.anchor && t.anchor.quote) loc = ` @ "${previewQuote(t.anchor.quote)}"`;
    lines.push(`  • [${t.id}] (${status}, orig:${ov}) ${tag}${t.text}${loc}`);
    if (t.replyCount > 0) lines.push(`    ↳ ${t.replyCount} repl${t.replyCount === 1 ? 'y' : 'ies'} — use draftkite_thread to see them`);
    lines.push(`    link: ${t.links && t.links.thread ? t.links.thread : ''}`);
  }
  if (data.nextCursor) lines.push(`\n  (more threads — use cursor: "${data.nextCursor}")`);

  // Pull ONLY updates observed metadata; never advances sourceBase.
  const key = manifestLib.fileKeyFor(ctx.manifest, file_or_id);
  if (key) {
    // We don't have full observed data from the threads endpoint. Skip updating
    // sourceBase — that only comes from an explicit source download.
    // We CAN record that we've seen some recent activity.
    if (ctx.saveManifest) ctx.saveManifest(ctx.manifest);
  }

  return {
    text: lines.join('\n'),
    structured: {
      threads, nextCursor: data.nextCursor || null, complete: !!data.complete,
    },
  };
}

// --- thread ------------------------------------------------------------------

async function thread(ctx, { file_or_id, thread_id }) {
  const id = manifestLib.resolveId(ctx.manifest, file_or_id);
  const t = await ctx.client.thread(id, thread_id);
  const lines = [];
  lines.push(`Thread [${t.id}] on prototype [${id}]`);
  lines.push(`  State: ${t.state || 'open'} | Type: ${t.type} | Tag: ${t.tag || 'none'}`);
  lines.push(`  Original version: ${t.originalVersion != null ? `v${t.originalVersion}` : 'unknown'}`);
  if (t.anchor) {
    lines.push(`  Anchor: "${t.anchor.quote}"`);
    if (t.anchor.prefix || t.anchor.suffix) {
      lines.push(`    Context: "…${t.anchor.prefix}[${t.anchor.quote}]${t.anchor.suffix}…"`);
    }
  }
  if (t.element) lines.push(`  Element: ${t.element.selector}`);
  lines.push(`  Text: ${t.text}`);
  lines.push(`  Author: ${t.author ? (t.author.email || t.author.kind) : 'unknown'}`);
  if (t.state === 'addressed') lines.push(`  Addressed in: v${t.addressedInVersion}`);
  lines.push('');
  if (t.replies && t.replies.length) {
    lines.push(`  Replies (${t.replies.length}${t.repliesPage && !t.repliesPage.complete ? '+' : ''}):`);
    for (const r of t.replies) {
      lines.push(`    ↳ [${r.id}] ${r.text} — ${r.author ? (r.author.email || r.author.kind) : '?'}`);
    }
  }
  lines.push(`  Canonical link: ${t.links ? t.links.thread : ''}`);
  return { text: lines.join('\n'), structured: t };
}

// --- source ------------------------------------------------------------------

async function source(ctx, { file_or_id, version, overwrite, mode = 'inspect' }) {
  const id = manifestLib.resolveId(ctx.manifest, file_or_id);
  const result = await ctx.client.sourceV2(id, version);
  const fileKey = manifestLib.fileKeyFor(ctx.manifest, file_or_id);

  // Always update observed metadata from the source response headers.
  if (fileKey) {
    manifestLib.recordObserved(ctx.manifest, file_or_id, {
      latestVersion: result.version ? parseInt(result.version, 10) : null,
    });
  }

  if (mode === 'inspect') {
    // Inspection: update observed metadata only, do NOT write the file.
    if (ctx.saveManifest) ctx.saveManifest(ctx.manifest);
    return {
      text: `Source v${result.version} (${result.contentType}) — ${result.bytes.length} bytes, sha256:${result.sha256 || 'unknown'}.\nInspect mode: file not written. Use mode:write to download to ${fileKey || 'a local file'}.`,
      structured: {
        version: result.version ? parseInt(result.version, 10) : null,
        versionId: result.versionId,
        sha256: result.sha256,
        contentType: result.contentType,
        bytes: result.bytes.length,
        written: false,
      },
    };
  }

  // mode: write — write to mapped file.
  if (!fileKey) {
    return {
      text: `No local file mapping for "${file_or_id}". Add an entry to .draftkite.json first.`,
      structured: { error: 'NO_FILE_MAPPING' },
    };
  }

  if (overwrite !== true) {
    let current;
    try { current = ctx.readFile(fileKey); } catch (e) {
      if (e.code !== 'ENOENT') throw e;
      current = null;
    }
    if (current != null && current !== result.bytes) {
      const localSha = sha256OfBuffer(Buffer.from(current));
      const basis = manifestLib.sourceBasis(ctx.manifest, fileKey);
      const basisSha = basis && basis.sha256;
      if (localSha !== basisSha) {
        return {
          text: `Local ${fileKey} has uncommitted changes (sha256 differs from basis). Back up or pass overwrite:true to replace it.`,
          structured: { error: 'LOCAL_DIRTY', localSha, basisSha },
        };
      }
    }
  }

  try {
    ctx.writeFile(fileKey, result.bytes);
  } catch (e) {
    return {
      text: `Failed to write to ${fileKey}: ${e.message}`,
      structured: { error: 'WRITE_FAILED', message: e.message },
    };
  }

  // Record the downloaded version as the new source basis.
  if (result.sha256 && result.version) {
    const v = parseInt(result.version, 10);
    manifestLib.recordSourceBase(ctx.manifest, fileKey, { version: v, sha256: result.sha256, kind: 'downloaded' });
    manifestLib.recordObserved(ctx.manifest, fileKey, { latestVersion: v });
  }
  if (ctx.saveManifest) ctx.saveManifest(ctx.manifest);

  return {
    text: `Wrote ${result.bytes.length} bytes of v${result.version} to ${fileKey}. Source basis recorded (sha256:${result.sha256 || 'unknown'}).`,
    structured: {
      version: result.version ? parseInt(result.version, 10) : null,
      versionId: result.versionId,
      sha256: result.sha256,
      contentType: result.contentType,
      bytes: result.bytes.length,
      written: true,
      file: fileKey,
    },
  };
}

// --- push --------------------------------------------------------------------

async function push(ctx, { file, note, addresses_thread_ids }) {
  const id = manifestLib.resolveId(ctx.manifest, file);
  const basis = manifestLib.sourceBasis(ctx.manifest, file);

  // V2 requires an established source basis.
  if (!basis || !basis.version || !basis.sha256) {
    return {
      text: `No source basis established for "${file}". Download the source first with draftkite_source (mode:write), or use draftkite_set_base after integrating remote changes.`,
      structured: { error: 'NO_SOURCE_BASIS' },
    };
  }

  let buffer;
  try {
    buffer = Buffer.from(ctx.readFile(file));
  } catch (e) {
    if (e.code === 'ENOENT') return { text: `Local file "${file}" not found — nothing to push.`, structured: { error: 'FILE_NOT_FOUND' } };
    throw e;
  }

  const uploadedSha256 = sha256OfBuffer(buffer);
  const addressThreadIds = Array.isArray(addresses_thread_ids) ? addresses_thread_ids : undefined;

  try {
    const res = await ctx.client.pushVersionV2(id, {
      buffer, filename: file, note,
      sourceBaseVersion: basis.version,
      sourceBaseSha256: basis.sha256,
      addressThreadIds,
    });
    manifestLib.recordPush(ctx.manifest, file, { version: res.version, sha256: uploadedSha256 });
    if (ctx.saveManifest) ctx.saveManifest(ctx.manifest);
    const previewNote = res.previewLink ? `\n  Preview: ${res.previewLink}` : '';
    const addressing = addressThreadIds && addressThreadIds.length
      ? `\n  Proposes to address: ${addressThreadIds.join(', ')}` : '';
    return {
      text: `Pushed ${file} as draft v${res.version} (sha256:${uploadedSha256}).${addressing}\n  Publish with draftkite_publish to make it live.${previewNote}`,
      structured: { version: res.version, versionId: res.id, sha256: uploadedSha256, previewLink: res.previewLink || null },
    };
  } catch (e) {
    if (e.status === 409) {
      const code = e.body && e.body.code;
      if (code === 'SOURCE_BASE_REQUIRED' || code === 'SOURCE_HASH_MISMATCH') {
        return { text: `Conflict: source basis mismatch. ${e.body.message || ''}. Re-download the source and re-establish your basis.`, structured: { error: code } };
      }
      if (code === 'VERSION_CONFLICT') {
        return { text: `Conflict: prototype changed. ${e.body.message || ''}. Download the latest, integrate your changes, then push again.`, structured: { error: 'VERSION_CONFLICT', details: e.body.details } };
      }
    }
    if (e.status === 428) return { text: `Precondition: ${e.body && e.body.message || 'source basis required'}.`, structured: { error: 'SOURCE_BASE_REQUIRED' } };
    if (e.status === 404) return { text: `Prototype for "${file}" not found (or not owned by this token).`, structured: { error: 'NOT_FOUND' } };
    if (e.status === 401) return { text: 'Unauthorized — check DRAFTKITE_TOKEN.', structured: { error: 'AUTH_INVALID' } };
    throw e;
  }
}

// --- status ------------------------------------------------------------------

async function status(ctx, { file_or_id }) {
  const id = manifestLib.resolveId(ctx.manifest, file_or_id);
  const key = manifestLib.fileKeyFor(ctx.manifest, file_or_id);
  const entry = key ? ctx.manifest.prototypes[key] : null;
  const basis = entry && entry.sourceBase;
  const observed = entry && entry.observed;
  const lastPush = entry && entry.lastPush;

  const remoteVersions = await ctx.client.versions(id);
  // Find the actual current pointer — the one marked isCurrent, NOT just the
  // first historically published version. This is correct after rollback.
  const current = remoteVersions.find(v => v.isCurrent);
  const latest = remoteVersions.length ? Math.max(...remoteVersions.map(v => v.version)) : null;
  const latestPublished = current ? current.version : null;
  const draft = remoteVersions.find(v => v.isDraft);

  // Compute local file hash if mapped.
  let localSha = null;
  if (key) {
    try {
      const content = ctx.readFile(key);
      localSha = sha256OfBuffer(Buffer.from(content));
    } catch { /* file missing or unreadable */ }
  }

  const basisClean = basis && localSha && basis.sha256 === localSha;

  const lines = [
    `Status for ${key || id}:`,
    `  Remote: latest v${latest ?? '—'}, published v${latestPublished ?? '—'}${draft ? `, draft v${draft.version}` : ''}`,
    `  Basis:  ${basis ? `v${basis.version} sha256:${basis.sha256 ? basis.sha256.slice(0, 12) + '…' : '?'} (${basis.kind || '?'})` : '(none established)'}`,
    `  Local:  ${localSha ? localSha.slice(0, 12) + '…' : '(no file)'}${basisClean ? ' ✓clean' : basis ? ' ✗modified' : ''}`,
    `  Last push: ${lastPush ? `v${lastPush.version}` : '—'}`,
  ];
  if (observed && observed.latestVersion) {
    lines.push(`  Last observed: latest v${observed.latestVersion}`);
  }
  if (!basisClean && basis && localSha) {
    lines.push('  (local file differs from recorded basis — use draftkite_push to upload changes, or draftkite_set_base to declare a new basis)');
  }

  return {
    text: lines.join('\n'),
    structured: {
      prototypeId: id, file: key,
      remote: { latestVersion: latest, publishedVersion: latestPublished, draftVersion: draft ? draft.version : null },
      basis: basis || null,
      localSha,
      clean: !!basisClean,
    },
  };
}

// --- publish -----------------------------------------------------------------

async function publish(ctx, { file_or_id, version, publication_revision }) {
  const id = manifestLib.resolveId(ctx.manifest, file_or_id);
  if (version == null) {
    return { text: 'version is required for v2 publish. Retrieve it from draftkite_status or draftkite_list.', structured: { error: 'VERSION_REQUIRED' } };
  }
  try {
    const res = await ctx.client.publishV2(id, version, {
      publicationRevision: publication_revision,
    });
    return {
      text: `Published v${res.version}. The share link now serves it.`,
      structured: { version: res.version, status: 'published' },
    };
  } catch (e) {
    if (e.status === 409) {
      const code = e.body && e.body.code;
      if (code === 'PUBLICATION_CHANGED') return { text: `Conflict: publication changed. ${e.body.message}. Reload status and retry with the current publicationRevision.`, structured: { error: code, currentRevision: e.body.details && e.body.details.currentRevision } };
      return { text: `Cannot publish: ${e.body && e.body.message || 'conflict'}.`, structured: { error: code || 'CONFLICT' } };
    }
    if (e.status === 404) return { text: 'Prototype not found (or not owned by this token).', structured: { error: 'NOT_FOUND' } };
    throw e;
  }
}

// --- resolve / reopen --------------------------------------------------------

async function resolve(ctx, { file_or_id, thread_id, addressed_version, expected_revision }) {
  const id = manifestLib.resolveId(ctx.manifest, file_or_id);
  if (!thread_id) return { text: 'thread_id is required.', structured: { error: 'THREAD_ID_REQUIRED' } };
  if (!addressed_version) return { text: 'addressed_version (the published version that fixes this thread) is required.', structured: { error: 'ADDRESSED_VERSION_REQUIRED' } };
  try {
    const res = await ctx.client.resolveThread(id, thread_id, {
      action: 'address', addressedVersion: addressed_version, expectedRevision: expected_revision,
    });
    return {
      text: `Thread ${thread_id} addressed in v${addressed_version}.`,
      structured: { state: 'addressed', addressedInVersion: addressed_version },
    };
  } catch (e) {
    if (e.status === 409) return { text: `Conflict: ${e.body && e.body.message || 'thread changed'}.`, structured: { error: 'THREAD_REVISION_CONFLICT' } };
    if (e.status === 422) return { text: `Invalid: ${e.body && e.body.message || 'addressed version must be a published version on this prototype'}.`, structured: { error: 'INVALID_ADDRESSED_VERSION' } };
    if (e.status === 404) return { text: `Thread ${thread_id} not found.`, structured: { error: 'NOT_FOUND' } };
    throw e;
  }
}

async function reopen(ctx, { file_or_id, thread_id, expected_revision }) {
  const id = manifestLib.resolveId(ctx.manifest, file_or_id);
  if (!thread_id) return { text: 'thread_id is required.', structured: { error: 'THREAD_ID_REQUIRED' } };
  try {
    const res = await ctx.client.resolveThread(id, thread_id, {
      action: 'reopen', expectedRevision: expected_revision,
    });
    return {
      text: `Thread ${thread_id} reopened.`,
      structured: { state: 'open' },
    };
  } catch (e) {
    if (e.status === 409) return { text: `Conflict: ${e.body && e.body.message || 'thread changed'}.`, structured: { error: 'THREAD_REVISION_CONFLICT' } };
    if (e.status === 404) return { text: `Thread ${thread_id} not found.`, structured: { error: 'NOT_FOUND' } };
    throw e;
  }
}

// --- reply -------------------------------------------------------------------

async function reply(ctx, { file_or_id, thread_id, text }) {
  const id = manifestLib.resolveId(ctx.manifest, file_or_id);
  if (!thread_id) return { text: 'thread_id is required.', structured: { error: 'THREAD_ID_REQUIRED' } };
  if (!text || !text.trim()) return { text: 'text is required.', structured: { error: 'TEXT_REQUIRED' } };
  try {
    const res = await ctx.client.addReply(id, thread_id, text.trim());
    return {
      text: `Reply added to thread ${thread_id} (reply id: ${res.id}).`,
      structured: { replyId: res.id, threadId: thread_id },
    };
  } catch (e) {
    if (e.status === 404) return { text: `Thread ${thread_id} not found.`, structured: { error: 'NOT_FOUND' } };
    if (e.status === 403) return { text: 'Insufficient scope — token requires feedback:reply.', structured: { error: 'INSUFFICIENT_SCOPE' } };
    throw e;
  }
}

// --- reviewers ---------------------------------------------------------------

async function reviewers(ctx, { file_or_id }) {
  const id = manifestLib.resolveId(ctx.manifest, file_or_id);
  try {
    const data = await ctx.client.listInvitations(id);
    const list = data.invitations || [];
    if (!list.length) return { text: 'No reviewer invitations found.', structured: { invitations: [] } };
    const lines = list.map(inv => {
      const ex = inv.expiresAt ? new Date(inv.expiresAt).toLocaleDateString() : '?';
      return `• [${inv.id}] ${inv.email} — ${inv.status} (expires ${ex}, revision:${inv.rowRevision})`;
    });
    return { text: lines.join('\n'), structured: { invitations: list } };
  } catch (e) {
    if (e.status === 403) return { text: 'Insufficient scope — token requires reviewers:read.', structured: { error: 'INSUFFICIENT_SCOPE' } };
    throw e;
  }
}

// --- reviewer link (explicit credential retrieval) ---------------------------

async function reviewerLink(ctx, { file_or_id, invitation_id }) {
  const id = manifestLib.resolveId(ctx.manifest, file_or_id);
  if (!invitation_id) return { text: 'invitation_id is required.', structured: { error: 'INVITATION_ID_REQUIRED' } };
  try {
    const data = await ctx.client.getInvitationLink(id, invitation_id);
    // The link is a credential-bearing value. Return it only in structured output,
    // so the text summary doesn't accidentally appear in logs.
    return {
      text: `Personal invitation link retrieved for ${invitation_id}. SENSITIVE — share only with the intended reviewer. Do not include in summaries, notes, or other tool calls.`,
      structured: { link: data.link, invitationId: invitation_id, sensitive: true },
    };
  } catch (e) {
    if (e.status === 403) return { text: 'Insufficient scope — token requires reviewers:manage.', structured: { error: 'INSUFFICIENT_SCOPE' } };
    if (e.status === 404) return { text: `Invitation ${invitation_id} not found.`, structured: { error: 'NOT_FOUND' } };
    throw e;
  }
}

// --- set_base ----------------------------------------------------------------

async function setBase(ctx, { file, remote_version, remote_sha256, local_sha256 }) {
  if (!file || !remote_version || !remote_sha256) {
    return {
      text: 'file, remote_version, and remote_sha256 are all required.',
      structured: { error: 'PARAMS_REQUIRED' },
    };
  }
  const key = manifestLib.fileKeyFor(ctx.manifest, file);
  if (!key) return { text: `"${file}" is not a mapped file in .draftkite.json.`, structured: { error: 'NO_FILE_MAPPING' } };

  // Optionally verify local file hash matches the declared local_sha256.
  if (local_sha256) {
    let localContent;
    try { localContent = ctx.readFile(key); } catch { /* file missing */ }
    if (localContent) {
      const actual = sha256OfBuffer(Buffer.from(localContent));
      if (actual !== local_sha256) {
        return { text: `Local sha256 mismatch: declared ${local_sha256}, actual ${actual}. Verify you are declaring the right basis.`, structured: { error: 'LOCAL_SHA_MISMATCH', actual } };
      }
    }
  }

  manifestLib.recordSourceBase(ctx.manifest, key, {
    version: parseInt(remote_version, 10), sha256: remote_sha256, kind: 'declared',
  });
  if (ctx.saveManifest) ctx.saveManifest(ctx.manifest);
  return {
    text: `Source basis for ${key} declared as v${remote_version} (sha256:${remote_sha256}). This is a statement of ancestry — not proof of merge.`,
    structured: { file: key, version: parseInt(remote_version, 10), sha256: remote_sha256, kind: 'declared' },
  };
}

// --- preview link ------------------------------------------------------------

async function preview(ctx, { file_or_id, version }) {
  const id = manifestLib.resolveId(ctx.manifest, file_or_id);
  const data = await ctx.client.getPrototype(id);
  const v = version || data.draftVersion || data.publishedVersion;
  if (!v) return { text: 'No version available to preview.', structured: { error: 'NO_VERSION' } };
  const orgId = data.orgId;
  if (!orgId) {
    return {
      text: 'Could not determine the org for this prototype (server did not return orgId). Update the Draftkite server to a version that returns orgId on the prototype detail endpoint.',
      structured: { error: 'ORG_UNKNOWN' },
    };
  }
  const previewUrl = `${ctx.client.baseUrl}/admin/orgs/${orgId}/prototypes/${id}/preview?version=${v}`;
  return {
    text: `Admin preview link (requires org admin login): ${previewUrl}`,
    structured: { url: previewUrl, version: v, requiresAdminSession: true },
  };
}

// --- review brief ------------------------------------------------------------

async function brief(ctx, { file_or_id, version, draft }) {
  const id = manifestLib.resolveId(ctx.manifest, file_or_id);
  if (version == null) return { text: 'version is required (the exact source version).', structured: { error: 'VERSION_REQUIRED' } };
  try {
    const data = await ctx.client.briefGet(id, version, { draft: !!draft });
    if (draft) {
      return {
        text: `Draft brief for v${version}: ${data.draft && data.draft.body ? '(has draft)' : '(empty)'}; draftRevision ${data.draftRevision}, bindingRevision ${data.bindingRevision}.`,
        structured: data,
      };
    }
    if (!data.brief) return { text: `No published review brief on v${version}.`, structured: { brief: null, version: data.version } };
    return {
      text: `Review brief for v${data.version}${data.brief.heading ? ' — ' + data.brief.heading : ''} (revision ${String(data.brief.revisionId).slice(0, 8)}…).`,
      structured: data,
    };
  } catch (e) {
    if (e.status === 403) return { text: 'Insufficient scope.', structured: { error: 'INSUFFICIENT_SCOPE' } };
    if (e.status === 404) return { text: 'Prototype or version not found.', structured: { error: 'NOT_FOUND' } };
    throw e;
  }
}

async function briefSave(ctx, { file_or_id, version, heading, body, expected_draft_revision }) {
  const id = manifestLib.resolveId(ctx.manifest, file_or_id);
  if (version == null) return { text: 'version is required.', structured: { error: 'VERSION_REQUIRED' } };
  if (!body || !body.trim()) return { text: 'body is required to save a brief draft.', structured: { error: 'BODY_REQUIRED' } };
  try {
    const res = await ctx.client.briefSave(id, version, { heading, body, expectedDraftRevision: expected_draft_revision });
    return { text: `Saved brief draft for v${version} (draftRevision ${res.draftRevision}). Not visible to reviewers until published.`, structured: res };
  } catch (e) {
    if (e.status === 409) return { text: `Conflict: ${e.body && e.body.message || 'draft changed'}.`, structured: { error: 'STALE_ACTION' } };
    if (e.status === 422) return { text: `Invalid: ${e.body && e.body.message || 'brief content'}.`, structured: { error: 'INVALID_BRIEF' } };
    if (e.status === 403) return { text: 'Insufficient scope — token requires prototypes:write.', structured: { error: 'INSUFFICIENT_SCOPE' } };
    throw e;
  }
}

async function briefPublish(ctx, { file_or_id, version, expected_draft_revision, expected_binding_revision }) {
  const id = manifestLib.resolveId(ctx.manifest, file_or_id);
  if (version == null) return { text: 'version is required.', structured: { error: 'VERSION_REQUIRED' } };
  try {
    const res = await ctx.client.briefPublish(id, version, { expectedDraftRevision: expected_draft_revision, expectedBindingRevision: expected_binding_revision });
    return {
      text: `Published review brief for v${version} (revision ${String(res.revisionId).slice(0, 8)}…, ${res.bindingChanged ? 'new binding' : 'unchanged binding'}).`,
      structured: res,
    };
  } catch (e) {
    if (e.status === 409) return { text: `Conflict: ${e.body && e.body.message || 'changed'}.`, structured: { error: 'STALE_ACTION' } };
    if (e.status === 422) return { text: `Invalid: ${e.body && e.body.message || 'a published brief needs body content'}.`, structured: { error: 'INVALID_BRIEF' } };
    if (e.status === 403) return { text: 'Insufficient scope — token requires prototypes:publish.', structured: { error: 'INSUFFICIENT_SCOPE' } };
    throw e;
  }
}

async function briefDiscard(ctx, { file_or_id, version, expected_draft_revision }) {
  const id = manifestLib.resolveId(ctx.manifest, file_or_id);
  if (version == null) return { text: 'version is required.', structured: { error: 'VERSION_REQUIRED' } };
  try {
    const res = await ctx.client.briefDiscard(id, version, { expectedDraftRevision: expected_draft_revision });
    return { text: `Discarded brief draft for v${version}.`, structured: res };
  } catch (e) {
    if (e.status === 409) return { text: `Conflict: ${e.body && e.body.message || 'draft changed'}.`, structured: { error: 'STALE_ACTION' } };
    if (e.status === 403) return { text: 'Insufficient scope — token requires prototypes:write.', structured: { error: 'INSUFFICIENT_SCOPE' } };
    throw e;
  }
}

async function briefUnpublish(ctx, { file_or_id, version, expected_binding_revision }) {
  const id = manifestLib.resolveId(ctx.manifest, file_or_id);
  if (version == null) return { text: 'version is required.', structured: { error: 'VERSION_REQUIRED' } };
  try {
    const res = await ctx.client.briefUnpublish(id, version, { expectedBindingRevision: expected_binding_revision });
    return { text: `Removed the published review brief from v${version}. Other versions are unaffected.`, structured: res };
  } catch (e) {
    if (e.status === 409) return { text: `Conflict: ${e.body && e.body.message || 'changed'}.`, structured: { error: 'STALE_ACTION' } };
    if (e.status === 404) return { text: 'No published brief to remove on this version.', structured: { error: 'NOT_FOUND' } };
    if (e.status === 403) return { text: 'Insufficient scope — token requires prototypes:publish.', structured: { error: 'INSUFFICIENT_SCOPE' } };
    throw e;
  }
}

module.exports = {
  list, pull, thread, source, push, status, publish, resolve, reopen, reply,
  reviewers, reviewerLink, setBase, preview,
  brief, briefSave, briefPublish, briefDiscard, briefUnpublish,
};
