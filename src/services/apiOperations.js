// src/services/apiOperations.js
// Idempotency / operation receipts for the v2 machine API (plan §11).
//
// A client-generated UUID "Idempotency-Key" header doubles as the operation id,
// so after an uncertain timeout the client can query GET /operations/:id to
// learn the outcome instead of blindly retrying a write. Records are keyed
// uniquely on (org_id, token_id, operation_id), carry a canonical request
// fingerprint, and store only SAFE result references — never an invitation
// secret or any credential. They expire after RETENTION_MS (~24h) and are swept
// by the storage maintenance runner.
//
// Serialization: the first attempt INSERTs a row (unique constraint). A
// concurrent attempt with the same key collides on the constraint; we then read
// the existing row and either replay its completed result or report that the
// operation is still in flight. A replay with a DIFFERENT route or payload
// fingerprint is a client bug and returns IDEMPOTENCY_MISMATCH.
const crypto = require('crypto');
const { nanoid } = require('nanoid');
const { getDb } = require('../db');

const RETENTION_MS = 24 * 60 * 60 * 1000;

// Canonical fingerprint of a request's identity: method + route template +
// a stable hash of the meaningful payload. The caller decides what goes into
// `payload` (it must exclude volatile fields like the requestId and the key
// itself). Multipart uploads pass the uploaded bytes' sha256 as part of payload.
function fingerprint(method, routeKey, payload) {
  const canonical = JSON.stringify({ method, routeKey, payload: payload ?? null });
  return crypto.createHash('sha256').update(canonical).digest('hex');
}

// A thrown error the route layer maps to 409 IDEMPOTENCY_MISMATCH.
class IdempotencyMismatchError extends Error {
  constructor(message) { super(message || 'Idempotency key reused with a different request.'); this.name = 'IdempotencyMismatchError'; this.code = 'IDEMPOTENCY_MISMATCH'; }
}
// A thrown error the route layer maps to 409 OPERATION_IN_PROGRESS.
class OperationInProgressError extends Error {
  constructor(message) { super(message || 'An identical operation is already in progress.'); this.name = 'OperationInProgressError'; this.code = 'OPERATION_IN_PROGRESS'; }
}

// Try to CLAIM an operation id for (orgId, tokenId). Returns:
//   { claimed: true,  id }                         — caller owns it; run the work.
//   { claimed: false, replay: { resultCode, resultRef } } — completed before; replay it.
// Throws IdempotencyMismatchError if the key was used for a different request,
// or OperationInProgressError if a prior attempt claimed it but hasn't finished.
async function claim({ orgId, tokenId, operationId, method, route, fp }) {
  const now = Date.now();
  const createdAt = new Date(now).toISOString();
  const expiresAt = new Date(now + RETENTION_MS).toISOString();
  const rowId = nanoid(16);
  try {
    await getDb().query(
      `INSERT INTO api_operations (id, org_id, token_id, operation_id, method, route, result_code, result_ref, created_at, expires_at)
       VALUES ($1,$2,$3,$4,$5,$6,NULL,$7,$8,$9)`,
      [rowId, orgId, tokenId, operationId, method, route, JSON.stringify({ fp }), createdAt, expiresAt]);
    return { claimed: true, id: rowId };
  } catch (e) {
    if (e.code !== '23505') throw e; // only the unique-violation is expected here
    // Someone else holds this (orgId, tokenId, operationId). Read it.
    const { rows } = await getDb().query(
      `SELECT method, route, result_code, result_ref FROM api_operations
        WHERE org_id = $1 AND token_id = $2 AND operation_id = $3`,
      [orgId, tokenId, operationId]);
    const row = rows[0];
    if (!row) throw e; // raced away (e.g. expired-cleanup between insert and read)
    const storedFp = row.result_ref && row.result_ref.fp;
    if (row.method !== method || row.route !== route || (storedFp && storedFp !== fp)) {
      throw new IdempotencyMismatchError(
        'This idempotency key was already used for a different request.');
    }
    if (row.result_code == null) {
      // Claimed but not yet completed → a concurrent attempt is in flight.
      throw new OperationInProgressError();
    }
    return { claimed: false, replay: { resultCode: row.result_code, resultRef: row.result_ref } };
  }
}

// Record the outcome of a claimed operation. resultRef must contain only safe,
// non-credential values (ids, versions, hashes) — never an invitation secret.
async function complete({ orgId, tokenId, operationId, fp, resultCode, resultRef }) {
  await getDb().query(
    `UPDATE api_operations SET result_code = $1, result_ref = $2
      WHERE org_id = $3 AND token_id = $4 AND operation_id = $5`,
    [resultCode, JSON.stringify({ ...(resultRef || {}), fp }), orgId, tokenId, operationId]);
}

// Release a claim that failed before producing a durable result, so a genuine
// retry is not permanently wedged as "in progress".
async function release({ orgId, tokenId, operationId }) {
  await getDb().query(
    `DELETE FROM api_operations WHERE org_id = $1 AND token_id = $2 AND operation_id = $3 AND result_code IS NULL`,
    [orgId, tokenId, operationId]);
}

// Fetch a completed (or in-flight) operation for the caller to reconcile.
async function get({ orgId, tokenId, operationId }) {
  const { rows } = await getDb().query(
    `SELECT operation_id, method, route, result_code, result_ref, created_at, expires_at
       FROM api_operations WHERE org_id = $1 AND token_id = $2 AND operation_id = $3`,
    [orgId, tokenId, operationId]);
  const row = rows[0];
  if (!row) return null;
  // Strip the internal fingerprint from the externally visible ref.
  const ref = row.result_ref ? { ...row.result_ref } : null;
  if (ref) delete ref.fp;
  return {
    operationId: row.operation_id,
    method: row.method,
    route: row.route,
    status: row.result_code == null ? 'in_progress' : 'completed',
    resultCode: row.result_code,
    result: ref,
    createdAt: row.created_at,
    expiresAt: row.expires_at,
  };
}

// Bounded cleanup of expired receipts (called by the maintenance runner).
async function cleanupExpired(limit = 500) {
  const { rowCount } = await getDb().query(
    `DELETE FROM api_operations
      WHERE id IN (SELECT id FROM api_operations WHERE expires_at < $1 LIMIT $2)`,
    [new Date().toISOString(), limit]);
  return rowCount;
}

module.exports = {
  RETENTION_MS, fingerprint, claim, complete, release, get, cleanupExpired,
  IdempotencyMismatchError, OperationInProgressError,
};
