import fs from "node:fs";
import path from "node:path";
import { canonicalJson, computeKeyThumbprint, sha256Hex } from "./canonical.mjs";
import {
  computeWorktreeSnapshot,
  readFileFromGitRef,
  readReceiptsFromDir,
  readReceiptsFromGitRefs,
} from "./git-snapshot.mjs";
import { qorhubCheck } from "./qorhub-cli.mjs";

export const STATUS_PASS = "CRYPTOGRAPHIC_CHAIN_VALID_UNANCHORED";
export const STATUS_BLOCK = "FAIL_CLOSED_BLOCK";

function loadPolicy(cwd, opts) {
  let raw = null;
  let source = null;

  if (opts.policyRef) {
    const relPath = opts.policyRelPath || ".qorhub/sod-policy.json";
    source = `${opts.policyRef}:${relPath}`;
    raw = readFileFromGitRef(cwd, opts.policyRef, relPath);
  } else {
    const filePath = opts.policyFile
      ? path.resolve(cwd, opts.policyFile)
      : path.join(cwd, ".qorhub", "sod-policy.json");
    source = filePath;
    if (fs.existsSync(filePath)) {
      raw = fs.readFileSync(filePath, "utf8");
    }
  }

  if (!raw) {
    return { ok: false, source, error: "Policy file not found" };
  }

  try {
    const parsed = JSON.parse(raw);
    if (
      !parsed ||
      typeof parsed !== "object" ||
      parsed.schema_version !== "qorhub-openfactory/sod-policy/v1" ||
      !parsed.seats ||
      typeof parsed.seats !== "object"
    ) {
      return { ok: false, source, error: "Malformed sod-policy.json schema" };
    }
    return { ok: true, source, policy: parsed };
  } catch (err) {
    return { ok: false, source, error: `Invalid JSON: ${err.message}` };
  }
}

function selectLatestReceipt(entries, role, target) {
  const matchingRole = entries
    .filter((e) => e.envelope && e.envelope.payload && e.envelope.payload.role === role)
    .sort((a, b) =>
      String(b.envelope.payload.timestamp_utc || "").localeCompare(
        String(a.envelope.payload.timestamp_utc || "")
      )
    );

  if (matchingRole.length === 0) return null;

  // Prefer exact head_sha + tree_sha256 match
  const exact = matchingRole.find(
    (e) =>
      e.envelope.payload.head_sha === target.head_sha &&
      e.envelope.payload.tree_sha256 === target.tree_sha256
  );
  if (exact) return exact;

  // Next prefer head_sha match (reveals post-review tree drift)
  const headMatch = matchingRole.find(
    (e) => e.envelope.payload.head_sha === target.head_sha
  );
  if (headMatch) return headMatch;

  // Fallback to latest receipt for that role
  return matchingRole[0];
}

function checkEnvelopeSignature(entry, qorhubBin) {
  const env = entry.envelope;
  if (!env || !env.payload || !env.signature) {
    return { ok: false, reason: "FAIL_INVALID_SIGNATURE", thumbprint: null };
  }
  const { public_key_b64, key_thumbprint, signature_b64, algorithm } = env.signature;
  if (algorithm !== "ml-dsa-65" || !public_key_b64 || !signature_b64) {
    return { ok: false, reason: "FAIL_INVALID_SIGNATURE", thumbprint: null };
  }
  const recomputedThumbprint = computeKeyThumbprint(public_key_b64);
  if (
    recomputedThumbprint !== key_thumbprint ||
    recomputedThumbprint !== env.payload.signer_thumbprint
  ) {
    return { ok: false, reason: "FAIL_INVALID_SIGNATURE", thumbprint: recomputedThumbprint };
  }
  const payloadBytes = Buffer.from(canonicalJson(env.payload), "utf8");
  const res = qorhubCheck(payloadBytes, public_key_b64, signature_b64, { qorhubBin });
  return {
    ok: res.valid === true,
    reason: res.valid === true ? null : "FAIL_INVALID_SIGNATURE",
    thumbprint: recomputedThumbprint,
  };
}

