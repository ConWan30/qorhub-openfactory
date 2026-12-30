#!/usr/bin/env node
import { runWrappedWorker } from "../src/worker.mjs";

function printHelp() {
  process.stderr.write(`qorhub-of-worker — Receipt-signing worker wrapper for OpenFactory

Usage:
  qorhub-of-worker --role <builder|reviewer> --seat <name> --agent-cmd "<cmd>" [options]

Options:
  --role <role>               Worker role: builder|reviewer|approver|independent_reviewer|verifier
  --seat <name>               Seat identifier matching ~/.qorhub-keys/<seat>.json (required)
  --agent-cmd <cmd>           Wrapped CLI coding agent command (required)
  --task <text>               Task description (also passed as OPENFACTORY_TASK)
  --run-id <id>               Explicit run identifier
  --cwd <dir>                 Git worktree directory (default: current directory)
  --key-dir <dir>             Key directory (default: $QORHUB_KEY_DIR or ~/.qorhub-keys)
  --receipts-dir <dir>        Write receipts to directory instead of Git ref refs/qorhub/outbox/<seat>
  --qorhub-bin <path>         Path to qorhub binary
  --model-family <name>       Signed model family (e.g. claude, codex, gemini)
  --model-vendor <name>       Signed model vendor (e.g. anthropic, openai, google)
  --model-name <name>         Optional signed model name
  --untrusted-source <spec>   Repeatable taint source: type=<type>,digest=<sha256>[,uri=<uri>]
  --tool <name>               Repeatable tool name recorded on the receipt
  --capability <digest>       Capability digest authorizing this seat
  --capabilities-dir <dir>    Read capabilities from a directory
  --intent-file <path>        Intent document (default: .qorhub/intent.json)
  --intent-digest <hex>       Bind an explicit intent digest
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
    } else if (arg === "--model-family") {
      opts.modelFamily = argv[++i];
    } else if (arg === "--model-vendor") {
      opts.modelVendor = argv[++i];
    } else if (arg === "--model-name") {
      opts.modelName = argv[++i];
    } else if (arg === "--untrusted-source") {
      opts.untrustedSources = opts.untrustedSources || [];
      opts.untrustedSources.push(argv[++i]);
    } else if (arg === "--tool") {
      opts.tools = opts.tools || [];
      opts.tools.push(argv[++i]);
    } else if (arg === "--capability") {
      opts.capabilityDigest = argv[++i];
    } else if (arg === "--capabilities-dir") {
      opts.capabilitiesDir = argv[++i];
    } else if (arg === "--intent-file") {
      opts.intentFile = argv[++i];
    } else if (arg === "--intent-digest") {
      opts.intentDigest = argv[++i];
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
