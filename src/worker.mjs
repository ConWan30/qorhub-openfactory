import { spawnSync } from "node:child_process";
import crypto from "node:crypto";
import { sha256Hex } from "./canonical.mjs";
import {
  computeWorktreeSnapshot,
  readReceiptsFromDir,
  readReceiptsFromGitRefs,
  writeReceiptToDir,
  writeReceiptToGitRef,
} from "./git-snapshot.mjs";
import { loadSeatKey, scrubAgentEnv, validateSeatName } from "./key-store.mjs";
import { resolveModelIdentity } from "./model-diversity.mjs";
import {
  capabilityDigest,
  extractDelegation,
  findCapabilityForSeat,
  loadCapabilities,
} from "./delegation.mjs";
import { loadIntent, runAcceptanceChecks } from "./intent.mjs";
import { loadPolicy } from "./policy.mjs";
import {
  INTOTO_STATEMENT_V1,
  PREDICATE_TYPE_V1,
  RECEIPT_SCHEMA_V2,
  buildSubject,
  receiptDigest,
  signPayload,
} from "./receipt.mjs";
import {
  buildTaintRecord,
  extractTaintRecord,
  isTaintedRecord,
  parseUntrustedSourceFlag,
} from "./taint.mjs";
import { diffPathDigests, observeWorkerActions, snapshotPathDigests } from "./worktree-actions.mjs";

const WORKER_ROLES = new Set([
  "builder",
  "reviewer",
  "approver",
  "independent_reviewer",
  "verifier",
]);

export function parseVerdictFromOutput(stdout) {
  const matches = Array.from(
    String(stdout || "").matchAll(/^\s*Verdict:\s*(ready|not ready)\s*$/gim)
  );
  if (matches.length === 0) return null;
  return matches[matches.length - 1][1].toLowerCase();
}

function defaultVerdict(role, parsedVerdict) {
  if (role === "builder") return "built";
  return parsedVerdict === "ready" ? "ready" : "not ready";
}

function selectLatestRole(entries, role, snapshot) {
  const matching = entries
    .filter((e) => e.envelope?.payload?.role === role)
    .sort((a, b) =>
      String(b.envelope.payload.timestamp_utc || "").localeCompare(
        String(a.envelope.payload.timestamp_utc || "")
      )
    );
  return (
    matching.find(
      (e) =>
        e.envelope.payload.head_sha === snapshot.head_sha &&
        e.envelope.payload.tree_sha256 === snapshot.tree_sha256
    ) ||
    matching[0] ||
    null
  );
}

function collectTaintForWorker({ opts, role, cwd, snapshot, policy }) {
  const sources = [];
  const rawSources = opts.untrustedSources || opts.untrustedSource || [];
  const list = Array.isArray(rawSources) ? rawSources : [rawSources];
  for (const item of list) {
    const parsed = parseUntrustedSourceFlag(item);
    if (!parsed) {
      throw new Error(
        `Invalid untrusted source "${item}": expected type=<web|issue_comment|pr_comment|mcp_tool|third_party|other>,digest=<sha256>`
      );
    }
    sources.push(parsed);
  }

  const inheritedFrom = [];
  if (role !== "builder") {
    const entries = opts.receiptsDir
      ? readReceiptsFromDir(opts.receiptsDir)
      : readReceiptsFromGitRefs(cwd);
    const parents = ["builder", "reviewer", "independent_reviewer"]
      .filter((parentRole) => parentRole !== role)
      .map((parentRole) => selectLatestRole(entries, parentRole, snapshot))
      .filter(Boolean);
    for (const parent of parents) {
      const parentTaint = extractTaintRecord(parent.envelope.payload);
      if (isTaintedRecord(parentTaint)) {
        inheritedFrom.push(receiptDigest(parent.envelope));
      }
    }
  }

  const disclosureRequired = Boolean(policy?.taint_policy?.enabled);
  if (
    sources.length === 0 &&
    inheritedFrom.length === 0 &&
    !disclosureRequired &&
    opts.recordTaint !== true
  ) {
    return null;
  }
  return buildTaintRecord({ sources, inheritedFrom });
}

