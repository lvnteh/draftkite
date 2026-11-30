#!/usr/bin/env node
// scripts/migrate-storage-to-volume.js
// Operator CLI for the storage-to-volume migration (2026-11-27 plan §6/§8).
// Thin dispatcher over src/services/storageMigration.js. Run inside the deployed
// application service over `railway ssh` (NOT `railway run` — that can't see the
// mounted volume). All real logic lives in the service module so it is testable.
//
// Subcommands (see the plan's command contract):
//   inspect          --target <dir>                      read-only
//   reconcile-cleanup --backend <supabase|volume>        mutation (freeze req.)
//   copy             --target <dir> --run-id <id>         mutation (freeze req.)
//   verify           --target <dir> --run-id <id>         read-only
//   probe            --action <create|verify|remove> --run-id <id>   mutation for create/remove
//   sync-back        --source <dir> --run-id <id>         mutation (freeze req.)
//
// Mutation-capable commands REFUSE to run unless STORAGE_MAINTENANCE=1, so they
// cannot fire on an ordinary shell that merely has production variables.
'use strict';

const config = require('../src/config');
const migration = require('../src/services/storageMigration');

const USAGE = `Draftkite storage migration utility

Usage:
  node scripts/migrate-storage-to-volume.js <subcommand> [options]

Subcommands:
  inspect           --target <dir>                 Read-only inventory, source hashes, capacity, queue summary.
  reconcile-cleanup --backend <supabase|volume>    Resolve outstanding cleanup jobs (requires freeze).
  copy              --target <dir> --run-id <id>    Copy + verify + initialize marker (requires freeze).
  verify            --target <dir> --run-id <id>    Compare references/source/destination (read-only).
  probe             --action <create|verify|remove> --run-id <id>   Adapter persistence probe (create/remove require freeze).
  sync-back         --source <dir> --run-id <id>    Reverse-copy current inventory volume->supabase (requires freeze).

Notes:
  * Mutation commands require STORAGE_MAINTENANCE=1.
  * Run inside the deployed service over 'railway ssh', not 'railway run'.
`;

function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const key = a.slice(2);
      const val = (argv[i + 1] && !argv[i + 1].startsWith('--')) ? argv[++i] : 'true';
      out[key] = val;
    }
  }
  return out;
}

function fail(msg, code = 2) {
  process.stderr.write(`ERROR: ${msg}\n`);
  process.exit(code);
}

function requireFreeze() {
  if (!config.storageMaintenance) {
    fail('this command mutates storage and requires STORAGE_MAINTENANCE=1 (write freeze). Refusing to run.');
  }
}

function requireOpt(args, name) {
  if (!args[name] || args[name] === 'true') fail(`missing required --${name}`);
  return args[name];
}

function progress(label) {
  let last = 0;
  return (done, total) => {
    const pct = total ? Math.floor((done / total) * 100) : 0;
    if (pct >= last + 10 || done === total) {
      last = pct;
      process.stderr.write(`  ${label}: ${done}/${total} (${pct}%)\n`);
    }
  };
}

