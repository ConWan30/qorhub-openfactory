#!/usr/bin/env node
import { runWrappedWorker } from "../src/worker.mjs";

function printHelp() {
  process.stderr.write(`qorhub-of-worker — Receipt-signing worker wrapper for OpenFactory

Usage:
  qorhub-of-worker --role <builder|reviewer> --seat <name> --agent-cmd "<cmd>" [options]

Options:
  --role <builder|reviewer>   Worker role (required)
  --seat <name>               Seat identifier matching ~/.qorhub-keys/<seat>.json (required)
  --agent-cmd <cmd>           Wrapped CLI coding agent command (required)
  --task <text>               Task description (also passed as OPENFACTORY_TASK)
  --run-id <id>               Explicit run identifier
  --cwd <dir>                 Git worktree directory (default: current directory)
  --key-dir <dir>             Key directory (default: $QORHUB_KEY_DIR or ~/.qorhub-keys)
  --receipts-dir <dir>        Write receipts to directory instead of Git ref refs/qorhub/outbox/<seat>
  --qorhub-bin <path>         Path to qorhub binary
  --help                      Show this help
`);
}

function parseArgs(argv) {
  const opts = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--help" || arg === "-h") {
      opts.help = true;
    } else if (arg === "--role") {
      opts.role = argv[++i];
    } else if (arg === "--seat") {
      opts.seat = argv[++i];
    } else if (arg === "--agent-cmd") {
      opts.agentCmd = argv[++i];
    } else if (arg === "--task") {
      opts.task = argv[++i];
    } else if (arg === "--run-id") {
      opts.runId = argv[++i];
    } else if (arg === "--cwd") {
      opts.cwd = argv[++i];
    } else if (arg === "--key-dir") {
      opts.keyDir = argv[++i];
    } else if (arg === "--receipts-dir") {
      opts.receiptsDir = argv[++i];
    } else if (arg === "--qorhub-bin") {
      opts.qorhubBin = argv[++i];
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
  const result = runWrappedWorker(opts);
  process.exit(result.exitCode);
} catch (err) {
  process.stderr.write(`[qorhub-of-worker] error: ${err.message}\n`);
  process.exit(1);
}
