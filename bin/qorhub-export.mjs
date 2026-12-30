#!/usr/bin/env node
import { evaluateGate } from "../src/gate.mjs";
import { readCapabilitiesFromGitRefs, runGit } from "../src/git-snapshot.mjs";

// Produce a parentless commit containing the selected envelopes.
// Never push, mutate outbox refs, or publish unrelated handover history.
const report = evaluateGate({ cwd: process.cwd() });
if (report.exit_code !== 0) {
  console.error(report.status, ...report.reason_codes);
  process.exit(1);
}
if (runGit(["status", "--porcelain"]).trim()) {
  throw new Error("Commit the change and sign the clean PR head before export.");
}

const roles = [
  "builder",
  "reviewer",
  "independent_reviewer",
  "approver",
  "verifier",
];
const entries = [];
for (const role of roles) {
  const receipt = report[role];
  if (!receipt) continue;
  const source = receipt.source;
  if (!source.startsWith("refs/qorhub/outbox/")) {
    throw new Error("Export requires Git outbox receipts.");
  }
  const blob = runGit(["rev-parse", "--verify", source]).trim();
  entries.push(`100644 blob ${blob}\t${role}.json\n`);
}

const capabilities = readCapabilitiesFromGitRefs(process.cwd());
for (const entry of capabilities) {
  if (!entry.source.startsWith("refs/qorhub/capabilities/")) continue;
  const blob = runGit(["rev-parse", "--verify", entry.source]).trim();
  const name = entry.source.split(":")[1];
  const seat = entry.source.split(":")[0].split("/").pop();
  entries.push(`100644 blob ${blob}\tcapability.${seat}.${name}\n`);
}

if (!entries.some((line) => line.endsWith("builder.json\n")) ||
    !entries.some((line) => line.endsWith("reviewer.json\n"))) {
  throw new Error("Export requires builder and reviewer receipts.");
}

const tree = runGit(["mktree"], { input: entries.sort().join("") }).trim();
const commit = runGit(["commit-tree", tree, "-m", `Review ${report.head_sha}`]).trim();
console.log(commit);
