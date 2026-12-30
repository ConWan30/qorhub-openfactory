#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import {
  buildStampBook,
  computeReputation,
  issuePassport,
  issueStamp,
  loadCapabilityEntries,
  loadEnvelope,
  readJsonFile,
  verifyPassport,
  verifyStamp,
  verifyStampBook,
  writeJsonFile,
} from "../src/passport.mjs";
import { loadSeatKey } from "../src/key-store.mjs";

function printHelp() {
  process.stderr.write(`qorhub-passport — Issue and verify Agent Passport v0 credentials (ML-DSA-65)

Usage:
  qorhub-passport issue --principal-seat <seat> --agent-seat <seat> --expires <utc> --model-family <name> --model-vendor <name> [options]
  qorhub-passport verify --passport <file> [options]
  qorhub-passport stamp --verifier-seat <seat> --passport <file> --evidence <file> [options]
  qorhub-passport verify-stamp --stamp <file> --passport <file> [options]
  qorhub-passport book --passport <file> --stamp <file> [--stamp <file> ...] --out <file>
  qorhub-passport verify-book --book <file> --passport <file> [options]
  qorhub-passport reputation --passport <file> [options]

Issue options:
  --capability <file>            Root or leaf capability envelope
  --root-capability-digest <hex> Root capability digest when the envelope is omitted
  --model-name <name>            Optional declared model name
  --issued-at <utc>              Override issued_at (default: now)
  --ioid-file <file>             Optional reserved ioID object; default is null
  --out <file>                   Write the signed envelope
  --passports-dir <dir>          Store under <dir>/<agent-seat>/
  --cwd <dir>                    Store on refs/qorhub/passports/<agent-seat>

Verify options:
  --agent-seat <seat>            Expected agent seat
  --agent-thumbprint <id>        Expected agent key thumbprint
  --principal-thumbprint <id>    Expected principal key thumbprint
  --capability <file>            Capability envelope used to check the root digest
  --capabilities-dir <dir>       Capability chain directory
  --now <utc>                    Verification clock

Stamp / reputation options:
  --stamps-dir <dir>             Directory of stamp envelopes
  --receipts-dir <dir>           Directory of signed receipt envelopes
  --decisions-dir <dir>          Directory of gate-decision JSON files
  --decision <file>              One gate-decision JSON file
  --receipt <file>               One receipt envelope
  --key-dir <dir>                Key directory
  --qorhub-bin <path>            Path to qorhub binary
  --json                         Emit structured JSON (default)
  --help                         Show this help
`);
}

function parseArgs(argv) {
  const opts = { _: [], stamps: [], receipts: [], decisions: [] };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--help" || arg === "-h") opts.help = true;
    else if (arg === "--principal-seat") opts.principalSeat = argv[++i];
    else if (arg === "--agent-seat") opts.agentSeat = argv[++i];
    else if (arg === "--verifier-seat") opts.verifierSeat = argv[++i];
    else if (arg === "--expires") opts.expiresAt = argv[++i];
    else if (arg === "--issued-at") opts.issuedAt = argv[++i];
    else if (arg === "--model-family") opts.modelFamily = argv[++i];
    else if (arg === "--model-vendor") opts.modelVendor = argv[++i];
    else if (arg === "--model-name") opts.modelName = argv[++i];
    else if (arg === "--capability") opts.capabilityFile = argv[++i];
    else if (arg === "--capabilities-dir") opts.capabilitiesDir = argv[++i];
    else if (arg === "--root-capability-digest") opts.rootCapabilityDigest = argv[++i];
    else if (arg === "--ioid-file") opts.ioidFile = argv[++i];
    else if (arg === "--passport") opts.passportFile = argv[++i];
    else if (arg === "--stamp") opts.stamps.push(argv[++i]);
    else if (arg === "--stamps-dir") opts.stampsDir = argv[++i];
    else if (arg === "--receipt") opts.receipts.push(argv[++i]);
    else if (arg === "--receipts-dir") opts.receiptsDir = argv[++i];
    else if (arg === "--decision") opts.decisions.push(argv[++i]);
    else if (arg === "--decisions-dir") opts.decisionsDir = argv[++i];
    else if (arg === "--evidence") opts.evidenceFile = argv[++i];
    else if (arg === "--book") opts.bookFile = argv[++i];
    else if (arg === "--agent-thumbprint") opts.agentThumbprint = argv[++i];
    else if (arg === "--principal-thumbprint") opts.principalThumbprint = argv[++i];
    else if (arg === "--now") opts.now = argv[++i];
    else if (arg === "--out") opts.out = argv[++i];
    else if (arg === "--passports-dir") opts.passportsDir = argv[++i];
    else if (arg === "--cwd") opts.cwd = argv[++i];
    else if (arg === "--key-dir") opts.keyDir = argv[++i];
    else if (arg === "--qorhub-bin") opts.qorhubBin = argv[++i];
    else if (arg === "--json") opts.json = true;
    else if (arg.startsWith("--")) throw new Error(`Unknown argument: ${arg}`);
    else opts._.push(arg);
  }
  return opts;
}

