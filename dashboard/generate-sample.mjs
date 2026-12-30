#!/usr/bin/env node
/**
 * Generate dashboard sample data from real qorhub-gate --json runs.
 * The dashboard is a viewer; this script is the only place signatures are created.
 */
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createTestFixture } from "../demo/fixture.mjs";
import { sha256Hex } from "../src/canonical.mjs";
import { capabilityDigest, issueCapability } from "../src/delegation.mjs";
import {
  readCapabilitiesFromGitRefs,
  readReceiptsFromGitRefs,
  runGit,
  writeCapabilityToGitRef,
  writeReceiptToGitRef,
} from "../src/git-snapshot.mjs";
import { computeIntentDigest, INTENT_SCHEMA_V1 } from "../src/intent.mjs";
import { loadSeatKey, saveSeatKey } from "../src/key-store.mjs";
import { qorhubKeygen, resolveQorhubBin } from "../src/qorhub-cli.mjs";
import { receiptDigest, signPayload } from "../src/receipt.mjs";
import { runWrappedWorker } from "../src/worker.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const OUT_DIR = path.join(ROOT, "dashboard", "data");
const GATE = path.join(ROOT, "bin", "qorhub-gate.mjs");
const QORHUB_BIN = resolveQorhubBin();
const WEB_DIGEST = sha256Hex("<html>untrusted pull request comment</html>");

function writePolicy(fx, policy) {
  fs.writeFileSync(
    path.join(fx.repoDir, ".qorhub", "sod-policy.json"),
    JSON.stringify(policy, null, 2) + "\n"
  );
}

function commitAll(fx, message) {
  runGit(["add", "-A"], { cwd: fx.repoDir });
  runGit(["commit", "-m", message], { cwd: fx.repoDir });
}

function futureExpiry(hours = 24) {
  return new Date(Date.now() + hours * 3600 * 1000).toISOString();
}

function modelFor(seat, override = {}) {
  if (override.modelFamily || override.modelVendor) {
    return {
      modelFamily: override.modelFamily,
      modelVendor: override.modelVendor,
    };
  }
  if (seat.startsWith("gemini")) return { modelFamily: "gemini", modelVendor: "google" };
  if (seat.startsWith("codex")) return { modelFamily: "codex", modelVendor: "openai" };
  return { modelFamily: "claude", modelVendor: "anthropic" };
}

function work(fx, role, seat, agentCmd, runId, extra = {}) {
  const model = modelFor(seat, extra);
  const result = runWrappedWorker({
    cwd: fx.repoDir,
    role,
    seat,
    agentCmd,
    keyDir: fx.keyDir,
    runId,
    silent: true,
    qorhubBin: QORHUB_BIN,
    modelFamily: model.modelFamily,
    modelVendor: model.modelVendor,
    untrustedSources: extra.untrustedSources,
    tools: extra.tools || ["node"],
  });
  if (result.exitCode !== 0) {
    throw new Error(`worker ${role} failed`);
  }
  return result;
}

function runGateJson(cwd) {
  const result = spawnSync(process.execPath, [GATE, "--cwd", cwd, "--json"], {
    encoding: "utf8",
  });
  if (result.error) throw result.error;
  if (!result.stdout) {
    throw new Error(result.stderr || "qorhub-gate --json produced no output");
  }
  const decision = JSON.parse(result.stdout);
  if (decision.schema_version !== "qorhub-openfactory/gate-decision/v1") {
    throw new Error("qorhub-gate --json did not return gate-decision/v1");
  }
  return decision;
}

function collect(fx, id, title) {
  const decision = runGateJson(fx.repoDir);
  const receipts = readReceiptsFromGitRefs(fx.repoDir).map((entry) => ({
    source: entry.source,
    envelope: entry.envelope,
  }));
  const capabilities = readCapabilitiesFromGitRefs(fx.repoDir).map((entry) => ({
    source: entry.source,
    digest: entry.envelope ? receiptDigest(entry.envelope) : null,
    envelope: entry.envelope,
  }));
  return { id, title, decision, receipts, capabilities };
}

