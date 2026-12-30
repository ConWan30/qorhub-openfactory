import { sha256Hex } from "./canonical.mjs";
import { receiptDigest } from "./receipt.mjs";

export const TAINT_SCHEMA_V1 = "qorhub-openfactory/taint/v1";
export const TAINT_SOURCE_TYPES = new Set([
  "web",
  "issue_comment",
  "pr_comment",
  "mcp_tool",
  "third_party",
  "other",
]);

const SHA256_HEX = /^[0-9a-f]{64}$/;

export function normalizeTaintSource(raw) {
  if (!raw || typeof raw !== "object") return null;
  const type = String(raw.type || "").trim().toLowerCase();
  const digest = String(raw.digest_sha256 || raw.digest || "")
    .trim()
    .toLowerCase();
  if (!TAINT_SOURCE_TYPES.has(type) || !SHA256_HEX.test(digest)) {
    return null;
  }
  const source = { type, digest_sha256: digest };
  if (raw.uri) source.uri = String(raw.uri);
  if (raw.label) source.label = String(raw.label);
  return source;
}

export function parseUntrustedSourceFlag(value) {
  if (!value) return null;
  if (typeof value === "object") return normalizeTaintSource(value);
  const parts = String(value)
    .split(",")
    .map((p) => p.trim())
    .filter(Boolean);
  const parsed = {};
  for (const part of parts) {
    const eq = part.indexOf("=");
    if (eq === -1) continue;
    parsed[part.slice(0, eq).trim()] = part.slice(eq + 1).trim();
  }
  if (parsed.digest && !parsed.digest_sha256) {
    parsed.digest_sha256 = parsed.digest;
  }
  if (parsed.content && !parsed.digest_sha256) {
    parsed.digest_sha256 = sha256Hex(parsed.content);
  }
  return normalizeTaintSource(parsed);
}

export function extractTaintRecord(payload) {
  if (!payload || typeof payload !== "object") return null;
  const raw = payload.predicate?.taint || payload.taint || null;
  if (!raw || typeof raw !== "object") return null;
  const sources = Array.isArray(raw.sources)
    ? raw.sources.map(normalizeTaintSource).filter(Boolean)
    : [];
  const inherited = Array.isArray(raw.inherited_from)
    ? raw.inherited_from.map((d) => String(d).toLowerCase()).filter((d) => SHA256_HEX.test(d))
    : [];
  return {
    schema_version: raw.schema_version || TAINT_SCHEMA_V1,
    consumed_untrusted_input:
      raw.consumed_untrusted_input === true || sources.length > 0,
    sources,
    inherited_from: inherited,
  };
}

export function buildTaintRecord({ sources = [], inheritedFrom = [] } = {}) {
  const normalizedSources = sources.map(normalizeTaintSource).filter(Boolean);
  const inherited = inheritedFrom
    .map((d) => String(d).toLowerCase())
    .filter((d) => SHA256_HEX.test(d));
  return {
    schema_version: TAINT_SCHEMA_V1,
    consumed_untrusted_input: normalizedSources.length > 0,
    sources: normalizedSources,
    inherited_from: inherited,
  };
}

export function isTaintedRecord(record) {
  if (!record) return false;
  return (
    record.consumed_untrusted_input === true ||
    (record.sources && record.sources.length > 0) ||
    (record.inherited_from && record.inherited_from.length > 0)
  );
}

export function collectInheritedDigests(entries) {
  return entries
    .filter(Boolean)
    .map((entry) => receiptDigest(entry.envelope))
    .filter(Boolean);
}

export function normalizeTaintPolicy(raw) {
  const nested = raw && typeof raw.taint_policy === "object" ? raw.taint_policy : null;
  const disabled = {
    enabled: false,
    require_disclosure: false,
    require_extra_review_when_tainted: false,
    require_human_approval_when_tainted: false,
    require_model_diverse_review_when_tainted: false,
  };
  if (!nested || nested.enabled === false) {
    return disabled;
  }
  return {
    enabled: true,
    require_disclosure: nested.require_disclosure !== false,
    require_extra_review_when_tainted:
      nested.require_extra_review_when_tainted === true,
    require_human_approval_when_tainted:
      nested.require_human_approval_when_tainted === true,
    require_model_diverse_review_when_tainted:
      nested.require_model_diverse_review_when_tainted === true,
  };
}

