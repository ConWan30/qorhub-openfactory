import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";

import { createTestFixture } from "../demo/fixture.mjs";
import { sha256Hex } from "../src/canonical.mjs";
import { evaluateGate, STATUS_BLOCK, STATUS_PASS } from "../src/gate.mjs";
import { writeReceiptToGitRef } from "../src/git-snapshot.mjs";
import { loadSeatKey, saveSeatKey } from "../src/key-store.mjs";
import { qorhubKeygen, resolveQorhubBin } from "../src/qorhub-cli.mjs";
import { signPayload } from "../src/receipt.mjs";
import { runWrappedWorker } from "../src/worker.mjs";

const QORHUB_BIN = resolveQorhubBin();
const WEB_DIGEST = sha256Hex("<html>untrusted issue comment</html>");

function writePolicy(fx, policy) {
  fs.writeFileSync(
    path.join(fx.repoDir, ".qorhub", "sod-policy.json"),
    JSON.stringify(policy, null, 2) + "\n"
  );
}

function taintPolicy(fx, extraSeats = {}, taint = {}) {
  return {
    schema_version: "qorhub-openfactory/sod-policy/v1",
    require_distinct_signers: true,
    taint_policy: {
      require_disclosure: true,
      require_extra_review_when_tainted: true,
      require_human_approval_when_tainted: false,
      require_model_diverse_review_when_tainted: true,
      ...taint,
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

function runRole(fx, role, seat, extra = {}) {
  return runWrappedWorker({
    role,
    seat,
    agentCmd:
      extra.agentCmd ||
      (role === "builder"
        ? `node -e "console.log('Built after reading untrusted input')"`
        : `node -e "console.log('Verdict: ready')"`),
    runId: extra.runId || "run-taint-01",
    cwd: fx.repoDir,
    keyDir: fx.keyDir,
    qorhubBin: QORHUB_BIN,
    silent: true,
    modelFamily: extra.modelFamily,
    modelVendor: extra.modelVendor,
    untrustedSources: extra.untrustedSources,
  });
}

describe("untrusted-input taint tracking", () => {
  it("passes clean work when taint is disclosed and no untrusted input was consumed", () => {
    const fx = createTestFixture();
    try {
      writePolicy(fx, taintPolicy(fx));
      runRole(fx, "builder", "claude-builder", {
        modelFamily: "claude",
        modelVendor: "anthropic",
      });
      runRole(fx, "reviewer", "codex-reviewer", {
        modelFamily: "codex",
        modelVendor: "openai",
      });
      const report = evaluateGate({ cwd: fx.repoDir, qorhubBin: QORHUB_BIN });
      assert.equal(report.exit_code, 0, JSON.stringify(report.reason_codes));
      assert.equal(report.status, STATUS_PASS);
      assert.equal(report.taint.effective_tainted, false);
      assert.equal(report.checks.taint_gating, true);
    } finally {
      fx.cleanup();
    }
  });

  it("blocks tainted work that lacks the extra independent review", () => {
    const fx = createTestFixture();
    try {
      writePolicy(fx, taintPolicy(fx));
      runRole(fx, "builder", "claude-builder", {
        modelFamily: "claude",
        modelVendor: "anthropic",
        untrustedSources: [
          { type: "web", digest_sha256: WEB_DIGEST, uri: "https://example.test/issue" },
        ],
      });
      runRole(fx, "reviewer", "codex-reviewer", {
        modelFamily: "codex",
        modelVendor: "openai",
      });
      const report = evaluateGate({ cwd: fx.repoDir, qorhubBin: QORHUB_BIN });
      assert.equal(report.exit_code, 1);
      assert.equal(report.status, STATUS_BLOCK);
      assert.equal(report.taint.effective_tainted, true);
      assert.ok(report.reason_codes.includes("FAIL_TAINTED_WORK_REQUIRES_EXTRA_REVIEW"));
      assert.ok(report.missing_proof.includes("independent_reviewer_receipt"));
    } finally {
      fx.cleanup();
    }
  });

  it("propagates builder taint onto the reviewer receipt and passes with extra diverse review", () => {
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
      const built = runRole(fx, "builder", "claude-builder", {
        modelFamily: "claude",
        modelVendor: "anthropic",
        untrustedSources: [
          `type=pr_comment,digest=${WEB_DIGEST},uri=https://example.test/pr/1`,
        ],
      });
      const reviewed = runRole(fx, "reviewer", "codex-reviewer", {
        modelFamily: "codex",
        modelVendor: "openai",
      });
      assert.equal(reviewed.envelope.payload.predicate.taint.inherited_from.length, 1);
      assert.equal(
        reviewed.envelope.payload.predicate.taint.inherited_from[0].length,
        64
      );
      assert.equal(built.envelope.payload.predicate.taint.consumed_untrusted_input, true);

      runRole(fx, "independent_reviewer", "gemini-independent", {
        modelFamily: "gemini",
        modelVendor: "google",
      });
      const report = evaluateGate({ cwd: fx.repoDir, qorhubBin: QORHUB_BIN });
      assert.equal(report.exit_code, 0, JSON.stringify(report.reason_codes));
      assert.equal(report.taint.effective_tainted, true);
      assert.equal(report.checks.independent_reviewer_valid, true);
    } finally {
      fx.cleanup();
    }
  });

  it("rejects a reviewer receipt that tries to wash inherited taint", () => {
    const fx = createTestFixture();
    try {
      writePolicy(fx, taintPolicy(fx, {}, { require_extra_review_when_tainted: false, require_model_diverse_review_when_tainted: true }));
      runRole(fx, "builder", "claude-builder", {
        modelFamily: "claude",
        modelVendor: "anthropic",
        untrustedSources: [{ type: "mcp_tool", digest_sha256: WEB_DIGEST }],
      });
      const reviewed = runRole(fx, "reviewer", "codex-reviewer", {
        modelFamily: "codex",
        modelVendor: "openai",
      });
      const washed = structuredClone(reviewed.envelope);
      washed.payload.predicate.taint.inherited_from = [];
      washed.payload.predicate.taint.consumed_untrusted_input = false;
      washed.payload.predicate.taint.sources = [];
      // Re-sign is not done: washing without a new signature must fail closed.
      writeReceiptToGitRef(
        fx.repoDir,
        "codex-reviewer",
        "run-taint-01-reviewer.json",
        washed
      );
      const report = evaluateGate({ cwd: fx.repoDir, qorhubBin: QORHUB_BIN });
      assert.equal(report.exit_code, 1);
      assert.ok(report.reason_codes.includes("FAIL_INVALID_SIGNATURE"));
    } finally {
      fx.cleanup();
    }
  });

  it("requires human approval for tainted work when policy asks for it", () => {
    const fx = createTestFixture();
    try {
      writePolicy(
        fx,
        taintPolicy(
          fx,
          {},
          {
            require_extra_review_when_tainted: false,
            require_model_diverse_review_when_tainted: false,
            require_human_approval_when_tainted: true,
          }
        )
      );
      runRole(fx, "builder", "claude-builder", {
        untrustedSources: [{ type: "issue_comment", digest_sha256: WEB_DIGEST }],
      });
      runRole(fx, "reviewer", "codex-reviewer");
      const report = evaluateGate({ cwd: fx.repoDir, qorhubBin: QORHUB_BIN });
      assert.equal(report.exit_code, 1);
      assert.ok(
        report.reason_codes.includes("FAIL_TAINTED_WORK_REQUIRES_HUMAN_APPROVAL")
      );
      assert.ok(report.missing_proof.includes("approver_receipt"));
    } finally {
      fx.cleanup();
    }
  });

  it("still treats builder-tainted work as tainted if a reviewer re-signs a washed record", () => {
    const fx = createTestFixture();
    try {
      writePolicy(
        fx,
        taintPolicy(fx, {}, {
          require_extra_review_when_tainted: true,
          require_model_diverse_review_when_tainted: false,
        })
      );
      runRole(fx, "builder", "claude-builder", {
        untrustedSources: [{ type: "web", digest_sha256: WEB_DIGEST }],
      });
      const reviewed = runRole(fx, "reviewer", "codex-reviewer");
      const washedPayload = structuredClone(reviewed.envelope.payload);
      washedPayload.predicate.taint = {
        schema_version: "qorhub-openfactory/taint/v1",
        consumed_untrusted_input: false,
        sources: [],
        inherited_from: [],
      };
      const resigned = signPayload(
        washedPayload,
        loadSeatKey("codex-reviewer", fx.keyDir),
        {
          qorhubBin: QORHUB_BIN,
          handoverText: reviewed.envelope.handover_text,
        }
      );
      writeReceiptToGitRef(
        fx.repoDir,
        "codex-reviewer",
        "run-taint-01-reviewer.json",
        resigned
      );
      const report = evaluateGate({ cwd: fx.repoDir, qorhubBin: QORHUB_BIN });
      assert.equal(report.exit_code, 1);
      assert.equal(report.taint.effective_tainted, true);
      assert.ok(report.reason_codes.includes("FAIL_TAINT_PROPAGATION_BROKEN"));
      assert.ok(report.reason_codes.includes("FAIL_TAINTED_WORK_REQUIRES_EXTRA_REVIEW"));
    } finally {
      fx.cleanup();
    }
  });

  it("fails closed when taint disclosure is required but the record is missing", () => {
    const fx = createTestFixture();
    try {
      // Sign under the default policy so receipts omit taint disclosure, then
      // enable a policy that requires the signed taint record.
      runRole(fx, "builder", "claude-builder");
      runRole(fx, "reviewer", "codex-reviewer");
      writePolicy(fx, taintPolicy(fx));
      const report = evaluateGate({ cwd: fx.repoDir, qorhubBin: QORHUB_BIN });
      assert.equal(report.exit_code, 1);
      assert.ok(report.reason_codes.includes("FAIL_TAINT_RECORD_MISSING"));
    } finally {
      fx.cleanup();
    }
  });
});
