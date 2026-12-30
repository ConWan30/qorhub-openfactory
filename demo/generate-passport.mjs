#!/usr/bin/env node
/**
 * Generate Agent Passport v0 demo artifacts from real CLI runs.
 * The dashboard Passports view reads a copy of demo/passport/bundle.json.
 */
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createTestFixture } from "./fixture.mjs";
import { saveSeatKey } from "../src/key-store.mjs";
import { qorhubKeygen, resolveQorhubBin } from "../src/qorhub-cli.mjs";
import { runWrappedWorker } from "../src/worker.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const OUT_DIR = path.join(ROOT, "demo", "passport");
const VECTOR_DIR = path.join(ROOT, "docs", "spec", "vectors");
const QORHUB_BIN = resolveQorhubBin();
const DELEGATE = path.join(ROOT, "bin", "qorhub-delegate.mjs");
const PASSPORT = path.join(ROOT, "bin", "qorhub-passport.mjs");
const GATE = path.join(ROOT, "bin", "qorhub-gate.mjs");

function run(bin, args, opts = {}) {
  const result = spawnSync(process.execPath, [bin, ...args], {
    encoding: "utf8",
    cwd: opts.cwd,
  });
  if (result.status !== 0 && !opts.allowFail) {
    throw new Error(`${path.basename(bin)} ${args.join(" ")} failed: ${result.stderr || result.stdout}`);
  }
  return result;
}

function writeJson(filePath, value) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, JSON.stringify(value, null, 2) + "\n");
}

function futureExpiry() {
  return new Date(Date.now() + 7 * 24 * 3600 * 1000).toISOString();
}

