import { sha256Hex } from "./canonical.mjs";
import {
  computeWorktreeSnapshot,
  readReceiptsFromDir,
  readReceiptsFromGitRefs,
  writeReceiptToDir,
} from "./git-snapshot.mjs";
import { evaluateModelDiversity } from "./model-diversity.mjs";
import { loadPolicy, seatAllowsRole, seatRule } from "./policy.mjs";
import {
  checkEnvelopeSignature,
  extractModelIdentity,
  isSupportedReceiptSchema,
} from "./receipt.mjs";
import { evaluateTaint } from "./taint.mjs";
import {
  actionsWithinCapability,
  extractDelegation,
  findCapabilityForSeat,
  indexCapabilities,
  loadCapabilities,
  verifyCapabilityChain,
} from "./delegation.mjs";
import {
  extractIntentBinding,
  loadIntent,
  resultsMatch,
  runAcceptanceChecks,
} from "./intent.mjs";
import {
  findPassportForSeat,
  issueStamp,
  loadPassports,
  principalAllowed,
  verifyPassport,
} from "./passport.mjs";
import { evaluateTestIntegrity } from "./test-integrity.mjs";
import {
  applyFactoryPresetToPolicy,
  evaluateFactoryPreset,
  readOpenFactoryLayout,
} from "./openfactory-preset.mjs";

export const STATUS_PASS = "CRYPTOGRAPHIC_CHAIN_VALID_UNANCHORED";
export const STATUS_BLOCK = "FAIL_CLOSED_BLOCK";

function selectLatestReceipt(entries, role, target) {
  const matchingRole = entries
    .filter((e) => e.envelope && e.envelope.payload && e.envelope.payload.role === role)
    .sort((a, b) =>
      String(b.envelope.payload.timestamp_utc || "").localeCompare(
        String(a.envelope.payload.timestamp_utc || "")
      )
    );

  if (matchingRole.length === 0) return null;

  const exact = matchingRole.find(
    (e) =>
      e.envelope.payload.head_sha === target.head_sha &&
      e.envelope.payload.tree_sha256 === target.tree_sha256
  );
  if (exact) return exact;

  const headMatch = matchingRole.find(
    (e) => e.envelope.payload.head_sha === target.head_sha
  );
  if (headMatch) return headMatch;

  return matchingRole[0];
}

function summarizeReceipt(entry, thumbprint) {
  if (!entry) return null;
  const payload = entry.envelope.payload;
  return {
    source: entry.source,
    seat: payload.seat,
    run_id: payload.run_id,
    role: payload.role,
    key_thumbprint: thumbprint,
    verdict: payload.verdict,
    head_sha: payload.head_sha,
    tree_sha256: payload.tree_sha256,
    schema_version: payload.schema_version,
    model: extractModelIdentity(payload),
  };
}

function addPolicy(policies, id, result, reason, extra = {}) {
  policies.push({
    id,
    result,
    reason: reason || null,
    missing: extra.missing || [],
    details: extra.details || null,
  });
}

function evaluateSignedRole({
  entry,
  role,
  target,
  qorhubBin,
  requireReadyVerdict,
  missingCode,
  headMismatchCode,
  treeDriftCode,
  verdictFailCode = "FAIL_REVIEWER_VERDICT_NOT_READY",
}) {
  const reasons = [];
  if (!entry) {
    reasons.push(missingCode);
    return { ok: false, thumbprint: null, reasons, signatureOk: false };
  }

  const sigRes = checkEnvelopeSignature(entry, qorhubBin);
  if (!sigRes.ok) reasons.push("FAIL_INVALID_SIGNATURE");

  const p = entry.envelope.payload;
  if (p.schema_version && !isSupportedReceiptSchema(p.schema_version)) {
    reasons.push("FAIL_UNSUPPORTED_RECEIPT_SCHEMA");
  }
  const headOk = p.head_sha === target.head_sha;
  const treeOk = p.tree_sha256 === target.tree_sha256;
  if (!headOk) reasons.push(headMismatchCode);
  if (!treeOk) reasons.push(treeDriftCode);

  let verdictOk = true;
  if (requireReadyVerdict) {
    verdictOk = p.verdict === "ready";
    if (!verdictOk) reasons.push(verdictFailCode);
  }

  return {
    ok: sigRes.ok && headOk && treeOk && verdictOk && reasons.length === 0,
    thumbprint: sigRes.thumbprint,
    reasons,
    signatureOk: sigRes.ok,
    role,
  };
}