async function main() {
  const [, , sub, ...rest] = process.argv;
  const args = parseArgs(rest);

  if (!sub || sub === 'help' || sub === '--help' || sub === '-h') {
    process.stdout.write(USAGE);
    process.exit(sub ? 0 : 2);
  }

  switch (sub) {
    case 'inspect': {
      const target = requireOpt(args, 'target');
      const pg = await migration.openPgClient();
      try {
        const source = migration.backendByName('supabase');
        const tgt = migration.targetBackend(target, { volumeMode: false });
        const report = await migration.inspect({ pgClient: pg, source, target: tgt, onProgress: progress('hashing') });
        process.stdout.write(JSON.stringify(report, null, 2) + '\n');
        process.exit(report.ok ? 0 : 1);
      } finally {
        await pg.end().catch(() => {});
      }
      break;
    }

    case 'reconcile-cleanup': {
      requireFreeze();
      const backendName = requireOpt(args, 'backend');
      if (!['supabase', 'volume'].includes(backendName)) fail('--backend must be supabase or volume');
      const lock = await migration.acquireLock();
      try {
        const backend = migration.backendByName(backendName);
        const report = await migration.reconcileCleanup({ pgClient: lock.client, backend });
        process.stdout.write(JSON.stringify({
          processed: report.processed.length, failed: report.failures.length, failures: report.failures,
        }, null, 2) + '\n');
        process.exit(report.failures.length ? 1 : 0);
      } finally {
        await lock.release();
      }
      break;
    }

    case 'copy': {
      requireFreeze();
      const target = requireOpt(args, 'target');
      const runId = requireOpt(args, 'run-id');
      const lock = await migration.acquireLock();
      try {
        const source = migration.backendByName('supabase');
        const tgt = migration.targetBackend(target, { volumeMode: true });
        const report = await migration.copy({ pgClient: lock.client, source, target: tgt, runId, onProgress: progress('copy') });
        process.stdout.write(JSON.stringify(report, null, 2) + '\n');
        process.exit(report.ok ? 0 : 1);
      } finally {
        await lock.release();
      }
      break;
    }

    case 'verify': {
      const target = requireOpt(args, 'target');
      const runId = requireOpt(args, 'run-id');
      const pg = await migration.openPgClient();
      try {
        const source = migration.backendByName('supabase');
        const tgt = migration.targetBackend(target, { volumeMode: true });
        const report = await migration.verify({ pgClient: pg, source, target: tgt, runId });
        process.stdout.write(JSON.stringify(report, null, 2) + '\n');
        process.exit(report.ok ? 0 : 1);
      } finally {
        await pg.end().catch(() => {});
      }
      break;
    }

    case 'probe': {
      const action = requireOpt(args, 'action');
      const runId = requireOpt(args, 'run-id');
      if (!['create', 'verify', 'remove'].includes(action)) fail('--action must be create|verify|remove');
      if (action !== 'verify') requireFreeze();
      // Probe exercises the ACTIVE runtime adapter. The target for manifest/record
      // storage is the volume mount.
      const useLock = action !== 'verify';
      const lock = useLock ? await migration.acquireLock() : null;
      const pg = lock ? lock.client : await migration.openPgClient();
      try {
        const backend = migration.backendByName(config.storageBackend, { target: config.uploadsPath });
        const tgt = migration.targetBackend(config.uploadsPath, { volumeMode: config.storageBackend === 'volume' });
        const report = await migration.probe({ pgClient: pg, backend, target: tgt, action, runId });
        process.stdout.write(JSON.stringify(report, null, 2) + '\n');
        process.exit(report.ok ? 0 : 1);
      } finally {
        if (lock) await lock.release();
        else await pg.end().catch(() => {});
      }
      break;
    }

    case 'sync-back': {
      requireFreeze();
      const srcDir = requireOpt(args, 'source');
      const runId = requireOpt(args, 'run-id');
      const lock = await migration.acquireLock();
      try {
        // Reverse: volume is the SOURCE, supabase the TARGET.
        const source = migration.targetBackend(srcDir, { volumeMode: true });
        const target = migration.backendByName('supabase');
        const report = await migration.syncBack({ pgClient: lock.client, source, target, runId, onProgress: progress('sync-back') });
        process.stdout.write(JSON.stringify(report, null, 2) + '\n');
        process.exit(report.ok ? 0 : 1);
      } finally {
        await lock.release();
      }
      break;
    }

    default:
      process.stderr.write(`Unknown subcommand: ${sub}\n\n`);
      process.stdout.write(USAGE);
      process.exit(2);
  }
}

main().catch((err) => {
  // Never print secrets; the service module keeps those out of errors.
  process.stderr.write(`FATAL: ${err && err.message ? err.message : err}\n`);
  process.exit(1);
});
