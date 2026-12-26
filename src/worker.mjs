import { spawnSync } from "node:child_process";
import crypto from "node:crypto";
import { canonicalJson, sha256Hex } from "./canonical.mjs";
import {
  computeWorktreeSnapshot,
  writeReceiptToDir,
  writeReceiptToGitRef,
} from "./git-snapshot.mjs";
import { loadSeatKey, scrubAgentEnv, validateSeatName } from "./key-store.mjs";
import { qorhubSign } from "./qorhub-cli.mjs";

export function parseVerdictFromOutput(stdout) {
  const matches = Array.from(
    String(stdout || "").matchAll(/^\s*Verdict:\s*(ready|not ready)\s*$/gim)
  );
  if (matches.length === 0) return null;
  return matches[matches.length - 1][1].toLowerCase();
}

export function runWrappedWorker(opts) {
  const role = opts.role;
  if (role !== "builder" && role !== "reviewer") {
    throw new Error(`Invalid --role "${role}": must be "builder" or "reviewer"`);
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
  if (exitCode !== 0) {
    return {
      exitCode,
      signed: false,
      stdout: agentStdout,
      stderr: agentStderr,
    };
  }

  const snapshot = computeWorktreeSnapshot(cwd);
  const parsedVerdict = parseVerdictFromOutput(agentStdout);
  const verdict =
    role === "reviewer"
      ? parsedVerdict === "ready"
        ? "ready"
        : "not ready"
      : "built";

  const payload = {
    schema_version: "qorhub-openfactory/receipt/v1",
    run_id: runId,
    role,
    seat,
    head_sha: snapshot.head_sha,
    tree_sha256: snapshot.tree_sha256,
    verdict,
    handover_sha256: sha256Hex(agentStdout),
    signer_thumbprint: seatKey.key_thumbprint,
    timestamp_utc: new Date().toISOString(),
  };

  const payloadBytes = Buffer.from(canonicalJson(payload), "utf8");
  const sig = qorhubSign(payloadBytes, seatKey.private_key_b64, {
    qorhubBin: opts.qorhubBin,
  });

  const envelope = {
    schema_version: "qorhub-openfactory/envelope/v1",
    payload,
    handover_text: agentStdout,
    signature: {
      algorithm: sig.algorithm,
      public_key_b64: seatKey.public_key_b64,
      key_thumbprint: seatKey.key_thumbprint,
      signature_b64: sig.signature_b64,
    },
  };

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
