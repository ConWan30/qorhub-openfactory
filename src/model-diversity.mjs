import {
  extractModelIdentity,
  normalizeModelIdentity,
  normalizeToken,
} from "./receipt.mjs";
import { diversityRequired, seatRule } from "./policy.mjs";

function pinFromSeat(rule) {
  if (!rule) return null;
  return normalizeModelIdentity({
    family: rule.model_family,
    vendor: rule.model_vendor,
    name: rule.model_name,
  });
}

function identityAgreesWithPin(identity, pin) {
  if (!pin) return true;
  if (!identity) return false;
  if (pin.family && identity.family !== pin.family) return false;
  if (pin.vendor && identity.vendor !== pin.vendor) return false;
  return true;
}

export function evaluateModelDiversity({
  policy,
  builderEntry,
  reviewerEntry,
  approverEntry,
}) {
  const reasons = [];
  const details = {
    builder: null,
    reviewer: null,
    approver: null,
    required: policy ? policy.require_model_diversity : null,
  };

  if (!policy) {
    return {
      ok: false,
      skipped: false,
      reasons: ["FAIL_POLICY_MISSING_OR_INVALID"],
      details,
      missing: ["policy"],
    };
  }

  const diversity = policy.require_model_diversity;
  const required = diversityRequired(diversity);
  const builderPayload = builderEntry?.envelope?.payload;
  const reviewerPayload = reviewerEntry?.envelope?.payload;
  const approverPayload = approverEntry?.envelope?.payload;

  const builderIdentity = extractModelIdentity(builderPayload);
  const reviewerIdentity = extractModelIdentity(reviewerPayload);
  const approverIdentity = extractModelIdentity(approverPayload);
  details.builder = builderIdentity;
  details.reviewer = reviewerIdentity;
  details.approver = approverIdentity;

  const pins = [
    ["builder", builderPayload, builderIdentity],
    ["reviewer", reviewerPayload, reviewerIdentity],
    ["approver", approverPayload, approverIdentity],
  ];

  for (const [role, payload, identity] of pins) {
    if (!payload) continue;
    const pin = pinFromSeat(seatRule(policy, payload.seat));
    if (pin && identity && !identityAgreesWithPin(identity, pin)) {
      reasons.push("FAIL_MODEL_IDENTITY_MISMATCH");
    }
    if (pin && !identity && required) {
      reasons.push("FAIL_MODEL_IDENTITY_MISSING");
    }
  }

  if (!required) {
    return {
      ok: reasons.length === 0,
      skipped: reasons.length === 0,
      reasons: unique(reasons),
      details,
      missing: [],
    };
  }

  const missing = [];
  if (!builderIdentity) missing.push("builder.predicate.model");
  if ((diversity.reviewer_family || diversity.reviewer_vendor) && !reviewerIdentity) {
    missing.push("reviewer.predicate.model");
  }
  if ((diversity.approver_family || diversity.approver_vendor) && !approverIdentity) {
    missing.push("approver.predicate.model");
  }
  if (missing.length > 0) {
    reasons.push("FAIL_MODEL_IDENTITY_MISSING");
  }

  if (builderIdentity && reviewerIdentity) {
    if (
      diversity.reviewer_family &&
      builderIdentity.family === reviewerIdentity.family
    ) {
      reasons.push("FAIL_SAME_MODEL_FAMILY");
    }
    if (
      diversity.reviewer_vendor &&
      builderIdentity.vendor &&
      reviewerIdentity.vendor &&
      builderIdentity.vendor === reviewerIdentity.vendor
    ) {
      reasons.push("FAIL_SAME_MODEL_VENDOR");
    }
    if (
      diversity.reviewer_vendor &&
      (!builderIdentity.vendor || !reviewerIdentity.vendor)
    ) {
      reasons.push("FAIL_MODEL_IDENTITY_MISSING");
      missing.push("model.vendor");
    }
  }

  if (builderIdentity && approverIdentity) {
    if (
      diversity.approver_family &&
      builderIdentity.family === approverIdentity.family
    ) {
      reasons.push("FAIL_SAME_MODEL_FAMILY");
    }
    if (
      diversity.approver_vendor &&
      builderIdentity.vendor &&
      approverIdentity.vendor &&
      builderIdentity.vendor === approverIdentity.vendor
    ) {
      reasons.push("FAIL_SAME_MODEL_VENDOR");
    }
  }

  if (
    (diversity.approver_family || diversity.approver_vendor) &&
    !approverEntry
  ) {
    reasons.push("FAIL_MISSING_APPROVER_RECEIPT");
    missing.push("approver_receipt");
  }

  return {
    ok: reasons.length === 0,
    skipped: false,
    reasons: unique(reasons),
    details,
    missing: unique(missing),
  };
}

function unique(items) {
  return Array.from(new Set(items));
}

export function resolveModelIdentity({
  modelFamily,
  modelVendor,
  modelName,
  seat,
  policy,
}) {
  const fromFlags = normalizeModelIdentity({
    family: modelFamily,
    vendor: modelVendor,
    name: modelName,
  });
  if (fromFlags) return fromFlags;
  const rule = seatRule(policy, seat);
  return pinFromSeat(rule);
}

export { normalizeToken };
