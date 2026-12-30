#!/usr/bin/env node
import { issueCapability, loadCapabilities, capabilityDigest } from "../src/delegation.mjs";

function printHelp() {
  process.stderr.write(`qorhub-delegate — Issue or attenuate a signed, expiring capability

Usage:
  qorhub-delegate issue --issuer-seat <seat> --subject-seat <seat> --paths <csv> --actions <csv> --expires <utc> [options]
  qorhub-delegate attenuate --issuer-seat <seat> --subject-seat <seat> --parent <digest> --paths <csv> --actions <csv> --expires <utc> [options]

Options:
  --tools <csv>            Allowed tools (default: *)
  --cwd <dir>              Git worktree
  --key-dir <dir>          Key directory
  --capabilities-dir <dir> Store capabilities on disk instead of Git refs
  --intent-digest <hex>    Optional intent digest to bind into the capability
  --qorhub-bin <path>      Path to qorhub binary
  --help                   Show this help
`);
}

function parseArgs(argv) {
  const opts = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--help" || arg === "-h") opts.help = true;
    else if (arg === "--issuer-seat") opts.issuerSeat = argv[++i];
    else if (arg === "--subject-seat") opts.subjectSeat = argv[++i];
    else if (arg === "--paths") opts.paths = argv[++i];
    else if (arg === "--actions") opts.actions = argv[++i];
    else if (arg === "--tools") opts.tools = argv[++i];
    else if (arg === "--expires") opts.expiresUtc = argv[++i];
    else if (arg === "--parent") opts.parentDigest = argv[++i];
    else if (arg === "--cwd") opts.cwd = argv[++i];
    else if (arg === "--key-dir") opts.keyDir = argv[++i];
    else if (arg === "--capabilities-dir") opts.capabilitiesDir = argv[++i];
    else if (arg === "--intent-digest") opts.intentDigest = argv[++i];
    else if (arg === "--qorhub-bin") opts.qorhubBin = argv[++i];
    else if (arg.startsWith("--")) throw new Error(`Unknown argument: ${arg}`);
    else opts._.push(arg);
  }
  return opts;
}

try {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    printHelp();
    process.exit(0);
  }
  const command = opts._[0];
  if (command !== "issue" && command !== "attenuate") {
    throw new Error("Expected command: issue | attenuate");
  }
  if (!opts.tools) opts.tools = "*";
  if (command === "attenuate") {
    if (!opts.parentDigest) throw new Error("attenuate requires --parent <digest>");
    const entries = loadCapabilities(opts);
    const parent = entries.find(
      (e) => e.envelope && capabilityDigest(e.envelope) === opts.parentDigest
    );
    if (!parent) throw new Error("Parent capability not found");
    opts.parentEnvelope = parent.envelope;
  }
  const issued = issueCapability(opts);
  process.stdout.write(
    JSON.stringify(
      {
        capability_digest: issued.digest,
        subject_seat: issued.envelope.payload.subject_seat,
        expires_utc: issued.envelope.payload.expires_utc,
        storage: issued.storage,
      },
      null,
      2
    ) + "\n"
  );
} catch (err) {
  process.stderr.write(`[qorhub-delegate] error: ${err.message}\n`);
  process.exit(1);
}
