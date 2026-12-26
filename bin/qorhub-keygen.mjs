#!/usr/bin/env node
import { saveSeatKey } from "../src/key-store.mjs";
import { qorhubKeygen } from "../src/qorhub-cli.mjs";

function printHelp() {
  process.stderr.write(`qorhub-keygen — Generate and save an ML-DSA-65 seat keypair (mode 0600)

Usage:
  qorhub-keygen --seat <name> [--key-dir <dir>] [--qorhub-bin <path>]
`);
}

function parseArgs(argv) {
  const opts = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--help" || arg === "-h") {
      opts.help = true;
    } else if (arg === "--seat") {
      opts.seat = argv[++i];
    } else if (arg === "--key-dir") {
      opts.keyDir = argv[++i];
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
  if (!opts.seat) {
    throw new Error("Missing required --seat <name>");
  }
  const kp = qorhubKeygen({ qorhubBin: opts.qorhubBin });
  const saved = saveSeatKey(opts.seat, kp, opts.keyDir);
  process.stdout.write(
    JSON.stringify(
      {
        seat: saved.seat,
        algorithm: "ml-dsa-65",
        key_thumbprint: saved.key_thumbprint,
        key_path: saved.keyPath,
      },
      null,
      2
    ) + "\n"
  );
} catch (err) {
  process.stderr.write(`[qorhub-keygen] error: ${err.message}\n`);
  process.exit(1);
}