export function evaluateGate(opts = {}) {
  const cwd = opts.cwd || process.cwd();
  const reasonCodes = new Set();
  const checks = {
    builder_receipt_valid: false,
    reviewer_receipt_valid: false,
    distinct_signers: false,
    handover_receipt_consistency: false,
    policy_seats_allowed: false,
  };

  const target = computeWorktreeSnapshot(cwd);
  const policyRes = loadPolicy(cwd, opts);
  if (!policyRes.ok) {
    reasonCodes.add("FAIL_POLICY_MISSING_OR_INVALID");
  }

  const allEntries = opts.receiptsDir
    ? readReceiptsFromDir(opts.receiptsDir)
    : readReceiptsFromGitRefs(cwd);

  const builderEntry = selectLatestReceipt(allEntries, "builder", target);
  const reviewerEntry = selectLatestReceipt(allEntries, "reviewer", target);

  let builderThumbprint = null;
  let reviewerThumbprint = null;

  // Check 1: builder_receipt_valid
  if (!builderEntry) {
    reasonCodes.add("FAIL_MISSING_BUILDER_RECEIPT");
  } else {
    const sigRes = checkEnvelopeSignature(builderEntry, opts.qorhubBin);
    builderThumbprint = sigRes.thumbprint;
    if (!sigRes.ok) {
      reasonCodes.add("FAIL_INVALID_SIGNATURE");
    }
    const p = builderEntry.envelope.payload;
    const headOk = p.head_sha === target.head_sha;
    const treeOk = p.tree_sha256 === target.tree_sha256;
    if (!headOk) {
      reasonCodes.add("FAIL_BUILDER_HEAD_MISMATCH");
    }
    if (!treeOk) {
      reasonCodes.add("FAIL_TREE_DRIFT_AFTER_BUILD");
    }
    if (sigRes.ok && headOk && treeOk) {
      checks.builder_receipt_valid = true;
    }
  }

  // Check 2: reviewer_receipt_valid
  if (!reviewerEntry) {
    reasonCodes.add("FAIL_MISSING_REVIEWER_RECEIPT");
  } else {
    const sigRes = checkEnvelopeSignature(reviewerEntry, opts.qorhubBin);
    reviewerThumbprint = sigRes.thumbprint;
    if (!sigRes.ok) {
      reasonCodes.add("FAIL_INVALID_SIGNATURE");
    }
    const p = reviewerEntry.envelope.payload;
    const headOk = p.head_sha === target.head_sha;
    const treeOk = p.tree_sha256 === target.tree_sha256;
    const verdictOk = p.verdict === "ready";
    if (!headOk) {
      reasonCodes.add("FAIL_REVIEWER_HEAD_MISMATCH");
    }
    if (!treeOk) {
      reasonCodes.add("FAIL_TREE_DRIFT_AFTER_REVIEW");
    }
    if (!verdictOk) {
      reasonCodes.add("FAIL_REVIEWER_VERDICT_NOT_READY");
    }
    if (sigRes.ok && headOk && treeOk && verdictOk) {
      checks.reviewer_receipt_valid = true;
    }
  }

  // Check 3: distinct_signers
  if (builderThumbprint && reviewerThumbprint) {
    if (builderThumbprint === reviewerThumbprint) {
      reasonCodes.add("FAIL_SELF_APPROVAL_SAME_SIGNER");
    } else {
      checks.distinct_signers = true;
    }
  }

  // Check 4: handover_receipt_consistency
  if (builderEntry && reviewerEntry) {
    const bEnv = builderEntry.envelope;
    const rEnv = reviewerEntry.envelope;
    const bOk =
      typeof bEnv.handover_text === "string" &&
      sha256Hex(bEnv.handover_text) === bEnv.payload.handover_sha256;
    const rOk =
      typeof rEnv.handover_text === "string" &&
      sha256Hex(rEnv.handover_text) === rEnv.payload.handover_sha256;
    if (bOk && rOk) {
      checks.handover_receipt_consistency = true;
    } else {
      reasonCodes.add("FAIL_HANDOVER_MISMATCH");
    }
  }

  // Check 5: policy_seats_allowed
  if (policyRes.ok && builderEntry && reviewerEntry && builderThumbprint && reviewerThumbprint) {
    const seats = policyRes.policy.seats;
    const bSeat = builderEntry.envelope.payload.seat;
    const rSeat = reviewerEntry.envelope.payload.seat;
    const bRule = seats[bSeat];
    const rRule = seats[rSeat];

    const bAllowed =
      bRule &&
      Array.isArray(bRule.roles) &&
      bRule.roles.includes("builder") &&
      bRule.key_thumbprint === builderThumbprint;

    const rAllowed =
      rRule &&
      Array.isArray(rRule.roles) &&
      rRule.roles.includes("reviewer") &&
      rRule.key_thumbprint === reviewerThumbprint;

    if (bAllowed && rAllowed) {
      checks.policy_seats_allowed = true;
    } else {
      reasonCodes.add("FAIL_POLICY_SEAT_OR_KEY_NOT_ALLOWED");
    }
  }

  const allPassed =
    Object.values(checks).every((v) => v === true) && reasonCodes.size === 0;

  return {
    status: allPassed ? STATUS_PASS : STATUS_BLOCK,
    verdict: allPassed ? "ready" : "not ready",
    exit_code: allPassed ? 0 : 1,
    reason_codes: Array.from(reasonCodes),
    head_sha: target.head_sha,
    tree_sha256: target.tree_sha256,
    policy_source: policyRes.source,
    checks,
    builder: builderEntry
      ? {
          source: builderEntry.source,
          seat: builderEntry.envelope.payload.seat,
          run_id: builderEntry.envelope.payload.run_id,
          key_thumbprint: builderThumbprint,
          head_sha: builderEntry.envelope.payload.head_sha,
          tree_sha256: builderEntry.envelope.payload.tree_sha256,
        }
      : null,
    reviewer: reviewerEntry
      ? {
          source: reviewerEntry.source,
          seat: reviewerEntry.envelope.payload.seat,
          run_id: reviewerEntry.envelope.payload.run_id,
          key_thumbprint: reviewerThumbprint,
          verdict: reviewerEntry.envelope.payload.verdict,
          head_sha: reviewerEntry.envelope.payload.head_sha,
          tree_sha256: reviewerEntry.envelope.payload.tree_sha256,
        }
      : null,
  };
}