export function evaluateTaint({
  policy,
  builderEntry,
  reviewerEntry,
  independentReviewerEntry,
  approverEntry,
  builderIdentity,
  reviewerIdentity,
}) {
  const taintPolicy = normalizeTaintPolicy(policy || {});
  const details = {
    policy: taintPolicy,
    builder: extractTaintRecord(builderEntry?.envelope?.payload),
    reviewer: extractTaintRecord(reviewerEntry?.envelope?.payload),
    independent_reviewer: extractTaintRecord(
      independentReviewerEntry?.envelope?.payload
    ),
    effective_tainted: false,
    sources: [],
  };

  if (!taintPolicy.enabled) {
    return {
      ok: true,
      skipped: true,
      reasons: [],
      missing: [],
      details,
    };
  }

  const reasons = [];
  const missing = [];
  const records = [
    ["builder", builderEntry, details.builder],
    ["reviewer", reviewerEntry, details.reviewer],
  ];

  if (taintPolicy.require_disclosure) {
    for (const [role, entry, record] of records) {
      if (entry && !record) {
        reasons.push("FAIL_TAINT_RECORD_MISSING");
        missing.push(`${role}.predicate.taint`);
      }
    }
  }

  const builderTainted = isTaintedRecord(details.builder);
  const reviewerTainted = isTaintedRecord(details.reviewer);
  const inheritedByReviewer =
    builderEntry &&
    details.reviewer &&
    details.reviewer.inherited_from.includes(receiptDigest(builderEntry.envelope));

  // Gate-side propagation: tainted builder work stays tainted even if a later
  // receipt tries to wash the label by omitting inherited_from.
  const effectiveTainted = builderTainted || reviewerTainted || inheritedByReviewer;
  details.effective_tainted = Boolean(effectiveTainted);
  details.sources = [
    ...(details.builder?.sources || []),
    ...(details.reviewer?.sources || []),
  ];

  if (builderTainted && details.reviewer && !inheritedByReviewer) {
    reasons.push("FAIL_TAINT_PROPAGATION_BROKEN");
    missing.push("reviewer.predicate.taint.inherited_from");
  }

  if (!effectiveTainted) {
    return {
      ok: reasons.length === 0,
      skipped: false,
      reasons: Array.from(new Set(reasons)),
      missing: Array.from(new Set(missing)),
      details,
    };
  }

  if (taintPolicy.require_extra_review_when_tainted) {
    if (!independentReviewerEntry) {
      reasons.push("FAIL_TAINTED_WORK_REQUIRES_EXTRA_REVIEW");
      missing.push("independent_reviewer_receipt");
    }
  }

  if (taintPolicy.require_human_approval_when_tainted) {
    if (!approverEntry) {
      reasons.push("FAIL_TAINTED_WORK_REQUIRES_HUMAN_APPROVAL");
      missing.push("approver_receipt");
    }
  }

  if (taintPolicy.require_model_diverse_review_when_tainted) {
    if (!builderIdentity || !reviewerIdentity) {
      reasons.push("FAIL_MODEL_IDENTITY_MISSING");
      missing.push("builder_or_reviewer.predicate.model");
    } else if (builderIdentity.family === reviewerIdentity.family) {
      reasons.push("FAIL_TAINTED_WORK_REQUIRES_MODEL_DIVERSE_REVIEW");
    }
  }

  if (
    !taintPolicy.require_extra_review_when_tainted &&
    !taintPolicy.require_human_approval_when_tainted &&
    !taintPolicy.require_model_diverse_review_when_tainted
  ) {
    reasons.push("FAIL_TAINTED_WORK_POLICY_UNDERSPECIFIED");
    missing.push("taint_policy.stricter_gating");
  }

  return {
    ok: reasons.length === 0,
    skipped: false,
    reasons: Array.from(new Set(reasons)),
    missing: Array.from(new Set(missing)),
    details,
  };
}
