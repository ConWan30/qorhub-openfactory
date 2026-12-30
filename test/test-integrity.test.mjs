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
import { qorhubKeygen, resolveQorhubBin } from "../src/qorhub-cli.mjs";
import { validateSchema } from "../src/schema-validate.mjs";
import {
  analyzeTestSource,
  issueTestException,
  issueTestLock,
  TEST_EXCEPTION_SCHEMA_V1,
  TEST_LOCK_SCHEMA_V1,
} from "../src/test-integrity.mjs";
import { runWrappedWorker } from "../src/worker.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const CLI = path.join(ROOT, "bin", "qorhub-test-integrity.mjs");
const QORHUB_BIN = resolveQorhubBin();
const SPEC = path.join(ROOT, "docs", "spec");

const BASE_TEST = `import assert from "node:assert/strict";
import { describe, it } from "node:test";

describe("app", () => {
  it("exports a value", () => {
    assert.equal(1, 1);
    assert.ok(true);
  });
});
`;

function writePolicy(fx, policy) {
  fs.writeFileSync(
    path.join(fx.repoDir, ".qorhub", "sod-policy.json"),
    JSON.stringify(policy, null, 2) + "\n"
  );
}

function schema(name) {
  return JSON.parse(fs.readFileSync(path.join(SPEC, "schemas", name), "utf8"));
}

