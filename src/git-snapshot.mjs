import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { sha256Hex } from "./canonical.mjs";
import { validateSeatName } from "./key-store.mjs";

const HARDENED_GIT_FLAGS = [
  "-c",
  "core.hooksPath=/dev/null",
  "-c",
  "core.fsmonitor=false",
  "-c",
  "submodule.recurse=false",
];

function hardenedGitEnv(extra = {}) {
  return {
    PATH: process.env.PATH || "/usr/local/bin:/usr/bin:/bin",
    HOME: process.env.HOME || "",
    USER: process.env.USER || "",
    TMPDIR: process.env.TMPDIR || "/tmp",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_TERMINAL_PROMPT: "0",
    GIT_AUTHOR_NAME: process.env.GIT_AUTHOR_NAME || "qorhub-openfactory",
    GIT_AUTHOR_EMAIL: process.env.GIT_AUTHOR_EMAIL || "qorhub-openfactory@local",
    GIT_COMMITTER_NAME: process.env.GIT_COMMITTER_NAME || "qorhub-openfactory",
    GIT_COMMITTER_EMAIL: process.env.GIT_COMMITTER_EMAIL || "qorhub-openfactory@local",
    ...extra,
  };
}

export function runGit(args, opts = {}) {
  const cwd = opts.cwd || process.cwd();
  try {
    return execFileSync("git", [...HARDENED_GIT_FLAGS, ...args], {
      cwd,
      input: opts.input,
      encoding: opts.buffer ? undefined : "utf8",
      env: hardenedGitEnv(opts.env),
      maxBuffer: 16 * 1024 * 1024,
      stdio: ["pipe", "pipe", "pipe"],
    });
  } catch (err) {
    if (opts.allowFail) return null;
    const stderr = err.stderr ? String(err.stderr).trim() : err.message;
    throw new Error(`git ${args.join(" ")} failed: ${stderr}`);
  }
}

/**
 * Computes a dual-pinned worktree snapshot:
 * - head_sha: exact commit SHA at HEAD
 * - tree_sha256: deterministic SHA-256 of all tracked + untracked non-ignored files
 *   (path, mode, and content digest in sorted order), without mutating .git/index.
 */
export function computeWorktreeSnapshot(cwd = process.cwd()) {
  const headSha = runGit(["rev-parse", "HEAD"], { cwd }).trim();
  const gitTreeOid = runGit(["rev-parse", "HEAD^{tree}"], { cwd }).trim();

  const rawList = runGit(
    ["ls-files", "--cached", "--others", "--exclude-standard", "-z"],
    { cwd, buffer: true }
  );
  const paths = Array.from(
    new Set(
      rawList
        .toString("utf8")
        .split("\0")
        .filter((p) => p.length > 0)
    )
  ).sort();

  const manifestLines = [];
  for (const relPath of paths) {
    const fullPath = path.join(cwd, relPath);
    let stat;
    try {
      stat = fs.lstatSync(fullPath);
    } catch {
      // Deleted tracked file: omitting it changes tree_sha256.
      continue;
    }
    if (stat.isSymbolicLink()) {
      const target = fs.readlinkSync(fullPath);
      manifestLines.push(`120000\t${relPath}\t${sha256Hex(target)}`);
    } else if (stat.isFile()) {
      const mode = (stat.mode & 0o111) !== 0 ? "100755" : "100644";
      const content = fs.readFileSync(fullPath);
      manifestLines.push(`${mode}\t${relPath}\t${sha256Hex(content)}`);
    }
  }

  const treeSha256 = sha256Hex(manifestLines.join("\n") + "\n");
  return {
    head_sha: headSha,
    tree_sha256: treeSha256,
    git_tree_oid: gitTreeOid,
    file_count: manifestLines.length,
  };
}

export function readFileFromGitRef(cwd, gitRef, relPath) {
  const out = runGit(["show", `${gitRef}:${relPath}`], { cwd, allowFail: true });
  return out === null ? null : out;
}

/**
 * Stores a signed receipt envelope out-of-diff on an isolated per-sender Git ref:
 *   refs/qorhub/outbox/<seat>
 * Never touches the working tree, staging index, or code PR branch.
 */
