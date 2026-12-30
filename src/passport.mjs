import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { canonicalJson, sha256Hex } from "./canonical.mjs";
import {
  capabilityDigest,
  indexCapabilities,
  loadCapabilities,
} from "./delegation.mjs";
import {
  readEnvelopesFromGitRefs,
  readReceiptsFromDir,
  writeEnvelopeToGitRef,
  writeReceiptToDir,
} from "./git-snapshot.mjs";
import { loadSeatKey } from "./key-store.mjs";
import {
  INTOTO_STATEMENT_V1,
  checkEnvelopeSignature,
  normalizeModelIdentity,
  receiptDigest,
  signPayload,
} from "./receipt.mjs";
import { extractTaintRecord, isTaintedRecord } from "./taint.mjs";

export const PASSPORT_SCHEMA_V0 = "qorhub-openfactory/passport/v0";
export const STAMP_SCHEMA_V0 = "qorhub-openfactory/stamp/v0";
export const STAMP_BOOK_SCHEMA_V0 = "qorhub-openfactory/stamp-book/v0";
export const REPUTATION_SCHEMA_V0 = "qorhub-openfactory/reputation/v0";
export const PASSPORT_PREDICATE_TYPE_V0 =
  "https://qorhub.dev/attestation/openfactory-agent-passport/v0";
export const STAMP_PREDICATE_TYPE_V0 =
  "https://qorhub.dev/attestation/openfactory-agent-stamp/v0";

export const STAMP_VERDICTS = new Set(["VERIFIED", "BLOCKED", "DRIFT"]);
export const EVIDENCE_KINDS = new Set(["receipt", "gate-decision"]);

const THUMBPRINT_RE = /^qorkey:sha256:[0-9a-f]{64}$/;
const DIGEST_RE = /^[0-9a-f]{64}$/;

export function passportDigest(envelope) {
  return receiptDigest(envelope);
}

export function stampDigest(envelope) {
  return receiptDigest(envelope);
}

export function gateDecisionDigest(decision) {
  if (!decision || typeof decision !== "object") return null;
  const { stamps, ...rest } = decision;
  void stamps;
  return sha256Hex(canonicalJson(rest));
}

export function thumbprintSha256(thumbprint) {
  if (!THUMBPRINT_RE.test(String(thumbprint || ""))) return null;
  return String(thumbprint).slice("qorkey:sha256:".length);
}

export function normalizeIoid(raw) {
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error("ioid must be null or an object reserved for a future IoTeX ioID anchor");
  }
  const ioid = {};
  for (const key of [
    "identifier",
    "chain_id",
    "nft_contract",
    "token_id",
    "machine_bound_account",
    "cross_signature",
  ]) {
    if (raw[key] !== undefined && raw[key] !== null && String(raw[key]).trim() !== "") {
      ioid[key] = raw[key];
    }
  }
  return Object.keys(ioid).length === 0 ? null : ioid;
}

function nowMs(opts = {}) {
  if (opts.nowMs !== undefined) return opts.nowMs;
  if (opts.now) {
    const parsed = Date.parse(opts.now);
    if (Number.isFinite(parsed)) return parsed;
  }
  return Date.now();
}

function isoNow(opts = {}) {
  if (opts.issuedAt) return opts.issuedAt;
  if (opts.now) return new Date(nowMs(opts)).toISOString();
  return new Date().toISOString();
}

function fail(reasons, missing = [], extra = {}) {
  return {
    ok: false,
    reasons: Array.from(new Set(reasons)),
    missing: Array.from(new Set(missing)),
    ...extra,
  };
}

function ok(extra = {}) {
  return { ok: true, reasons: [], missing: [], ...extra };
}

export function readJsonFile(filePath) {
  return JSON.parse(fs.readFileSync(filePath, "utf8"));
}

export function writeJsonFile(filePath, value) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, JSON.stringify(value, null, 2) + "\n", "utf8");
  return filePath;
}

