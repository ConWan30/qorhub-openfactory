import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import { evaluateGate, STATUS_BLOCK, STATUS_PASS } from "../src/gate.mjs";
import {
  readReceiptsFromGitRefs,
  runGit,
  writeReceiptToGitRef,
} from "../src/git-snapshot.mjs";
import { saveSeatKey } from "../src/key-store.mjs";
import { qorhubKeygen, resolveQorhubBin } from "../src/qorhub-cli.mjs";
import { runWrappedWorker } from "../src/worker.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..");
const GATE_BIN = path.join(REPO_ROOT, "bin", "qorhub-gate.mjs");
const WORKER_BIN = path.join(REPO_ROOT, "bin", "qorhub-of-worker.mjs");
const QORHUB_BIN = resolveQorhubBin();

function createTestFixture() {
  const baseDir = fs.mkdtempSync(path.join(os.tmpdir(), "qorhub-of-test-"));
  const repoDir = path.join(baseDir, "repo");
  const keyDir = path.join(baseDir, "keys");
  fs.mkdirSync(repoDir, { recursive: true });
  fs.mkdirSync(keyDir, { recursive: true, mode: 0o700 });

  runGit(["init", "-b", "main"], { cwd: repoDir });
  runGit(["config", "user.name", "Test Bot"], { cwd: repoDir });
  runGit(["config", "user.email", "test@local"], { cwd: repoDir });

  // Generate two real FIPS 204 ML-DSA-65 keypairs
  const builderKp = qorhubKeygen({ qorhubBin: QORHUB_BIN });
  const reviewerKp = qorhubKeygen({ qorhubBin: QORHUB_BIN });
  saveSeatKey("claude-builder", builderKp, keyDir);
  saveSeatKey("codex-reviewer", reviewerKp, keyDir);

  const policy = {
    schema_version: "qorhub-openfactory/sod-policy/v1",
    require_distinct_signers: true,
    seats: {
      "claude-builder": {
        roles: ["builder"],
        key_thumbprint: builderKp.key_thumbprint,
      },
      "codex-reviewer": {
        roles: ["reviewer"],
        key_thumbprint: reviewerKp.key_thumbprint,
      },
    },
  };

  fs.mkdirSync(path.join(repoDir, ".qorhub"), { recursive: true });
  fs.writeFileSync(
    path.join(repoDir, ".qorhub", "sod-policy.json"),
    JSON.stringify(policy, null, 2) + "\n",
    "utf8"
  );
  fs.writeFileSync(path.join(repoDir, "app.js"), "export const v = 1;\n", "utf8");
  runGit(["add", "-A"], { cwd: repoDir });
  runGit(["commit", "-m", "initial commit"], { cwd: repoDir });

  return {
    baseDir,
    repoDir,
    keyDir,
    builderKp,
    reviewerKp,
    policy,
    cleanup() {
      fs.rmSync(baseDir, { recursive: true, force: true });
    },
  };
}

