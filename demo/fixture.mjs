import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { runGit } from "../src/git-snapshot.mjs";
import { saveSeatKey } from "../src/key-store.mjs";
import { qorhubKeygen, resolveQorhubBin } from "../src/qorhub-cli.mjs";

const QORHUB_BIN = resolveQorhubBin();

export function createTestFixture({ sameSigner = false } = {}) {
  const baseDir = fs.mkdtempSync(path.join(os.tmpdir(), "qorhub-of-test-"));
  const repoDir = path.join(baseDir, "repo");
  const keyDir = path.join(baseDir, "keys");
  fs.mkdirSync(repoDir, { recursive: true });
  fs.mkdirSync(keyDir, { recursive: true, mode: 0o700 });

  runGit(["init", "-b", "main"], { cwd: repoDir });
  runGit(["config", "user.name", "Test Bot"], { cwd: repoDir });
  runGit(["config", "user.email", "test@local"], { cwd: repoDir });

  // Generate two real FIPS 204 ML-DSA-65 keypairs
  const builderKp = qorhubKeygen({ qorhubBin: QORHUB_BIN });
  const reviewerKp = sameSigner ? builderKp : qorhubKeygen({ qorhubBin: QORHUB_BIN });
  saveSeatKey("claude-builder", builderKp, keyDir);
  saveSeatKey("codex-reviewer", reviewerKp, keyDir);

  const policy = {
    schema_version: "qorhub-openfactory/sod-policy/v1",
    require_distinct_signers: true,
    seats: {
      "claude-builder": {
        roles: ["builder"],
        key_thumbprint: builderKp.key_thumbprint,
      },
      "codex-reviewer": {
        roles: ["reviewer"],
        key_thumbprint: reviewerKp.key_thumbprint,
      },
    },
  };

  fs.mkdirSync(path.join(repoDir, ".qorhub"), { recursive: true });
  fs.writeFileSync(
    path.join(repoDir, ".qorhub", "sod-policy.json"),
    JSON.stringify(policy, null, 2) + "\n",
    "utf8"
  );
  fs.writeFileSync(path.join(repoDir, "app.js"), "export const v = 1;\n", "utf8");
  runGit(["add", "-A"], { cwd: repoDir });
  runGit(["commit", "-m", "initial commit"], { cwd: repoDir });

  return {
    baseDir,
    repoDir,
    keyDir,
    builderKp,
    reviewerKp,
    policy,
    cleanup() {
      fs.rmSync(baseDir, { recursive: true, force: true });
    },
  };
}