function loadCapabilityContext(opts) {
  const capabilityEntries = [];
  if (opts.capabilitiesDir) {
    capabilityEntries.push(...loadCapabilityEntries({ capabilitiesDir: opts.capabilitiesDir }));
  }
  let capabilityEnvelope = null;
  if (opts.capabilityFile) {
    capabilityEnvelope = loadEnvelope(opts.capabilityFile);
    capabilityEntries.push({ envelope: capabilityEnvelope });
  }
  return { capabilityEnvelope, capabilityEntries };
}

function loadEvidenceFile(filePath) {
  const parsed = readJsonFile(filePath);
  if (parsed && parsed.schema_version === "qorhub-openfactory/gate-decision/v1") {
    return parsed;
  }
  if (parsed && parsed.payload && parsed.signature) return parsed;
  throw new Error(`Evidence must be a receipt envelope or gate-decision JSON: ${filePath}`);
}

function collectDirJson(dir, predicate) {
  if (!dir || !fs.existsSync(dir)) return [];
  const out = [];
  const walk = (current) => {
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile() && entry.name.endsWith(".json")) {
        const parsed = JSON.parse(fs.readFileSync(full, "utf8"));
        if (!predicate || predicate(parsed)) out.push(parsed);
      }
    }
  };
  walk(dir);
  return out;
}

function printResult(value, exitCode) {
  process.stdout.write(JSON.stringify(value, null, 2) + "\n");
  process.exit(exitCode);
}

