import fs from "node:fs";
import path from "node:path";
import { readFileFromGitRef } from "./git-snapshot.mjs";
import { normalizeTaintPolicy } from "./taint.mjs";

export const POLICY_SCHEMA_V1 = "qorhub-openfactory/sod-policy/v1";

function asObject(value) {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value
    : null;
}

export function normalizeDiversityPolicy(raw) {
  const nested = asObject(raw.require_model_diversity) || {};
  return {
    reviewer_family:
      nested.reviewer_family === true ||
      raw.require_distinct_model_family === true,
    reviewer_vendor:
      nested.reviewer_vendor === true ||
      raw.require_distinct_model_vendor === true,
    approver_family:
      nested.approver_family === true ||
      raw.require_approver_distinct_model_family === true,
    approver_vendor:
      nested.approver_vendor === true ||
      raw.require_approver_distinct_model_vendor === true,
  };
}

export function diversityRequired(diversity) {
  return (
    diversity.reviewer_family ||
    diversity.reviewer_vendor ||
    diversity.approver_family ||
    diversity.approver_vendor
  );
}

export function loadPolicy(cwd, opts = {}) {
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
      parsed.schema_version !== POLICY_SCHEMA_V1 ||
      !parsed.seats ||
      typeof parsed.seats !== "object"
    ) {
      return { ok: false, source, error: "Malformed sod-policy.json schema" };
    }
    parsed.require_model_diversity = normalizeDiversityPolicy(parsed);
    parsed.taint_policy = normalizeTaintPolicy(parsed);
    parsed.require_delegation = parsed.require_delegation === true;
    parsed.require_intent_reverification =
      parsed.require_intent_reverification === true;
    parsed.require_passport = parsed.require_passport === true;
    parsed.emit_stamps = parsed.emit_stamps === true;
    parsed.require_test_integrity = parsed.require_test_integrity === true;
    return { ok: true, source, policy: parsed };
  } catch (err) {
    return { ok: false, source, error: `Invalid JSON: ${err.message}` };
  }
}

export function seatRule(policy, seat) {
  if (!policy || !policy.seats || !seat) return null;
  return policy.seats[seat] || null;
}

export function seatAllowsRole(rule, role, thumbprint) {
  return Boolean(
    rule &&
      Array.isArray(rule.roles) &&
      rule.roles.includes(role) &&
      rule.key_thumbprint === thumbprint
  );
}
