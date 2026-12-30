import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";

import { createTestFixture } from "../demo/fixture.mjs";
import { issueCapability } from "../src/delegation.mjs";
import { evaluateGate, STATUS_BLOCK, STATUS_PASS } from "../src/gate.mjs";
import { runGit, writeReceiptToGitRef } from "../src/git-snapshot.mjs";
import { computeIntentDigest, INTENT_SCHEMA_V1 } from "../src/intent.mjs";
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

function writeIntent(fx, intent) {
  fs.writeFileSync(
    path.join(fx.repoDir, ".qorhub", "intent.json"),
    JSON.stringify(intent, null, 2) + "\n"
  );
}

function setupIntentFixture({ content = "export const v = 2;\n" } = {}) {
  const fx = createTestFixture();
  const humanKp = qorhubKeygen({ qorhubBin: QORHUB_BIN });
  const verifierKp = qorhubKeygen({ qorhubBin: QORHUB_BIN });
  saveSeatKey("human-root", humanKp, fx.keyDir);
  saveSeatKey("gemini-verifier", verifierKp, fx.keyDir);

  const intent = {
    schema_version: INTENT_SCHEMA_V1,
    request: "Upgrade v to 2",
    acceptance_criteria: "app.js exports v = 2",
    acceptance_checks: [
      {
        id: "app-v2",
        type: "file_equals",
        path: "app.js",
        content,
      },
    ],
  };
  writeIntent(fx, intent);
  writePolicy(fx, {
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
    seats: {
      "claude-builder": {
        roles: ["builder"],
        key_thumbprint: fx.builderKp.key_thumbprint,
      },
      "codex-reviewer": {
        roles: ["reviewer"],
        key_thumbprint: fx.reviewerKp.key_thumbprint,
      },
      "gemini-verifier": {
        roles: ["verifier"],
        key_thumbprint: verifierKp.key_thumbprint,
      },
    },
  });
  runGit(["add", "-A"], { cwd: fx.repoDir });
  runGit(["commit", "-m", "pin intent and policy"], { cwd: fx.repoDir });

  const digest = computeIntentDigest(intent);
  const expires = new Date(Date.now() + 3600_000).toISOString();
  for (const [seat, actions] of [
    ["claude-builder", "write,read"],
    ["codex-reviewer", "review"],
    ["gemini-verifier", "verify"],
  ]) {
    issueCapability({
      cwd: fx.repoDir,
      keyDir: fx.keyDir,
      issuerSeat: "human-root",
      subjectSeat: seat,
      paths: "app.js,.qorhub/**",
      actions,
      tools: "node,*",
      expiresUtc: expires,
      intentDigest: digest,
      qorhubBin: QORHUB_BIN,
    });
  }
  return { fx, intent, digest, verifierKp };
}

function runRelease(fx, { buildContent = "export const v = 2;\n", verify = true } = {}) {
  runWrappedWorker({
    role: "builder",
    seat: "claude-builder",
    agentCmd: `node -e 'require("fs").writeFileSync("app.js", ${JSON.stringify(buildContent)}); console.log("Built")'`,
    runId: "run-intent-01",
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
    runId: "run-intent-01",
    cwd: fx.repoDir,
    keyDir: fx.keyDir,
    qorhubBin: QORHUB_BIN,
    silent: true,
    tools: ["node"],
  });
  if (verify) {
    return runWrappedWorker({
      role: "verifier",
      seat: "gemini-verifier",
      agentCmd: `node -e "console.log('Re-running acceptance checks')"` ,
      runId: "run-intent-01",
      cwd: fx.repoDir,
      keyDir: fx.keyDir,
      qorhubBin: QORHUB_BIN,
      silent: true,
      tools: ["node"],
    });
  }
  return null;
}