try {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    printHelp();
    process.exit(0);
  }
  const command = opts._[0];
  const { capabilityEnvelope, capabilityEntries } = loadCapabilityContext(opts);

  if (command === "issue") {
    if (!opts.principalSeat || !opts.agentSeat) {
      throw new Error("issue requires --principal-seat and --agent-seat");
    }
    if (opts.ioidFile) opts.ioid = readJsonFile(opts.ioidFile);
    const issued = issuePassport({
      ...opts,
      capabilityEnvelope,
      capabilityEntries,
    });
    printResult(
      {
        passport_digest: issued.digest,
        agent_seat: issued.envelope.payload.predicate.agent_seat,
        agent_thumbprint: issued.envelope.payload.predicate.agent_thumbprint,
        principal_thumbprint: issued.envelope.payload.predicate.principal_thumbprint,
        root_capability_digest: issued.envelope.payload.predicate.root_capability_digest,
        expires_at: issued.envelope.payload.predicate.expires_at,
        ioid: issued.envelope.payload.predicate.ioid,
        storage: issued.storage,
      },
      0
    );
  }

  if (command === "verify") {
    if (!opts.passportFile) throw new Error("verify requires --passport <file>");
    let agentThumbprint = opts.agentThumbprint;
    if (!agentThumbprint && opts.agentSeat && opts.keyDir) {
      agentThumbprint = loadSeatKey(opts.agentSeat, opts.keyDir).key_thumbprint;
    }
    if (!capabilityEnvelope && capabilityEntries.length === 0) {
      throw new Error("verify requires --capability or --capabilities-dir");
    }
    const result = verifyPassport({
      envelope: loadEnvelope(opts.passportFile),
      agentThumbprint,
      agentSeat: opts.agentSeat,
      principalThumbprint: opts.principalThumbprint,
      capabilityEnvelope,
      capabilityEntries,
      qorhubBin: opts.qorhubBin,
      now: opts.now,
      requireCapability: true,
    });
    printResult(
      {
        ok: result.ok,
        passport_digest: result.digest,
        reasons: result.reasons,
        missing: result.missing,
        agent_thumbprint: result.predicate?.agent_thumbprint || null,
        expires_at: result.predicate?.expires_at || null,
      },
      result.ok ? 0 : 1
    );
  }

  if (command === "stamp") {
    if (!opts.verifierSeat || !opts.passportFile || !opts.evidenceFile) {
      throw new Error("stamp requires --verifier-seat, --passport, and --evidence");
    }
    const issued = issueStamp({
      verifierSeat: opts.verifierSeat,
      passportEnvelope: loadEnvelope(opts.passportFile),
      evidence: loadEvidenceFile(opts.evidenceFile),
      capabilityEnvelope,
      capabilityEntries,
      keyDir: opts.keyDir,
      qorhubBin: opts.qorhubBin,
      now: opts.now,
      out: opts.out,
      stampsDir: opts.stampsDir,
    });
    printResult(
      {
        stamp_digest: issued.digest,
        verdict: issued.envelope.payload.predicate.verdict,
        agent_thumbprint: issued.envelope.payload.predicate.agent_thumbprint,
        evidence_digest: issued.envelope.payload.predicate.evidence_digest,
        storage: issued.storage,
      },
      0
    );
  }

  if (command === "verify-stamp") {
    const stampFile = opts.stamps[0];
    if (!stampFile || !opts.passportFile) {
      throw new Error("verify-stamp requires --stamp and --passport");
    }
    const evidence = opts.evidenceFile ? loadEvidenceFile(opts.evidenceFile) : undefined;
    const result = verifyStamp({
      envelope: loadEnvelope(stampFile),
      passportEnvelope: loadEnvelope(opts.passportFile),
      agentThumbprint: opts.agentThumbprint,
      evidence,
      qorhubBin: opts.qorhubBin,
    });
    printResult(
      {
        ok: result.ok,
        stamp_digest: result.digest,
        reasons: result.reasons,
        verdict: result.predicate?.verdict || null,
      },
      result.ok ? 0 : 1
    );
  }

  if (command === "book") {
    if (!opts.passportFile || opts.stamps.length === 0 || !opts.out) {
      throw new Error("book requires --passport, at least one --stamp, and --out");
    }
    const book = buildStampBook({
      passportEnvelope: loadEnvelope(opts.passportFile),
      stampEnvelopes: opts.stamps.map((file) => loadEnvelope(file)),
    });
    writeJsonFile(path.resolve(opts.out), book);
    printResult({ schema_version: book.schema_version, stamps: book.stamps.length, path: opts.out }, 0);
  }

  if (command === "verify-book") {
    if (!opts.bookFile || !opts.passportFile) {
      throw new Error("verify-book requires --book and --passport");
    }
    const result = verifyStampBook({
      book: readJsonFile(opts.bookFile),
      passportEnvelope: loadEnvelope(opts.passportFile),
      qorhubBin: opts.qorhubBin,
    });
    printResult({ ok: result.ok, reasons: result.reasons, count: result.count || 0 }, result.ok ? 0 : 1);
  }

  if (command === "reputation") {
    if (!opts.passportFile) throw new Error("reputation requires --passport");
    const stampEnvelopes = [
      ...opts.stamps.map((file) => loadEnvelope(file)),
      ...collectDirJson(opts.stampsDir, (value) => value?.payload?.schema_version === "qorhub-openfactory/stamp/v0"),
    ];
    const receiptEnvelopes = [
      ...opts.receipts.map((file) => loadEnvelope(file)),
      ...collectDirJson(opts.receiptsDir, (value) => value?.payload && value?.signature),
    ];
    const gateDecisions = [
      ...opts.decisions.map((file) => readJsonFile(file)),
      ...collectDirJson(
        opts.decisionsDir,
        (value) => value?.schema_version === "qorhub-openfactory/gate-decision/v1"
      ),
    ];
    const result = computeReputation({
      passportEnvelope: loadEnvelope(opts.passportFile),
      stampEnvelopes,
      receiptEnvelopes,
      gateDecisions,
      capabilityEnvelope,
      capabilityEntries,
      qorhubBin: opts.qorhubBin,
      now: opts.now,
    });
    if (!result.ok) {
      printResult({ ok: false, reasons: result.reasons, missing: result.missing }, 1);
    }
    printResult(result.summary, 0);
  }

  throw new Error("Expected command: issue | verify | stamp | verify-stamp | book | verify-book | reputation");
} catch (err) {
  process.stderr.write(`[qorhub-passport] error: ${err.message}\n`);
  process.exit(1);
}