export function loadEnvelope(filePath) {
  const parsed = readJsonFile(filePath);
  if (parsed && parsed.payload && parsed.signature) return parsed;
  if (parsed && parsed.envelope && parsed.envelope.payload) return parsed.envelope;
  throw new Error(`Not a signed envelope: ${filePath}`);
}

function collectJsonFiles(dir) {
  if (!dir || !fs.existsSync(dir)) return [];
  return readReceiptsFromDir(dir);
}

export function loadPassports(opts = {}) {
  if (opts.passportsDir) return collectJsonFiles(opts.passportsDir);
  if (opts.passportFile) {
    return [{ source: opts.passportFile, envelope: loadEnvelope(opts.passportFile) }];
  }
  const cwd = opts.cwd || process.cwd();
  return readEnvelopesFromGitRefs(cwd, "refs/qorhub/passports/");
}

export function loadStamps(opts = {}) {
  if (opts.stampsDir) return collectJsonFiles(opts.stampsDir);
  if (opts.stampFiles) {
    return opts.stampFiles.map((file) => ({
      source: file,
      envelope: loadEnvelope(file),
    }));
  }
  return [];
}

export function findPassportForSeat(entries, seat, thumbprint) {
  const matching = (entries || [])
    .filter((entry) => entry?.envelope?.payload?.schema_version === PASSPORT_SCHEMA_V0)
    .filter((entry) => !seat || entry.envelope.payload.predicate?.agent_seat === seat)
    .filter(
      (entry) =>
        !thumbprint || entry.envelope.payload.predicate?.agent_thumbprint === thumbprint
    )
    .sort((a, b) =>
      String(b.envelope.payload.predicate?.issued_at || b.envelope.payload.timestamp_utc || "").localeCompare(
        String(a.envelope.payload.predicate?.issued_at || a.envelope.payload.timestamp_utc || "")
      )
    );
  return matching[0] || null;
}

function capabilityRoot(leafEnvelope, byDigest) {
  let current = leafEnvelope;
  const seen = new Set();
  const chain = [];
  while (current && current.payload) {
    const digest = capabilityDigest(current);
    if (seen.has(digest)) {
      return { ok: false, reason: "FAIL_PASSPORT_CAPABILITY_DIGEST_MISMATCH", chain };
    }
    seen.add(digest);
    chain.push({ digest, envelope: current, payload: current.payload });
    const parentDigest = current.payload.parent_capability_digest;
    if (!parentDigest) {
      return { ok: true, digest, envelope: current, chain };
    }
    const parent = byDigest.get(parentDigest);
    if (!parent) {
      return { ok: false, reason: "FAIL_PASSPORT_CAPABILITY_DIGEST_MISMATCH", chain };
    }
    current = parent.envelope;
  }
  return { ok: false, reason: "FAIL_PASSPORT_CAPABILITY_DIGEST_MISMATCH", chain };
}

function capabilityBindsAgent(chain, agentThumbprint) {
  return (chain || []).some(
    (hop) => hop.payload && hop.payload.subject_thumbprint === agentThumbprint
  );
}

