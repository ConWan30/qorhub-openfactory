import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { generateSampleBundle } from "../dashboard/generate-sample.mjs";
import { generatePassportDemo } from "../demo/generate-passport.mjs";
import { computeReputation } from "../src/passport.mjs";
import { resolveQorhubBin } from "../src/qorhub-cli.mjs";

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

function stablePassportAgent(bundle, seat) {
  const predicate = bundle.passports[seat].payload.predicate;
  const reputation = bundle.reputation[seat];
  return {
    seat,
    family: predicate.model.family,
    vendor: predicate.model.vendor,
    principal: predicate.principal_seat,
    ioid: predicate.ioid,
    verified_releases: reputation.verified_releases,
    blocked: reputation.blocked,
    drift: reputation.drift,
    taint_exposure_count: reputation.taint_exposure_count,
    reverification: reputation.independent_reverification,
    stamp_verdicts: (bundle.stamps || [])
      .filter((stamp) => stamp.payload.predicate.agent_seat === seat)
      .map((stamp) => stamp.payload.predicate.verdict)
      .sort(),
  };
}

describe("read-only passport dashboard", () => {
  it("ships a Passports view wired to the committed CLI bundle", () => {
    const html = fs.readFileSync(path.join(DASH, "index.html"), "utf8");
    assert.match(html, /id="tab-passports"/);
    assert.match(html, /Load passport JSON/);
    assert.match(html, /passport-data\.js/);
    assert.match(html, /passport-view\.js/);
    assert.match(html, /id="agent-list"/);
    assert.match(html, /id="passport-card"/);
    assert.match(html, /id="reputation"/);
    assert.match(html, /id="stamp-book"/);
    assert.match(html, /READ-ONLY VIEWER/);
    assert.match(html, /DOES NOT VERIFY SIGNATURES/);

    const view = fs.readFileSync(path.join(DASH, "passport-view.js"), "utf8");
    assert.match(view, /Unlinked \/ Reserved/);
    assert.match(view, /does not verify signatures/);
    assert.match(view, /Not a self-asserted score/);

    const demo = JSON.parse(fs.readFileSync(path.join(ROOT, "demo", "passport", "bundle.json"), "utf8"));
    const dashboard = JSON.parse(fs.readFileSync(path.join(DASH, "data", "passport.json"), "utf8"));
    assert.deepEqual(dashboard, demo);
    assert.equal(dashboard.schema_version, "qorhub-factory/passport-bundle/v0");
    assert.deepEqual(Object.keys(dashboard.passports).sort(), ["claude-builder", "codex-reviewer"]);

    const embedded = fs.readFileSync(path.join(DASH, "data", "passport-data.js"), "utf8");
    assert.equal(embedded, "window.QORHUB_PASSPORT_DATA = " + JSON.stringify(dashboard) + ";\n");
  });

  it("recomputes committed reputation from the signed CLI evidence", () => {
    const bundle = JSON.parse(fs.readFileSync(path.join(DASH, "data", "passport.json"), "utf8"));
    const qorhubBin = resolveQorhubBin();
    for (const seat of Object.keys(bundle.passports)) {
      const result = computeReputation({
        passportEnvelope: bundle.passports[seat],
        stampEnvelopes: bundle.stamps.filter(
          (stamp) => stamp.payload.predicate.agent_seat === seat
        ),
        gateDecisions: [bundle.gate_decision],
        capabilityEnvelope: bundle.capabilities[seat],
        qorhubBin,
      });
      assert.equal(result.ok, true, `${seat}: ${(result.reasons || []).join(", ")}`);
      assert.deepEqual(result.summary, bundle.reputation[seat]);
    }
  });

  it("keeps dashboard passport fields aligned with a fresh CLI demo run", () => {
    const committed = JSON.parse(fs.readFileSync(path.join(DASH, "data", "passport.json"), "utf8"));
    const fresh = generatePassportDemo({ write: false });
    assert.equal(fresh.schema_version, committed.schema_version);
    assert.deepEqual(Object.keys(fresh.passports).sort(), Object.keys(committed.passports).sort());
    for (const seat of Object.keys(committed.passports)) {
      assert.deepEqual(stablePassportAgent(fresh, seat), stablePassportAgent(committed, seat));
    }
    assert.equal(fresh.gate_decision.decision, committed.gate_decision.decision);
    assert.equal(fresh.stamps.length, committed.stamps.length);
  });
});
