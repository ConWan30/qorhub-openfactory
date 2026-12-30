#!/usr/bin/env node
/**
 * Generate dashboard sample data from the same scripted demo the repo ships.
 * The dashboard is a viewer; this script is the only place signatures are created.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createTestFixture } from "../demo/fixture.mjs";
import { evaluateGate } from "../src/gate.mjs";
import { readReceiptsFromGitRefs } from "../src/git-snapshot.mjs";
import { resolveQorhubBin } from "../src/qorhub-cli.mjs";
import { runWrappedWorker } from "../src/worker.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const OUT_DIR = path.join(ROOT, "dashboard", "data");
const QORHUB_BIN = resolveQorhubBin();

function work(fx, role, seat, agentCmd, runId) {
  const result = runWrappedWorker({
    cwd: fx.repoDir,
    role,
    seat,
    agentCmd,
    keyDir: fx.keyDir,
    runId,
    silent: true,
    qorhubBin: QORHUB_BIN,
    modelFamily: seat.startsWith("claude") ? "claude" : "codex",
    modelVendor: seat.startsWith("claude") ? "anthropic" : "openai",
  });
  if (result.exitCode !== 0) {
    throw new Error(`worker ${role} failed`);
  }
  return result;
}

function collect(fx, id, title) {
  const decision = evaluateGate({ cwd: fx.repoDir, qorhubBin: QORHUB_BIN });
  const receipts = readReceiptsFromGitRefs(fx.repoDir).map((entry) => ({
    source: entry.source,
    envelope: entry.envelope,
  }));
  return { id, title, decision, receipts };
}

function scenarioVerified() {
  const fx = createTestFixture();
  try {
    work(
      fx,
      "builder",
      "claude-builder",
      `node -e "require('fs').writeFileSync('app.js','export const v = 2;\\n'); console.log('Updated v to 2')"`,
      "dash-verified"
    );
    work(
      fx,
      "reviewer",
      "codex-reviewer",
      `node -e "console.log('Checked v equals 2'); console.log('Verdict: ready')"`,
      "dash-verified"
    );
    return collect(fx, "release-verified", "Distinct reviewer approved v2");
  } finally {
    fx.cleanup();
  }
}

function scenarioMissingReview() {
  const fx = createTestFixture();
  try {
    work(
      fx,
      "builder",
      "claude-builder",
      `node -e "require('fs').writeFileSync('app.js','export const v = 2;\\n'); console.log('Built without review')"`,
      "dash-missing"
    );
    return collect(fx, "release-missing-review", "Builder finished without review");
  } finally {
    fx.cleanup();
  }
}

function scenarioDrift() {
  const fx = createTestFixture();
  try {
    work(
      fx,
      "builder",
      "claude-builder",
      `node -e "require('fs').writeFileSync('app.js','export const v = 2;\\n'); console.log('Updated v to 2')"`,
      "dash-drift"
    );
    work(
      fx,
      "reviewer",
      "codex-reviewer",
      `node -e "console.log('Verdict: ready')"`,
      "dash-drift"
    );
    fs.writeFileSync(path.join(fx.repoDir, "app.js"), "export const v = 999;\n");
    return collect(fx, "release-drift", "Tree changed after approval");
  } finally {
    fx.cleanup();
  }
}

function scenarioSameSigner() {
  const fx = createTestFixture({ sameSigner: true });
  try {
    work(
      fx,
      "builder",
      "claude-builder",
      `node -e "console.log('Built with one key')"`,
      "dash-same"
    );
    work(
      fx,
      "reviewer",
      "codex-reviewer",
      `node -e "console.log('Verdict: ready')"`,
      "dash-same"
    );
    return collect(fx, "release-same-signer", "Two seats using one key");
  } finally {
    fx.cleanup();
  }
}

const releases = [
  scenarioMissingReview(),
  scenarioVerified(),
  scenarioDrift(),
  scenarioSameSigner(),
];

const bundle = {
  schema_version: "qorhub-factory/dashboard-bundle/v1",
  generated_from: "qorhub-openfactory demo scenarios",
  viewer_notice:
    "This file is sample gate output. The dashboard displays it and does not verify signatures.",
  releases,
};

fs.mkdirSync(OUT_DIR, { recursive: true });
fs.writeFileSync(path.join(OUT_DIR, "factory.json"), JSON.stringify(bundle, null, 2) + "\n");
fs.writeFileSync(
  path.join(OUT_DIR, "sample-data.js"),
  "window.QORHUB_FACTORY_DATA = " + JSON.stringify(bundle) + ";\n"
);
console.log(`Wrote ${releases.length} sample releases to dashboard/data/`);