export function issuePassport(opts) {
  const principalSeat = opts.principalSeat;
  const agentSeat = opts.agentSeat;
  const principalKey = loadSeatKey(principalSeat, opts.keyDir);
  const agentKey = loadSeatKey(agentSeat, opts.keyDir);
  const issuedAt = isoNow(opts);
  const expiresAt = opts.expiresAt;
  if (!expiresAt || !Number.isFinite(Date.parse(expiresAt))) {
    throw new Error("Passport requires a valid --expires UTC timestamp");
  }
  if (Date.parse(expiresAt) <= Date.parse(issuedAt)) {
    throw new Error("Passport expires_at must be after issued_at");
  }

  let rootCapabilityDigest = opts.rootCapabilityDigest || null;
  if (opts.capabilityEnvelope) {
    const byDigest = indexCapabilities(
      (opts.capabilityEntries || [{ envelope: opts.capabilityEnvelope }]).map((entry) =>
        entry.envelope ? entry : { envelope: entry }
      )
    );
    const root = capabilityRoot(opts.capabilityEnvelope, byDigest);
    if (!root.ok) {
      throw new Error("Unable to resolve the root capability digest");
    }
    rootCapabilityDigest = root.digest;
    if (!capabilityBindsAgent(root.chain, agentKey.key_thumbprint)) {
      throw new Error("Root capability chain does not bind the agent key");
    }
  }
  if (!rootCapabilityDigest || !DIGEST_RE.test(rootCapabilityDigest)) {
    throw new Error("Passport requires --root-capability-digest or --capability");
  }

  const model = normalizeModelIdentity({
    family: opts.modelFamily,
    vendor: opts.modelVendor,
    name: opts.modelName,
  });
  if (!model || !model.family || !model.vendor) {
    throw new Error("Passport requires --model-family and --model-vendor");
  }

  const ioid = normalizeIoid(opts.ioid);
  const agentDigest = thumbprintSha256(agentKey.key_thumbprint);
  const payload = {
    schema_version: PASSPORT_SCHEMA_V0,
    passport_id:
      opts.passportId || `pass-${Date.now()}-${crypto.randomBytes(3).toString("hex")}`,
    signer_thumbprint: principalKey.key_thumbprint,
    issuer_thumbprint: principalKey.key_thumbprint,
    timestamp_utc: issuedAt,
    _type: INTOTO_STATEMENT_V1,
    subject: [
      {
        name: `agent:${agentSeat}`,
        digest: { sha256: agentDigest },
      },
    ],
    predicateType: PASSPORT_PREDICATE_TYPE_V0,
    predicate: {
      agent_seat: agentSeat,
      agent_thumbprint: agentKey.key_thumbprint,
      principal_seat: principalSeat,
      principal_thumbprint: principalKey.key_thumbprint,
      root_capability_digest: rootCapabilityDigest,
      model,
      issued_at: issuedAt,
      expires_at: expiresAt,
      ioid,
    },
  };

  const envelope = signPayload(payload, principalKey, { qorhubBin: opts.qorhubBin });
  const filename = `${payload.passport_id}.json`;
  let storage = null;
  if (opts.out) {
    storage = { filePath: writeJsonFile(path.resolve(opts.out), envelope) };
  } else if (opts.passportsDir) {
    storage = writeReceiptToDir(opts.passportsDir, agentSeat, filename, envelope);
  } else if (opts.cwd) {
    storage = writeEnvelopeToGitRef(
      opts.cwd,
      "refs/qorhub/passports",
      agentSeat,
      filename,
      envelope
    );
  }
  return { envelope, storage, digest: passportDigest(envelope) };
}