describe("request-to-release proof and independent re-verification", () => {
  it("passes when intent digest, custody chain, and re-run checks all match", () => {
    const { fx, digest } = setupIntentFixture();
    try {
      const verified = runRelease(fx);
      assert.equal(verified.envelope.payload.predicate.intent.digest, digest);
      assert.equal(verified.envelope.payload.predicate.verification.all_passed, true);
      const report = evaluateGate({ cwd: fx.repoDir, qorhubBin: QORHUB_BIN });
      assert.equal(report.exit_code, 0, JSON.stringify(report.reason_codes));
      assert.equal(report.status, STATUS_PASS);
      assert.equal(report.checks.intent_reverification, true);
    } finally {
      fx.cleanup();
    }
  });

  it("blocks release when the verifier receipt is missing", () => {
    const { fx } = setupIntentFixture();
    try {
      runRelease(fx, { verify: false });
      const report = evaluateGate({ cwd: fx.repoDir, qorhubBin: QORHUB_BIN });
      assert.equal(report.exit_code, 1);
      assert.equal(report.status, STATUS_BLOCK);
      assert.ok(report.reason_codes.includes("FAIL_MISSING_VERIFIER_RECEIPT"));
      assert.ok(report.missing_proof.includes("verifier_receipt"));
    } finally {
      fx.cleanup();
    }
  });

  it("rejects a claimed pass when the recorded checks actually fail", () => {
    const { fx } = setupIntentFixture();
    try {
      const verified = runRelease(fx, { buildContent: "export const v = 999;\n" });
      assert.equal(verified.envelope.payload.verdict, "not ready");

      const claimed = structuredClone(verified.envelope.payload);
      claimed.verdict = "ready";
      claimed.predicate.verification.all_passed = true;
      claimed.predicate.verification.results = claimed.predicate.verification.results.map(
        (r) => ({ ...r, passed: true, detail: "match" })
      );
      const resigned = signPayload(
        claimed,
        loadSeatKey("gemini-verifier", fx.keyDir),
        {
          qorhubBin: QORHUB_BIN,
          handoverText: verified.envelope.handover_text,
        }
      );
      writeReceiptToGitRef(
        fx.repoDir,
        "gemini-verifier",
        "run-intent-01-verifier.json",
        resigned
      );

      const report = evaluateGate({ cwd: fx.repoDir, qorhubBin: QORHUB_BIN });
      assert.equal(report.exit_code, 1);
      assert.ok(report.reason_codes.includes("FAIL_ACCEPTANCE_CHECK_FAILED"));
      assert.ok(report.reason_codes.includes("FAIL_VERIFIER_CLAIM_MISMATCH"));
    } finally {
      fx.cleanup();
    }
  });

  it("rejects a tampered intent digest on the builder receipt", () => {
    const { fx } = setupIntentFixture();
    try {
      runRelease(fx);
      const builder = JSON.parse(
        runGit(["show", "refs/qorhub/outbox/claude-builder:run-intent-01-builder.json"], {
          cwd: fx.repoDir,
        })
      );
      builder.payload.predicate.intent.digest = "00".repeat(32);
      writeReceiptToGitRef(
        fx.repoDir,
        "claude-builder",
        "run-intent-01-builder.json",
        builder
      );
      const report = evaluateGate({ cwd: fx.repoDir, qorhubBin: QORHUB_BIN });
      assert.equal(report.exit_code, 1);
      assert.ok(report.reason_codes.includes("FAIL_INVALID_SIGNATURE"));
    } finally {
      fx.cleanup();
    }
  });

  it("rejects release when the intent file no longer matches the bound digest", () => {
    const { fx } = setupIntentFixture();
    try {
      runRelease(fx);
      const intentPath = path.join(fx.repoDir, ".qorhub", "intent.json");
      const intent = JSON.parse(fs.readFileSync(intentPath, "utf8"));
      intent.request = "Upgrade v to 999";
      fs.writeFileSync(intentPath, JSON.stringify(intent, null, 2) + "\n");
      const report = evaluateGate({ cwd: fx.repoDir, qorhubBin: QORHUB_BIN });
      assert.equal(report.exit_code, 1);
      assert.ok(
        report.reason_codes.includes("FAIL_INTENT_DIGEST_MISMATCH") ||
          report.reason_codes.includes("FAIL_TREE_DRIFT_AFTER_BUILD")
      );
    } finally {
      fx.cleanup();
    }
  });
});
