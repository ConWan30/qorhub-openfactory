#!/usr/bin/env node
import { evaluateGate } from "../src/gate.mjs";
import { runGit } from "../src/git-snapshot.mjs";

// Produce a parentless commit containing only the two selected envelopes.
// Never push, mutate outbox refs, or publish unrelated handover history.
const report = evaluateGate({ cwd: process.cwd() });
if (report.exit_code !== 0) {
  console.error(report.status, ...report.reason_codes);
  process.exit(1);
}
if (runGit(["status", "--porcelain"]).trim()) {
  throw new Error("Commit the change and sign the clean PR head before export.");
}
const entries = ["builder", "reviewer"].map((role) => {
  const source = report[role].source;
  if (!source.startsWith("refs/qorhub/outbox/")) {
    throw new Error("Export requires Git outbox receipts.");
  }
  const blob = runGit(["rev-parse", "--verify", source]).trim();
  return `100644 blob ${blob}\t${role}.json\n`;
});
const tree = runGit(["mktree"], { input: entries.join("") }).trim();
const commit = runGit(["commit-tree", tree, "-m", `Review ${report.head_sha}`]).trim();
console.log(commit);