export function verifyPassport({
  envelope,
  agentThumbprint,
  agentSeat,
  principalThumbprint,
  capabilityEnvelope,
  capabilityEntries,
  qorhubBin,
  now,
  nowMs: explicitNowMs,
  requireCapability = true,
} = {}) {
  const reasons = [];
  const missing = [];
  if (!envelope || !envelope.payload || !envelope.signature) {
    return fail(["FAIL_PASSPORT_MISSING"], ["passport"]);
  }

  const sig = checkEnvelopeSignature({ envelope }, qorhubBin);
  const payload = envelope.payload;
  const predicate = payload.predicate || {};

  if (!sig.ok) reasons.push("FAIL_PASSPORT_PRINCIPAL_SIGNATURE");
  if (payload.schema_version !== PASSPORT_SCHEMA_V0) {
    reasons.push("FAIL_PASSPORT_SCHEMA");
  }
  if (payload.predicateType !== PASSPORT_PREDICATE_TYPE_V0) {
    reasons.push("FAIL_PASSPORT_SCHEMA");
  }
  if (envelope.signature?.algorithm !== "ml-dsa-65") {
    reasons.push("FAIL_PASSPORT_PRINCIPAL_SIGNATURE");
  }

  const principal = predicate.principal_thumbprint;
  if (!principal || payload.signer_thumbprint !== principal) {
    reasons.push("FAIL_PASSPORT_PRINCIPAL_SIGNATURE");
  }
  if (sig.thumbprint && principal && sig.thumbprint !== principal) {
    reasons.push("FAIL_PASSPORT_PRINCIPAL_SIGNATURE");
  }
  if (principalThumbprint && principal !== principalThumbprint) {
    reasons.push("FAIL_PASSPORT_PRINCIPAL_SIGNATURE");
  }

  const agent = predicate.agent_thumbprint;
  if (!agent || !THUMBPRINT_RE.test(agent)) {
    reasons.push("FAIL_PASSPORT_AGENT_KEY_MISMATCH");
    missing.push("agent_thumbprint");
  }
  if (agentThumbprint && agent !== agentThumbprint) {
    reasons.push("FAIL_PASSPORT_AGENT_KEY_MISMATCH");
  }
  if (agentSeat && predicate.agent_seat !== agentSeat) {
    reasons.push("FAIL_PASSPORT_AGENT_KEY_MISMATCH");
  }
  const subjectDigest = payload.subject?.[0]?.digest?.sha256;
  if (agent && subjectDigest && subjectDigest !== thumbprintSha256(agent)) {
    reasons.push("FAIL_PASSPORT_AGENT_KEY_MISMATCH");
  }

  const issued = Date.parse(predicate.issued_at || payload.timestamp_utc);
  const expires = Date.parse(predicate.expires_at);
  const clock = nowMs({ now, nowMs: explicitNowMs });
  if (!Number.isFinite(issued) || !Number.isFinite(expires)) {
    reasons.push("FAIL_PASSPORT_EXPIRED");
  } else {
    if (clock < issued) reasons.push("FAIL_PASSPORT_NOT_YET_VALID");
    if (clock > expires) reasons.push("FAIL_PASSPORT_EXPIRED");
  }

  if (!predicate.root_capability_digest || !DIGEST_RE.test(predicate.root_capability_digest)) {
    reasons.push("FAIL_PASSPORT_CAPABILITY_DIGEST_MISMATCH");
    missing.push("root_capability_digest");
  }

  if (requireCapability) {
    if (!capabilityEnvelope && !(capabilityEntries && capabilityEntries.length)) {
      reasons.push("FAIL_PASSPORT_CAPABILITY_DIGEST_MISMATCH");
      missing.push("root_capability");
    } else {
      const entries = (capabilityEntries || []).map((entry) =>
        entry.envelope ? entry : { envelope: entry }
      );
      if (capabilityEnvelope) entries.push({ envelope: capabilityEnvelope });
      const byDigest = indexCapabilities(entries);
      const leaf =
        capabilityEnvelope ||
        entries.find((entry) =>
          capabilityBindsAgent(
            [{ payload: entry.envelope.payload }],
            agent || agentThumbprint
          )
        )?.envelope ||
        entries[0]?.envelope;
      if (!leaf) {
        reasons.push("FAIL_PASSPORT_CAPABILITY_DIGEST_MISMATCH");
        missing.push("root_capability");
      } else {
        const capSig = checkEnvelopeSignature({ envelope: leaf }, qorhubBin);
        if (!capSig.ok) reasons.push("FAIL_INVALID_SIGNATURE");
        const root = capabilityRoot(leaf, byDigest);
        if (!root.ok) {
          reasons.push(root.reason);
          missing.push("root_capability");
        } else if (root.digest !== predicate.root_capability_digest) {
          reasons.push("FAIL_PASSPORT_CAPABILITY_DIGEST_MISMATCH");
        } else if (agent && !capabilityBindsAgent(root.chain, agent)) {
          reasons.push("FAIL_PASSPORT_CAPABILITY_DIGEST_MISMATCH");
        }
      }
    }
  }

  if (predicate.ioid !== null && predicate.ioid !== undefined) {
    try {
      normalizeIoid(predicate.ioid);
    } catch {
      reasons.push("FAIL_PASSPORT_SCHEMA");
    }
  }

  const digest = passportDigest(envelope);
  if (reasons.length > 0) {
    return fail(reasons, missing, { digest, payload, predicate });
  }
  return ok({ digest, payload, predicate });
}

