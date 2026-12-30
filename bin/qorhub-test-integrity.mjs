#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import {
  evaluateTestIntegrity,
  issueTestException,
  issueTestLock,
  loadTestException,
  loadTestLock,
  verifyTestException,
  verifyTestLock,
} from "../src/test-integrity.mjs";
import { loadPolicy } from "../src/policy.mjs";

function printHelp() {
  process.stderr.write(`qorhub-test-integrity — Lock a base test suite and sign test-change exceptions

Usage:
  qorhub-test-integrity lock --signer-seat <seat> [--base-ref <ref>] [--out <file>] [options]
  qorhub-test-integrity verify-lock --lock <file> [options]
  qorhub-test-integrity exception --signer-seat <seat> --path <file> [--path <file> ...] --justification <text> [--out <file>] [options]
  qorhub-test-integrity verify-exception --exception <file> [--lock <file>] [options]
  qorhub-test-integrity analyze [--cwd <dir>] [options]

Options:
  --cwd <dir>              Git worktree (default: current directory)
  --key-dir <dir>          Key directory
  --policy-file <path>     Policy file (default: .qorhub/sod-policy.json)
  --policy-ref <ref>       Load policy and lock from a Git ref
  --protected-path <glob>  Protected test glob (repeatable)
  --config-path <glob>     Protected config glob (repeatable)
  --qorhub-bin <path>      Path to qorhub binary
  --json                   Emit structured JSON (default)
  --help                   Show this help
`);
}

function parseArgs(argv) {
  const opts = { _: [], paths: [], protectedPaths: [], configPaths: [] };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--help" || arg === "-h") opts.help = true;
    else if (arg === "--signer-seat") opts.signerSeat = argv[++i];
    else if (arg === "--base-ref") opts.baseRef = argv[++i];
    else if (arg === "--out") opts.out = argv[++i];
    else if (arg === "--lock") opts.lockFile = argv[++i];
    else if (arg === "--exception") opts.exceptionFile = argv[++i];
    else if (arg === "--path") opts.paths.push(argv[++i]);
    else if (arg === "--protected-path") opts.protectedPaths.push(argv[++i]);
    else if (arg === "--config-path") opts.configPaths.push(argv[++i]);
    else if (arg === "--justification") opts.justification = argv[++i];
    else if (arg === "--lock-digest") opts.lockDigest = argv[++i];
    else if (arg === "--cwd") opts.cwd = argv[++i];
    else if (arg === "--key-dir") opts.keyDir = argv[++i];
    else if (arg === "--policy-file") opts.policyFile = argv[++i];
    else if (arg === "--policy-ref") opts.policyRef = argv[++i];
    else if (arg === "--qorhub-bin") opts.qorhubBin = argv[++i];
    else if (arg === "--json") opts.json = true;
    else if (arg.startsWith("-")) throw new Error(`Unknown argument: ${arg}`);
    else opts._.push(arg);
  }
  return opts;
}

function loadPolicyDoc(opts) {
  const cwd = opts.cwd || process.cwd();
  const loaded = loadPolicy(cwd, opts);
  return loaded.ok ? loaded.policy : null;
}

try {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help || opts._.length === 0) {
    printHelp();
    process.exit(opts.help ? 0 : 1);
  }
  const command = opts._[0];
  const cwd = opts.cwd || process.cwd();
  const policy = loadPolicyDoc({ ...opts, cwd });

  if (command === "lock") {
    if (!opts.signerSeat) throw new Error("lock requires --signer-seat");
    const issued = issueTestLock({
      cwd,
      signerSeat: opts.signerSeat,
      baseRef: opts.baseRef || "HEAD",
      keyDir: opts.keyDir,
      qorhubBin: opts.qorhubBin,
      policy: policy || {},
      protectedPaths: opts.protectedPaths.length ? opts.protectedPaths : undefined,
      configPaths: opts.configPaths.length ? opts.configPaths : undefined,
      out: opts.out || path.join(cwd, ".qorhub", "test-lock.json"),
    });
    process.stdout.write(
      JSON.stringify(
        {
          lock_digest: issued.digest,
          path: opts.out || path.join(cwd, ".qorhub", "test-lock.json"),
          files: issued.files.length,
        },
        null,
        2
      ) + "\n"
    );
  } else if (command === "verify-lock") {
    const lockFile = opts.lockFile || path.join(cwd, ".qorhub", "test-lock.json");
    const loaded = loadTestLock({ cwd, testLockFile: lockFile });
    const verified = verifyTestLock({
      envelope: loaded.envelope,
      policy,
      qorhubBin: opts.qorhubBin,
      cwd,
      policyRef: opts.policyRef,
    });
    process.stdout.write(JSON.stringify(verified, null, 2) + "\n");
    process.exit(verified.ok ? 0 : 1);
  } else if (command === "exception" || command === "except") {
    if (!opts.signerSeat) throw new Error("exception requires --signer-seat");
    let lockDigest = opts.lockDigest || null;
    const lockPath = opts.lockFile || path.join(cwd, ".qorhub", "test-lock.json");
    if (!lockDigest && fs.existsSync(lockPath)) {
      const loaded = loadTestLock({ cwd, testLockFile: lockPath });
      lockDigest = loaded.envelope ? verifyTestLock({
        envelope: loaded.envelope,
        qorhubBin: opts.qorhubBin,
        cwd,
      }).digest : null;
    }
    const issued = issueTestException({
      cwd,
      signerSeat: opts.signerSeat,
      allowedPaths: opts.paths,
      justification: opts.justification,
      lockDigest,
      keyDir: opts.keyDir,
      qorhubBin: opts.qorhubBin,
      out: opts.out || path.join(cwd, ".qorhub", "test-exception.json"),
    });
    process.stdout.write(
      JSON.stringify(
        {
          exception_digest: issued.digest,
          path: opts.out || path.join(cwd, ".qorhub", "test-exception.json"),
        },
        null,
        2
      ) + "\n"
    );
  } else if (command === "verify-exception") {
    const exceptionFile = opts.exceptionFile || path.join(cwd, ".qorhub", "test-exception.json");
    const loaded = loadTestException({ cwd, testExceptionFile: exceptionFile });
    let lockDigest = opts.lockDigest || null;
    if (opts.lockFile) {
      const lock = loadTestLock({ cwd, testLockFile: opts.lockFile });
      lockDigest = verifyTestLock({
        envelope: lock.envelope,
        qorhubBin: opts.qorhubBin,
        cwd,
      }).digest;
    }
    const verified = verifyTestException({
      envelope: loaded.envelope,
      lockDigest,
      policy,
      qorhubBin: opts.qorhubBin,
    });
    process.stdout.write(JSON.stringify(verified, null, 2) + "\n");
    process.exit(verified.ok ? 0 : 1);
  } else if (command === "analyze") {
    const report = evaluateTestIntegrity({
      cwd,
      policy: { ...(policy || {}), require_test_integrity: true },
      policyRef: opts.policyRef,
      testLockFile: opts.lockFile,
      testExceptionFile: opts.exceptionFile,
      qorhubBin: opts.qorhubBin,
    });
    process.stdout.write(JSON.stringify(report, null, 2) + "\n");
    process.exit(report.ok ? 0 : 1);
  } else {
    throw new Error(`Unknown command: ${command}`);
  }
} catch (err) {
  process.stderr.write(`[qorhub-test-integrity] error: ${err.message}\n`);
  process.exit(1);
}