export function writeEnvelopeToGitRef(cwd, refPrefix, seat, filename, envelope) {
  validateSeatName(seat);
  const refName = `${refPrefix}/${seat}`;
  const parentCommit = runGit(["rev-parse", "--quiet", refName], {
    cwd,
    allowFail: true,
  });
  const parentOid = parentCommit ? parentCommit.trim() : null;

  const existingEntries = new Map();
  if (parentOid) {
    const lsTree = runGit(["ls-tree", parentOid], { cwd, allowFail: true }) || "";
    for (const line of lsTree.split("\n")) {
      if (!line.trim()) continue;
      const tabIdx = line.indexOf("\t");
      if (tabIdx === -1) continue;
      const meta = line.slice(0, tabIdx);
      const name = line.slice(tabIdx + 1);
      existingEntries.set(name, `${meta}\t${name}`);
    }
  }

  const jsonBytes = JSON.stringify(envelope, null, 2) + "\n";
  const blobOid = runGit(["hash-object", "-w", "--stdin"], {
    cwd,
    input: jsonBytes,
  }).trim();

  existingEntries.set(filename, `100644 blob ${blobOid}\t${filename}`);

  const sortedTreeInput =
    Array.from(existingEntries.keys())
      .sort()
      .map((name) => existingEntries.get(name))
      .join("\n") + "\n";

  const treeOid = runGit(["mktree"], {
    cwd,
    input: sortedTreeInput,
  }).trim();

  const commitArgs = ["commit-tree", treeOid];
  if (parentOid) {
    commitArgs.push("-p", parentOid);
  }
  commitArgs.push(
    "-m",
    `qorhub receipt: seat=${seat} role=${envelope.payload?.role || "unknown"} run=${envelope.payload?.run_id || "unknown"}`
  );
  const commitOid = runGit(commitArgs, { cwd }).trim();

  const updateArgs = ["update-ref", refName, commitOid];
  if (parentOid) {
    updateArgs.push(parentOid);
  }
  runGit(updateArgs, { cwd });

  return { refName, commitOid, blobOid, filename };
}

export function writeReceiptToGitRef(cwd, seat, filename, envelope) {
  return writeEnvelopeToGitRef(cwd, "refs/qorhub/outbox", seat, filename, envelope);
}

export function writeCapabilityToGitRef(cwd, seat, filename, envelope) {
  return writeEnvelopeToGitRef(
    cwd,
    "refs/qorhub/capabilities",
    seat,
    filename,
    envelope
  );
}

export function readEnvelopesFromGitRefs(cwd, prefix) {
  const refsRaw =
    runGit(["for-each-ref", "--format=%(refname)", prefix], {
      cwd,
      allowFail: true,
    }) || "";
  const refs = refsRaw
    .split("\n")
    .map((s) => s.trim())
    .filter(Boolean);

  const receipts = [];
  for (const refName of refs) {
    const filesRaw =
      runGit(["ls-tree", "--name-only", refName], { cwd, allowFail: true }) || "";
    const files = filesRaw
      .split("\n")
      .map((s) => s.trim())
      .filter((f) => f.endsWith(".json"));
    for (const file of files) {
      const content = runGit(["show", `${refName}:${file}`], {
        cwd,
        allowFail: true,
      });
      if (!content) continue;
      try {
        receipts.push({
          source: `${refName}:${file}`,
          envelope: JSON.parse(content),
        });
      } catch {
        receipts.push({
          source: `${refName}:${file}`,
          envelope: null,
          parseError: true,
        });
      }
    }
  }
  return receipts;
}

export function readReceiptsFromGitRefs(cwd) {
  return readEnvelopesFromGitRefs(cwd, "refs/qorhub/outbox/");
}

export function readCapabilitiesFromGitRefs(cwd) {
  return readEnvelopesFromGitRefs(cwd, "refs/qorhub/capabilities/");
}

export function writeReceiptToDir(receiptsDir, seat, filename, envelope) {
  validateSeatName(seat);
  const seatDir = path.join(receiptsDir, seat);
  fs.mkdirSync(seatDir, { recursive: true });
  const filePath = path.join(seatDir, filename);
  fs.writeFileSync(filePath, JSON.stringify(envelope, null, 2) + "\n", "utf8");
  return { filePath, filename };
}

export function readReceiptsFromDir(receiptsDir) {
  if (!fs.existsSync(receiptsDir)) return [];
  const receipts = [];
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full);
      } else if (entry.isFile() && entry.name.endsWith(".json")) {
        try {
          receipts.push({
            source: full,
            envelope: JSON.parse(fs.readFileSync(full, "utf8")),
          });
        } catch {
          receipts.push({
            source: full,
            envelope: null,
            parseError: true,
          });
        }
      }
    }
  };
  walk(receiptsDir);
  return receipts;
}