export function verdictFromEvidence(evidence) {
  if (!evidence || typeof evidence !== "object") return "BLOCKED";
  if (evidence.schema_version === "qorhub-openfactory/gate-decision/v1") {
    const codes = evidence.reason_codes || [];
    if (codes.some((code) => String(code).includes("TREE_DRIFT"))) return "DRIFT";
    return evidence.decision === "PASS" ? "VERIFIED" : "BLOCKED";
  }
  const payload = evidence.payload || evidence;
  if (payload.verdict === "not ready") return "BLOCKED";
  if (payload.verdict === "ready" || payload.verdict === "built") return "VERIFIED";
  return "BLOCKED";
}

export function evidenceKind(evidence) {
  if (!evidence || typeof evidence !== "object") return null;
  if (evidence.schema_version === "qorhub-openfactory/gate-decision/v1") {
    return "gate-decision";
  }
  if (evidence.payload && evidence.signature) return "receipt";
  return null;
}

export function evidenceDigest(evidence) {
  const kind = evidenceKind(evidence);
  if (kind === "gate-decision") return gateDecisionDigest(evidence);
  if (kind === "receipt") return receiptDigest(evidence);
  return null;
}

export function issueStamp(opts) {
  const verifierSeat = opts.verifierSeat;
  const verifierKey = loadSeatKey(verifierSeat, opts.keyDir);
  const passportEnvelope = opts.passportEnvelope;
  if (!passportEnvelope) throw new Error("Stamp requires a passport envelope");
  const passportCheck = verifyPassport({
    envelope: passportEnvelope,
    capabilityEnvelope: opts.capabilityEnvelope,
    capabilityEntries: opts.capabilityEntries,
    qorhubBin: opts.qorhubBin,
    now: opts.now,
    requireCapability: Boolean(opts.capabilityEnvelope || opts.capabilityEntries),
  });
  if (!passportCheck.ok && opts.requireValidPassport !== false) {
    throw new Error(`Cannot stamp an invalid passport: ${passportCheck.reasons.join(", ")}`);
  }

  const evidence = opts.evidence;
  const kind = opts.evidenceKind || evidenceKind(evidence);
  const digest = opts.evidenceDigest || evidenceDigest(evidence);
  if (!kind || !EVIDENCE_KINDS.has(kind) || !digest) {
    throw new Error("Stamp requires a receipt envelope or gate-decision JSON as evidence");
  }

  const predicatePassport = passportEnvelope.payload.predicate;
  const issuedAt = isoNow(opts);
  const verdict = opts.verdict || verdictFromEvidence(evidence);
  if (!STAMP_VERDICTS.has(verdict)) {
    throw new Error(`Unsupported stamp verdict: ${verdict}`);
  }

  const payload = {
    schema_version: STAMP_SCHEMA_V0,
    stamp_id: opts.stampId || `stamp-${Date.now()}-${crypto.randomBytes(3).toString("hex")}`,
    signer_thumbprint: verifierKey.key_thumbprint,
    timestamp_utc: issuedAt,
    _type: INTOTO_STATEMENT_V1,
    subject: [
      {
        name: `passport:${passportDigest(passportEnvelope)}`,
        digest: { sha256: passportDigest(passportEnvelope) },
      },
    ],
    predicateType: STAMP_PREDICATE_TYPE_V0,
    predicate: {
      agent_seat: predicatePassport.agent_seat,
      agent_thumbprint: predicatePassport.agent_thumbprint,
      passport_digest: passportDigest(passportEnvelope),
      evidence_kind: kind,
      evidence_digest: digest,
      verdict,
      verifier_seat: verifierSeat,
      verifier_thumbprint: verifierKey.key_thumbprint,
      issued_at: issuedAt,
    },
  };

  const envelope = signPayload(payload, verifierKey, { qorhubBin: opts.qorhubBin });
  const filename = `${payload.stamp_id}.json`;
  let storage = null;
  if (opts.out) {
    storage = { filePath: writeJsonFile(path.resolve(opts.out), envelope) };
  } else if (opts.stampsDir) {
    storage = writeReceiptToDir(
      opts.stampsDir,
      predicatePassport.agent_seat,
      filename,
      envelope
    );
  }
  return { envelope, storage, digest: stampDigest(envelope) };
}

