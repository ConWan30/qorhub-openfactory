import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { generateSampleBundle } from "../dashboard/generate-sample.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const DASH = path.join(ROOT, "dashboard");

const FEATURE_CASES = [
  {
    id: "release-model-diverse",
    decision: "PASS",
    policy: "model_diversity",
    result: "pass",
  },
  {
    id: "release-same-model",
    decision: "BLOCKED",
    policy: "model_diversity",
    result: "fail",
    reason: "FAIL_SAME_MODEL_FAMILY",
  },
  {
    id: "release-taint-reviewed",
    decision: "PASS",
    policy: "taint_gating",
    result: "pass",
  },
  {
    id: "release-taint-missing-review",
    decision: "BLOCKED",
    policy: "taint_gating",
    result: "fail",
    reason: "FAIL_TAINTED_WORK_REQUIRES_EXTRA_REVIEW",
    missing: "independent_reviewer_receipt",
  },
  {
    id: "release-delegation-attenuated",
    decision: "PASS",
    policy: "delegation_valid",
    result: "pass",
  },
  {
    id: "release-delegation-widened",
    decision: "BLOCKED",
    policy: "delegation_valid",
    result: "fail",
    reason: "FAIL_DELEGATION_WIDENED",
  },
  {
    id: "release-intent-matched",
    decision: "PASS",
    policy: "intent_reverification",
    result: "pass",
  },
  {
    id: "release-intent-claimed-fail",
    decision: "BLOCKED",
    policy: "intent_reverification",
    result: "fail",
    reason: "FAIL_ACCEPTANCE_CHECK_FAILED",
  },
];

function policyResult(release, id) {
  return (release.decision.policies || []).find((policy) => policy.id === id);
}

function stableDecision(release) {
  const decision = release.decision || {};
  return {
    id: release.id,
    title: release.title,
    schema_version: decision.schema_version,
    decision: decision.decision,
    reason_codes: [...(decision.reason_codes || [])].sort(),
    missing_proof: [...(decision.missing_proof || [])].sort(),
    policies: (decision.policies || []).map((policy) => [policy.id, policy.result]),
  };
}

describe("read-only factory dashboard", () => {
  it("ships a static viewer with sample gate output", () => {
    const html = fs.readFileSync(path.join(DASH, "index.html"), "utf8");
    assert.match(html, /READ-ONLY VIEWER/);
    assert.match(html, /DOES NOT VERIFY SIGNATURES/);
    assert.match(html, /sample-data\.js/);
    assert.match(html, /id="filters"/);
    assert.match(html, /id="toggle-events"/);
    const app = fs.readFileSync(path.join(DASH, "app.js"), "utf8");
    assert.match(app, /Show passing and skipped policies/);
    assert.match(app, /data-filter/);

    const bundle = JSON.parse(fs.readFileSync(path.join(DASH, "data", "factory.json"), "utf8"));
    assert.equal(bundle.schema_version, "qorhub-factory/dashboard-bundle/v1");
    assert.ok(bundle.releases.length >= 12);

    const titles = bundle.releases.map((release) => release.title);
    for (const title of [
      "Builder finished without review",
      "Distinct reviewer approved v2",
      "Tree changed after approval",
      "Two seats using one key",
    ]) {
      assert.ok(titles.includes(title), title);
    }

    const statuses = bundle.releases.map((release) => release.decision.decision);
    assert.ok(statuses.includes("PASS"));
    assert.ok(statuses.includes("BLOCKED"));
    assert.ok(
      bundle.releases.some((release) =>
        (release.decision.reason_codes || []).some((code) => code.includes("TREE_DRIFT"))
      )
    );

    for (const expected of FEATURE_CASES) {
      const release = bundle.releases.find((item) => item.id === expected.id);
      assert.ok(release, expected.id);
      assert.equal(release.decision.schema_version, "qorhub-openfactory/gate-decision/v1");
      assert.equal(release.decision.decision, expected.decision, expected.id);
      const policy = policyResult(release, expected.policy);
      assert.equal(policy?.result, expected.result, expected.id);
      if (expected.reason) {
        assert.ok(release.decision.reason_codes.includes(expected.reason), expected.reason);
      }
      if (expected.missing) {
        assert.ok(release.decision.missing_proof.includes(expected.missing), expected.missing);
      }
    }

    const allFour = bundle.releases.find((item) => item.id === "release-all-four");
    assert.equal(allFour.decision.decision, "PASS");
    for (const id of [
      "model_diversity",
      "taint_gating",
      "delegation_valid",
      "intent_reverification",
    ]) {
      assert.equal(policyResult(allFour, id)?.result, "pass", id);
    }

    const embedded = fs.readFileSync(path.join(DASH, "data", "sample-data.js"), "utf8");
    assert.equal(
      embedded,
      "window.QORHUB_FACTORY_DATA = " + JSON.stringify(bundle) + ";\n"
    );
  });

  it("keeps committed sample decisions aligned with fresh qorhub-gate runs", () => {
    const committed = JSON.parse(fs.readFileSync(path.join(DASH, "data", "factory.json"), "utf8"));
    const fresh = generateSampleBundle();
    assert.deepEqual(
      fresh.releases.map(stableDecision),
      committed.releases.map(stableDecision)
    );
  });
});
