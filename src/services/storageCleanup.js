// src/services/storageCleanup.js
// Restart-safe drainer for storage_cleanup_queue (Task 5). Org/prototype deletion
// ENQUEUES the object keys to remove in the SAME transaction that deletes the DB
// rows, so the work is durable and survives a crash between the DB commit and the
// (eventually-consistent) object-store delete. This runner drains that queue:
//
//   * Claims a batch of DUE pending rows with SELECT ... FOR UPDATE SKIP LOCKED,
//     so multiple app instances can drain concurrently without double-claiming.
//   * Deletes each object through the storage service. Object deletion is
//     idempotent — a MISSING object counts as SUCCESS (the goal state is "gone").
//   * On failure, bumps attempts, records last_error, and schedules the next
//     attempt with exponential backoff. Rows never block the queue head because
//     next_attempt_at gates them out until due.
const { getDb } = require('../db');
const storage = require('./storage');

const now = () => new Date().toISOString();

// Is the storage write-freeze active? Read live from the env so a redeploy that
// sets STORAGE_MAINTENANCE=1 pauses automatic draining immediately. During
// maintenance ONLY the explicit migration reconcile command may touch the queue.
function maintenanceActive() {
  return process.env.STORAGE_MAINTENANCE === '1';
}

// Backoff: 1min, 2, 4, 8 ... capped at 1h, as a function of attempt count.
function nextAttemptAt(attempts) {
  const minutes = Math.min(60, 2 ** Math.max(0, attempts - 1));
  return new Date(Date.now() + minutes * 60 * 1000).toISOString();
}

// Delete one queued object by kind. Idempotent; a missing object is success.
async function deleteObject(kind, key) {
  if (kind === 'screenshot') return storage.deleteImage(key);
  // 'prototype' and anything else: prototype/version files live in the same
  // bucket under their bare filename.
  return storage.deletePrototype(key);
}

// Drain up to `limit` due rows in ONE pass. Returns { processed, failed }.
// Each row is claimed and finalized in its own short transaction so a crash
// mid-drain leaves the rest of the queue untouched and retryable.
async function drainOnce(limit = 50) {
  let processed = 0;
  let failed = 0;
  for (let i = 0; i < limit; i++) {
    const client = await getDb().connect();
    let claimed;
    try {
      await client.query('BEGIN');
      const { rows } = await client.query(
        `SELECT id, kind, object_key, attempts FROM storage_cleanup_queue
          WHERE status = 'pending' AND next_attempt_at <= $1
          ORDER BY next_attempt_at ASC
          FOR UPDATE SKIP LOCKED LIMIT 1`,
        [now()]);
      claimed = rows[0];
      if (!claimed) { await client.query('ROLLBACK'); client.release(); break; }

      try {
        await deleteObject(claimed.kind, claimed.object_key);
        await client.query(
          "UPDATE storage_cleanup_queue SET status = 'done', attempts = attempts + 1 WHERE id = $1",
          [claimed.id]);
        processed++;
      } catch (err) {
        const attempts = claimed.attempts + 1;
        await client.query(
          `UPDATE storage_cleanup_queue
              SET attempts = $2, last_error = $3, next_attempt_at = $4
            WHERE id = $1`,
          [claimed.id, attempts, String(err && err.message).slice(0, 500), nextAttemptAt(attempts)]);
        failed++;
      }
      await client.query('COMMIT');
    } catch (txErr) {
      try { await client.query('ROLLBACK'); } catch { /* ignore */ }
      client.release();
      throw txErr;
    }
    client.release();
  }
  return { processed, failed };
}

// --- Lifecycle: bounded periodic runner + no-overlap guard -------------------
// A single app replica runs one drain pass at a time. `_inFlight` is the shared
// no-overlap latch: BOTH the periodic timer and the immediate post-org-deletion
// drain go through drainGuarded(), so a long pass can never run concurrently
// with another (which would double-claim within one process and waste work).
// Draining is SKIPPED entirely while the storage write-freeze is active — the
// migration reconcile command owns the queue then.
const DRAIN_INTERVAL_MS = 60 * 1000;
const DRAIN_BATCH_LIMIT = 50;

let _inFlight = false;
let _timer = null;

// Run one drain pass unless maintenance is active or a pass is already running.
// Never throws: failures are logged as a summary so the timer keeps ticking.
// Returns the drainOnce result, or null when the pass was skipped.
async function drainGuarded(limit = DRAIN_BATCH_LIMIT) {
  if (maintenanceActive()) return null;
  if (_inFlight) return null;
  _inFlight = true;
  try {
    const result = await drainOnce(limit);
    if (result.failed > 0) {
      console.warn(`[storageCleanup] drain pass: ${result.processed} deleted, ${result.failed} failed (will retry with backoff).`);
    }
    return result;
  } catch (err) {
    console.error('[storageCleanup] drain pass error (queue preserved for retry):', err && err.message);
    return null;
  } finally {
    _inFlight = false;
  }
}

// Start the periodic runner. Idempotent — a second call is a no-op while one is
// already running. Kicks an immediate guarded pass, then every DRAIN_INTERVAL_MS.
// The interval is unref()'d so it never keeps the process alive on its own.
function startCleanupRunner({ intervalMs = DRAIN_INTERVAL_MS } = {}) {
  if (_timer) return;
  drainGuarded().catch(() => {});
  _timer = setInterval(() => { drainGuarded().catch(() => {}); }, intervalMs);
  if (_timer.unref) _timer.unref();
}

// Stop the periodic runner and wait for any in-flight pass to finish, so a
// graceful shutdown never kills a drain mid-transaction. Incomplete jobs stay in
// the queue (each row commits in its own short tx) and drain on the next boot.
async function stopCleanupRunner() {
  if (_timer) { clearInterval(_timer); _timer = null; }
  // Wait out an in-flight pass (bounded: a pass is a handful of short txns).
  for (let i = 0; i < 100 && _inFlight; i++) {
    await new Promise((r) => setTimeout(r, 50));
  }
}

module.exports = {
  drainOnce, nextAttemptAt,
  drainGuarded, startCleanupRunner, stopCleanupRunner, maintenanceActive,
};
