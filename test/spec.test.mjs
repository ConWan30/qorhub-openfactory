import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import { createTestFixture } from "../demo/fixture.mjs";
import { evaluateGate } from "../src/gate.mjs";
import { resolveQorhubBin } from "../src/qorhub-cli.mjs";
import { validateSchema } from "../src/schema-validate.mjs";
import { runWrappedWorker } from "../src/worker.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SPEC = path.join(ROOT, "docs", "spec");
const QORHUB_BIN = resolveQorhubBin();

function readJson(rel) {
  return JSON.parse(fs.readFileSync(path.join(SPEC, rel), "utf8"));
}

function schema(name) {
  return readJson(`schemas/${name}`);
}

describe("open specification schemas and vectors", () => {
  const cases = [
    ["receipt-v1.schema.json", "vectors/receipt-v1-builder.json", true],
    ["envelope-v1.schema.json", "vectors/receipt-v2-builder.json", true],
    ["receipt-v2.schema.json", "vectors/receipt-v2-builder.json", true],
    ["capability-v1.schema.json", "vectors/capability-v1.json", true],
    ["intent-v1.schema.json", "vectors/intent-v1.json", true],
    ["policy-v1.schema.json", "vectors/policy-v1.json", true],
    ["gate-decision-v1.schema.json", "vectors/gate-decision-pass.json", true],
    ["gate-decision-v1.schema.json", "vectors/gate-decision-blocked.json", true],
    ["envelope-v1.schema.json", "vectors/passport-v0.json", true],
    ["passport-v0.schema.json", "vectors/passport-v0.json", true],
    ["envelope-v1.schema.json", "vectors/stamp-v0.json", true],
    ["stamp-v0.schema.json", "vectors/stamp-v0.json", true],
    ["stamp-book-v0.schema.json", "vectors/stamp-book-v0.json", true],
    ["reputation-v0.schema.json", "vectors/reputation-v0.json", true],
    ["envelope-v1.schema.json", "vectors/test-lock-v1.json", true],
    ["test-lock-v1.schema.json", "vectors/test-lock-v1.json", true],
    ["envelope-v1.schema.json", "vectors/test-exception-v1.json", true],
    ["test-exception-v1.schema.json", "vectors/test-exception-v1.json", true],
    ["receipt-v2.schema.json", "vectors/invalid-receipt-v2.json", false],
    ["gate-decision-v1.schema.json", "vectors/invalid-gate-decision.json", false],
    ["passport-v0.schema.json", "vectors/invalid-passport-v0.json", false],
    ["test-lock-v1.schema.json", "vectors/invalid-test-lock-v1.json", false],
    ["test-exception-v1.schema.json", "vectors/invalid-test-exception-v1.json", false],
  ];

  for (const [schemaName, vectorName, shouldPass] of cases) {
    it(`${shouldPass ? "accepts" : "rejects"} ${vectorName}`, () => {
      const vector = readJson(vectorName);
      const value =
        (schemaName === "receipt-v2.schema.json" ||
          schemaName === "passport-v0.schema.json" ||
          schemaName === "stamp-v0.schema.json" ||
          schemaName === "test-lock-v1.schema.json" ||
          schemaName === "test-exception-v1.schema.json") &&
        vector.payload
          ? vector.payload
          : vector;
      const result = validateSchema(schema(schemaName), value);
      assert.equal(result.ok, shouldPass, result.errors.join("; "));
    });
  }

  it("validates a live v2 receipt payload and gate decision", () => {
    const fx = createTestFixture();
    try {
      const built = runWrappedWorker({
        role: "builder",
        seat: "claude-builder",
        agentCmd: `node -e "console.log('Built')"` ,
        runId: "spec-live",
        cwd: fx.repoDir,
        keyDir: fx.keyDir,
        qorhubBin: QORHUB_BIN,
        silent: true,
      });
      runWrappedWorker({
        role: "reviewer",
        seat: "codex-reviewer",
        agentCmd: `node -e "console.log('Verdict: ready')"`,
        runId: "spec-live",
        cwd: fx.repoDir,
        keyDir: fx.keyDir,
        qorhubBin: QORHUB_BIN,
        silent: true,
      });
      const payloadResult = validateSchema(
        schema("receipt-v2.schema.json"),
        built.envelope.payload
      );
      assert.equal(payloadResult.ok, true, payloadResult.errors.join("; "));
      const envelopeResult = validateSchema(
        schema("envelope-v1.schema.json"),
        built.envelope
      );
      assert.equal(envelopeResult.ok, true, envelopeResult.errors.join("; "));
      const decision = evaluateGate({ cwd: fx.repoDir, qorhubBin: QORHUB_BIN });
      const decisionResult = validateSchema(
        schema("gate-decision-v1.schema.json"),
        decision
      );
      assert.equal(decisionResult.ok, true, decisionResult.errors.join("; "));
      assert.equal(decision.decision, "PASS");
    } finally {
      fx.cleanup();
    }
  });
});