export function generatePassportDemo({ write = true } = {}) {
  const fx = createTestFixture();
  const work = fx.baseDir;
  try {
    const humanKp = qorhubKeygen({ qorhubBin: QORHUB_BIN });
    const gateKp = qorhubKeygen({ qorhubBin: QORHUB_BIN });
    saveSeatKey("human-root", humanKp, fx.keyDir);
    saveSeatKey("merge-gate", gateKp, fx.keyDir);

    const policy = {
      schema_version: "qorhub-openfactory/sod-policy/v1",
      require_distinct_signers: true,
      require_delegation: true,
      require_passport: true,
      emit_stamps: true,
      delegators: {
        "human-root": {
          roles: ["delegator", "principal"],
          key_thumbprint: humanKp.key_thumbprint,
        },
      },
      principals: {
        "human-root": {
          roles: ["principal"],
          key_thumbprint: humanKp.key_thumbprint,
        },
      },
      seats: {
        "claude-builder": {
          roles: ["builder"],
          key_thumbprint: fx.builderKp.key_thumbprint,
          model_family: "claude",
          model_vendor: "anthropic",
        },
        "codex-reviewer": {
          roles: ["reviewer"],
          key_thumbprint: fx.reviewerKp.key_thumbprint,
          model_family: "codex",
          model_vendor: "openai",
        },
      },
    };
    fs.writeFileSync(
      path.join(fx.repoDir, ".qorhub", "sod-policy.json"),
      JSON.stringify(policy, null, 2) + "\n"
    );

    const capsDir = path.join(work, "capabilities");
    const passportsDir = path.join(work, "passports");
    const stampsDir = path.join(work, "stamps");
    fs.mkdirSync(capsDir, { recursive: true });
    fs.mkdirSync(passportsDir, { recursive: true });
    fs.mkdirSync(stampsDir, { recursive: true });

    const expires = futureExpiry();
    for (const [seat, actions] of [
      ["claude-builder", "write,read"],
      ["codex-reviewer", "review"],
    ]) {
      run(DELEGATE, [
        "issue",
        "--issuer-seat",
        "human-root",
        "--subject-seat",
        seat,
        "--paths",
        "app.js,.qorhub/**",
        "--actions",
        actions,
        "--tools",
        "node,*",
        "--expires",
        expires,
        "--cwd",
        fx.repoDir,
        "--key-dir",
        fx.keyDir,
        "--capabilities-dir",
        capsDir,
        "--qorhub-bin",
        QORHUB_BIN,
      ]);
    }

    const capFiles = {};
    for (const seat of ["claude-builder", "codex-reviewer"]) {
      const dir = path.join(capsDir, seat);
      const file = fs.readdirSync(dir).find((name) => name.endsWith(".json"));
      capFiles[seat] = path.join(dir, file);
    }

    const passportFiles = {};
    for (const [seat, family, vendor] of [
      ["claude-builder", "claude", "anthropic"],
      ["codex-reviewer", "codex", "openai"],
    ]) {
      const out = path.join(passportsDir, seat, `${seat}.json`);
      run(PASSPORT, [
        "issue",
        "--principal-seat",
        "human-root",
        "--agent-seat",
        seat,
        "--capability",
        capFiles[seat],
        "--model-family",
        family,
        "--model-vendor",
        vendor,
        "--expires",
        expires,
        "--key-dir",
        fx.keyDir,
        "--out",
        out,
        "--qorhub-bin",
        QORHUB_BIN,
      ]);
      passportFiles[seat] = out;
      run(PASSPORT, [
        "verify",
        "--passport",
        out,
        "--capability",
        capFiles[seat],
        "--agent-seat",
        seat,
        "--qorhub-bin",
        QORHUB_BIN,
      ]);
    }

    runWrappedWorker({
      role: "builder",
      seat: "claude-builder",
      agentCmd: `node -e "require('fs').writeFileSync('app.js','export const v = 2;\\n'); console.log('Built')"`,
      runId: "passport-demo",
      cwd: fx.repoDir,
      keyDir: fx.keyDir,
      qorhubBin: QORHUB_BIN,
      silent: true,
      tools: ["node"],
    });
    runWrappedWorker({
      role: "reviewer",
      seat: "codex-reviewer",
      agentCmd: `node -e "console.log('Verdict: ready')"`,
      runId: "passport-demo",
      cwd: fx.repoDir,
      keyDir: fx.keyDir,
      qorhubBin: QORHUB_BIN,
      silent: true,
      tools: ["node"],
    });

    const decisionPath = path.join(work, "gate-decision.json");
    const gate = run(
      GATE,
      [
        "--cwd",
        fx.repoDir,
        "--passports-dir",
        passportsDir,
        "--capabilities-dir",
        capsDir,
        "--emit-stamps",
        "--stamp-seat",
        "merge-gate",
        "--stamps-dir",
        stampsDir,
        "--key-dir",
        fx.keyDir,
        "--qorhub-bin",
        QORHUB_BIN,
        "--json",
      ],
      { allowFail: true }
    );
    if (gate.status !== 0) {
      throw new Error(`demo gate failed: ${gate.stdout}\n${gate.stderr}`);
    }
    fs.writeFileSync(decisionPath, gate.stdout);
    const decision = JSON.parse(gate.stdout);

    const stampFiles = [];
    for (const seat of ["claude-builder", "codex-reviewer"]) {
      const dir = path.join(stampsDir, seat);
      for (const name of fs.readdirSync(dir)) {
        if (name.endsWith(".json")) stampFiles.push(path.join(dir, name));
      }
    }

    const builderBook = path.join(work, "builder-stamp-book.json");
    run(PASSPORT, [
      "book",
      "--passport",
      passportFiles["claude-builder"],
      "--stamp",
      stampFiles.find((file) => file.includes("claude-builder")),
      "--out",
      builderBook,
    ]);

    const reputations = {};
    for (const seat of ["claude-builder", "codex-reviewer"]) {
      const stamp = stampFiles.find((file) => file.includes(seat));
      const result = run(PASSPORT, [
        "reputation",
        "--passport",
        passportFiles[seat],
        "--capability",
        capFiles[seat],
        "--stamp",
        stamp,
        "--decision",
        decisionPath,
        "--qorhub-bin",
        QORHUB_BIN,
      ]);
      reputations[seat] = JSON.parse(result.stdout);
    }

    const bundle = {
      schema_version: "qorhub-factory/passport-bundle/v0",
      generated_from: "qorhub-passport and qorhub-gate CLI demo runs",
      viewer_notice:
        "This file is sample passport output from real ML-DSA-65 CLI runs. The dashboard Passports view displays it and does not verify signatures.",
      passports: {
        "claude-builder": JSON.parse(fs.readFileSync(passportFiles["claude-builder"], "utf8")),
        "codex-reviewer": JSON.parse(fs.readFileSync(passportFiles["codex-reviewer"], "utf8")),
      },
      capabilities: {
        "claude-builder": JSON.parse(fs.readFileSync(capFiles["claude-builder"], "utf8")),
        "codex-reviewer": JSON.parse(fs.readFileSync(capFiles["codex-reviewer"], "utf8")),
      },
      stamps: stampFiles.map((file) => JSON.parse(fs.readFileSync(file, "utf8"))),
      stamp_book: JSON.parse(fs.readFileSync(builderBook, "utf8")),
      gate_decision: decision,
      reputation: reputations,
    };

    if (write) {
      fs.mkdirSync(OUT_DIR, { recursive: true });
      writeJson(path.join(OUT_DIR, "bundle.json"), bundle);

      writeJson(path.join(VECTOR_DIR, "passport-v0.json"), bundle.passports["claude-builder"]);
      writeJson(path.join(VECTOR_DIR, "stamp-v0.json"), bundle.stamps[0]);
      writeJson(path.join(VECTOR_DIR, "stamp-book-v0.json"), bundle.stamp_book);
      writeJson(path.join(VECTOR_DIR, "reputation-v0.json"), bundle.reputation["claude-builder"]);
      writeJson(path.join(VECTOR_DIR, "invalid-passport-v0.json"), {
        schema_version: "qorhub-openfactory/passport/v0",
        passport_id: "pass-invalid",
        signer_thumbprint: "qorkey:sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
        timestamp_utc: "2026-12-30T00:00:00.000Z",
        _type: "https://in-toto.io/Statement/v1",
        subject: [],
        predicateType: "https://qorhub.dev/attestation/openfactory-agent-passport/v0",
        predicate: {
          agent_seat: "claude-builder",
        },
      });
    }

    return bundle;
  } finally {
    fx.cleanup();
  }
}

const isDirect =
  process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isDirect) {
  const bundle = generatePassportDemo();
  process.stdout.write(
    JSON.stringify(
      {
        wrote: path.join(OUT_DIR, "bundle.json"),
        decision: bundle.gate_decision.decision,
        stamps: bundle.stamps.length,
      },
      null,
      2
    ) + "\n"
  );
}