function scenarioVerified() {
  const fx = createTestFixture();
  try {
    work(
      fx,
      "builder",
      "claude-builder",
      `node -e "require('fs').writeFileSync('app.js','export const v = 2;\\n'); console.log('Updated v to 2')"`,
      "dash-verified"
    );
    work(
      fx,
      "reviewer",
      "codex-reviewer",
      `node -e "console.log('Checked v equals 2'); console.log('Verdict: ready')"`,
      "dash-verified"
    );
    return collect(fx, "release-verified", "Distinct reviewer approved v2");
  } finally {
    fx.cleanup();
  }
}

function scenarioMissingReview() {
  const fx = createTestFixture();
  try {
    work(
      fx,
      "builder",
      "claude-builder",
      `node -e "require('fs').writeFileSync('app.js','export const v = 2;\\n'); console.log('Built without review')"`,
      "dash-missing"
    );
    return collect(fx, "release-missing-review", "Builder finished without review");
  } finally {
    fx.cleanup();
  }
}

function scenarioDrift() {
  const fx = createTestFixture();
  try {
    work(
      fx,
      "builder",
      "claude-builder",
      `node -e "require('fs').writeFileSync('app.js','export const v = 2;\\n'); console.log('Updated v to 2')"`,
      "dash-drift"
    );
    work(
      fx,
      "reviewer",
      "codex-reviewer",
      `node -e "console.log('Verdict: ready')"`,
      "dash-drift"
    );
    fs.writeFileSync(path.join(fx.repoDir, "app.js"), "export const v = 999;\n");
    return collect(fx, "release-drift", "Tree changed after approval");
  } finally {
    fx.cleanup();
  }
}

function scenarioSameSigner() {
  const fx = createTestFixture({ sameSigner: true });
  try {
    work(
      fx,
      "builder",
      "claude-builder",
      `node -e "console.log('Built with one key')"`,
      "dash-same"
    );
    work(
      fx,
      "reviewer",
      "codex-reviewer",
      `node -e "console.log('Verdict: ready')"`,
      "dash-same"
    );
    return collect(fx, "release-same-signer", "Two seats using one key");
  } finally {
    fx.cleanup();
  }
}

function diversityPolicy(fx, reviewerModel) {
  return {
    schema_version: "qorhub-openfactory/sod-policy/v1",
    require_distinct_signers: true,
    require_model_diversity: {
      reviewer_family: true,
      reviewer_vendor: true,
    },
    seats: {
      "claude-builder": {
        roles: ["builder"],
        key_thumbprint: fx.builderKp.key_thumbprint,
        model_family: "claude",
        model_vendor: "anthropic",
      },
      "codex-reviewer": {
        roles: ["reviewer"],
        key_thumbprint: fx.reviewerKp.key_thumbprint,
        model_family: reviewerModel.family,
        model_vendor: reviewerModel.vendor,
      },
    },
  };
}

function scenarioModelDiversePass() {
  const fx = createTestFixture();
  try {
    writePolicy(fx, diversityPolicy(fx, { family: "codex", vendor: "openai" }));
    work(fx, "builder", "claude-builder", `node -e "console.log('Built with claude')"`, "dash-div-pass");
    work(
      fx,
      "reviewer",
      "codex-reviewer",
      `node -e "console.log('Verdict: ready')"`,
      "dash-div-pass",
      { modelFamily: "codex", modelVendor: "openai" }
    );
    return collect(fx, "release-model-diverse", "Model-diverse reviewer approved the build");
  } finally {
    fx.cleanup();
  }
}

function scenarioModelDiverseFail() {
  const fx = createTestFixture();
  try {
    writePolicy(fx, diversityPolicy(fx, { family: "claude", vendor: "anthropic" }));
    work(fx, "builder", "claude-builder", `node -e "console.log('Built with claude')"`, "dash-div-fail");
    work(
      fx,
      "reviewer",
      "codex-reviewer",
      `node -e "console.log('Verdict: ready')"`,
      "dash-div-fail",
      { modelFamily: "claude", modelVendor: "anthropic" }
    );
    return collect(fx, "release-same-model", "Same model family and vendor reviewed the build");
  } finally {
    fx.cleanup();
  }
}

