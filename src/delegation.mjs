import crypto from "node:crypto";
import { canonicalJson, sha256Hex } from "./canonical.mjs";
import {
  readCapabilitiesFromGitRefs,
  readReceiptsFromDir,
  readReceiptsFromGitRefs,
  writeCapabilityToGitRef,
  writeReceiptToDir,
} from "./git-snapshot.mjs";
import { loadSeatKey } from "./key-store.mjs";
import { checkEnvelopeSignature, receiptDigest, signPayload } from "./receipt.mjs";

export const CAPABILITY_SCHEMA_V1 = "qorhub-openfactory/capability/v1";

export function capabilityDigest(envelope) {
  return receiptDigest(envelope);
}

export function normalizePathPattern(pattern) {
  return String(pattern || "")
    .replace(/\\/g, "/")
    .replace(/^\.\//, "")
    .replace(/\/+$/, "");
}

export function pathAllowed(allowedPaths, candidate) {
  const path = normalizePathPattern(candidate);
  const patterns = (allowedPaths || []).map(normalizePathPattern);
  if (patterns.includes("*") || patterns.includes("**")) return true;
  for (const pattern of patterns) {
    if (pattern === path) return true;
    if (pattern.endsWith("/**")) {
      const prefix = pattern.slice(0, -3);
      if (path === prefix || path.startsWith(`${prefix}/`)) return true;
    }
  }
  return false;
}

export function patternCoveredBy(parentPaths, childPattern) {
  const child = normalizePathPattern(childPattern);
  if (child === "*" || child === "**") {
    const parents = (parentPaths || []).map(normalizePathPattern);
    return parents.includes("*") || parents.includes("**");
  }
  if (child.endsWith("/**")) {
    const prefix = child.slice(0, -3);
    return (
      pathAllowed(parentPaths, prefix) &&
      ((parentPaths || []).map(normalizePathPattern).includes("**") ||
        (parentPaths || []).map(normalizePathPattern).includes("*") ||
        (parentPaths || [])
          .map(normalizePathPattern)
          .some((parent) => parent === child || parent === `${prefix}/**` || parent.endsWith("/**") && (prefix === parent.slice(0, -3) || prefix.startsWith(`${parent.slice(0, -3)}/`))))
    );
  }
  return pathAllowed(parentPaths, child);
}

export function isSubsetList(child, parent) {
  const parentSet = new Set((parent || []).map((v) => String(v)));
  if (parentSet.has("*")) return true;
  return (child || []).every((item) => parentSet.has(String(item)));
}

export function isAttenuation(child, parent) {
  if (!child || !parent) return false;
  const pathsOk = (child.allowed_paths || []).every((pattern) =>
    patternCoveredBy(parent.allowed_paths, pattern)
  );
  const actionsOk = isSubsetList(child.allowed_actions, parent.allowed_actions);
  const toolsOk = isSubsetList(child.allowed_tools, parent.allowed_tools);
  const childExp = Date.parse(child.expires_utc);
  const parentExp = Date.parse(parent.expires_utc);
  const expiryOk =
    Number.isFinite(childExp) && Number.isFinite(parentExp) && childExp <= parentExp;
  return pathsOk && actionsOk && toolsOk && expiryOk;
}

export function isExpired(capability, nowMs) {
  const exp = Date.parse(capability.expires_utc);
  if (!Number.isFinite(exp)) return true;
  if (capability.not_before_utc) {
    const nbf = Date.parse(capability.not_before_utc);
    if (Number.isFinite(nbf) && nowMs < nbf) return true;
  }
  return nowMs > exp;
}

function splitCsv(value) {
  if (Array.isArray(value)) return value.map(String);
  if (!value) return [];
  return String(value)
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
}

export function issueCapability(opts) {
  const issuerSeat = opts.issuerSeat;
  const subjectSeat = opts.subjectSeat;
  const issuerKey = loadSeatKey(issuerSeat, opts.keyDir);
  const subjectKey = loadSeatKey(subjectSeat, opts.keyDir);
  const now = opts.now || new Date();
  const payload = {
    schema_version: CAPABILITY_SCHEMA_V1,
    capability_id:
      opts.capabilityId || `cap-${Date.now()}-${crypto.randomBytes(3).toString("hex")}`,
    issuer_seat: issuerSeat,
    issuer_thumbprint: issuerKey.key_thumbprint,
    signer_thumbprint: issuerKey.key_thumbprint,
    subject_seat: subjectSeat,
    subject_thumbprint: subjectKey.key_thumbprint,
    allowed_paths: splitCsv(opts.paths),
    allowed_actions: splitCsv(opts.actions),
    allowed_tools: splitCsv(opts.tools),
    expires_utc: opts.expiresUtc,
    parent_capability_digest: opts.parentDigest || null,
    intent_digest: opts.intentDigest || null,
    nonce: crypto.randomBytes(8).toString("hex"),
    timestamp_utc: now.toISOString(),
  };
  if (opts.notBeforeUtc) payload.not_before_utc = opts.notBeforeUtc;

  if (!payload.expires_utc || !Number.isFinite(Date.parse(payload.expires_utc))) {
    throw new Error("Capability requires a valid --expires UTC timestamp");
  }
  if (payload.allowed_paths.length === 0 || payload.allowed_actions.length === 0) {
    throw new Error("Capability requires --paths and --actions");
  }

  if (opts.parentEnvelope) {
    const parent = opts.parentEnvelope.payload;
    if (!isAttenuation(payload, parent)) {
      throw new Error("Refusing to issue a widened capability: child is not a subset of parent");
    }
    if (parent.subject_thumbprint !== issuerKey.key_thumbprint) {
      throw new Error("Only the parent subject may attenuate and delegate a capability");
    }
    payload.parent_capability_digest = capabilityDigest(opts.parentEnvelope);
  }

  const envelope = signPayload(payload, issuerKey, { qorhubBin: opts.qorhubBin });
  const filename = `${payload.capability_id}.json`;
  let storage;
  if (opts.capabilitiesDir) {
    storage = writeReceiptToDir(opts.capabilitiesDir, subjectSeat, filename, envelope);
  } else {
    storage = writeCapabilityToGitRef(opts.cwd || process.cwd(), subjectSeat, filename, envelope);
  }
  return { envelope, storage, digest: capabilityDigest(envelope) };
}

function capabilityEntries(entries) {
  return (entries || []).filter(
    (entry) => entry?.envelope?.payload?.schema_version === CAPABILITY_SCHEMA_V1
  );
}

export function loadCapabilities(opts) {
  if (opts.capabilitiesDir) return readReceiptsFromDir(opts.capabilitiesDir);
  const cwd = opts.cwd || process.cwd();
  const fromCaps = capabilityEntries(readCapabilitiesFromGitRefs(cwd));
  const fromReceipts = opts.receiptsDir
    ? capabilityEntries(readReceiptsFromDir(opts.receiptsDir))
    : capabilityEntries(readReceiptsFromGitRefs(cwd));
  const seen = new Set();
  const merged = [];
  for (const entry of [...fromCaps, ...fromReceipts]) {
    const digest = capabilityDigest(entry.envelope);
    if (seen.has(digest)) continue;
    seen.add(digest);
    merged.push(entry);
  }
  return merged;
}

export function indexCapabilities(entries) {
  const byDigest = new Map();
  for (const entry of entries) {
    if (!entry?.envelope?.payload) continue;
    if (entry.envelope.payload.schema_version !== CAPABILITY_SCHEMA_V1) continue;
    byDigest.set(capabilityDigest(entry.envelope), entry);
  }
  return byDigest;
}

export function findCapabilityForSeat(entries, seat, thumbprint, nowMs) {
  const matching = entries
    .filter((e) => e.envelope?.payload?.schema_version === CAPABILITY_SCHEMA_V1)
    .filter((e) => e.envelope.payload.subject_seat === seat)
    .filter((e) => !thumbprint || e.envelope.payload.subject_thumbprint === thumbprint)
    .sort((a, b) =>
      String(b.envelope.payload.timestamp_utc || "").localeCompare(
        String(a.envelope.payload.timestamp_utc || "")
      )
    );
  const live = matching.find((e) => !isExpired(e.envelope.payload, nowMs));
  return live || matching[0] || null;
}

export function verifyCapabilityChain({
  leafEntry,
  byDigest,
  policy,
  qorhubBin,
  nowMs,
}) {
  const reasons = [];
  const missing = [];
  const chain = [];
  if (!leafEntry) {
    return {
      ok: false,
      reasons: ["FAIL_DELEGATION_MISSING"],
      missing: ["capability"],
      chain,
    };
  }

  let current = leafEntry;
  const seen = new Set();
  while (current) {
    const digest = capabilityDigest(current.envelope);
    if (seen.has(digest)) {
      reasons.push("FAIL_DELEGATION_CHAIN_BROKEN");
      break;
    }
    seen.add(digest);
    const sig = checkEnvelopeSignature(current, qorhubBin);
    if (!sig.ok) reasons.push("FAIL_INVALID_SIGNATURE");
    const payload = current.envelope.payload;
    if (payload.schema_version !== CAPABILITY_SCHEMA_V1) {
      reasons.push("FAIL_DELEGATION_CHAIN_BROKEN");
    }
    if (isExpired(payload, nowMs)) reasons.push("FAIL_DELEGATION_EXPIRED");
    chain.push({
      digest,
      issuer_seat: payload.issuer_seat,
      subject_seat: payload.subject_seat,
      allowed_paths: payload.allowed_paths,
      allowed_actions: payload.allowed_actions,
      allowed_tools: payload.allowed_tools,
      expires_utc: payload.expires_utc,
      parent_capability_digest: payload.parent_capability_digest,
    });

    if (!payload.parent_capability_digest) {
      const delegators = policy?.delegators || {};
      const seats = policy?.seats || {};
      const issuerRule = delegators[payload.issuer_seat] || seats[payload.issuer_seat];
      const authorized =
        issuerRule &&
        issuerRule.key_thumbprint === payload.issuer_thumbprint &&
        (!issuerRule.roles ||
          issuerRule.roles.includes("delegator") ||
          issuerRule.roles.includes("human"));
      if (!authorized) {
        reasons.push("FAIL_DELEGATION_ISSUER_NOT_ALLOWED");
        missing.push("authorized_delegator");
      }
      break;
    }

    const parent = byDigest.get(payload.parent_capability_digest);
    if (!parent) {
      reasons.push("FAIL_DELEGATION_CHAIN_BROKEN");
      missing.push("parent_capability");
      break;
    }
    if (parent.envelope.payload.subject_thumbprint !== payload.issuer_thumbprint) {
      reasons.push("FAIL_DELEGATION_CHAIN_BROKEN");
    }
    if (!isAttenuation(payload, parent.envelope.payload)) {
      reasons.push("FAIL_DELEGATION_WIDENED");
    }
    current = parent;
  }

  return {
    ok: reasons.length === 0,
    reasons: Array.from(new Set(reasons)),
    missing: Array.from(new Set(missing)),
    chain,
    leaf: leafEntry.envelope.payload,
  };
}

export function actionsWithinCapability(actions, tools, capability) {
  const reasons = [];
  for (const action of actions || []) {
    if (!(capability.allowed_actions || []).includes(action.action) &&
        !(capability.allowed_actions || []).includes("*")) {
      reasons.push("FAIL_ACTION_OUTSIDE_DELEGATION");
    }
    if (action.path && !pathAllowed(capability.allowed_paths, action.path)) {
      reasons.push("FAIL_ACTION_OUTSIDE_DELEGATION");
    }
  }
  for (const tool of tools || []) {
    if (
      !(capability.allowed_tools || []).includes(tool) &&
      !(capability.allowed_tools || []).includes("*")
    ) {
      reasons.push("FAIL_ACTION_OUTSIDE_DELEGATION");
    }
  }
  return Array.from(new Set(reasons));
}

export function extractDelegation(payload) {
  return payload?.predicate?.delegation || payload?.delegation || null;
}

export function digestCanonical(value) {
  return sha256Hex(canonicalJson(value));
}
