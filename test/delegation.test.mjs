import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";

import { createTestFixture } from "../demo/fixture.mjs";
import {
  capabilityDigest,
  issueCapability,
} from "../src/delegation.mjs";
import { evaluateGate, STATUS_BLOCK, STATUS_PASS } from "../src/gate.mjs";
import { writeCapabilityToGitRef } from "../src/git-snapshot.mjs";
import { loadSeatKey, saveSeatKey } from "../src/key-store.mjs";
import { qorhubKeygen, resolveQorhubBin } from "../src/qorhub-cli.mjs";
import { signPayload } from "../src/receipt.mjs";
import { runWrappedWorker } from "../src/worker.mjs";

const QORHUB_BIN = resolveQorhubBin();

function writePolicy(fx, policy) {
  fs.writeFileSync(
    path.join(fx.repoDir, ".qorhub", "sod-policy.json"),
    JSON.stringify(policy, null, 2) + "\n"
  );
}

function futureExpiry(hours = 24) {
  return new Date(Date.now() + hours * 3600 * 1000).toISOString();
}

function setupDelegationFixture() {
  const fx = createTestFixture();
  const humanKp = qorhubKeygen({ qorhubBin: QORHUB_BIN });
  saveSeatKey("human-root", humanKp, fx.keyDir);
  writePolicy(fx, {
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
    },
  });
  return { fx, humanKp };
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
    qorhubBin: QORHUB_BIN,
  });
}

function buildAndReview(fx, builderCmd) {
  runWrappedWorker({
    role: "builder",
    seat: "claude-builder",
    agentCmd:
      builderCmd ||
      `node -e "require('fs').writeFileSync('app.js','export const v = 2;\\n'); console.log('Built')"` ,
    runId: "run-del-01",
    cwd: fx.repoDir,
    keyDir: fx.keyDir,
    qorhubBin: QORHUB_BIN,
    silent: true,
    tools: ["node"],
  });
  runWrappedWorker({
    role: "reviewer",
    seat: "codex-reviewer",
    agentCmd: `node -e "console.log('Verdict: ready')"`,
    runId: "run-del-01",
    cwd: fx.repoDir,
    keyDir: fx.keyDir,
    qorhubBin: QORHUB_BIN,
    silent: true,
    tools: ["node"],
  });
}

