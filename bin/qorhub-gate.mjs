#!/usr/bin/env node
import { evaluateGate } from "../src/gate.mjs";

function printHelp() {
  process.stderr.write(`qorhub-gate — Zero-LLM deterministic fail-closed release gate for OpenFactory

Usage:
  qorhub-gate [options]

Options:
  --cwd <dir>            Git worktree directory (default: current directory)
  --policy-ref <ref>     Load .qorhub/sod-policy.json from a Git ref (e.g. origin/main)
  --policy-file <path>   Load policy from a local file path (default: .qorhub/sod-policy.json)
  --receipts-dir <dir>   Read receipts from directory instead of refs/qorhub/outbox/*
  --capabilities-dir <dir> Read capabilities from a directory
  --passports-dir <dir>  Read Agent Passport envelopes from a directory
  --intent-file <path>   Intent document (default: .qorhub/intent.json)
  --test-lock <file>     Signed test-lock envelope
  --test-exception <file> Signed test-change exception envelope
  --factory-dir <dir>    OpenFactory factory/ directory for the optional preset
  --workflow <name>      OpenFactory workflow: bug|feature|review|upkeep
  --require-model-diversity Require distinct builder/reviewer models with the preset
  --emit-stamps          Sign passport stamps for a VERIFIED decision
  --stamp-seat <seat>    Verifier seat that signs emitted stamps
  --stamps-dir <dir>     Write emitted stamps under this directory
  --key-dir <dir>        Key directory used when emitting stamps
  --qorhub-bin <path>    Path to qorhub binary
  --json                 Emit structured JSON output
  --help                 Show this help
`);
}

function parseArgs(argv) {
  const opts = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--help" || arg === "-h") {
      opts.help = true;
    } else if (arg === "--cwd") {
      opts.cwd = argv[++i];
    } else if (arg === "--policy-ref") {
      opts.policyRef = argv[++i];
    } else if (arg === "--policy-file") {
      opts.policyFile = argv[++i];
    } else if (arg === "--receipts-dir") {
      opts.receiptsDir = argv[++i];
    } else if (arg === "--capabilities-dir") {
      opts.capabilitiesDir = argv[++i];
    } else if (arg === "--passports-dir") {
      opts.passportsDir = argv[++i];
    } else if (arg === "--intent-file") {
      opts.intentFile = argv[++i];
    } else if (arg === "--test-lock") {
      opts.testLockFile = argv[++i];
    } else if (arg === "--test-exception") {
      opts.testExceptionFile = argv[++i];
    } else if (arg === "--factory-dir") {
      opts.factoryDir = argv[++i];
    } else if (arg === "--workflow") {
      opts.workflow = argv[++i];
    } else if (arg === "--require-model-diversity") {
      opts.requireModelDiversity = true;
    } else if (arg === "--emit-stamps") {
      opts.emitStamps = true;
    } else if (arg === "--stamp-seat") {
      opts.stampSeat = argv[++i];
    } else if (arg === "--stamps-dir") {
      opts.stampsDir = argv[++i];
    } else if (arg === "--key-dir") {
      opts.keyDir = argv[++i];
    } else if (arg === "--qorhub-bin") {
      opts.qorhubBin = argv[++i];
    } else if (arg === "--json") {
      opts.json = true;
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  return opts;
}

try {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    printHelp();
    process.exit(0);
  }
  const report = evaluateGate(opts);
  if (opts.json) {
    process.stdout.write(JSON.stringify(report, null, 2) + "\n");
  } else {
    const lines = [
      `QorHub Gate Status: ${report.status}`,
      `HEAD: ${report.head_sha}`,
      `Tree SHA-256: ${report.tree_sha256}`,
      `Policy: ${report.policy_source}`,
      "Checks:",
      ...Object.entries(report.checks).map(
        ([name, ok]) => `  - ${name}: ${ok ? "PASS" : "FAIL"}`
      ),
    ];
    if (report.reason_codes.length > 0) {
      lines.push(`Reason Codes: ${report.reason_codes.join(", ")}`);
    }
    if (report.missing_proof && report.missing_proof.length > 0) {
      lines.push(`Missing Proof: ${report.missing_proof.join(", ")}`);
    }
    lines.push(`Decision: ${report.decision || (report.exit_code === 0 ? "PASS" : "BLOCKED")}`);
    lines.push(`Verdict: ${report.verdict}`);
    process.stdout.write(lines.join("\n") + "\n");
  }
  process.exit(report.exit_code);
} catch (err) {
  process.stderr.write(`[qorhub-gate] error: ${err.message}\n`);
  process.stdout.write("Verdict: not ready\n");
  process.exit(1);
}
