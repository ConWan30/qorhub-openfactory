import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import { createTestFixture } from "../demo/fixture.mjs";
import { evaluateGate, STATUS_BLOCK, STATUS_PASS } from "../src/gate.mjs";
import { runGit } from "../src/git-snapshot.mjs";
import { saveSeatKey } from "../src/key-store.mjs";
import {
  buildFactoryPolicy,
  readOpenFactoryLayout,
  resolveWorkflowPolicy,
} from "../src/openfactory-preset.mjs";
import { qorhubKeygen, resolveQorhubBin } from "../src/qorhub-cli.mjs";
import { issueTestLock } from "../src/test-integrity.mjs";
import { runWrappedWorker } from "../src/worker.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const PRESET_BIN = path.join(ROOT, "bin", "qorhub-factory-preset.mjs");
const TEMPLATE = path.join(ROOT, "templates", "openfactory-factory");
const QORHUB_BIN = resolveQorhubBin();

const BASE_TEST = `import assert from "node:assert/strict";
assert.equal(1, 1);
assert.ok(true);
`;

function copyFactory(repoDir) {
  fs.cpSync(TEMPLATE, path.join(repoDir, "factory"), { recursive: true });
}

function writePolicy(fx, policy) {
  fs.writeFileSync(
    path.join(fx.repoDir, ".qorhub", "sod-policy.json"),
    JSON.stringify(policy, null, 2) + "\n"
  );
}

function setupFactoryFixture({
  workflowSeats = true,
  sameLeadReviewer = false,
  writeFactory = true,
  lockTests = false,
} = {}) {
  const fx = createTestFixture();
  const leadKp = qorhubKeygen({ qorhubBin: QORHUB_BIN });
  saveSeatKey("lead", leadKp, fx.keyDir);
  saveSeatKey("builder", fx.builderKp, fx.keyDir);
  saveSeatKey("reviewer", sameLeadReviewer ? leadKp : fx.reviewerKp, fx.keyDir);

  if (writeFactory) copyFactory(fx.repoDir);
  fs.mkdirSync(path.join(fx.repoDir, "test"), { recursive: true });
  fs.writeFileSync(path.join(fx.repoDir, "test", "app.test.mjs"), BASE_TEST);

  const reviewerKp = sameLeadReviewer ? leadKp : fx.reviewerKp;
  const policy = workflowSeats
    ? {
        schema_version: "qorhub-openfactory/sod-policy/v1",
        require_distinct_signers: true,
        delegators: {
          lead: { roles: ["delegator", "principal"], key_thumbprint: leadKp.key_thumbprint },
        },
        principals: {
          lead: { roles: ["principal"], key_thumbprint: leadKp.key_thumbprint },
        },
        seats: {
          lead: {
            roles: ["delegator", "principal"],
            key_thumbprint: leadKp.key_thumbprint,
          },
          builder: {
            roles: ["builder"],
            key_thumbprint: fx.builderKp.key_thumbprint,
          },
          reviewer: {
            roles: ["reviewer"],
            key_thumbprint: reviewerKp.key_thumbprint,
          },
        },
      }
    : fx.policy;
  writePolicy(fx, policy);
  runGit(["add", "-A"], { cwd: fx.repoDir });
  runGit(["commit", "-m", "pin factory preset"], { cwd: fx.repoDir });

  if (lockTests) {
    issueTestLock({
      cwd: fx.repoDir,
      signerSeat: "lead",
      keyDir: fx.keyDir,
      qorhubBin: QORHUB_BIN,
      policy,
      out: path.join(fx.repoDir, ".qorhub", "test-lock.json"),
    });
  }
  return { fx, leadKp, reviewerKp, policy };
}

function runRelease(fx, { builderSeat = "builder", reviewerSeat = "reviewer" } = {}) {
  runWrappedWorker({
    role: "builder",
    seat: builderSeat,
    agentCmd: `node -e "const fs=require('fs'); fs.writeFileSync('app.js','export const v = 2;\\n'); console.log('Built')"`,
    runId: "run-factory-01",
    cwd: fx.repoDir,
    keyDir: fx.keyDir,
    qorhubBin: QORHUB_BIN,
    silent: true,
  });
  runWrappedWorker({
    role: "reviewer",
    seat: reviewerSeat,
    agentCmd: `node -e "console.log('Verdict: ready')"`,
    runId: "run-factory-01",
    cwd: fx.repoDir,
    keyDir: fx.keyDir,
    qorhubBin: QORHUB_BIN,
    silent: true,
  });
}