function setupIntegrityFixture({ enable = true } = {}) {
  const fx = createTestFixture();
  const humanKp = qorhubKeygen({ qorhubBin: QORHUB_BIN });
  const authorKp = qorhubKeygen({ qorhubBin: QORHUB_BIN });
  saveSeatKey("human-root", humanKp, fx.keyDir);
  saveSeatKey("test-author", authorKp, fx.keyDir);

  fs.mkdirSync(path.join(fx.repoDir, "test"), { recursive: true });
  fs.writeFileSync(path.join(fx.repoDir, "test", "app.test.mjs"), BASE_TEST);
  fs.writeFileSync(
    path.join(fx.repoDir, "package.json"),
    JSON.stringify({ name: "fixture", scripts: { test: "node --test test/*.test.mjs" } }, null, 2) +
      "\n"
  );

  writePolicy(fx, {
    schema_version: "qorhub-openfactory/sod-policy/v1",
    require_distinct_signers: true,
    require_test_integrity: enable,
    test_integrity: {
      protected_paths: ["test/**", "**/*.test.*"],
      config_paths: ["package.json"],
      lock_path: ".qorhub/test-lock.json",
      exception_path: ".qorhub/test-exception.json",
    },
    principals: {
      "human-root": {
        roles: ["principal", "human"],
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
      "test-author": {
        roles: ["test_author"],
        key_thumbprint: authorKp.key_thumbprint,
      },
    },
  });
  runGit(["add", "-A"], { cwd: fx.repoDir });
  runGit(["commit", "-m", "pin tests and integrity policy"], { cwd: fx.repoDir });

  let lock = null;
  if (enable) {
    lock = issueTestLock({
      cwd: fx.repoDir,
      signerSeat: "human-root",
      keyDir: fx.keyDir,
      qorhubBin: QORHUB_BIN,
      policy: JSON.parse(
        fs.readFileSync(path.join(fx.repoDir, ".qorhub", "sod-policy.json"), "utf8")
      ),
      out: path.join(fx.repoDir, ".qorhub", "test-lock.json"),
    });
  }
  return { fx, humanKp, authorKp, lock };
}

function runRelease(fx) {
  runWrappedWorker({
    role: "builder",
    seat: "claude-builder",
    agentCmd: `node -e "const fs=require('fs'); fs.writeFileSync('app.js','export const v = 2;\\n'); console.log('Built')"`,
    runId: "run-integrity-01",
    cwd: fx.repoDir,
    keyDir: fx.keyDir,
    qorhubBin: QORHUB_BIN,
    silent: true,
  });
  runWrappedWorker({
    role: "reviewer",
    seat: "codex-reviewer",
    agentCmd: `node -e "console.log('Verdict: ready')"`,
    runId: "run-integrity-01",
    cwd: fx.repoDir,
    keyDir: fx.keyDir,
    qorhubBin: QORHUB_BIN,
    silent: true,
  });
}

function gate(fx, extra = {}) {
  return evaluateGate({ cwd: fx.repoDir, qorhubBin: QORHUB_BIN, ...extra });
}

describe("anti-cheat test integrity gate", () => {
  it("counts assertions and skip markers in a protected test file", () => {
    const analysis = analyzeTestSource(BASE_TEST);
    assert.equal(analysis.assertion_count, 2);
    assert.equal(analysis.skip_count, 0);
    const skipped = analyzeTestSource(BASE_TEST.replace("it(", "it.skip("));
    assert.equal(skipped.skip_count, 1);
    assert.equal(analyzeTestSource("xit('later', () => {})").skip_count, 1);
    assert.equal(analyzeTestSource("@pytest.mark.skip\ndef test_x():\n    assert True\n").skip_count, 1);
    assert.equal(analyzeTestSource("test.only('x', () => {})").only_count, 1);
    assert.equal(analyzeTestSource("// eslint-disable-next-line\nassert.ok(true);").lint_suppression_count, 1);
  });

  it("keeps the previous gate behavior when require_test_integrity is off", () => {
    const { fx } = setupIntegrityFixture({ enable: false });
    try {
      fs.writeFileSync(
        path.join(fx.repoDir, "test", "app.test.mjs"),
        BASE_TEST.replace("assert.ok(true);", "assert.ok(true); // edited")
      );
      runRelease(fx);
      const decision = gate(fx);
      assert.equal(decision.status, STATUS_PASS);
      assert.equal(
        decision.policies.some((policy) => policy.id === "test_integrity"),
        false
      );
    } finally {
      fx.cleanup();
    }
  });

  it("passes when protected tests and configs match the signed base lock", () => {
    const { fx, lock } = setupIntegrityFixture();
    try {
      const lockSchema = validateSchema(schema("test-lock-v1.schema.json"), lock.envelope.payload);
      assert.equal(lockSchema.ok, true, lockSchema.errors.join("; "));
      assert.equal(lock.envelope.payload.schema_version, TEST_LOCK_SCHEMA_V1);
      runRelease(fx);
      const decision = gate(fx);
      assert.equal(decision.status, STATUS_PASS);
      const row = decision.policies.find((policy) => policy.id === "test_integrity");
      assert.equal(row.result, "pass");
      assert.equal(decision.checks.test_integrity, true);
    } finally {
      fx.cleanup();
    }
  });

  it("blocks when the signed test lock is missing", () => {
    const { fx } = setupIntegrityFixture();
    try {
      fs.unlinkSync(path.join(fx.repoDir, ".qorhub", "test-lock.json"));
      runRelease(fx);
      const decision = gate(fx);
      assert.equal(decision.status, STATUS_BLOCK);
      assert.ok(decision.reason_codes.includes("FAIL_TEST_LOCK_MISSING"));
      assert.ok(decision.missing_proof.includes("test_lock"));
      const row = decision.policies.find((policy) => policy.id === "test_integrity");
      assert.equal(row.result, "fail");
    } finally {
      fx.cleanup();
    }
  });

  it("blocks a modified protected test file", () => {
    const { fx } = setupIntegrityFixture();
    try {
      fs.writeFileSync(
        path.join(fx.repoDir, "test", "app.test.mjs"),
        BASE_TEST.replace("assert.equal(1, 1);", "assert.equal(1, 1); // rewritten")
      );
      runRelease(fx);
      const decision = gate(fx);
      assert.equal(decision.status, STATUS_BLOCK);
      assert.ok(decision.reason_codes.includes("FAIL_PROTECTED_TEST_MODIFIED"));
    } finally {
      fx.cleanup();
    }
  });

  it("blocks a .skip introduced into a protected test", () => {
    const { fx } = setupIntegrityFixture();
    try {
      fs.writeFileSync(
        path.join(fx.repoDir, "test", "app.test.mjs"),
        BASE_TEST.replace("it(", "it.skip(")
      );
      runRelease(fx);
      const decision = gate(fx);
      assert.equal(decision.status, STATUS_BLOCK);
      assert.ok(decision.reason_codes.includes("FAIL_TEST_SKIP_INTRODUCED"));
      assert.ok(decision.reason_codes.includes("FAIL_PROTECTED_TEST_MODIFIED"));
    } finally {
      fx.cleanup();
    }
  });

  it("blocks a dropped assertion in an existing test file", () => {
    const { fx } = setupIntegrityFixture();
    try {
      fs.writeFileSync(
        path.join(fx.repoDir, "test", "app.test.mjs"),
        BASE_TEST.replace("    assert.ok(true);\n", "")
      );
      runRelease(fx);
      const decision = gate(fx);
      assert.equal(decision.status, STATUS_BLOCK);
      assert.ok(decision.reason_codes.includes("FAIL_ASSERTION_COUNT_REDUCED"));
    } finally {
      fx.cleanup();
    }
  });

  it("blocks a weakened test or linter config", () => {
    const { fx } = setupIntegrityFixture();
    try {
      fs.writeFileSync(
        path.join(fx.repoDir, "package.json"),
        JSON.stringify({ name: "fixture", scripts: { test: "true" } }, null, 2) + "\n"
      );
      runRelease(fx);
      const decision = gate(fx);
      assert.equal(decision.status, STATUS_BLOCK);
      assert.ok(decision.reason_codes.includes("FAIL_TEST_CONFIG_WEAKENED"));
    } finally {
      fx.cleanup();
    }
  });

  it("rejects a builder self-signed test-change exception", () => {
    const { fx, lock } = setupIntegrityFixture();
    try {
      fs.writeFileSync(
        path.join(fx.repoDir, "test", "app.test.mjs"),
        BASE_TEST.replace("assert.equal(1, 1);", "assert.equal(2, 2);")
      );
      issueTestException({
        cwd: fx.repoDir,
        signerSeat: "claude-builder",
        allowedPaths: ["test/app.test.mjs"],
        justification: "builder wants to rewrite the assertion",
        lockDigest: lock.digest,
        keyDir: fx.keyDir,
        qorhubBin: QORHUB_BIN,
        out: path.join(fx.repoDir, ".qorhub", "test-exception.json"),
      });
      runRelease(fx);
      const decision = gate(fx);
      assert.equal(decision.status, STATUS_BLOCK);
      assert.ok(decision.reason_codes.includes("FAIL_TEST_EXCEPTION_SELF_SIGNED"));
      assert.ok(decision.reason_codes.includes("FAIL_SELF_APPROVAL_SAME_SIGNER"));
    } finally {
      fx.cleanup();
    }
  });

  it("passes an independent test-author exception whose digest matches", () => {
    const { fx, lock } = setupIntegrityFixture();
    try {
      const updated = BASE_TEST.replace("assert.equal(1, 1);", "assert.equal(2, 2);");
      fs.writeFileSync(path.join(fx.repoDir, "test", "app.test.mjs"), updated);
      const issued = issueTestException({
        cwd: fx.repoDir,
        signerSeat: "test-author",
        allowedPaths: ["test/app.test.mjs"],
        justification: "Independent author updated the expected value",
        lockDigest: lock.digest,
        keyDir: fx.keyDir,
        qorhubBin: QORHUB_BIN,
        out: path.join(fx.repoDir, ".qorhub", "test-exception.json"),
      });
      const exceptionSchema = validateSchema(
        schema("test-exception-v1.schema.json"),
        issued.envelope.payload
      );
      assert.equal(exceptionSchema.ok, true, exceptionSchema.errors.join("; "));
      assert.equal(issued.envelope.payload.schema_version, TEST_EXCEPTION_SCHEMA_V1);
      runRelease(fx);
      const decision = gate(fx);
      assert.equal(decision.status, STATUS_PASS);
      const row = decision.policies.find((policy) => policy.id === "test_integrity");
      assert.equal(row.result, "pass");
    } finally {
      fx.cleanup();
    }
  });

  it("passes a human-principal exception whose digest matches", () => {
    const { fx, lock } = setupIntegrityFixture();
    try {
      fs.writeFileSync(
        path.join(fx.repoDir, "test", "app.test.mjs"),
        BASE_TEST.replace("assert.ok(true);", "assert.equal(true, true);")
      );
      issueTestException({
        cwd: fx.repoDir,
        signerSeat: "human-root",
        allowedPaths: ["test/app.test.mjs"],
        justification: "Human principal approved the assertion rewrite",
        lockDigest: lock.digest,
        keyDir: fx.keyDir,
        qorhubBin: QORHUB_BIN,
        out: path.join(fx.repoDir, ".qorhub", "test-exception.json"),
      });
      runRelease(fx);
      const decision = gate(fx);
      assert.equal(decision.status, STATUS_PASS);
    } finally {
      fx.cleanup();
    }
  });

  it("rejects a tampered test-change exception", () => {
    const { fx, lock } = setupIntegrityFixture();
    try {
      fs.writeFileSync(
        path.join(fx.repoDir, "test", "app.test.mjs"),
        BASE_TEST.replace("assert.equal(1, 1);", "assert.equal(2, 2);")
      );
      const issued = issueTestException({
        cwd: fx.repoDir,
        signerSeat: "human-root",
        allowedPaths: ["test/app.test.mjs"],
        justification: "Human principal approved the assertion rewrite",
        lockDigest: lock.digest,
        keyDir: fx.keyDir,
        qorhubBin: QORHUB_BIN,
        out: path.join(fx.repoDir, ".qorhub", "test-exception.json"),
      });
      issued.envelope.payload.predicate.justification = "tampered justification";
      fs.writeFileSync(
        path.join(fx.repoDir, ".qorhub", "test-exception.json"),
        JSON.stringify(issued.envelope, null, 2) + "\n"
      );
      runRelease(fx);
      const decision = gate(fx);
      assert.equal(decision.status, STATUS_BLOCK);
      assert.ok(decision.reason_codes.includes("FAIL_INVALID_SIGNATURE"));
      assert.ok(decision.reason_codes.includes("FAIL_TEST_EXCEPTION_INVALID"));
    } finally {
      fx.cleanup();
    }
  });

  it("rejects an exception whose resulting digest does not match the worktree", () => {
    const { fx, lock } = setupIntegrityFixture();
    try {
      fs.writeFileSync(
        path.join(fx.repoDir, "test", "app.test.mjs"),
        BASE_TEST.replace("assert.equal(1, 1);", "assert.equal(2, 2);")
      );
      issueTestException({
        cwd: fx.repoDir,
        signerSeat: "human-root",
        allowedPaths: ["test/app.test.mjs"],
        justification: "Human principal approved a different digest",
        lockDigest: lock.digest,
        keyDir: fx.keyDir,
        qorhubBin: QORHUB_BIN,
        resultingDigests: {
          "test/app.test.mjs": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
        },
        out: path.join(fx.repoDir, ".qorhub", "test-exception.json"),
      });
      runRelease(fx);
      const decision = gate(fx);
      assert.equal(decision.status, STATUS_BLOCK);
      assert.ok(decision.reason_codes.includes("FAIL_TEST_EXCEPTION_DIGEST_MISMATCH"));
    } finally {
      fx.cleanup();
    }
  });

  it("loads the lock from the policy ref so a candidate cannot replace it", () => {
    const { fx } = setupIntegrityFixture();
    try {
      runGit(["add", "-A"], { cwd: fx.repoDir });
      runGit(["commit", "-m", "commit signed test lock"], { cwd: fx.repoDir });
      const base = runGit(["rev-parse", "HEAD"], { cwd: fx.repoDir }).trim();
      fs.writeFileSync(
        path.join(fx.repoDir, ".qorhub", "test-lock.json"),
        JSON.stringify({ payload: { schema_version: "forged" }, signature: {} }, null, 2)
      );
      fs.writeFileSync(
        path.join(fx.repoDir, "test", "app.test.mjs"),
        BASE_TEST.replace("it(", "it.skip(")
      );
      runRelease(fx);
      const decision = gate(fx, { policyRef: base });
      assert.equal(decision.status, STATUS_BLOCK);
      assert.ok(decision.reason_codes.includes("FAIL_TEST_SKIP_INTRODUCED"));
    } finally {
      fx.cleanup();
    }
  });

  it("issues and verifies a lock through the CLI", () => {
    const { fx } = setupIntegrityFixture({ enable: false });
    try {
      const lockPath = path.join(fx.repoDir, ".qorhub", "cli-lock.json");
      const locked = spawnSync(
        process.execPath,
        [
          CLI,
          "lock",
          "--cwd",
          fx.repoDir,
          "--key-dir",
          fx.keyDir,
          "--signer-seat",
          "human-root",
          "--out",
          lockPath,
          "--qorhub-bin",
          QORHUB_BIN,
        ],
        { encoding: "utf8" }
      );
      assert.equal(locked.status, 0, locked.stderr);
      const verified = spawnSync(
        process.execPath,
        [
          CLI,
          "verify-lock",
          "--cwd",
          fx.repoDir,
          "--lock",
          lockPath,
          "--qorhub-bin",
          QORHUB_BIN,
        ],
        { encoding: "utf8" }
      );
      assert.equal(verified.status, 0, verified.stderr);
      const report = JSON.parse(verified.stdout);
      assert.equal(report.ok, true);
    } finally {
      fx.cleanup();
    }
  });
});
