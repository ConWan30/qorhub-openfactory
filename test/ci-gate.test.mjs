import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import { createTestFixture } from "../demo/fixture.mjs";
import { resolveQorhubBin } from "../src/qorhub-cli.mjs";
import { runWrappedWorker } from "../src/worker.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const CI_GATE = path.join(ROOT, "scripts", "ci-gate.mjs");
const WORKFLOW = path.join(ROOT, ".github", "workflows", "ci.yml");
const QORHUB_BIN = resolveQorhubBin();

describe("CI gate wrapper", () => {
  it("skips a human repository that has no policy and no agent receipts", () => {
    const out = path.join(ROOT, ".qorhub-tmp-ci-skip.json");
    try {
      const result = spawnSync(
        process.execPath,
        [CI_GATE, "--cwd", ROOT, "--out", out, "--qorhub-bin", QORHUB_BIN],
        { encoding: "utf8" }
      );
      assert.equal(result.status, 0, result.stderr);
      const report = JSON.parse(fs.readFileSync(out, "utf8"));
      assert.equal(report.decision, "SKIPPED");
      assert.equal(report.status, "SKIPPED_NO_AGENT_RECEIPTS");
    } finally {
      fs.rmSync(out, { force: true });
    }
  });

  it("stays fail-closed when a policy exists but receipts are missing", () => {
    const fx = createTestFixture();
    const out = path.join(fx.baseDir, "decision.json");
    try {
      const result = spawnSync(
        process.execPath,
        [CI_GATE, "--cwd", fx.repoDir, "--out", out, "--qorhub-bin", QORHUB_BIN],
        { encoding: "utf8" }
      );
      assert.equal(result.status, 1);
      const report = JSON.parse(fs.readFileSync(out, "utf8"));
      assert.equal(report.decision, "BLOCKED");
      assert.ok(report.reason_codes.includes("FAIL_MISSING_BUILDER_RECEIPT"));
    } finally {
      fx.cleanup();
    }
  });

  it("passes when a distinct reviewer signed the current snapshot", () => {
    const fx = createTestFixture();
    const out = path.join(fx.baseDir, "decision.json");
    try {
      runWrappedWorker({
        role: "builder",
        seat: "claude-builder",
        agentCmd: `node -e "console.log('Built')"` ,
        runId: "ci-pass",
        cwd: fx.repoDir,
        keyDir: fx.keyDir,
        qorhubBin: QORHUB_BIN,
        silent: true,
      });
      runWrappedWorker({
        role: "reviewer",
        seat: "codex-reviewer",
        agentCmd: `node -e "console.log('Verdict: ready')"`,
        runId: "ci-pass",
        cwd: fx.repoDir,
        keyDir: fx.keyDir,
        qorhubBin: QORHUB_BIN,
        silent: true,
      });
      const result = spawnSync(
        process.execPath,
        [CI_GATE, "--cwd", fx.repoDir, "--out", out, "--qorhub-bin", QORHUB_BIN],
        { encoding: "utf8" }
      );
      assert.equal(result.status, 0, result.stderr + result.stdout);
      const report = JSON.parse(fs.readFileSync(out, "utf8"));
      assert.equal(report.decision, "PASS");
    } finally {
      fx.cleanup();
    }
  });

  it("ships a workflow that runs tests and the gate on pull requests and main", () => {
    const yaml = fs.readFileSync(WORKFLOW, "utf8");
    assert.match(yaml, /pull_request:/);
    assert.match(yaml, /branches: \[main\]/);
    assert.match(yaml, /npm test/);
    assert.match(yaml, /scripts\/ci-gate\.mjs/);
    assert.match(yaml, /qorhub-gate-decision\.json/);
    assert.match(yaml, /ConWan30\/qorhub-action@v1/);
    assert.match(yaml, /upload-artifact@v4/);
    assert.doesNotMatch(yaml, /pull_request_target/);
  });
});