export function evaluateGate(opts = {}) {
  const cwd = opts.cwd || process.cwd();
  const reasonCodes = new Set();
  const policies = [];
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

  let factoryLayout = null;
  if (opts.factoryDir) {
    factoryLayout = readOpenFactoryLayout({
      cwd,
      factoryDir: opts.factoryDir,
      policyRef: opts.policyRef,
    });
    if (factoryLayout.ok && policyRes.ok && opts.workflow) {
      const applied = applyFactoryPresetToPolicy(policyRes.policy, {
        workflow: opts.workflow,
        layout: factoryLayout,
        requireModelDiversity: opts.requireModelDiversity === true,
      });
      if (applied.ok) policyRes.policy = applied.policy;
    }
  }

  const allEntries = opts.receiptsDir
    ? readReceiptsFromDir(opts.receiptsDir)
    : readReceiptsFromGitRefs(cwd);

  const builderEntry = selectLatestReceipt(allEntries, "builder", target);
  const reviewerEntry = selectLatestReceipt(allEntries, "reviewer", target);
  const approverEntry = selectLatestReceipt(allEntries, "approver", target);
  const independentReviewerEntry = selectLatestReceipt(
    allEntries,
    "independent_reviewer",
    target
  );
  const verifierEntry = selectLatestReceipt(allEntries, "verifier", target);

  const builderEval = evaluateSignedRole({
    entry: builderEntry,
    role: "builder",
    target,
    qorhubBin: opts.qorhubBin,
    requireReadyVerdict: false,
    missingCode: "FAIL_MISSING_BUILDER_RECEIPT",
    headMismatchCode: "FAIL_BUILDER_HEAD_MISMATCH",
    treeDriftCode: "FAIL_TREE_DRIFT_AFTER_BUILD",
  });
  for (const code of builderEval.reasons) reasonCodes.add(code);
  checks.builder_receipt_valid = builderEval.ok;
  addPolicy(
    policies,
    "builder_receipt_valid",
    builderEval.ok ? "pass" : "fail",
    builderEval.ok ? "Builder receipt signature and snapshot match" : builderEval.reasons.join(", "),
    { missing: builderEntry ? [] : ["builder_receipt"] }
  );

  const reviewerEval = evaluateSignedRole({
    entry: reviewerEntry,
    role: "reviewer",
    target,
    qorhubBin: opts.qorhubBin,
    requireReadyVerdict: true,
    missingCode: "FAIL_MISSING_REVIEWER_RECEIPT",
    headMismatchCode: "FAIL_REVIEWER_HEAD_MISMATCH",
    treeDriftCode: "FAIL_TREE_DRIFT_AFTER_REVIEW",
  });
  for (const code of reviewerEval.reasons) reasonCodes.add(code);
  checks.reviewer_receipt_valid = reviewerEval.ok;
  addPolicy(
    policies,
    "reviewer_receipt_valid",
    reviewerEval.ok ? "pass" : "fail",
    reviewerEval.ok
      ? "Reviewer receipt signature, snapshot, and ready verdict match"
      : reviewerEval.reasons.join(", "),
    { missing: reviewerEntry ? [] : ["reviewer_receipt"] }
  );

  const builderThumbprint = builderEval.thumbprint;
  const reviewerThumbprint = reviewerEval.thumbprint;

  if (builderThumbprint && reviewerThumbprint) {
    if (builderThumbprint === reviewerThumbprint) {
      reasonCodes.add("FAIL_SELF_APPROVAL_SAME_SIGNER");
      addPolicy(
        policies,
        "distinct_signers",
        "fail",
        "Builder and reviewer receipts were signed by the same key",
        { details: { builder: builderThumbprint, reviewer: reviewerThumbprint } }
      );
    } else {
      checks.distinct_signers = true;
      addPolicy(
        policies,
        "distinct_signers",
        "pass",
        "Builder and reviewer used distinct signing keys"
      );
    }
  } else {
    addPolicy(
      policies,
      "distinct_signers",
      "fail",
      "Cannot compare signers because a required receipt is missing",
      { missing: ["builder_or_reviewer_receipt"] }
    );
  }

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
      addPolicy(
        policies,
        "handover_receipt_consistency",
        "pass",
        "Handover text digests match the signed receipts"
      );
    } else {
      reasonCodes.add("FAIL_HANDOVER_MISMATCH");
      addPolicy(
        policies,
        "handover_receipt_consistency",
        "fail",
        "Handover text does not match the signed digest"
      );
    }
  } else {
    addPolicy(
      policies,
      "handover_receipt_consistency",
      "fail",
      "Cannot check handover consistency without both receipts",
      { missing: ["builder_or_reviewer_receipt"] }
    );
  }

  if (policyRes.ok && builderEntry && reviewerEntry && builderThumbprint && reviewerThumbprint) {
    const seats = policyRes.policy.seats;
    const bSeat = builderEntry.envelope.payload.seat;
    const rSeat = reviewerEntry.envelope.payload.seat;
    const bAllowed = seatAllowsRole(seatRule(policyRes.policy, bSeat) || seats[bSeat], "builder", builderThumbprint);
    const rAllowed = seatAllowsRole(seatRule(policyRes.policy, rSeat) || seats[rSeat], "reviewer", reviewerThumbprint);

    if (bAllowed && rAllowed) {
      checks.policy_seats_allowed = true;
      addPolicy(
        policies,
        "policy_seats_allowed",
        "pass",
        "Builder and reviewer seats and keys are authorized by policy"
      );
    } else {
      reasonCodes.add("FAIL_POLICY_SEAT_OR_KEY_NOT_ALLOWED");
      addPolicy(
        policies,
        "policy_seats_allowed",
        "fail",
        "A seat, role, or key thumbprint is not authorized by policy"
      );
    }
  } else {
    addPolicy(
      policies,
      "policy_seats_allowed",
      "fail",
      policyRes.ok
        ? "Cannot check seat authorization without valid builder and reviewer receipts"
        : policyRes.error,
      { missing: policyRes.ok ? ["builder_or_reviewer_receipt"] : ["policy"] }
    );
  }

  const diversity = evaluateModelDiversity({
    policy: policyRes.ok ? policyRes.policy : null,
    builderEntry,
    reviewerEntry,
    approverEntry,
  });
  if (!diversity.skipped) {
    checks.model_diversity = diversity.ok;
    for (const code of diversity.reasons) reasonCodes.add(code);
    addPolicy(
      policies,
      "model_diversity",
      diversity.ok ? "pass" : "fail",
      diversity.ok
        ? "Reviewer model identity is diverse from the builder as required"
        : diversity.reasons.join(", "),
      { missing: diversity.missing, details: diversity.details }
    );
  } else {
    addPolicy(
      policies,
      "model_diversity",
      "skip",
      "Policy does not require model-family or model-vendor diversity",
      { details: diversity.details }
    );
  }

  const taint = evaluateTaint({
    policy: policyRes.ok ? policyRes.policy : null,
    builderEntry,
    reviewerEntry,
    independentReviewerEntry,
    approverEntry,
    builderIdentity: extractModelIdentity(builderEntry?.envelope?.payload),
    reviewerIdentity: extractModelIdentity(reviewerEntry?.envelope?.payload),
  });
  if (!taint.skipped) {
    checks.taint_gating = taint.ok;
    for (const code of taint.reasons) reasonCodes.add(code);
    addPolicy(
      policies,
      "taint_gating",
      taint.ok ? "pass" : "fail",
      taint.ok
        ? taint.details.effective_tainted
          ? "Tainted work satisfied the stricter gating policy"
          : "Work is untainted and taint disclosure is complete"
        : taint.reasons.join(", "),
      { missing: taint.missing, details: taint.details }
    );
  } else {
    addPolicy(
      policies,
      "taint_gating",
      "skip",
      "Policy does not enable untrusted-input taint tracking"
    );
  }

  if (independentReviewerEntry && policyRes.ok) {
    const extraEval = evaluateSignedRole({
      entry: independentReviewerEntry,
      role: "independent_reviewer",
      target,
      qorhubBin: opts.qorhubBin,
      requireReadyVerdict: true,
      missingCode: "FAIL_MISSING_INDEPENDENT_REVIEWER_RECEIPT",
      headMismatchCode: "FAIL_INDEPENDENT_REVIEWER_HEAD_MISMATCH",
      treeDriftCode: "FAIL_TREE_DRIFT_AFTER_INDEPENDENT_REVIEW",
      verdictFailCode: "FAIL_INDEPENDENT_REVIEWER_VERDICT_NOT_READY",
    });
    const extraSeat = independentReviewerEntry.envelope.payload.seat;
    const extraAllowed = seatAllowsRole(
      seatRule(policyRes.policy, extraSeat),
      "independent_reviewer",
      extraEval.thumbprint
    );
    const extraDistinct =
      extraEval.thumbprint &&
      extraEval.thumbprint !== builderThumbprint &&
      extraEval.thumbprint !== reviewerThumbprint;
    checks.independent_reviewer_valid =
      extraEval.ok && extraAllowed && extraDistinct;
    if (!extraEval.ok) {
      for (const code of extraEval.reasons) reasonCodes.add(code);
    }
    if (!extraAllowed) reasonCodes.add("FAIL_POLICY_SEAT_OR_KEY_NOT_ALLOWED");
    if (!extraDistinct) reasonCodes.add("FAIL_SELF_APPROVAL_SAME_SIGNER");
    addPolicy(
      policies,
      "independent_reviewer_valid",
      checks.independent_reviewer_valid ? "pass" : "fail",
      checks.independent_reviewer_valid
        ? "Independent reviewer receipt is valid, authorized, and distinct"
        : "Independent reviewer receipt failed signature, snapshot, policy, or distinct-signer checks"
    );
  } else if (
    policyRes.ok &&
    policyRes.policy.taint_policy.require_extra_review_when_tainted &&
    taint.details.effective_tainted
  ) {
    checks.independent_reviewer_valid = false;
  }

  if (approverEntry && policyRes.ok) {
    const approverEval = evaluateSignedRole({
      entry: approverEntry,
      role: "approver",
      target,
      qorhubBin: opts.qorhubBin,
      requireReadyVerdict: true,
      missingCode: "FAIL_MISSING_APPROVER_RECEIPT",
      headMismatchCode: "FAIL_APPROVER_HEAD_MISMATCH",
      treeDriftCode: "FAIL_TREE_DRIFT_AFTER_APPROVAL",
      verdictFailCode: "FAIL_APPROVER_VERDICT_NOT_READY",
    });
    const aSeat = approverEntry.envelope.payload.seat;
    const aAllowed = seatAllowsRole(
      seatRule(policyRes.policy, aSeat),
      "approver",
      approverEval.thumbprint
    );
    checks.approver_receipt_valid = approverEval.ok && aAllowed;
    if (!approverEval.ok) {
      for (const code of approverEval.reasons) reasonCodes.add(code);
    }
    if (!aAllowed) reasonCodes.add("FAIL_POLICY_SEAT_OR_KEY_NOT_ALLOWED");
    if (
      builderThumbprint &&
      approverEval.thumbprint &&
      builderThumbprint === approverEval.thumbprint
    ) {
      reasonCodes.add("FAIL_SELF_APPROVAL_SAME_SIGNER");
      checks.approver_receipt_valid = false;
    }
    addPolicy(
      policies,
      "approver_receipt_valid",
      checks.approver_receipt_valid ? "pass" : "fail",
      checks.approver_receipt_valid
        ? "Approver receipt is valid and authorized"
        : "Approver receipt failed signature, snapshot, verdict, or policy checks"
    );
  }

  if (policyRes.ok && policyRes.policy.require_delegation) {
    const nowMs = opts.now ? Date.parse(opts.now) : Date.now();
    const capabilityEntries = loadCapabilities({
      cwd,
      capabilitiesDir: opts.capabilitiesDir,
    });
    const byDigest = indexCapabilities(capabilityEntries);
    const roleEntries = [
      ["builder", builderEntry, builderThumbprint],
      ["reviewer", reviewerEntry, reviewerThumbprint],
    ];
    if (independentReviewerEntry) {
      roleEntries.push([
        "independent_reviewer",
        independentReviewerEntry,
        checkEnvelopeSignature(independentReviewerEntry, opts.qorhubBin).thumbprint,
      ]);
    }
    if (approverEntry) {
      roleEntries.push([
        "approver",
        approverEntry,
        checkEnvelopeSignature(approverEntry, opts.qorhubBin).thumbprint,
      ]);
    }
    if (verifierEntry) {
      roleEntries.push([
        "verifier",
        verifierEntry,
        checkEnvelopeSignature(verifierEntry, opts.qorhubBin).thumbprint,
      ]);
    }

    const delegationDetails = {};
    const delegationReasons = [];
    const delegationMissing = [];
    for (const [role, entry, thumbprint] of roleEntries) {
      if (!entry) {
        delegationReasons.push("FAIL_DELEGATION_MISSING");
        delegationMissing.push(`${role}_capability`);
        continue;
      }
      const declared = extractDelegation(entry.envelope.payload);
      const leaf =
        (declared?.capability_digest && byDigest.get(declared.capability_digest)) ||
        findCapabilityForSeat(
          capabilityEntries,
          entry.envelope.payload.seat,
          thumbprint,
          nowMs
        );
      const verified = verifyCapabilityChain({
        leafEntry: leaf,
        byDigest,
        policy: policyRes.policy,
        qorhubBin: opts.qorhubBin,
        nowMs,
      });
      delegationDetails[role] = verified;
      for (const code of verified.reasons) delegationReasons.push(code);
      for (const item of verified.missing) delegationMissing.push(item);
      if (verified.ok) {
        if (
          declared?.capability_digest &&
          declared.capability_digest !== verified.chain[0]?.digest
        ) {
          delegationReasons.push("FAIL_DELEGATION_CHAIN_BROKEN");
        }
        const actionReasons = actionsWithinCapability(
          entry.envelope.payload.predicate?.actions,
          entry.envelope.payload.predicate?.tools,
          verified.leaf
        );
        for (const code of actionReasons) delegationReasons.push(code);
        const receiptTs = Date.parse(entry.envelope.payload.timestamp_utc);
        if (Number.isFinite(receiptTs) && receiptTs > Date.parse(verified.leaf.expires_utc)) {
          delegationReasons.push("FAIL_DELEGATION_EXPIRED");
        }
      }
    }

    checks.delegation_valid = delegationReasons.length === 0;
    for (const code of delegationReasons) reasonCodes.add(code);
    addPolicy(
      policies,
      "delegation_valid",
      checks.delegation_valid ? "pass" : "fail",
      checks.delegation_valid
        ? "Every receipt falls within a signed, unexpired, non-widening capability chain"
        : Array.from(new Set(delegationReasons)).join(", "),
      {
        missing: Array.from(new Set(delegationMissing)),
        details: delegationDetails,
      }
    );
  } else {
    addPolicy(
      policies,
      "delegation_valid",
      "skip",
      "Policy does not require signed delegation capabilities"
    );
  }

  if (policyRes.ok && policyRes.policy.require_intent_reverification) {
    const intentRes = loadIntent(cwd, opts);
    const intentReasons = [];
    const intentMissing = [];
    const details = {
      intent_digest: intentRes.ok ? intentRes.digest : null,
      gate_rerun: null,
      verifier: null,
    };

    if (!intentRes.ok) {
      intentReasons.push("FAIL_INTENT_MISSING");
      intentMissing.push("intent");
    }

    const boundEntries = [
      ["builder", builderEntry],
      ["reviewer", reviewerEntry],
      ["verifier", verifierEntry],
    ];
    if (intentRes.ok) {
      for (const [role, entry] of boundEntries) {
        if (!entry) continue;
        const binding = extractIntentBinding(entry.envelope.payload);
        if (!binding || binding.digest !== intentRes.digest) {
          intentReasons.push("FAIL_INTENT_DIGEST_MISMATCH");
          intentMissing.push(`${role}.predicate.intent.digest`);
        }
      }
    }

    if (!verifierEntry) {
      intentReasons.push("FAIL_MISSING_VERIFIER_RECEIPT");
      intentMissing.push("verifier_receipt");
    } else {
      const verifierEval = evaluateSignedRole({
        entry: verifierEntry,
        role: "verifier",
        target,
        qorhubBin: opts.qorhubBin,
        requireReadyVerdict: true,
        missingCode: "FAIL_MISSING_VERIFIER_RECEIPT",
        headMismatchCode: "FAIL_VERIFIER_HEAD_MISMATCH",
        treeDriftCode: "FAIL_TREE_DRIFT_AFTER_VERIFY",
        verdictFailCode: "FAIL_VERIFIER_VERDICT_NOT_READY",
      });
      const vSeat = verifierEntry.envelope.payload.seat;
      const vThumb = verifierEval.thumbprint;
      const vAllowed = seatAllowsRole(
        seatRule(policyRes.policy, vSeat),
        "verifier",
        vThumb
      );
      if (!verifierEval.ok) intentReasons.push(...verifierEval.reasons);
      if (!vAllowed) intentReasons.push("FAIL_POLICY_SEAT_OR_KEY_NOT_ALLOWED");
      if (vThumb && builderThumbprint && vThumb === builderThumbprint) {
        intentReasons.push("FAIL_SELF_APPROVAL_SAME_SIGNER");
      }
      if (vThumb && reviewerThumbprint && vThumb === reviewerThumbprint) {
        intentReasons.push("FAIL_VERIFIER_NOT_INDEPENDENT");
      }
      details.verifier = {
        seat: vSeat,
        key_thumbprint: vThumb,
        claimed: verifierEntry.envelope.payload.predicate?.verification || null,
      };
    }

    if (intentRes.ok) {
      const rerun = runAcceptanceChecks(cwd, intentRes.intent.acceptance_checks);
      details.gate_rerun = rerun;
      if (!rerun.all_passed) {
        intentReasons.push("FAIL_ACCEPTANCE_CHECK_FAILED");
      }
      const claimed = verifierEntry?.envelope?.payload?.predicate?.verification;
      if (!claimed || claimed.reran !== true) {
        intentReasons.push("FAIL_VERIFIER_RESULT_MISSING");
        intentMissing.push("verifier.predicate.verification");
      } else if (!resultsMatch(claimed.results, rerun.results)) {
        intentReasons.push("FAIL_VERIFIER_CLAIM_MISMATCH");
      } else if (claimed.all_passed === true && !rerun.all_passed) {
        intentReasons.push("FAIL_VERIFIER_CLAIM_MISMATCH");
      }
    }

    if (policyRes.policy.require_delegation && intentRes.ok) {
      const capabilityEntries = loadCapabilities({
        cwd,
        capabilitiesDir: opts.capabilitiesDir,
      });
      for (const entry of capabilityEntries) {
        const digest = entry.envelope?.payload?.intent_digest;
        if (digest && digest !== intentRes.digest) {
          intentReasons.push("FAIL_INTENT_DIGEST_MISMATCH");
        }
      }
      const builderBinding = extractIntentBinding(builderEntry?.envelope?.payload);
      const capsHaveIntent = capabilityEntries.some(
        (e) => e.envelope?.payload?.intent_digest === intentRes.digest
      );
      if (!capsHaveIntent) {
        intentReasons.push("FAIL_INTENT_NOT_BOUND_TO_DELEGATION");
        intentMissing.push("capability.intent_digest");
      }
      void builderBinding;
    }

    checks.intent_reverification = intentReasons.length === 0;
    for (const code of intentReasons) reasonCodes.add(code);
    addPolicy(
      policies,
      "intent_reverification",
      checks.intent_reverification ? "pass" : "fail",
      checks.intent_reverification
        ? "Intent digest, chain of custody, and independent re-verification all match"
        : Array.from(new Set(intentReasons)).join(", "),
      { missing: Array.from(new Set(intentMissing)), details }
    );
  } else {
    addPolicy(
      policies,
      "intent_reverification",
      "skip",
      "Policy does not require request-to-release intent re-verification"
    );
  }

  if (opts.factoryDir) {
    const preset = evaluateFactoryPreset({
      cwd,
      factoryDir: opts.factoryDir,
      policyRef: opts.policyRef,
      layout: factoryLayout,
      policy: policyRes.ok ? policyRes.policy : null,
      workflow: opts.workflow,
      requireModelDiversity: opts.requireModelDiversity === true,
      builderThumbprint,
      reviewerThumbprint,
      reviewerSeat: reviewerEntry?.envelope?.payload?.seat || null,
    });
    checks.factory_preset = preset.ok;
    for (const code of preset.reasons) reasonCodes.add(code);
    addPolicy(
      policies,
      "factory_preset",
      preset.ok ? "pass" : "fail",
      preset.ok
        ? "OpenFactory factory seats, workflow defaults, and distinct lead/builder/reviewer keys match"
        : preset.reasons.join(", "),
      { missing: preset.missing, details: preset.details || { source: factoryLayout?.source || null } }
    );
  }

  const passportDetails = {};
  if (policyRes.ok && policyRes.policy.require_test_integrity) {
    const integrity = evaluateTestIntegrity({
      cwd,
      policy: policyRes.policy,
      policyRef: opts.policyRef,
      testLockFile: opts.testLockFile,
      testExceptionFile: opts.testExceptionFile,
      builderThumbprint,
      qorhubBin: opts.qorhubBin,
    });
    checks.test_integrity = integrity.ok;
    for (const code of integrity.reasons) reasonCodes.add(code);
    addPolicy(
      policies,
      "test_integrity",
      integrity.ok ? "pass" : "fail",
      integrity.ok
        ? "Protected tests and configs match the signed base lock"
        : integrity.reasons.join(", "),
      { missing: integrity.missing, details: integrity.details }
    );
  }

  if (policyRes.ok && policyRes.policy.require_passport) {
    const clock = opts.now ? Date.parse(opts.now) : Date.now();
    const passportEntries = loadPassports({
      cwd,
      passportsDir: opts.passportsDir,
    });
    const capabilityEntries = loadCapabilities({
      cwd,
      capabilitiesDir: opts.capabilitiesDir,
    });
    const roleEntries = [
      ["builder", builderEntry, builderThumbprint],
      ["reviewer", reviewerEntry, reviewerThumbprint],
    ];
    if (independentReviewerEntry) {
      roleEntries.push([
        "independent_reviewer",
        independentReviewerEntry,
        checkEnvelopeSignature(independentReviewerEntry, opts.qorhubBin).thumbprint,
      ]);
    }
    if (approverEntry) {
      roleEntries.push([
        "approver",
        approverEntry,
        checkEnvelopeSignature(approverEntry, opts.qorhubBin).thumbprint,
      ]);
    }
    if (verifierEntry) {
      roleEntries.push([
        "verifier",
        verifierEntry,
        checkEnvelopeSignature(verifierEntry, opts.qorhubBin).thumbprint,
      ]);
    }

    const passportReasons = [];
    const passportMissing = [];
    for (const [role, entry, thumbprint] of roleEntries) {
      if (!entry) {
        passportReasons.push("FAIL_PASSPORT_MISSING");
        passportMissing.push(`${role}_passport`);
        continue;
      }
      const seat = entry.envelope.payload.seat;
      const found = findPassportForSeat(passportEntries, seat, thumbprint);
      if (!found) {
        passportReasons.push("FAIL_PASSPORT_MISSING");
        passportMissing.push(`${role}_passport`);
        continue;
      }
      const leaf = findCapabilityForSeat(
        capabilityEntries,
        seat,
        thumbprint,
        clock
      );
      const verified = verifyPassport({
        envelope: found.envelope,
        agentThumbprint: thumbprint,
        agentSeat: seat,
        capabilityEnvelope: leaf?.envelope,
        capabilityEntries,
        qorhubBin: opts.qorhubBin,
        nowMs: clock,
        requireCapability: true,
      });
      passportDetails[role] = {
        digest: verified.digest,
        reasons: verified.reasons,
        expires_at: verified.predicate?.expires_at || null,
      };
      for (const code of verified.reasons) passportReasons.push(code);
      for (const item of verified.missing) passportMissing.push(item);
      if (!principalAllowed(policyRes.policy, found.envelope.payload)) {
        passportReasons.push("FAIL_PASSPORT_PRINCIPAL_NOT_ALLOWED");
        passportMissing.push("authorized_principal");
      }
    }

    checks.passport_valid = passportReasons.length === 0;
    for (const code of passportReasons) reasonCodes.add(code);
    addPolicy(
      policies,
      "passport_valid",
      checks.passport_valid ? "pass" : "fail",
      checks.passport_valid
        ? "Every agent seat presented a valid, unexpired passport bound to its key and root capability"
        : Array.from(new Set(passportReasons)).join(", "),
      {
        missing: Array.from(new Set(passportMissing)),
        details: passportDetails,
      }
    );
  }

  const requiredChecks = [
    "builder_receipt_valid",
    "reviewer_receipt_valid",
    "distinct_signers",
    "handover_receipt_consistency",
    "policy_seats_allowed",
  ];
  if (checks.model_diversity !== undefined) requiredChecks.push("model_diversity");
  if (checks.taint_gating !== undefined) requiredChecks.push("taint_gating");
  if (checks.independent_reviewer_valid !== undefined) {
    requiredChecks.push("independent_reviewer_valid");
  }
  if (checks.approver_receipt_valid !== undefined) {
    requiredChecks.push("approver_receipt_valid");
  }
  if (checks.delegation_valid !== undefined) requiredChecks.push("delegation_valid");
  if (checks.intent_reverification !== undefined) {
    requiredChecks.push("intent_reverification");
  }
  if (checks.factory_preset !== undefined) requiredChecks.push("factory_preset");
  if (checks.test_integrity !== undefined) requiredChecks.push("test_integrity");
  if (checks.passport_valid !== undefined) requiredChecks.push("passport_valid");

  const allPassed =
    requiredChecks.every((name) => checks[name] === true) && reasonCodes.size === 0;

  const missingProof = policies
    .filter((p) => p.result === "fail")
    .flatMap((p) => (p.missing.length > 0 ? p.missing : [p.id]));

  const report = {
    schema_version: "qorhub-openfactory/gate-decision/v1",
    status: allPassed ? STATUS_PASS : STATUS_BLOCK,
    decision: allPassed ? "PASS" : "BLOCKED",
    verdict: allPassed ? "ready" : "not ready",
    exit_code: allPassed ? 0 : 1,
    reason_codes: Array.from(reasonCodes),
    missing_proof: allPassed ? [] : Array.from(new Set(missingProof)),
    head_sha: target.head_sha,
    tree_sha256: target.tree_sha256,
    policy_source: policyRes.source,
    checks,
    policies,
    builder: summarizeReceipt(builderEntry, builderThumbprint),
    reviewer: reviewerEntry
      ? {
          ...summarizeReceipt(reviewerEntry, reviewerThumbprint),
          verdict: reviewerEntry.envelope.payload.verdict,
        }
      : null,
    approver: summarizeReceipt(
      approverEntry,
      approverEntry
        ? checkEnvelopeSignature(approverEntry, opts.qorhubBin).thumbprint
        : null
    ),
    independent_reviewer: summarizeReceipt(
      independentReviewerEntry,
      independentReviewerEntry
        ? checkEnvelopeSignature(independentReviewerEntry, opts.qorhubBin)
            .thumbprint
        : null
    ),
    taint: taint.details,
    verifier: summarizeReceipt(
      verifierEntry,
      verifierEntry
        ? checkEnvelopeSignature(verifierEntry, opts.qorhubBin).thumbprint
        : null
    ),
  };

  const shouldEmit =
    Boolean(opts.emitStamps) ||
    (policyRes.ok && policyRes.policy.emit_stamps === true);
  if (shouldEmit && opts.stampSeat && report.decision === "PASS") {
    const passportEntries = loadPassports({
      cwd,
      passportsDir: opts.passportsDir,
    });
    const capabilityEntries = loadCapabilities({
      cwd,
      capabilitiesDir: opts.capabilitiesDir,
    });
    const stampSeats = [
      [builderEntry, builderThumbprint],
      [reviewerEntry, reviewerThumbprint],
    ];
    const stamps = [];
    for (const [entry, thumbprint] of stampSeats) {
      if (!entry || !thumbprint) continue;
      const seat = entry.envelope.payload.seat;
      const found = findPassportForSeat(passportEntries, seat, thumbprint);
      if (!found) continue;
      const leaf = findCapabilityForSeat(
        capabilityEntries,
        seat,
        thumbprint,
        opts.now ? Date.parse(opts.now) : Date.now()
      );
      try {
        const issued = issueStamp({
          verifierSeat: opts.stampSeat,
          passportEnvelope: found.envelope,
          evidence: report,
          capabilityEnvelope: leaf?.envelope,
          capabilityEntries,
          keyDir: opts.keyDir,
          qorhubBin: opts.qorhubBin,
          now: opts.now,
        });
        if (opts.stampsDir) {
          writeReceiptToDir(
            opts.stampsDir,
            seat,
            `${issued.envelope.payload.stamp_id}.json`,
            issued.envelope
          );
        }
        stamps.push(issued.envelope);
      } catch {
        // Stamp emission is best-effort after the decision; a missing stamp
        // does not rewrite the gate verdict.
      }
    }
    report.stamps = stamps;
  }

  return report;
}