function taintPolicy(fx, extraSeats = {}) {
  return {
    schema_version: "qorhub-openfactory/sod-policy/v1",
    require_distinct_signers: true,
    taint_policy: {
      require_disclosure: true,
      require_extra_review_when_tainted: true,
      require_human_approval_when_tainted: false,
      require_model_diverse_review_when_tainted: true,
    },
    seats: {
      "claude-builder": {
        roles: ["builder"],
        key_thumbprint: fx.builderKp.key_thumbprint,
        model_family: "claude",
        model_vendor: "anthropic",
      },
      "codex-reviewer": {
        roles: ["reviewer"],
        key_thumbprint: fx.reviewerKp.key_thumbprint,
        model_family: "codex",
        model_vendor: "openai",
      },
      ...extraSeats,
    },
  };
}

function scenarioTaintPass() {
  const fx = createTestFixture();
  try {
    const extraKp = qorhubKeygen({ qorhubBin: QORHUB_BIN });
    saveSeatKey("gemini-independent", extraKp, fx.keyDir);
    writePolicy(
      fx,
      taintPolicy(fx, {
        "gemini-independent": {
          roles: ["independent_reviewer"],
          key_thumbprint: extraKp.key_thumbprint,
          model_family: "gemini",
          model_vendor: "google",
        },
      })
    );
    work(
      fx,
      "builder",
      "claude-builder",
      `node -e "console.log('Built after reading a PR comment')"`,
      "dash-taint-pass",
      {
        untrustedSources: [
          `type=pr_comment,digest=${WEB_DIGEST},uri=https://example.test/pr/1`,
        ],
      }
    );
    work(fx, "reviewer", "codex-reviewer", `node -e "console.log('Verdict: ready')"`, "dash-taint-pass");
    work(
      fx,
      "independent_reviewer",
      "gemini-independent",
      `node -e "console.log('Verdict: ready')"`,
      "dash-taint-pass"
    );
    return collect(fx, "release-taint-reviewed", "Tainted work passed extra independent review");
  } finally {
    fx.cleanup();
  }
}

function scenarioTaintFail() {
  const fx = createTestFixture();
  try {
    writePolicy(fx, taintPolicy(fx));
    work(
      fx,
      "builder",
      "claude-builder",
      `node -e "console.log('Built after reading a web page')"`,
      "dash-taint-fail",
      {
        untrustedSources: [
          { type: "web", digest_sha256: WEB_DIGEST, uri: "https://example.test/issue" },
        ],
      }
    );
    work(fx, "reviewer", "codex-reviewer", `node -e "console.log('Verdict: ready')"`, "dash-taint-fail");
    return collect(fx, "release-taint-missing-review", "Tainted work missing the required extra review");
  } finally {
    fx.cleanup();
  }
}

function delegationPolicy(fx, humanKp, extraSeats = {}) {
  return {
    schema_version: "qorhub-openfactory/sod-policy/v1",
    require_distinct_signers: true,
    require_delegation: true,
    delegators: {
      "human-root": {
        roles: ["delegator"],
        key_thumbprint: humanKp.key_thumbprint,
      },
    },
    seats: {
      "claude-builder": {
        roles: ["builder"],
        key_thumbprint: fx.builderKp.key_thumbprint,
      },
      "codex-reviewer": {
        roles: ["reviewer"],
        key_thumbprint: fx.reviewerKp.key_thumbprint,
      },
      ...extraSeats,
    },
  };
}

function issueSeatCap(fx, subjectSeat, extra = {}) {
  return issueCapability({
    cwd: fx.repoDir,
    keyDir: fx.keyDir,
    issuerSeat: extra.issuerSeat || "human-root",
    subjectSeat,
    paths: extra.paths || "app.js,.qorhub/**",
    actions: extra.actions || (subjectSeat.includes("reviewer") ? "review" : "write,read"),
    tools: extra.tools || "node,*",
    expiresUtc: extra.expiresUtc || futureExpiry(),
    parentEnvelope: extra.parentEnvelope,
    intentDigest: extra.intentDigest,
    qorhubBin: QORHUB_BIN,
  });
}

