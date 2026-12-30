import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { canonicalJson, sha256Hex } from "./canonical.mjs";
import { readFileFromGitRef } from "./git-snapshot.mjs";

export const INTENT_SCHEMA_V1 = "qorhub-openfactory/intent/v1";

export function computeIntentDigest(intent) {
  return sha256Hex(canonicalJson(intent));
}

export function loadIntent(cwd, opts = {}) {
  let raw = null;
  let source = null;
  const relPath = opts.intentRelPath || ".qorhub/intent.json";
  if (opts.policyRef) {
    source = `${opts.policyRef}:${relPath}`;
    raw = readFileFromGitRef(cwd, opts.policyRef, relPath);
  } else {
    const filePath = opts.intentFile
      ? path.resolve(cwd, opts.intentFile)
      : path.join(cwd, relPath);
    source = filePath;
    if (fs.existsSync(filePath)) raw = fs.readFileSync(filePath, "utf8");
  }
  if (!raw) return { ok: false, source, error: "Intent file not found" };
  try {
    const parsed = JSON.parse(raw);
    if (
      !parsed ||
      parsed.schema_version !== INTENT_SCHEMA_V1 ||
      typeof parsed.request !== "string" ||
      !Array.isArray(parsed.acceptance_checks)
    ) {
      return { ok: false, source, error: "Malformed intent.json schema" };
    }
    return {
      ok: true,
      source,
      intent: parsed,
      digest: computeIntentDigest(parsed),
    };
  } catch (err) {
    return { ok: false, source, error: `Invalid intent JSON: ${err.message}` };
  }
}

export function runAcceptanceCheck(cwd, check) {
  const id = check.id || check.type;
  if (check.type === "file_equals") {
    const filePath = path.join(cwd, check.path);
    if (!fs.existsSync(filePath)) {
      return { id, type: check.type, passed: false, detail: "missing_file" };
    }
    const actual = fs.readFileSync(filePath, "utf8");
    const passed = actual === check.content;
    return {
      id,
      type: check.type,
      passed,
      detail: passed ? "match" : "content_mismatch",
      output_digest: sha256Hex(actual),
    };
  }
  if (check.type === "file_contains") {
    const filePath = path.join(cwd, check.path);
    if (!fs.existsSync(filePath)) {
      return { id, type: check.type, passed: false, detail: "missing_file" };
    }
    const actual = fs.readFileSync(filePath, "utf8");
    const passed = actual.includes(check.content);
    return {
      id,
      type: check.type,
      passed,
      detail: passed ? "match" : "content_mismatch",
      output_digest: sha256Hex(actual),
    };
  }
  if (check.type === "command") {
    const child = spawnSync(check.command, {
      cwd,
      shell: true,
      encoding: "utf8",
      timeout: check.timeout_ms || 15000,
      maxBuffer: 4 * 1024 * 1024,
    });
    const output = `${child.stdout || ""}${child.stderr || ""}`;
    const passed = child.status === 0;
    return {
      id,
      type: check.type,
      passed,
      detail: passed ? "exit_0" : `exit_${child.status}`,
      output_digest: sha256Hex(output),
    };
  }
  return { id, type: check.type || "unknown", passed: false, detail: "unsupported_check" };
}

export function runAcceptanceChecks(cwd, checks) {
  const results = (checks || []).map((check) => runAcceptanceCheck(cwd, check));
  return {
    results,
    all_passed: results.length > 0 && results.every((r) => r.passed === true),
  };
}

export function extractIntentBinding(payload) {
  return payload?.predicate?.intent || payload?.intent || null;
}

export function resultsMatch(claimed, observed) {
  if (!Array.isArray(claimed) || !Array.isArray(observed)) return false;
  if (claimed.length !== observed.length) return false;
  const observedById = new Map(observed.map((r) => [r.id, r]));
  return claimed.every((item) => {
    const other = observedById.get(item.id);
    return other && other.passed === item.passed;
  });
}