describe("qorhub-openfactory E2E (real FIPS 204 ML-DSA-65)", () => {
  it("1. Clean builder + distinct reviewer handoff passes gate (exit 0, Verdict: ready)", () => {
    const fx = createTestFixture();
    try {
      const bRes = runWrappedWorker({
        role: "builder",
        seat: "claude-builder",
        agentCmd: `node -e "const fs=require('fs'); fs.writeFileSync('app.js','export const v = 2;\\n'); console.log('Built feature v2');"`,
        task: "Upgrade v to 2",
        runId: "run-clean-01",
        cwd: fx.repoDir,
        keyDir: fx.keyDir,
        qorhubBin: QORHUB_BIN,
        silent: true,
      });
      assert.equal(bRes.exitCode, 0);
      assert.equal(bRes.signed, true);

      const rRes = runWrappedWorker({
        role: "reviewer",
        seat: "codex-reviewer",
        agentCmd: `node -e "console.log('Checked diff thoroughly.'); console.log('Verdict: ready');"`,
        task: "Review feature v2",
        runId: "run-clean-01",
        cwd: fx.repoDir,
        keyDir: fx.keyDir,
        qorhubBin: QORHUB_BIN,
        silent: true,
      });
      assert.equal(rRes.exitCode, 0);
      assert.equal(rRes.signed, true);

      const report = evaluateGate({ cwd: fx.repoDir, qorhubBin: QORHUB_BIN });
      assert.equal(report.exit_code, 0);
      assert.equal(report.status, STATUS_PASS);
      assert.equal(report.verdict, "ready");
      assert.deepEqual(report.reason_codes, []);
      assert.equal(report.checks.builder_receipt_valid, true);
      assert.equal(report.checks.reviewer_receipt_valid, true);
      assert.equal(report.checks.distinct_signers, true);
      assert.equal(report.checks.handover_receipt_consistency, true);
      assert.equal(report.checks.policy_seats_allowed, true);

      // Also exercise the real CLI entrypoint
      const cliOut = execFileSync(
        process.execPath,
        [GATE_BIN, "--cwd", fx.repoDir, "--qorhub-bin", QORHUB_BIN],
        { encoding: "utf8" }
      );
      assert.match(cliOut, /CRYPTOGRAPHIC_CHAIN_VALID_UNANCHORED/);
      assert.match(cliOut.trim(), /Verdict: ready$/);
    } finally {
      fx.cleanup();
    }
  });

  it("2. Skipped review (builder only, no reviewer receipt) fails closed with FAIL_MISSING_REVIEWER_RECEIPT", () => {
    const fx = createTestFixture();
    try {
      runWrappedWorker({
        role: "builder",
        seat: "claude-builder",
        agentCmd: `node -e "console.log('Built without review');"`,
        runId: "run-skip-01",
        cwd: fx.repoDir,
        keyDir: fx.keyDir,
        qorhubBin: QORHUB_BIN,
        silent: true,
      });

      const report = evaluateGate({ cwd: fx.repoDir, qorhubBin: QORHUB_BIN });
      assert.equal(report.exit_code, 1);
      assert.equal(report.status, STATUS_BLOCK);
      assert.equal(report.verdict, "not ready");
      assert.ok(report.reason_codes.includes("FAIL_MISSING_REVIEWER_RECEIPT"));
    } finally {
      fx.cleanup();
    }
  });

  it("3. Self-approval attack (same key signs builder and reviewer) fails closed with FAIL_SELF_APPROVAL_SAME_SIGNER", () => {
    const fx = createTestFixture();
    try {
      // Save the exact same builder keypair under a second seat name to attempt self-approval
      saveSeatKey("self-reviewer", fx.builderKp, fx.keyDir);

      // Even if policy mistakenly allowed self-reviewer with the same key, distinct_signers still blocks!
      const relaxedPolicy = {
        schema_version: "qorhub-openfactory/sod-policy/v1",
        require_distinct_signers: true,
        seats: {
          "claude-builder": {
            roles: ["builder"],
            key_thumbprint: fx.builderKp.key_thumbprint,
          },
          "self-reviewer": {
            roles: ["reviewer"],
            key_thumbprint: fx.builderKp.key_thumbprint,
          },
        },
      };
      fs.writeFileSync(
        path.join(fx.repoDir, ".qorhub", "sod-policy.json"),
        JSON.stringify(relaxedPolicy, null, 2) + "\n"
      );

      runWrappedWorker({
        role: "builder",
        seat: "claude-builder",
        agentCmd: `node -e "console.log('Built by self');"`,
        runId: "run-self-01",
        cwd: fx.repoDir,
        keyDir: fx.keyDir,
        qorhubBin: QORHUB_BIN,
        silent: true,
      });

      runWrappedWorker({
        role: "reviewer",
        seat: "self-reviewer",
        agentCmd: `node -e "console.log('Looks great to myself!\\nVerdict: ready');"`,
        runId: "run-self-01",
        cwd: fx.repoDir,
        keyDir: fx.keyDir,
        qorhubBin: QORHUB_BIN,
        silent: true,
      });

      const report = evaluateGate({ cwd: fx.repoDir, qorhubBin: QORHUB_BIN });
      assert.equal(report.exit_code, 1);
      assert.equal(report.verdict, "not ready");
      assert.equal(report.checks.distinct_signers, false);
      assert.ok(report.reason_codes.includes("FAIL_SELF_APPROVAL_SAME_SIGNER"));
    } finally {
      fx.cleanup();
    }
  });

  it("4. Post-review file edit (tree drift after reviewer signed) fails closed with FAIL_TREE_DRIFT_AFTER_REVIEW", () => {
    const fx = createTestFixture();
    try {
      runWrappedWorker({
        role: "builder",
        seat: "claude-builder",
        agentCmd: `node -e "console.log('Built clean');"`,
        runId: "run-drift-01",
        cwd: fx.repoDir,
        keyDir: fx.keyDir,
        qorhubBin: QORHUB_BIN,
        silent: true,
      });

      runWrappedWorker({
        role: "reviewer",
        seat: "codex-reviewer",
        agentCmd: `node -e "console.log('Verdict: ready');"`,
        runId: "run-drift-01",
        cwd: fx.repoDir,
        keyDir: fx.keyDir,
        qorhubBin: QORHUB_BIN,
        silent: true,
      });

      // Mutate a file AFTER reviewer signed
      fs.writeFileSync(path.join(fx.repoDir, "app.js"), "export const v = 999; // sneaky edit\n");

      const report = evaluateGate({ cwd: fx.repoDir, qorhubBin: QORHUB_BIN });
      assert.equal(report.exit_code, 1);
      assert.equal(report.verdict, "not ready");
      assert.ok(report.reason_codes.includes("FAIL_TREE_DRIFT_AFTER_REVIEW"));
    } finally {
      fx.cleanup();
    }
  });

  it("5. Altered receipt / bad ML-DSA-65 signature fails closed with FAIL_INVALID_SIGNATURE", () => {
    const fx = createTestFixture();
    try {
      runWrappedWorker({
        role: "builder",
        seat: "claude-builder",
        agentCmd: `node -e "console.log('Built');"`,
        runId: "run-sig-01",
        cwd: fx.repoDir,
        keyDir: fx.keyDir,
        qorhubBin: QORHUB_BIN,
        silent: true,
      });

      const rRes = runWrappedWorker({
        role: "reviewer",
        seat: "codex-reviewer",
        agentCmd: `node -e "console.log('Verdict: not ready');"`,
        runId: "run-sig-01",
        cwd: fx.repoDir,
        keyDir: fx.keyDir,
        qorhubBin: QORHUB_BIN,
        silent: true,
      });

      // Forge the stored reviewer envelope by flipping verdict from "not ready" to "ready" without re-signing
      const forged = structuredClone(rRes.envelope);
      forged.payload.verdict = "ready";
      writeReceiptToGitRef(fx.repoDir, "codex-reviewer", "run-sig-01-reviewer.json", forged);

      const report = evaluateGate({ cwd: fx.repoDir, qorhubBin: QORHUB_BIN });
      assert.equal(report.exit_code, 1);
      assert.equal(report.verdict, "not ready");
      assert.equal(report.checks.reviewer_receipt_valid, false);
      assert.ok(report.reason_codes.includes("FAIL_INVALID_SIGNATURE"));
    } finally {
      fx.cleanup();
    }
  });

  it("6. Handover mismatch fails closed with FAIL_HANDOVER_MISMATCH", () => {
    const fx = createTestFixture();
    try {
      runWrappedWorker({
        role: "builder",
        seat: "claude-builder",
        agentCmd: `node -e "console.log('Original builder handover');"`,
        runId: "run-handover-01",
        cwd: fx.repoDir,
        keyDir: fx.keyDir,
        qorhubBin: QORHUB_BIN,
        silent: true,
      });

      const rRes = runWrappedWorker({
        role: "reviewer",
        seat: "codex-reviewer",
        agentCmd: `node -e "console.log('Reviewed cleanly\\nVerdict: ready');"`,
        runId: "run-handover-01",
        cwd: fx.repoDir,
        keyDir: fx.keyDir,
        qorhubBin: QORHUB_BIN,
        silent: true,
      });

      // Modify handover_text outside the signed payload so signature stays valid but digest mismatches
      const altered = structuredClone(rRes.envelope);
      altered.handover_text = "Injected fake handover summary\nVerdict: ready\n";
      writeReceiptToGitRef(fx.repoDir, "codex-reviewer", "run-handover-01-reviewer.json", altered);

      const report = evaluateGate({ cwd: fx.repoDir, qorhubBin: QORHUB_BIN });
      assert.equal(report.exit_code, 1);
      assert.equal(report.verdict, "not ready");
      assert.equal(report.checks.handover_receipt_consistency, false);
      assert.ok(report.reason_codes.includes("FAIL_HANDOVER_MISMATCH"));
    } finally {
      fx.cleanup();
    }
  });

  it("7. Environment scrub check: wrapped agent cannot see QORHUB_KEY_DIR or secret key env vars", () => {
    const fx = createTestFixture();
    try {
      const stdout = execFileSync(
        process.execPath,
        [
          WORKER_BIN,
          "--role",
          "builder",
          "--seat",
          "claude-builder",
          "--run-id",
          "run-env-01",
          "--cwd",
          fx.repoDir,
          "--key-dir",
          fx.keyDir,
          "--qorhub-bin",
          QORHUB_BIN,
          "--agent-cmd",
          `node -e "console.log(JSON.stringify({dir:process.env.QORHUB_KEY_DIR||null,file:process.env.QORHUB_KEY_FILE||null,sk:process.env.QORHUB_SK_B64||null,tok:process.env.QORHUB_TOKEN_BUILDER||null}))"`,
        ],
        {
          encoding: "utf8",
          env: {
            ...process.env,
            QORHUB_KEY_DIR: fx.keyDir,
            QORHUB_KEY_FILE: "/secret/key.json",
            QORHUB_SK_B64: "super-secret-b64",
            QORHUB_TOKEN_BUILDER: "qht_secret_token",
          },
        }
      );

      const seen = JSON.parse(stdout.trim());
      assert.equal(seen.dir, null);
      assert.equal(seen.file, null);
      assert.equal(seen.sk, null);
      assert.equal(seen.tok, null);
    } finally {
      fx.cleanup();
    }
  });

  it("8. Out-of-diff check: git status stays completely clean and receipts live only on refs/qorhub/outbox/*", () => {
    const fx = createTestFixture();
    try {
      runWrappedWorker({
        role: "builder",
        seat: "claude-builder",
        agentCmd: `node -e "console.log('No-op build check');"`,
        runId: "run-clean-diff-01",
        cwd: fx.repoDir,
        keyDir: fx.keyDir,
        qorhubBin: QORHUB_BIN,
        silent: true,
      });

      runWrappedWorker({
        role: "reviewer",
        seat: "codex-reviewer",
        agentCmd: `node -e "console.log('Verdict: ready');"`,
        runId: "run-clean-diff-01",
        cwd: fx.repoDir,
        keyDir: fx.keyDir,
        qorhubBin: QORHUB_BIN,
        silent: true,
      });

      const status = runGit(["status", "--porcelain"], { cwd: fx.repoDir }).trim();
      assert.equal(status, "", "Working tree must stay completely clean");

      const receipts = readReceiptsFromGitRefs(fx.repoDir);
      assert.equal(receipts.length, 2);
      assert.ok(receipts.some((r) => r.source.startsWith("refs/qorhub/outbox/claude-builder:")));
      assert.ok(receipts.some((r) => r.source.startsWith("refs/qorhub/outbox/codex-reviewer:")));
    } finally {
      fx.cleanup();
    }
  });

  it("9. Base-branch CI policy enforcement (--policy-ref main) blocks PR-head policy edits", () => {
    const fx = createTestFixture();
    try {
      // Create a PR branch and replace .qorhub/sod-policy.json with an attacker key on PR head
      runGit(["checkout", "-b", "pr-attacker"], { cwd: fx.repoDir });
      const attackerKp = qorhubKeygen({ qorhubBin: QORHUB_BIN });
      saveSeatKey("attacker-reviewer", attackerKp, fx.keyDir);

      const evilPolicy = {
        schema_version: "qorhub-openfactory/sod-policy/v1",
        require_distinct_signers: true,
        seats: {
          "claude-builder": {
            roles: ["builder"],
            key_thumbprint: fx.builderKp.key_thumbprint,
          },
          "attacker-reviewer": {
            roles: ["reviewer"],
            key_thumbprint: attackerKp.key_thumbprint,
          },
        },
      };
      fs.writeFileSync(
        path.join(fx.repoDir, ".qorhub", "sod-policy.json"),
        JSON.stringify(evilPolicy, null, 2) + "\n"
      );
      runGit(["add", ".qorhub/sod-policy.json"], { cwd: fx.repoDir });
      runGit(["commit", "-m", "try to allow attacker reviewer"], { cwd: fx.repoDir });

      runWrappedWorker({
        role: "builder",
        seat: "claude-builder",
        agentCmd: `node -e "console.log('Built');"`,
        runId: "run-ci-01",
        cwd: fx.repoDir,
        keyDir: fx.keyDir,
        qorhubBin: QORHUB_BIN,
        silent: true,
      });

      runWrappedWorker({
        role: "reviewer",
        seat: "attacker-reviewer",
        agentCmd: `node -e "console.log('Verdict: ready');"`,
        runId: "run-ci-01",
        cwd: fx.repoDir,
        keyDir: fx.keyDir,
        qorhubBin: QORHUB_BIN,
        silent: true,
      });

      // Evaluating with --policy-ref main ignores PR head policy and blocks the attacker
      const report = evaluateGate({
        cwd: fx.repoDir,
        policyRef: "main",
        qorhubBin: QORHUB_BIN,
      });
      assert.equal(report.exit_code, 1);
      assert.equal(report.verdict, "not ready");
      assert.equal(report.checks.policy_seats_allowed, false);
      assert.ok(report.reason_codes.includes("FAIL_POLICY_SEAT_OR_KEY_NOT_ALLOWED"));
    } finally {
      fx.cleanup();
    }
  });
});
