#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { computeIntentDigest, INTENT_SCHEMA_V1 } from "../src/intent.mjs";

function printHelp() {
  process.stderr.write(`qorhub-intent — Hash a human task request and acceptance checks

Usage:
  qorhub-intent --request <text> --check <json> [--criteria <text>] [--out <path>] [--cwd <dir>]
`);
}

function parseArgs(argv) {
  const opts = { checks: [] };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--help" || arg === "-h") opts.help = true;
    else if (arg === "--request") opts.request = argv[++i];
    else if (arg === "--criteria") opts.criteria = argv[++i];
    else if (arg === "--check") opts.checks.push(JSON.parse(argv[++i]));
    else if (arg === "--out") opts.out = argv[++i];
    else if (arg === "--cwd") opts.cwd = argv[++i];
    else throw new Error(`Unknown argument: ${arg}`);
  }
  return opts;
}

try {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    printHelp();
    process.exit(0);
  }
  if (!opts.request || opts.checks.length === 0) {
    throw new Error("Require --request and at least one --check");
  }
  const intent = {
    schema_version: INTENT_SCHEMA_V1,
    request: opts.request,
    acceptance_criteria: opts.criteria || "",
    acceptance_checks: opts.checks,
  };
  const digest = computeIntentDigest(intent);
  const cwd = opts.cwd || process.cwd();
  const outPath = opts.out
    ? path.resolve(cwd, opts.out)
    : path.join(cwd, ".qorhub", "intent.json");
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  fs.writeFileSync(outPath, JSON.stringify(intent, null, 2) + "\n");
  process.stdout.write(JSON.stringify({ intent_digest: digest, path: outPath }, null, 2) + "\n");
} catch (err) {
  process.stderr.write(`[qorhub-intent] error: ${err.message}\n`);
  process.exit(1);
}
