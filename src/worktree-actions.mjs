import fs from "node:fs";
import path from "node:path";
import { sha256Hex } from "./canonical.mjs";
import { runGit } from "./git-snapshot.mjs";

export function snapshotPathDigests(cwd) {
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
  const digests = {};
  for (const relPath of paths) {
    const fullPath = path.join(cwd, relPath);
    try {
      const stat = fs.lstatSync(fullPath);
      if (stat.isSymbolicLink()) {
        digests[relPath] = sha256Hex(fs.readlinkSync(fullPath));
      } else if (stat.isFile()) {
        digests[relPath] = sha256Hex(fs.readFileSync(fullPath));
      }
    } catch {
      // Path disappeared between listing and hashing.
    }
  }
  return digests;
}

export function diffPathDigests(before, after) {
  const changed = new Set();
  for (const [relPath, digest] of Object.entries(after || {})) {
    if (!before || before[relPath] !== digest) changed.add(relPath);
  }
  for (const relPath of Object.keys(before || {})) {
    if (!after || !(relPath in after)) changed.add(relPath);
  }
  return Array.from(changed).sort();
}

export function observeWorkerActions(role, changedPaths, tools = []) {
  const actions = [];
  if (role === "builder") {
    if (changedPaths.length === 0) {
      actions.push({ action: "write" });
    } else {
      for (const relPath of changedPaths) {
        actions.push({ action: "write", path: relPath });
      }
    }
  } else if (role === "reviewer" || role === "independent_reviewer") {
    actions.push({ action: "review" });
    for (const relPath of changedPaths) {
      actions.push({ action: "write", path: relPath });
    }
  } else if (role === "approver") {
    actions.push({ action: "approve" });
  } else if (role === "verifier") {
    actions.push({ action: "verify" });
  }
  return {
    actions,
    tools: Array.from(new Set((tools || []).filter(Boolean))),
    changed_paths: changedPaths,
  };
}