describe("signed narrowing delegation", () => {
  it("passes when every receipt stays inside an unexpired capability chain", () => {
    const { fx } = setupDelegationFixture();
    try {
      issueSeatCap(fx, "claude-builder");
      issueSeatCap(fx, "codex-reviewer");
      buildAndReview(fx);
      const report = evaluateGate({ cwd: fx.repoDir, qorhubBin: QORHUB_BIN });
      assert.equal(report.exit_code, 0, JSON.stringify(report));
      assert.equal(report.status, STATUS_PASS);
      assert.equal(report.checks.delegation_valid, true);
    } finally {
      fx.cleanup();
    }
  });

  it("rejects an expired capability", () => {
    const { fx } = setupDelegationFixture();
    try {
      issueSeatCap(fx, "claude-builder", {
        expiresUtc: new Date(Date.now() - 60_000).toISOString(),
      });
      issueSeatCap(fx, "codex-reviewer");
      buildAndReview(fx);
      const report = evaluateGate({ cwd: fx.repoDir, qorhubBin: QORHUB_BIN });
      assert.equal(report.exit_code, 1);
      assert.equal(report.status, STATUS_BLOCK);
      assert.ok(report.reason_codes.includes("FAIL_DELEGATION_EXPIRED"));
    } finally {
      fx.cleanup();
    }
  });

  it("rejects a widened child capability even if it is re-signed", () => {
    const { fx } = setupDelegationFixture();
    try {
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
      writeCapabilityToGitRef(
        fx.repoDir,
        "claude-builder",
        "cap-widened.json",
        widened
      );
      issueSeatCap(fx, "codex-reviewer");
      buildAndReview(fx);
      const report = evaluateGate({ cwd: fx.repoDir, qorhubBin: QORHUB_BIN });
      assert.equal(report.exit_code, 1);
      assert.ok(report.reason_codes.includes("FAIL_DELEGATION_WIDENED"));
    } finally {
      fx.cleanup();
    }
  });

  it("rejects a write outside the delegated paths", () => {
    const { fx } = setupDelegationFixture();
    try {
      issueSeatCap(fx, "claude-builder", { paths: "README.md" });
      issueSeatCap(fx, "codex-reviewer");
      buildAndReview(fx);
      const report = evaluateGate({ cwd: fx.repoDir, qorhubBin: QORHUB_BIN });
      assert.equal(report.exit_code, 1);
      assert.ok(report.reason_codes.includes("FAIL_ACTION_OUTSIDE_DELEGATION"));
    } finally {
      fx.cleanup();
    }
  });

  it("rejects a broken chain whose parent capability is missing", () => {
    const { fx } = setupDelegationFixture();
    try {
      const parent = issueSeatCap(fx, "claude-builder");
      const builderKey = loadSeatKey("claude-builder", fx.keyDir);
      const childPayload = {
        ...parent.envelope.payload,
        capability_id: "cap-orphan",
        issuer_seat: "claude-builder",
        issuer_thumbprint: builderKey.key_thumbprint,
        signer_thumbprint: builderKey.key_thumbprint,
        parent_capability_digest: "ab".repeat(32),
        nonce: "orphan",
        timestamp_utc: new Date().toISOString(),
      };
      const child = signPayload(childPayload, builderKey, { qorhubBin: QORHUB_BIN });
      writeCapabilityToGitRef(fx.repoDir, "claude-builder", "cap-orphan.json", child);
      issueSeatCap(fx, "codex-reviewer");
      buildAndReview(fx);
      const report = evaluateGate({ cwd: fx.repoDir, qorhubBin: QORHUB_BIN });
      assert.equal(report.exit_code, 1);
      assert.ok(
        report.reason_codes.includes("FAIL_DELEGATION_CHAIN_BROKEN") ||
          report.reason_codes.includes("FAIL_DELEGATION_MISSING")
      );
    } finally {
      fx.cleanup();
    }
  });

  it("accepts a properly attenuated subagent capability", () => {
    const { fx } = setupDelegationFixture();
    try {
      const subKp = qorhubKeygen({ qorhubBin: QORHUB_BIN });
      saveSeatKey("claude-subbuilder", subKp, fx.keyDir);
      const policy = JSON.parse(
        fs.readFileSync(path.join(fx.repoDir, ".qorhub", "sod-policy.json"), "utf8")
      );
      policy.seats["claude-subbuilder"] = {
        roles: ["builder"],
        key_thumbprint: subKp.key_thumbprint,
      };
      // Keep the original builder seat authorized; this case uses the subbuilder
      // as the actual builder after attenuation.
      policy.seats["claude-builder"].roles = ["builder"];
      writePolicy(fx, policy);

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

      runWrappedWorker({
        role: "builder",
        seat: "claude-subbuilder",
        agentCmd: `node -e "require('fs').writeFileSync('app.js','export const v = 2;\\n'); console.log('Built by subagent')"`,
        runId: "run-del-sub",
        cwd: fx.repoDir,
        keyDir: fx.keyDir,
        qorhubBin: QORHUB_BIN,
        silent: true,
        tools: ["node"],
      });
      runWrappedWorker({
        role: "reviewer",
        seat: "codex-reviewer",
        agentCmd: `node -e "console.log('Verdict: ready')"`,
        runId: "run-del-sub",
        cwd: fx.repoDir,
        keyDir: fx.keyDir,
        qorhubBin: QORHUB_BIN,
        silent: true,
        tools: ["node"],
      });
      const report = evaluateGate({ cwd: fx.repoDir, qorhubBin: QORHUB_BIN });
      assert.equal(report.exit_code, 0, JSON.stringify(report.reason_codes));
      assert.equal(report.checks.delegation_valid, true);
    } finally {
      fx.cleanup();
    }
  });
});