export function verifyStamp({
  envelope,
  passportEnvelope,
  agentThumbprint,
  evidence,
  qorhubBin,
} = {}) {
  const reasons = [];
  const missing = [];
  if (!envelope || !envelope.payload || !envelope.signature) {
    return fail(["FAIL_STAMP_MISSING"], ["stamp"]);
  }
  const sig = checkEnvelopeSignature({ envelope }, qorhubBin);
  const payload = envelope.payload;
  const predicate = payload.predicate || {};
  if (!sig.ok) reasons.push("FAIL_STAMP_INVALID_SIGNATURE");
  if (payload.schema_version !== STAMP_SCHEMA_V0) reasons.push("FAIL_STAMP_SCHEMA");
  if (payload.predicateType !== STAMP_PREDICATE_TYPE_V0) reasons.push("FAIL_STAMP_SCHEMA");
  if (envelope.signature?.algorithm !== "ml-dsa-65") {
    reasons.push("FAIL_STAMP_INVALID_SIGNATURE");
  }
  if (
    !predicate.verifier_thumbprint ||
    payload.signer_thumbprint !== predicate.verifier_thumbprint ||
    (sig.thumbprint && sig.thumbprint !== predicate.verifier_thumbprint)
  ) {
    reasons.push("FAIL_STAMP_INVALID_SIGNATURE");
  }
  if (!STAMP_VERDICTS.has(predicate.verdict)) reasons.push("FAIL_STAMP_SCHEMA");
  if (!EVIDENCE_KINDS.has(predicate.evidence_kind)) reasons.push("FAIL_STAMP_SCHEMA");
  if (!DIGEST_RE.test(String(predicate.evidence_digest || ""))) {
    reasons.push("FAIL_STAMP_SCHEMA");
  }

  const expectedAgent =
    agentThumbprint || passportEnvelope?.payload?.predicate?.agent_thumbprint;
  if (expectedAgent && predicate.agent_thumbprint !== expectedAgent) {
    reasons.push("FAIL_STAMP_AGENT_MISMATCH");
  }
  if (passportEnvelope) {
    const expectedPassport = passportDigest(passportEnvelope);
    if (predicate.passport_digest !== expectedPassport) {
      reasons.push("FAIL_STAMP_PASSPORT_MISMATCH");
    }
    const passportAgent = passportEnvelope.payload?.predicate?.agent_thumbprint;
    if (passportAgent && predicate.agent_thumbprint !== passportAgent) {
      reasons.push("FAIL_STAMP_AGENT_MISMATCH");
    }
  }
  if (evidence) {
    const digest = evidenceDigest(evidence);
    const kind = evidenceKind(evidence);
    if (kind !== predicate.evidence_kind || digest !== predicate.evidence_digest) {
      reasons.push("FAIL_STAMP_EVIDENCE_MISMATCH");
    }
  }

  const digest = stampDigest(envelope);
  if (reasons.length > 0) {
    return fail(reasons, missing, { digest, payload, predicate });
  }
  return ok({ digest, payload, predicate });
}

export function buildStampBook({ passportEnvelope, stampEnvelopes }) {
  const stamps = stampEnvelopes || [];
  return {
    schema_version: STAMP_BOOK_SCHEMA_V0,
    agent_thumbprint: passportEnvelope.payload.predicate.agent_thumbprint,
    passport_digest: passportDigest(passportEnvelope),
    stamps,
  };
}