describe("OpenFactory factory/ preset", () => {
  it("reads the OpenFactory factory layout and standard workflows", () => {
    const layout = readOpenFactoryLayout({ cwd: ROOT, factoryDir: "templates/openfactory-factory" });
    assert.equal(layout.ok, true, layout.error || layout.reasons?.join(", "));
    assert.deepEqual(Object.keys(layout.roles).sort(), ["builder", "lead", "reviewer"]);
    assert.deepEqual(Object.keys(layout.workflows).sort(), ["bug", "feature", "review", "upkeep"]);
    assert.equal(layout.roles.lead.edits, false);
    assert.equal(layout.roles.reviewer.reviews, true);
    assert.equal(resolveWorkflowPolicy("bug", layout).defaults.require_test_integrity, true);
    assert.equal(resolveWorkflowPolicy("review", layout).defaults.require_test_integrity, false);
  });

  it("keeps the previous gate behavior when --factory-dir is omitted", () => {
    const fx = createTestFixture();
    try {
      runRelease(fx, { builderSeat: "claude-builder", reviewerSeat: "codex-reviewer" });
      const decision = evaluateGate({ cwd: fx.repoDir, qorhubBin: QORHUB_BIN });
      assert.equal(decision.status, STATUS_PASS);
      assert.equal(
        decision.policies.some((policy) => policy.id === "factory_preset"),
        false
      );
    } finally {
      fx.cleanup();
    }
  });

  it("passes a review workflow with distinct lead, builder, and reviewer keys", () => {
    const { fx } = setupFactoryFixture();
    try {
      runRelease(fx);
      const decision = evaluateGate({
        cwd: fx.repoDir,
        factoryDir: "factory",
        workflow: "review",
        qorhubBin: QORHUB_BIN,
      });
      assert.equal(decision.status, STATUS_PASS);
      const row = decision.policies.find((policy) => policy.id === "factory_preset");
      assert.equal(row.result, "pass");
      assert.equal(decision.checks.factory_preset, true);
    } finally {
      fx.cleanup();
    }
  });

  it("enables test integrity for the bug workflow and blocks a missing lock", () => {
    const { fx } = setupFactoryFixture();
    try {
      runRelease(fx);
      const decision = evaluateGate({
        cwd: fx.repoDir,
        factoryDir: "factory",
        workflow: "bug",
        qorhubBin: QORHUB_BIN,
      });
      assert.equal(decision.status, STATUS_BLOCK);
      assert.ok(decision.reason_codes.includes("FAIL_TEST_LOCK_MISSING"));
      const integrity = decision.policies.find((policy) => policy.id === "test_integrity");
      assert.equal(integrity.result, "fail");
    } finally {
      fx.cleanup();
    }
  });

  it("passes the bug workflow when the signed test lock matches", () => {
    const { fx } = setupFactoryFixture({ lockTests: true });
    try {
      runRelease(fx);
      const decision = evaluateGate({
        cwd: fx.repoDir,
        factoryDir: "factory",
        workflow: "bug",
        qorhubBin: QORHUB_BIN,
      });
      assert.equal(decision.status, STATUS_PASS);
      assert.equal(
        decision.policies.find((policy) => policy.id === "test_integrity").result,
        "pass"
      );
    } finally {
      fx.cleanup();
    }
  });

  it("blocks the lead from self-approving as reviewer", () => {
    const { fx } = setupFactoryFixture({ sameLeadReviewer: true });
    try {
      runRelease(fx);
      const decision = evaluateGate({
        cwd: fx.repoDir,
        factoryDir: "factory",
        workflow: "review",
        qorhubBin: QORHUB_BIN,
      });
      assert.equal(decision.status, STATUS_BLOCK);
      assert.ok(decision.reason_codes.includes("FAIL_LEAD_SELF_APPROVAL"));
      assert.ok(decision.reason_codes.includes("FAIL_SELF_APPROVAL_SAME_SIGNER"));
    } finally {
      fx.cleanup();
    }
  });

  it("fails closed when factory/ is missing", () => {
    const { fx } = setupFactoryFixture({ writeFactory: false });
    try {
      runRelease(fx);
      const decision = evaluateGate({
        cwd: fx.repoDir,
        factoryDir: "factory",
        workflow: "feature",
        qorhubBin: QORHUB_BIN,
      });
      assert.equal(decision.status, STATUS_BLOCK);
      assert.ok(decision.reason_codes.includes("FAIL_FACTORY_PRESET_MISSING"));
    } finally {
      fx.cleanup();
    }
  });

  it("fails closed when factory.json is malformed", () => {
    const { fx } = setupFactoryFixture();
    try {
      fs.writeFileSync(path.join(fx.repoDir, "factory", "factory.json"), "{not-json\n");
      runRelease(fx);
      const decision = evaluateGate({
        cwd: fx.repoDir,
        factoryDir: "factory",
        workflow: "feature",
        qorhubBin: QORHUB_BIN,
      });
      assert.equal(decision.status, STATUS_BLOCK);
      assert.ok(decision.reason_codes.includes("FAIL_FACTORY_PRESET_INVALID"));
    } finally {
      fx.cleanup();
    }
  });

  it("fails closed when the workflow is missing or unknown", () => {
    const { fx } = setupFactoryFixture();
    try {
      runRelease(fx);
      const missing = evaluateGate({
        cwd: fx.repoDir,
        factoryDir: "factory",
        qorhubBin: QORHUB_BIN,
      });
      assert.equal(missing.status, STATUS_BLOCK);
      assert.ok(missing.reason_codes.includes("FAIL_FACTORY_WORKFLOW_MISSING"));
      const unknown = evaluateGate({
        cwd: fx.repoDir,
        factoryDir: "factory",
        workflow: "release",
        qorhubBin: QORHUB_BIN,
      });
      assert.equal(unknown.status, STATUS_BLOCK);
      assert.ok(unknown.reason_codes.includes("FAIL_FACTORY_WORKFLOW_UNKNOWN"));
    } finally {
      fx.cleanup();
    }
  });

  it("fails closed when a required OpenFactory workflow is missing", () => {
    const { fx } = setupFactoryFixture();
    try {
      fs.unlinkSync(path.join(fx.repoDir, "factory", "workflows", "upkeep.md"));
      runRelease(fx);
      const decision = evaluateGate({
        cwd: fx.repoDir,
        factoryDir: "factory",
        workflow: "feature",
        qorhubBin: QORHUB_BIN,
      });
      assert.equal(decision.status, STATUS_BLOCK);
      assert.ok(decision.reason_codes.includes("FAIL_FACTORY_PRESET_INVALID"));
    } finally {
      fx.cleanup();
    }
  });

  it("fails closed when lead and builder share a key", () => {
    const { fx, leadKp } = setupFactoryFixture();
    try {
      const policy = JSON.parse(
        fs.readFileSync(path.join(fx.repoDir, ".qorhub", "sod-policy.json"), "utf8")
      );
      policy.seats.builder.key_thumbprint = leadKp.key_thumbprint;
      writePolicy(fx, policy);
      runGit(["add", "-A"], { cwd: fx.repoDir });
      runGit(["commit", "-m", "collapse lead and builder keys"], { cwd: fx.repoDir });
      saveSeatKey("builder", leadKp, fx.keyDir);
      runRelease(fx);
      const decision = evaluateGate({
        cwd: fx.repoDir,
        factoryDir: "factory",
        workflow: "review",
        qorhubBin: QORHUB_BIN,
      });
      assert.equal(decision.status, STATUS_BLOCK);
      assert.ok(decision.reason_codes.includes("FAIL_FACTORY_SEATS_NOT_DISTINCT"));
    } finally {
      fx.cleanup();
    }
  });

  it("maps existing claude-builder and codex-reviewer seats when lead is listed", () => {
    const { fx, leadKp } = setupFactoryFixture({ workflowSeats: false });
    try {
      const policy = {
        ...fx.policy,
        delegators: {
          lead: { roles: ["delegator", "principal"], key_thumbprint: leadKp.key_thumbprint },
        },
        principals: {
          lead: { roles: ["principal"], key_thumbprint: leadKp.key_thumbprint },
        },
      };
      writePolicy(fx, policy);
      runGit(["add", "-A"], { cwd: fx.repoDir });
      runGit(["commit", "-m", "map legacy seat names"], { cwd: fx.repoDir });
      runRelease(fx, { builderSeat: "claude-builder", reviewerSeat: "codex-reviewer" });
      const decision = evaluateGate({
        cwd: fx.repoDir,
        factoryDir: "factory",
        workflow: "review",
        qorhubBin: QORHUB_BIN,
      });
      assert.equal(decision.status, STATUS_PASS);
      const row = decision.policies.find((policyRow) => policyRow.id === "factory_preset");
      assert.equal(row.details.seats.builder, "claude-builder");
      assert.equal(row.details.seats.reviewer, "codex-reviewer");
      assert.equal(row.details.seats.lead, "lead");
    } finally {
      fx.cleanup();
    }
  });

  it("reads factory/ from the policy ref so a candidate cannot rewrite roles", () => {
    const { fx } = setupFactoryFixture();
    try {
      fs.writeFileSync(
        path.join(fx.repoDir, "factory", "roles", "lead.md"),
        "---\nname: Lead\ndoes: edits and reviews\nedits: yes\nreviews: yes\n---\n# Lead\n"
      );
      runRelease(fx);
      const fromWorktree = evaluateGate({
        cwd: fx.repoDir,
        factoryDir: "factory",
        workflow: "review",
        qorhubBin: QORHUB_BIN,
      });
      assert.equal(fromWorktree.status, STATUS_BLOCK);
      assert.ok(fromWorktree.reason_codes.includes("FAIL_FACTORY_PRESET_INVALID"));
      const fromBase = evaluateGate({
        cwd: fx.repoDir,
        factoryDir: "factory",
        workflow: "review",
        policyRef: "HEAD",
        qorhubBin: QORHUB_BIN,
      });
      assert.equal(fromBase.status, STATUS_PASS);
    } finally {
      fx.cleanup();
    }
  });

  it("enforces optional model diversity between builder and reviewer", () => {
    const { fx } = setupFactoryFixture();
    try {
      runWrappedWorker({
        role: "builder",
        seat: "builder",
        agentCmd: `node -e "const fs=require('fs'); fs.writeFileSync('app.js','export const v = 2;\\n'); console.log('Built')"`,
        runId: "run-factory-div",
        cwd: fx.repoDir,
        keyDir: fx.keyDir,
        qorhubBin: QORHUB_BIN,
        modelFamily: "claude",
        modelVendor: "anthropic",
        silent: true,
      });
      runWrappedWorker({
        role: "reviewer",
        seat: "reviewer",
        agentCmd: `node -e "console.log('Verdict: ready')"`,
        runId: "run-factory-div",
        cwd: fx.repoDir,
        keyDir: fx.keyDir,
        qorhubBin: QORHUB_BIN,
        modelFamily: "claude",
        modelVendor: "anthropic",
        silent: true,
      });
      const sameModel = evaluateGate({
        cwd: fx.repoDir,
        factoryDir: "factory",
        workflow: "review",
        requireModelDiversity: true,
        qorhubBin: QORHUB_BIN,
      });
      assert.equal(sameModel.status, STATUS_BLOCK);
      assert.ok(sameModel.reason_codes.includes("FAIL_SAME_MODEL_FAMILY"));
    } finally {
      fx.cleanup();
    }
  });

  it("discovers a .factory home when inspect is given no explicit directory", () => {
    const { fx } = setupFactoryFixture({ writeFactory: false });
    try {
      fs.cpSync(TEMPLATE, path.join(fx.repoDir, ".factory"), { recursive: true });
      const layout = readOpenFactoryLayout({ cwd: fx.repoDir });
      assert.equal(layout.ok, true, layout.error || layout.reasons?.join(", "));
      assert.equal(layout.factory_dir, ".factory");
    } finally {
      fx.cleanup();
    }
  });

  it("resolves feature and upkeep defaults onto a factory-neutral policy", () => {
    const layout = readOpenFactoryLayout({ cwd: ROOT, factoryDir: "templates/openfactory-factory" });
    const feature = buildFactoryPolicy({
      layout,
      workflow: "feature",
      leadThumbprint: "qorkey:sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      builderThumbprint: "qorkey:sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
      reviewerThumbprint: "qorkey:sha256:cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc",
    });
    assert.equal(feature.ok, true);
    assert.equal(feature.policy.schema_version, "qorhub-openfactory/sod-policy/v1");
    assert.equal(feature.policy.require_test_integrity, true);
    assert.equal(feature.policy.seats.lead.roles.includes("delegator"), true);
    const review = buildFactoryPolicy({ layout, workflow: "review" });
    assert.equal(review.policy.require_test_integrity, false);
    const upkeep = buildFactoryPolicy({ layout, workflow: "upkeep" });
    assert.equal(upkeep.policy.require_test_integrity, true);
  });

  it("inspects a factory and writes a policy through the CLI", () => {
    const { fx, leadKp } = setupFactoryFixture();
    try {
      const inspected = spawnSync(
        process.execPath,
        [PRESET_BIN, "inspect", "--cwd", fx.repoDir, "--factory-dir", "factory"],
        { encoding: "utf8" }
      );
      assert.equal(inspected.status, 0, inspected.stderr);
      const layout = JSON.parse(inspected.stdout);
      assert.equal(layout.ok, true);
      const out = path.join(fx.repoDir, ".qorhub", "preset-policy.json");
      const inited = spawnSync(
        process.execPath,
        [
          PRESET_BIN,
          "init",
          "--cwd",
          fx.repoDir,
          "--factory-dir",
          "factory",
          "--workflow",
          "feature",
          "--lead-thumbprint",
          leadKp.key_thumbprint,
          "--builder-thumbprint",
          fx.builderKp.key_thumbprint,
          "--reviewer-thumbprint",
          fx.reviewerKp.key_thumbprint,
          "--out",
          out,
        ],
        { encoding: "utf8" }
      );
      assert.equal(inited.status, 0, inited.stderr);
      const written = JSON.parse(fs.readFileSync(out, "utf8"));
      assert.equal(written.seats.builder.roles[0], "builder");
      assert.equal(written.require_test_integrity, true);
    } finally {
      fx.cleanup();
    }
  });
});
