import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import { createTestFixture } from "../demo/fixture.mjs";
import { evaluateGate } from "../src/gate.mjs";
import { resolveQorhubBin } from "../src/qorhub-cli.mjs";
import { runWrappedWorker } from "../src/worker.mjs";

const QORHUB_BIN = resolveQorhubBin();
const GATE_BIN = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "bin", "qorhub-gate.mjs");

describe("machine-readable gate evidence", () => {
  it("emits per-policy JSON that names missing proof for a BLOCKED release", () => {
    const fx = createTestFixture();
    try {
      runWrappedWorker({
        role: "builder",
        seat: "claude-builder",
        agentCmd: `node -e "console.log('Built without review')"`,
        runId: "run-evidence-01",
        cwd: fx.repoDir,
        keyDir: fx.keyDir,
        qorhubBin: QORHUB_BIN,
        silent: true,
      });
      const report = evaluateGate({ cwd: fx.repoDir, qorhubBin: QORHUB_BIN });
      assert.equal(report.schema_version, "qorhub-openfactory/gate-decision/v1");
      assert.equal(report.decision, "BLOCKED");
      assert.ok(Array.isArray(report.policies));
      const reviewerPolicy = report.policies.find((p) => p.id === "reviewer_receipt_valid");
      assert.equal(reviewerPolicy.result, "fail");
      assert.ok(reviewerPolicy.missing.includes("reviewer_receipt"));
      assert.ok(report.missing_proof.includes("reviewer_receipt"));

      const cli = spawnSync(
        process.execPath,
        [GATE_BIN, "--cwd", fx.repoDir, "--qorhub-bin", QORHUB_BIN, "--json"],
        { encoding: "utf8" }
      );
      assert.equal(cli.status, 1);
      const parsed = JSON.parse(cli.stdout);
      assert.equal(parsed.decision, "BLOCKED");
      assert.ok(parsed.policies.some((p) => p.id === "builder_receipt_valid" && p.result === "pass"));
    } finally {
      fx.cleanup();
    }
  });
});