export function verifyStampBook({
  book,
  passportEnvelope,
  qorhubBin,
  evidenceByDigest,
} = {}) {
  const reasons = [];
  if (!book || book.schema_version !== STAMP_BOOK_SCHEMA_V0) {
    return fail(["FAIL_STAMP_BOOK_SCHEMA"], ["stamp_book"]);
  }
  if (!passportEnvelope) {
    return fail(["FAIL_PASSPORT_MISSING"], ["passport"]);
  }
  const passportCheck = verifyPassport({
    envelope: passportEnvelope,
    qorhubBin,
    requireCapability: false,
  });
  if (!passportCheck.ok) reasons.push(...passportCheck.reasons);
  if (book.passport_digest !== passportDigest(passportEnvelope)) {
    reasons.push("FAIL_STAMP_PASSPORT_MISMATCH");
  }
  if (book.agent_thumbprint !== passportEnvelope.payload.predicate.agent_thumbprint) {
    reasons.push("FAIL_STAMP_AGENT_MISMATCH");
  }
  const verified = [];
  for (const stamp of book.stamps || []) {
    const evidence =
      evidenceByDigest && stamp?.payload?.predicate?.evidence_digest
        ? evidenceByDigest.get(stamp.payload.predicate.evidence_digest)
        : undefined;
    const result = verifyStamp({
      envelope: stamp,
      passportEnvelope,
      qorhubBin,
      evidence,
    });
    if (!result.ok) reasons.push(...result.reasons);
    else verified.push(result);
  }
  if (reasons.length > 0) return fail(reasons, [], { verified });
  return ok({ verified, count: verified.length });
}

function indexEvidence({ receipts = [], decisions = [] }) {
  const byDigest = new Map();
  for (const receipt of receipts) {
    const envelope = receipt.envelope || receipt;
    const digest = receiptDigest(envelope);
    if (digest) byDigest.set(digest, envelope);
  }
  for (const decision of decisions) {
    const value = decision.decision && decision.schema_version ? decision : decision;
    const digest = gateDecisionDigest(value);
    if (digest) byDigest.set(digest, value);
  }
  return byDigest;
}

function receiptBelongsToAgent(envelope, agentThumbprint) {
  return envelope?.payload?.signer_thumbprint === agentThumbprint;
}