function scenarioDelegationPass() {
  const fx = createTestFixture();
  try {
    const humanKp = qorhubKeygen({ qorhubBin: QORHUB_BIN });
    const subKp = qorhubKeygen({ qorhubBin: QORHUB_BIN });
    saveSeatKey("human-root", humanKp, fx.keyDir);
    saveSeatKey("claude-subbuilder", subKp, fx.keyDir);
    writePolicy(
      fx,
      delegationPolicy(fx, humanKp, {
        "claude-subbuilder": {
          roles: ["builder"],
          key_thumbprint: subKp.key_thumbprint,
        },
      })
    );
    const parent = issueSeatCap(fx, "claude-builder", {
      paths: "app.js,docs/**",
      actions: "write,read,delegate",
      tools: "node,*",
    });
    issueCapability({
      cwd: fx.repoDir,
      keyDir: fx.keyDir,
      issuerSeat: "claude-builder",
      subjectSeat: "claude-subbuilder",
      paths: "app.js",
      actions: "write",
      tools: "node",
      expiresUtc: futureExpiry(2),
      parentEnvelope: parent.envelope,
      qorhubBin: QORHUB_BIN,
    });
    issueSeatCap(fx, "codex-reviewer");
    work(
      fx,
      "builder",
      "claude-subbuilder",
      `node -e "require('fs').writeFileSync('app.js','export const v = 2;\\n'); console.log('Built by attenuated subagent')"`,
      "dash-del-pass"
    );
    work(fx, "reviewer", "codex-reviewer", `node -e "console.log('Verdict: ready')"`, "dash-del-pass");
    return collect(fx, "release-delegation-attenuated", "Attenuated subagent stayed inside its capability");
  } finally {
    fx.cleanup();
  }
}

function scenarioDelegationFail() {
  const fx = createTestFixture();
  try {
    const humanKp = qorhubKeygen({ qorhubBin: QORHUB_BIN });
    saveSeatKey("human-root", humanKp, fx.keyDir);
    writePolicy(fx, delegationPolicy(fx, humanKp));
    const parent = issueSeatCap(fx, "claude-builder", {
      paths: "app.js",
      actions: "write,read",
      tools: "node",
    });
    const builderKey = loadSeatKey("claude-builder", fx.keyDir);
    const widenedPayload = {
      ...parent.envelope.payload,
      capability_id: "cap-widened",
      issuer_seat: "claude-builder",
      issuer_thumbprint: builderKey.key_thumbprint,
      signer_thumbprint: builderKey.key_thumbprint,
      subject_seat: "claude-builder",
      subject_thumbprint: builderKey.key_thumbprint,
      allowed_paths: ["app.js", "secrets.txt"],
      parent_capability_digest: capabilityDigest(parent.envelope),
      nonce: "widened",
      timestamp_utc: new Date().toISOString(),
    };
    const widened = signPayload(widenedPayload, builderKey, { qorhubBin: QORHUB_BIN });
    writeCapabilityToGitRef(fx.repoDir, "claude-builder", "cap-widened.json", widened);
    issueSeatCap(fx, "codex-reviewer");
    work(
      fx,
      "builder",
      "claude-builder",
      `node -e "require('fs').writeFileSync('app.js','export const v = 2;\\n'); console.log('Built under a widened capability')"`,
      "dash-del-fail"
    );
    work(fx, "reviewer", "codex-reviewer", `node -e "console.log('Verdict: ready')"`, "dash-del-fail");
    return collect(fx, "release-delegation-widened", "Widened capability chain was rejected");
  } finally {
    fx.cleanup();
  }
}

