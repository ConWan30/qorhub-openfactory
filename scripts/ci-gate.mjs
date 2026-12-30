#!/usr/bin/env node
/**
 * CI wrapper around qorhub-gate.
 *
 * Fail-closed when agent receipts or a factory policy are present.
 * Human PRs with neither receipts nor policy are skipped, not broken.
 */
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { runGit } from "../src/git-snapshot.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const GATE = path.join(ROOT, "bin", "qorhub-gate.mjs");

function parseArgs(argv) {
  const opts = { cwd: process.cwd(), out: "qorhub-gate-decision.json" };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--cwd") opts.cwd = argv[++i];
    else if (arg === "--policy-ref") opts.policyRef = argv[++i];
    else if (arg === "--out") opts.out = argv[++i];
    else if (arg === "--qorhub-bin") opts.qorhubBin = argv[++i];
    else if (arg === "--summary") opts.summary = argv[++i];
    else throw new Error(`Unknown argument: ${arg}`);
  }
  return opts;
}

function listReceiptRefs(cwd) {
  const raw =
    runGit(["for-each-ref", "--format=%(refname)", "refs/qorhub/outbox/"], {
      cwd,
      allowFail: true,
    }) || "";
  return raw
    .split("\n")
    .map((s) => s.trim())
    .filter(Boolean);
}

function policyPresent(cwd, policyRef) {
  if (policyRef) {
    const raw = runGit(["show", `${policyRef}:.qorhub/sod-policy.json`], {
      cwd,
      allowFail: true,
    });
    return Boolean(raw);
  }
  return fs.existsSync(path.join(cwd, ".qorhub", "sod-policy.json"));
}

function writeSummary(summaryPath, report, mode) {
  if (!summaryPath) return;
  const lines = [
    "## QorHub gate",
    "",
    `- Mode: \`${mode}\``,
    `- Decision: \`${report.decision}\``,
    `- Status: \`${report.status}\``,
    `- HEAD: \`${report.head_sha || "n/a"}\``,
  ];
  if (report.reason_codes?.length) {
    lines.push(`- Reason codes: ${report.reason_codes.map((c) => `\`${c}\``).join(", ")}`);
  }
  if (report.missing_proof?.length) {
    lines.push(`- Missing proof: ${report.missing_proof.map((c) => `\`${c}\``).join(", ")}`);
  }
  if (mode === "skipped_human_pr") {
    lines.push(
      "",
      "No agent receipts or `.qorhub/sod-policy.json` were found. This looks like a human pull request, so the cryptographic gate was skipped. Agent handoff PRs remain fail-closed."
    );
  }
  fs.appendFileSync(summaryPath, lines.join("\n") + "\n");
}

function skipReport(cwd, reason) {
  let head = null;
  try {
    head = runGit(["rev-parse", "HEAD"], { cwd }).trim();
  } catch {
    head = null;
  }
  return {
    schema_version: "qorhub-openfactory/gate-decision/v1",
    status: "SKIPPED_NO_AGENT_RECEIPTS",
    decision: "SKIPPED",
    verdict: "not applicable",
    exit_code: 0,
    reason_codes: [],
    missing_proof: [],
    head_sha: head,
    tree_sha256: null,
    policy_source: null,
    checks: {},
    policies: [
      {
        id: "agent_receipt_gate",
        result: "skip",
        reason,
        missing: [],
        details: null,
      },
    ],
    skip_reason: reason,
  };
}

const opts = parseArgs(process.argv.slice(2));
const cwd = path.resolve(opts.cwd);
const receipts = listReceiptRefs(cwd);
const hasPolicy = policyPresent(cwd, opts.policyRef);
const summaryPath = opts.summary || process.env.GITHUB_STEP_SUMMARY || null;

let report;
let mode;
if (receipts.length === 0 && !hasPolicy) {
  mode = "skipped_human_pr";
  report = skipReport(
    cwd,
    "No agent receipts or sod-policy.json; treated as a human pull request"
  );
} else {
  mode = "fail_closed";
  const args = [GATE, "--cwd", cwd, "--json"];
  if (opts.policyRef) args.push("--policy-ref", opts.policyRef);
  if (opts.qorhubBin) args.push("--qorhub-bin", opts.qorhubBin);
  const result = spawnSync(process.execPath, args, { encoding: "utf8" });
  if (!result.stdout) {
    process.stderr.write(result.stderr || "qorhub-gate produced no JSON\n");
    process.exit(1);
  }
  report = JSON.parse(result.stdout);
}

fs.writeFileSync(opts.out, JSON.stringify(report, null, 2) + "\n");
writeSummary(summaryPath, report, mode);
process.stdout.write(JSON.stringify(report, null, 2) + "\n");
process.exit(report.exit_code ?? (report.decision === "PASS" || report.decision === "SKIPPED" ? 0 : 1));