export function computeReputation({
  passportEnvelope,
  stampEnvelopes = [],
  receiptEnvelopes = [],
  gateDecisions = [],
  capabilityEnvelope,
  capabilityEntries,
  qorhubBin,
  now,
} = {}) {
  const passportCheck = verifyPassport({
    envelope: passportEnvelope,
    capabilityEnvelope,
    capabilityEntries,
    qorhubBin,
    now,
    requireCapability: Boolean(capabilityEnvelope || capabilityEntries),
  });
  if (!passportCheck.ok) {
    return fail(passportCheck.reasons, passportCheck.missing, {
      schema_version: REPUTATION_SCHEMA_V0,
    });
  }

  const agentThumbprint = passportEnvelope.payload.predicate.agent_thumbprint;
  const passport = passportDigest(passportEnvelope);
  const evidenceIndex = indexEvidence({
    receipts: receiptEnvelopes,
    decisions: gateDecisions,
  });

  const usedStampDigests = [];
  const usedReceiptDigests = [];
  const usedDecisionDigests = [];
  const reasons = [];

  let verifiedReleases = 0;
  let blocked = 0;
  let drift = 0;
  let reverificationPassed = 0;
  let reverificationTotal = 0;
  const taintedReceipts = new Set();

  for (const stampEnvelope of stampEnvelopes) {
    const envelope = stampEnvelope.envelope || stampEnvelope;
    const stampCheck = verifyStamp({
      envelope,
      passportEnvelope,
      agentThumbprint,
      qorhubBin,
    });
    if (!stampCheck.ok) {
      reasons.push(...stampCheck.reasons);
      continue;
    }
    const evidenceDigestValue = envelope.payload.predicate.evidence_digest;
    const evidence = evidenceIndex.get(evidenceDigestValue);
    if (!evidence) {
      continue;
    }
    const corroborated = verifyStamp({
      envelope,
      passportEnvelope,
      agentThumbprint,
      evidence,
      qorhubBin,
    });
    if (!corroborated.ok) {
      reasons.push(...corroborated.reasons);
      continue;
    }

    if (envelope.payload.predicate.evidence_kind === "receipt") {
      const sig = checkEnvelopeSignature({ envelope: evidence }, qorhubBin);
      if (!sig.ok) {
        reasons.push("FAIL_INVALID_SIGNATURE");
        continue;
      }
      usedReceiptDigests.push(evidenceDigestValue);
    } else {
      usedDecisionDigests.push(evidenceDigestValue);
      const intentRow = (evidence.policies || []).find(
        (policy) => policy.id === "intent_reverification"
      );
      if (intentRow && intentRow.result !== "skip") {
        reverificationTotal += 1;
        if (intentRow.result === "pass") reverificationPassed += 1;
      }
    }

    usedStampDigests.push(stampDigest(envelope));
    const verdict = envelope.payload.predicate.verdict;
    if (verdict === "VERIFIED") verifiedReleases += 1;
    else if (verdict === "DRIFT") drift += 1;
    else blocked += 1;
  }

  if (reasons.length > 0) {
    return fail(reasons, [], { schema_version: REPUTATION_SCHEMA_V0 });
  }

  for (const receipt of receiptEnvelopes) {
    const envelope = receipt.envelope || receipt;
    if (!receiptBelongsToAgent(envelope, agentThumbprint)) continue;
    const sig = checkEnvelopeSignature({ envelope }, qorhubBin);
    if (!sig.ok) {
      return fail(["FAIL_INVALID_SIGNATURE"], [], {
        schema_version: REPUTATION_SCHEMA_V0,
      });
    }
    const digest = receiptDigest(envelope);
    if (isTaintedRecord(extractTaintRecord(envelope.payload))) {
      taintedReceipts.add(digest);
    }
    if (!usedReceiptDigests.includes(digest)) usedReceiptDigests.push(digest);
  }

  const summary = {
    schema_version: REPUTATION_SCHEMA_V0,
    agent_thumbprint: agentThumbprint,
    passport_digest: passport,
    verified_releases: verifiedReleases,
    blocked,
    drift,
    independent_reverification: {
      passed: reverificationPassed,
      total: reverificationTotal,
      rate: reverificationTotal === 0 ? null : reverificationPassed / reverificationTotal,
    },
    taint_exposure_count: taintedReceipts.size,
    evidence: {
      passport_digest: passport,
      stamp_digests: Array.from(new Set(usedStampDigests)).sort(),
      receipt_digests: Array.from(new Set(usedReceiptDigests)).sort(),
      gate_decision_digests: Array.from(new Set(usedDecisionDigests)).sort(),
    },
  };
  return ok({ summary });
}

export function principalAllowed(policy, passportPayload) {
  const predicate = passportPayload?.predicate || {};
  const seat = predicate.principal_seat;
  const thumbprint = predicate.principal_thumbprint;
  const pools = [policy?.principals, policy?.delegators, policy?.seats];
  for (const pool of pools) {
    if (!pool || !seat || !pool[seat]) continue;
    const rule = pool[seat];
    if (rule.key_thumbprint !== thumbprint) continue;
    if (
      !rule.roles ||
      rule.roles.includes("principal") ||
      rule.roles.includes("human") ||
      rule.roles.includes("delegator")
    ) {
      return true;
    }
  }
  return false;
}

export function loadCapabilityEntries(opts = {}) {
  if (opts.capabilityFile) {
    return [{ source: opts.capabilityFile, envelope: loadEnvelope(opts.capabilityFile) }];
  }
  return loadCapabilities(opts);
}