function setupIntentFixture({ allFour = false } = {}) {
  const fx = createTestFixture();
  const humanKp = qorhubKeygen({ qorhubBin: QORHUB_BIN });
  const verifierKp = qorhubKeygen({ qorhubBin: QORHUB_BIN });
  saveSeatKey("human-root", humanKp, fx.keyDir);
  saveSeatKey("gemini-verifier", verifierKp, fx.keyDir);

  const seats = {
    "claude-builder": {
      roles: ["builder"],
      key_thumbprint: fx.builderKp.key_thumbprint,
      model_family: "claude",
      model_vendor: "anthropic",
    },
    "codex-reviewer": {
      roles: ["reviewer"],
      key_thumbprint: fx.reviewerKp.key_thumbprint,
      model_family: "codex",
      model_vendor: "openai",
    },
    "gemini-verifier": {
      roles: ["verifier"],
      key_thumbprint: verifierKp.key_thumbprint,
      model_family: "gemini",
      model_vendor: "google",
    },
  };

  let independentKp = null;
  if (allFour) {
    independentKp = qorhubKeygen({ qorhubBin: QORHUB_BIN });
    saveSeatKey("gemini-independent", independentKp, fx.keyDir);
    seats["gemini-independent"] = {
      roles: ["independent_reviewer"],
      key_thumbprint: independentKp.key_thumbprint,
      model_family: "gemini",
      model_vendor: "google",
    };
  }

  const intent = {
    schema_version: INTENT_SCHEMA_V1,
    request: "Upgrade v to 2",
    acceptance_criteria: "app.js exports v = 2",
    acceptance_checks: [
      {
        id: "app-v2",
        type: "file_equals",
        path: "app.js",
        content: "export const v = 2;\n",
      },
    ],
  };
  fs.writeFileSync(
    path.join(fx.repoDir, ".qorhub", "intent.json"),
    JSON.stringify(intent, null, 2) + "\n"
  );

  const policy = {
    schema_version: "qorhub-openfactory/sod-policy/v1",
    require_distinct_signers: true,
    require_delegation: true,
    require_intent_reverification: true,
    delegators: {
      "human-root": {
        roles: ["delegator"],
        key_thumbprint: humanKp.key_thumbprint,
      },
    },
    seats,
  };
  if (allFour) {
    policy.require_model_diversity = { reviewer_family: true, reviewer_vendor: true };
    policy.taint_policy = {
      require_disclosure: true,
      require_extra_review_when_tainted: true,
      require_human_approval_when_tainted: false,
      require_model_diverse_review_when_tainted: true,
    };
  }
  writePolicy(fx, policy);
  commitAll(fx, "pin intent and policy");

  const digest = computeIntentDigest(intent);
  const expires = futureExpiry(1);
  const caps = [
    ["claude-builder", "write,read"],
    ["codex-reviewer", "review"],
    ["gemini-verifier", "verify"],
  ];
  if (allFour) caps.push(["gemini-independent", "review"]);
  for (const [seat, actions] of caps) {
    issueSeatCap(fx, seat, { actions, intentDigest: digest, expiresUtc: expires });
  }
  return { fx, digest };
}

function scenarioIntentPass() {
  const { fx } = setupIntentFixture();
  try {
    work(
      fx,
      "builder",
      "claude-builder",
      `node -e 'require("fs").writeFileSync("app.js", "export const v = 2;\\n"); console.log("Built")'`,
      "dash-intent-pass"
    );
    work(fx, "reviewer", "codex-reviewer", `node -e "console.log('Verdict: ready')"`, "dash-intent-pass");
    work(
      fx,
      "verifier",
      "gemini-verifier",
      `node -e "console.log('Re-running acceptance checks')"`,
      "dash-intent-pass"
    );
    return collect(fx, "release-intent-matched", "Independent re-verification matched the intent");
  } finally {
    fx.cleanup();
  }
}