export function runWrappedWorker(opts) {
  const role = opts.role;
  if (!WORKER_ROLES.has(role)) {
    throw new Error(
      `Invalid --role "${role}": must be one of ${Array.from(WORKER_ROLES).join(", ")}`
    );
  }
  const seat = validateSeatName(opts.seat);
  if (!opts.agentCmd || typeof opts.agentCmd !== "string") {
    throw new Error("Missing required --agent-cmd");
  }

  const cwd = opts.cwd || process.cwd();
  const runId =
    opts.runId || `run-${Date.now()}-${crypto.randomBytes(4).toString("hex")}`;

  // Load key BEFORE spawning child, using parent process permissions.
  const seatKey = loadSeatKey(seat, opts.keyDir);

  // Scrub all QorHub key/secret variables from the child agent environment.
  const childEnv = scrubAgentEnv(process.env);
  if (opts.task !== undefined) {
    childEnv.OPENFACTORY_TASK = opts.task;
  }
  childEnv.OPENFACTORY_ROLE = role;
  childEnv.OPENFACTORY_SEAT = seat;
  childEnv.OPENFACTORY_RUN_ID = runId;

  // Build shell command: replace {task} placeholder if present.
  let finalCmd = opts.agentCmd;
  if (opts.task !== undefined && finalCmd.includes("{task}")) {
    const escaped = "'" + String(opts.task).replace(/'/g, "'\\''") + "'";
    finalCmd = finalCmd.replaceAll("{task}", escaped);
  }

  const beforeDigests = snapshotPathDigests(cwd);

  const child = spawnSync(finalCmd, {
    cwd,
    env: childEnv,
    shell: true,
    encoding: "utf8",
    maxBuffer: 16 * 1024 * 1024,
  });

  const agentStdout = child.stdout || "";
  const agentStderr = child.stderr || "";

  // Preserve OpenFactory's exact stdout/stderr contract.
  if (!opts.silent) {
    if (agentStdout) process.stdout.write(agentStdout);
    if (agentStderr) process.stderr.write(agentStderr);
  }

  const exitCode = child.status === null ? 1 : child.status;
  if (exitCode !== 0 && role !== "verifier") {
    return {
      exitCode,
      signed: false,
      stdout: agentStdout,
      stderr: agentStderr,
    };
  }

  const snapshot = computeWorktreeSnapshot(cwd);
  const parsedVerdict = parseVerdictFromOutput(agentStdout);
  let verdict = defaultVerdict(role, parsedVerdict);
  const intentRes = loadIntent(cwd, opts);
  let verification = null;
  if (role === "verifier") {
    if (!intentRes.ok) {
      throw new Error(`Verifier requires a readable intent: ${intentRes.error}`);
    }
    verification = runAcceptanceChecks(cwd, intentRes.intent.acceptance_checks);
    verdict = verification.all_passed ? "ready" : "not ready";
  }
  const policyRes = loadPolicy(cwd, opts);
  const model = resolveModelIdentity({
    modelFamily: opts.modelFamily,
    modelVendor: opts.modelVendor,
    modelName: opts.modelName,
    seat,
    policy: policyRes.ok ? policyRes.policy : null,
  });

  const predicate = {};
  if (model) predicate.model = model;
  const taint = collectTaintForWorker({
    opts,
    role,
    cwd,
    snapshot,
    policy: policyRes.ok ? policyRes.policy : null,
  });
  if (taint) predicate.taint = taint;

  const afterDigests = snapshotPathDigests(cwd);
  const observed = observeWorkerActions(
    role,
    diffPathDigests(beforeDigests, afterDigests),
    opts.tools || (opts.tool ? [opts.tool] : ["node"])
  );
  predicate.actions = observed.actions;
  predicate.tools = observed.tools;
  predicate.changed_paths = observed.changed_paths;

  const capabilities = loadCapabilities({
    cwd,
    capabilitiesDir: opts.capabilitiesDir,
  });
  const leaf = opts.capabilityDigest
    ? capabilities.find(
        (entry) =>
          entry.envelope && capabilityDigest(entry.envelope) === opts.capabilityDigest
      )
    : findCapabilityForSeat(
        capabilities,
        seat,
        seatKey.key_thumbprint,
        Date.now()
      );
  if (leaf) {
    const chain = [];
    let current = leaf;
    const byDigest = new Map(
      capabilities
        .filter((e) => e.envelope?.payload)
        .map((e) => [capabilityDigest(e.envelope), e])
    );
    while (current) {
      const digest = capabilityDigest(current.envelope);
      chain.unshift(digest);
      const parentDigest = current.envelope.payload.parent_capability_digest;
      current = parentDigest ? byDigest.get(parentDigest) : null;
    }
    predicate.delegation = {
      capability_digest: capabilityDigest(leaf.envelope),
      chain_digests: chain,
    };
  }

  if (intentRes.ok) {
    predicate.intent = {
      digest: intentRes.digest,
      request_sha256: sha256Hex(intentRes.intent.request),
    };
  } else if (opts.intentDigest) {
    predicate.intent = { digest: opts.intentDigest };
  }
  if (verification) {
    predicate.verification = {
      reran: true,
      all_passed: verification.all_passed,
      results: verification.results,
    };
  }

  const payload = {
    schema_version: RECEIPT_SCHEMA_V2,
    run_id: runId,
    role,
    seat,
    head_sha: snapshot.head_sha,
    tree_sha256: snapshot.tree_sha256,
    verdict,
    handover_sha256: sha256Hex(agentStdout),
    signer_thumbprint: seatKey.key_thumbprint,
    timestamp_utc: new Date().toISOString(),
    _type: INTOTO_STATEMENT_V1,
    subject: buildSubject(snapshot.head_sha, snapshot.tree_sha256),
    predicateType: PREDICATE_TYPE_V1,
    predicate,
  };

  const envelope = signPayload(payload, seatKey, {
    qorhubBin: opts.qorhubBin,
    handoverText: agentStdout,
  });

  const filename = `${runId}-${role}.json`;
  let storage;
  if (opts.receiptsDir) {
    storage = writeReceiptToDir(opts.receiptsDir, seat, filename, envelope);
  } else {
    storage = writeReceiptToGitRef(cwd, seat, filename, envelope);
  }

  if (!opts.silent) {
    process.stderr.write(
      `[qorhub-of-worker] signed ${role} receipt seat=${seat} head=${snapshot.head_sha.slice(0, 12)} tree=${snapshot.tree_sha256.slice(0, 12)} ref=${storage.refName || storage.filePath}\n`
    );
  }

  return {
    exitCode: 0,
    signed: true,
    envelope,
    storage,
    stdout: agentStdout,
    stderr: agentStderr,
  };
}
