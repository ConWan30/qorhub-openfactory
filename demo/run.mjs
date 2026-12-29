import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { runWrappedWorker } from "../src/worker.mjs";
import { createTestFixture } from "./fixture.mjs";

const gate = fileURLToPath(new URL("../bin/qorhub-gate.mjs", import.meta.url));

function check(cwd, title, ...expected) {
  const result = spawnSync(process.execPath, [gate, "--cwd", cwd, "--json"], {
    encoding: "utf8",
  });
  if (result.error) throw result.error;
  assert.ok(result.stdout, result.stderr);
  const report = JSON.parse(result.stdout);
  const key = (receipt) => receipt?.key_thumbprint?.slice(-12) ?? "missing";
  console.log(`\n${title} — ${report.verdict} (exit ${result.status})`);
  console.log(`  Key suffixes   builder ${key(report.builder)}   reviewer ${key(report.reviewer)}`);
  console.log(`  Tree hashes    current ${report.tree_sha256.slice(0, 12)}   reviewed ${report.reviewer?.tree_sha256.slice(0, 12) ?? "missing"}`);
  console.log(" ", report.status, ...report.reason_codes);
  assert.equal(result.status, expected.length ? 1 : 0);
  assert.equal(report.verdict, expected.length ? "not ready" : "ready");
  assert.deepEqual(report.reason_codes.sort(), expected.sort());
}

console.log("QorHub | Scripted workers, temporary Git repositories, real signatures");
for (const sameSigner of [false, true]) {
  const fx = createTestFixture({ sameSigner });
  try {
    const cwd = fx.repoDir;
    function work(role, seat, agentCmd) {
      const result = runWrappedWorker({
        cwd, role, seat, agentCmd, keyDir: fx.keyDir, runId: "demo", silent: true,
      });
      assert.equal(result.exitCode, 0);
      assert.equal(result.signed, true);
    }
    work("builder", "claude-builder",
      `node -e "require('fs').writeFileSync('app.js', 'export const v = 2;'); console.log('Updated v to 2')"`);
    if (!sameSigner) check(cwd, "Skipped review", "FAIL_MISSING_REVIEWER_RECEIPT");

    work("reviewer", "codex-reviewer",
      `node -e "require('node:assert/strict').equal(require('fs').readFileSync('app.js','utf8'), 'export const v = 2;'); console.log('Verdict: ready')"`);
    if (sameSigner) {
      check(cwd, "Two seats using one key", "FAIL_SELF_APPROVAL_SAME_SIGNER");
    } else {
      check(cwd, "Distinct reviewer approved v2");
      fs.writeFileSync(path.join(cwd, "app.js"), "export const v = 999;");
      check(cwd, "Changed v2 to v999 after approval",
        "FAIL_TREE_DRIFT_AFTER_BUILD", "FAIL_TREE_DRIFT_AFTER_REVIEW");
    }
  } finally {
    fx.cleanup();
  }
}
console.log("\nVerified all four gate decisions.");