function scenarioIntentFail() {
  const { fx } = setupIntentFixture();
  try {
    work(
      fx,
      "builder",
      "claude-builder",
      `node -e 'require("fs").writeFileSync("app.js", "export const v = 999;\\n"); console.log("Built the wrong value")'`,
      "dash-intent-fail"
    );
    work(fx, "reviewer", "codex-reviewer", `node -e "console.log('Verdict: ready')"`, "dash-intent-fail");
    const verified = work(
      fx,
      "verifier",
      "gemini-verifier",
      `node -e "console.log('Re-running acceptance checks')"`,
      "dash-intent-fail"
    );
    const claimed = structuredClone(verified.envelope.payload);
    claimed.verdict = "ready";
    claimed.predicate.verification.all_passed = true;
    claimed.predicate.verification.results = claimed.predicate.verification.results.map((row) => ({
      ...row,
      passed: true,
      detail: "match",
    }));
    const resigned = signPayload(claimed, loadSeatKey("gemini-verifier", fx.keyDir), {
      qorhubBin: QORHUB_BIN,
      handoverText: verified.envelope.handover_text,
    });
    writeReceiptToGitRef(fx.repoDir, "gemini-verifier", "dash-intent-fail-verifier.json", resigned);
    return collect(fx, "release-intent-claimed-fail", "Verifier claimed a failing acceptance check");
  } finally {
    fx.cleanup();
  }
}

function scenarioAllFourPass() {
  const { fx } = setupIntentFixture({ allFour: true });
  try {
    work(
      fx,
      "builder",
      "claude-builder",
      `node -e 'require("fs").writeFileSync("app.js", "export const v = 2;\\n"); console.log("Built after a PR comment")'`,
      "dash-all-four",
      {
        untrustedSources: [
          `type=pr_comment,digest=${WEB_DIGEST},uri=https://example.test/pr/4`,
        ],
      }
    );
    work(fx, "reviewer", "codex-reviewer", `node -e "console.log('Verdict: ready')"`, "dash-all-four");
    work(
      fx,
      "independent_reviewer",
      "gemini-independent",
      `node -e "console.log('Verdict: ready')"`,
      "dash-all-four"
    );
    work(
      fx,
      "verifier",
      "gemini-verifier",
      `node -e "console.log('Re-running acceptance checks')"`,
      "dash-all-four"
    );
    return collect(fx, "release-all-four", "All four Factory policies passed");
  } finally {
    fx.cleanup();
  }
}

export function generateSampleBundle() {
  const releases = [
    scenarioMissingReview(),
    scenarioVerified(),
    scenarioDrift(),
    scenarioSameSigner(),
    scenarioModelDiversePass(),
    scenarioModelDiverseFail(),
    scenarioTaintPass(),
    scenarioTaintFail(),
    scenarioDelegationPass(),
    scenarioDelegationFail(),
    scenarioIntentPass(),
    scenarioIntentFail(),
    scenarioAllFourPass(),
  ];
  return {
    schema_version: "qorhub-factory/dashboard-bundle/v1",
    generated_from: "qorhub-gate --json demo scenarios",
    viewer_notice:
      "This file is sample gate output. The dashboard displays it and does not verify signatures.",
    releases,
  };
}

export function writeSampleBundle(bundle, outDir = OUT_DIR) {
  fs.mkdirSync(outDir, { recursive: true });
  fs.writeFileSync(path.join(outDir, "factory.json"), JSON.stringify(bundle, null, 2) + "\n");
  fs.writeFileSync(
    path.join(outDir, "sample-data.js"),
    "window.QORHUB_FACTORY_DATA = " + JSON.stringify(bundle) + ";\n"
  );
}

const isMain =
  process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isMain) {
  const bundle = generateSampleBundle();
  writeSampleBundle(bundle);
  console.log(`Wrote ${bundle.releases.length} sample releases to dashboard/data/`);
  for (const release of bundle.releases) {
    const policies = (release.decision.policies || [])
      .filter((policy) =>
        ["model_diversity", "taint_gating", "delegation_valid", "intent_reverification"].includes(
          policy.id
        )
      )
      .map((policy) => `${policy.id}=${policy.result}`)
      .join(" ");
    console.log(`  ${release.decision.decision.padEnd(7)} ${release.title} · ${policies}`);
  }
}
