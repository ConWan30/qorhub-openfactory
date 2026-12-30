import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";

import { createTestFixture } from "../demo/fixture.mjs";
import { sha256Hex } from "../src/canonical.mjs";
import { evaluateGate, STATUS_BLOCK, STATUS_PASS } from "../src/gate.mjs";
import {
  computeWorktreeSnapshot,
  writeReceiptToGitRef,
} from "../src/git-snapshot.mjs";
import { loadSeatKey, saveSeatKey } from "../src/key-store.mjs";
import { qorhubKeygen, resolveQorhubBin } from "../src/qorhub-cli.mjs";
import { RECEIPT_SCHEMA_V1, signPayload } from "../src/receipt.mjs";
import { runWrappedWorker } from "../src/worker.mjs";

const QORHUB_BIN = resolveQorhubBin();

function writePolicy(fx, policy) {
  fs.writeFileSync(
    path.join(fx.repoDir, ".qorhub", "sod-policy.json"),
    JSON.stringify(policy, null, 2) + "\n"
  );
}

function diversityPolicy(fx, extraSeats = {}, diversity = {}) {
  return {
    schema_version: "qorhub-openfactory/sod-policy/v1",
    require_distinct_signers: true,
    require_model_diversity: {
      reviewer_family: true,
      reviewer_vendor: true,
      ...diversity,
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

function buildAndReview(fx, opts = {}) {
  runWrappedWorker({
    role: "builder",
    seat: "claude-builder",
    agentCmd: `node -e "console.log('Built with model diversity')"`,
    runId: opts.runId || "run-div-01",
    cwd: fx.repoDir,
    keyDir: fx.keyDir,
    qorhubBin: QORHUB_BIN,
    silent: true,
    modelFamily: opts.builderFamily || "claude",
    modelVendor: opts.builderVendor || "anthropic",
  });
  return runWrappedWorker({
    role: "reviewer",
    seat: opts.reviewerSeat || "codex-reviewer",
    agentCmd: `node -e "console.log('Verdict: ready')"`,
    runId: opts.runId || "run-div-01",
    cwd: fx.repoDir,
    keyDir: fx.keyDir,
    qorhubBin: QORHUB_BIN,
    silent: true,
    modelFamily: opts.reviewerFamily || "codex",
    modelVendor: opts.reviewerVendor || "openai",
  });
}

function signLegacyPair(fx) {
  const builderKey = loadSeatKey("claude-builder", fx.keyDir);
  const reviewerKey = loadSeatKey("codex-reviewer", fx.keyDir);
  const snap = computeWorktreeSnapshot(fx.repoDir);

  const builderHandover = "legacy built\n";
  writeReceiptToGitRef(
    fx.repoDir,
    "claude-builder",
    "legacy-builder.json",
    signPayload(
      {
        schema_version: RECEIPT_SCHEMA_V1,
        run_id: "legacy",
        role: "builder",
        seat: "claude-builder",
        head_sha: snap.head_sha,
        tree_sha256: snap.tree_sha256,
        verdict: "built",
        handover_sha256: sha256Hex(builderHandover),
        signer_thumbprint: builderKey.key_thumbprint,
        timestamp_utc: new Date().toISOString(),
      },
      builderKey,
      { qorhubBin: QORHUB_BIN, handoverText: builderHandover }
    )
  );

  const reviewerHandover = "Verdict: ready\n";
  writeReceiptToGitRef(
    fx.repoDir,
    "codex-reviewer",
    "legacy-reviewer.json",
    signPayload(
      {
        schema_version: RECEIPT_SCHEMA_V1,
        run_id: "legacy",
        role: "reviewer",
        seat: "codex-reviewer",
        head_sha: snap.head_sha,
        tree_sha256: snap.tree_sha256,
        verdict: "ready",
        handover_sha256: sha256Hex(reviewerHandover),
        signer_thumbprint: reviewerKey.key_thumbprint,
        timestamp_utc: new Date().toISOString(),
      },
      reviewerKey,
      { qorhubBin: QORHUB_BIN, handoverText: reviewerHandover }
    )
  );
}

describe("model-diverse separation of duties", () => {
  it("passes when builder and reviewer use distinct signed model families and vendors", () => {
    const fx = createTestFixture();
    try {
      writePolicy(fx, diversityPolicy(fx));
      buildAndReview(fx);
      const report = evaluateGate({ cwd: fx.repoDir, qorhubBin: QORHUB_BIN });
      assert.equal(report.exit_code, 0, JSON.stringify(report.reason_codes));
      assert.equal(report.status, STATUS_PASS);
      assert.equal(report.checks.model_diversity, true);
      assert.equal(report.builder.model.family, "claude");
      assert.equal(report.reviewer.model.family, "codex");
      assert.equal(report.decision, "PASS");
    } finally {
      fx.cleanup();
    }
  });

  it("rejects same-model review even when signing keys are distinct", () => {
    const fx = createTestFixture();
    try {
      const policy = diversityPolicy(fx);
      policy.seats["codex-reviewer"].model_family = "claude";
      policy.seats["codex-reviewer"].model_vendor = "anthropic";
      writePolicy(fx, policy);
      buildAndReview(fx, {
        reviewerFamily: "claude",
        reviewerVendor: "anthropic",
      });
      const report = evaluateGate({ cwd: fx.repoDir, qorhubBin: QORHUB_BIN });
      assert.equal(report.exit_code, 1);
      assert.equal(report.status, STATUS_BLOCK);
      assert.equal(report.decision, "BLOCKED");
      assert.equal(report.checks.distinct_signers, true);
      assert.equal(report.checks.model_diversity, false);
      assert.ok(report.reason_codes.includes("FAIL_SAME_MODEL_FAMILY"));
      assert.ok(report.reason_codes.includes("FAIL_SAME_MODEL_VENDOR"));
      assert.ok(report.missing_proof.includes("model_diversity"));
    } finally {
      fx.cleanup();
    }
  });

  it("rejects receipts whose signed model identity disagrees with the seat pin", () => {
    const fx = createTestFixture();
    try {
      writePolicy(fx, diversityPolicy(fx));
      buildAndReview(fx, {
        reviewerFamily: "gemini",
        reviewerVendor: "google",
      });
      const report = evaluateGate({ cwd: fx.repoDir, qorhubBin: QORHUB_BIN });
      assert.equal(report.exit_code, 1);
      assert.ok(report.reason_codes.includes("FAIL_MODEL_IDENTITY_MISMATCH"));
    } finally {
      fx.cleanup();
    }
  });

  it("fails closed when diversity is required but model fields are missing", () => {
    const fx = createTestFixture();
    try {
      writePolicy(fx, diversityPolicy(fx));
      signLegacyPair(fx);
      const report = evaluateGate({ cwd: fx.repoDir, qorhubBin: QORHUB_BIN });
      assert.equal(report.exit_code, 1);
      assert.ok(report.reason_codes.includes("FAIL_MODEL_IDENTITY_MISSING"));
      assert.ok(report.missing_proof.includes("builder.predicate.model"));
    } finally {
      fx.cleanup();
    }
  });

  it("still verifies legacy v1 receipts when diversity is not required", () => {
    const fx = createTestFixture();
    try {
      signLegacyPair(fx);
      const report = evaluateGate({ cwd: fx.repoDir, qorhubBin: QORHUB_BIN });
      assert.equal(report.exit_code, 0, JSON.stringify(report.reason_codes));
      assert.equal(report.status, STATUS_PASS);
    } finally {
      fx.cleanup();
    }
  });

  it("rejects a tampered model family because the ML-DSA-65 signature no longer matches", () => {
    const fx = createTestFixture();
    try {
      writePolicy(fx, diversityPolicy(fx));
      const review = buildAndReview(fx);
      const forged = structuredClone(review.envelope);
      forged.payload.predicate.model.family = "gemini";
      forged.payload.predicate.model.vendor = "google";
      writeReceiptToGitRef(
        fx.repoDir,
        "codex-reviewer",
        "run-div-01-reviewer.json",
        forged
      );

      const report = evaluateGate({ cwd: fx.repoDir, qorhubBin: QORHUB_BIN });
      assert.equal(report.exit_code, 1);
      assert.ok(report.reason_codes.includes("FAIL_INVALID_SIGNATURE"));
    } finally {
      fx.cleanup();
    }
  });

  it("rejects same-family approver when policy requires approver diversity", () => {
    const fx = createTestFixture();
    try {
      const approverKp = qorhubKeygen({ qorhubBin: QORHUB_BIN });
      saveSeatKey("claude-approver", approverKp, fx.keyDir);
      writePolicy(
        fx,
        diversityPolicy(
          fx,
          {
            "claude-approver": {
              roles: ["approver"],
              key_thumbprint: approverKp.key_thumbprint,
              model_family: "claude",
              model_vendor: "anthropic",
            },
          },
          { approver_family: true }
        )
      );
      buildAndReview(fx);
      runWrappedWorker({
        role: "approver",
        seat: "claude-approver",
        agentCmd: `node -e "console.log('Verdict: ready')"`,
        runId: "run-div-01",
        cwd: fx.repoDir,
        keyDir: fx.keyDir,
        qorhubBin: QORHUB_BIN,
        silent: true,
        modelFamily: "claude",
        modelVendor: "anthropic",
      });
      const report = evaluateGate({ cwd: fx.repoDir, qorhubBin: QORHUB_BIN });
      assert.equal(report.exit_code, 1);
      assert.ok(report.reason_codes.includes("FAIL_SAME_MODEL_FAMILY"));
    } finally {
      fx.cleanup();
    }
  });
});
