import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import { createTestFixture } from "../demo/fixture.mjs";
import { canonicalJson } from "../src/canonical.mjs";
import { capabilityDigest, issueCapability } from "../src/delegation.mjs";
import { evaluateGate, STATUS_BLOCK, STATUS_PASS } from "../src/gate.mjs";
import { runGit } from "../src/git-snapshot.mjs";
import { saveSeatKey } from "../src/key-store.mjs";
import { qorhubKeygen, resolveQorhubBin } from "../src/qorhub-cli.mjs";
import {
  buildStampBook,
  computeReputation,
  issuePassport,
  issueStamp,
  passportDigest,
  verifyPassport,
  verifyStamp,
  verifyStampBook,
} from "../src/passport.mjs";
import { signPayload } from "../src/receipt.mjs";
import { validateSchema } from "../src/schema-validate.mjs";
import { runWrappedWorker } from "../src/worker.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const PASSPORT_BIN = path.join(ROOT, "bin", "qorhub-passport.mjs");
const QORHUB_BIN = resolveQorhubBin();
const SPEC = path.join(ROOT, "docs", "spec");

function futureExpiry(hours = 24) {
  return new Date(Date.now() + hours * 3600 * 1000).toISOString();
}

function pastExpiry() {
  return new Date(Date.now() - 3600 * 1000).toISOString();
}

function writePolicy(fx, policy) {
  fs.writeFileSync(
    path.join(fx.repoDir, ".qorhub", "sod-policy.json"),
    JSON.stringify(policy, null, 2) + "\n"
  );
}

function setupPassportFixture() {
  const fx = createTestFixture();
  const humanKp = qorhubKeygen({ qorhubBin: QORHUB_BIN });
  const gateKp = qorhubKeygen({ qorhubBin: QORHUB_BIN });
  const otherKp = qorhubKeygen({ qorhubBin: QORHUB_BIN });
  saveSeatKey("human-root", humanKp, fx.keyDir);
  saveSeatKey("merge-gate", gateKp, fx.keyDir);
  saveSeatKey("other-agent", otherKp, fx.keyDir);
  writePolicy(fx, {
    schema_version: "qorhub-openfactory/sod-policy/v1",
    require_distinct_signers: true,
    require_delegation: true,
    require_passport: true,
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
      },
      "codex-reviewer": {
        roles: ["reviewer"],
        key_thumbprint: fx.reviewerKp.key_thumbprint,
      },
    },
  });
  return { fx, humanKp, gateKp, otherKp };
}

function issueSeatCap(fx, subjectSeat) {
  return issueCapability({
    cwd: fx.repoDir,
    keyDir: fx.keyDir,
    issuerSeat: "human-root",
    subjectSeat,
    paths: "app.js,.qorhub/**",
    actions: subjectSeat.includes("reviewer") ? "review" : "write,read",
    tools: "node,*",
    expiresUtc: futureExpiry(),
    qorhubBin: QORHUB_BIN,
  });
}

function issueSeatPassport(fx, agentSeat, capability, extra = {}) {
  return issuePassport({
    principalSeat: "human-root",
    agentSeat,
    capabilityEnvelope: capability.envelope,
    capabilityEntries: [{ envelope: capability.envelope }],
    modelFamily: extra.modelFamily || (agentSeat.includes("reviewer") ? "codex" : "claude"),
    modelVendor: extra.modelVendor || (agentSeat.includes("reviewer") ? "openai" : "anthropic"),
    expiresAt: extra.expiresAt || futureExpiry(),
    issuedAt: extra.issuedAt,
    keyDir: fx.keyDir,
    qorhubBin: QORHUB_BIN,
    passportsDir: extra.passportsDir,
  });
}

function buildAndReview(fx) {
  runWrappedWorker({
    role: "builder",
    seat: "claude-builder",
    agentCmd: `node -e "require('fs').writeFileSync('app.js','export const v = 2;\\n'); console.log('Built')"`,
    runId: "passport-run",
    cwd: fx.repoDir,
    keyDir: fx.keyDir,
    qorhubBin: QORHUB_BIN,
    silent: true,
  });
  runWrappedWorker({
    role: "reviewer",
    seat: "codex-reviewer",
    agentCmd: `node -e "console.log('Verdict: ready')"`,
    runId: "passport-run",
    cwd: fx.repoDir,
    keyDir: fx.keyDir,
    qorhubBin: QORHUB_BIN,
    silent: true,
  });
}

describe("Agent Passport v0", () => {
  it("issues a principal-signed passport and verifies it offline", () => {
    const { fx } = setupPassportFixture();
    try {
      const cap = issueSeatCap(fx, "claude-builder");
      const issued = issueSeatPassport(fx, "claude-builder", cap);
      assert.equal(issued.envelope.payload.schema_version, "qorhub-openfactory/passport/v0");
      assert.equal(issued.envelope.signature.algorithm, "ml-dsa-65");
      assert.equal(issued.envelope.payload.predicate.ioid, null);
      assert.equal(
        issued.envelope.payload.predicate.root_capability_digest,
        capabilityDigest(cap.envelope)
      );
      const verified = verifyPassport({
        envelope: issued.envelope,
        agentThumbprint: fx.builderKp.key_thumbprint,
        capabilityEnvelope: cap.envelope,
        qorhubBin: QORHUB_BIN,
      });
      assert.equal(verified.ok, true, verified.reasons.join(", "));
      const schema = JSON.parse(
        fs.readFileSync(path.join(SPEC, "schemas", "passport-v0.schema.json"), "utf8")
      );
      const schemaResult = validateSchema(schema, issued.envelope.payload);
      assert.equal(schemaResult.ok, true, schemaResult.errors.join("; "));
    } finally {
      fx.cleanup();
    }
  });

  it("rejects a forged principal signature", () => {
    const { fx, otherKp } = setupPassportFixture();
    try {
      const cap = issueSeatCap(fx, "claude-builder");
      const issued = issueSeatPassport(fx, "claude-builder", cap);
      const forged = signPayload(issued.envelope.payload, {
        ...otherKp,
        private_key_b64: otherKp.private_key_b64,
      }, { qorhubBin: QORHUB_BIN });
      const verified = verifyPassport({
        envelope: forged,
        agentThumbprint: fx.builderKp.key_thumbprint,
        capabilityEnvelope: cap.envelope,
        qorhubBin: QORHUB_BIN,
      });
      assert.equal(verified.ok, false);
      assert.ok(verified.reasons.includes("FAIL_PASSPORT_PRINCIPAL_SIGNATURE"));
    } finally {
      fx.cleanup();
    }
  });

  it("rejects a passport presented with the wrong agent key", () => {
    const { fx } = setupPassportFixture();
    try {
      const cap = issueSeatCap(fx, "claude-builder");
      const issued = issueSeatPassport(fx, "claude-builder", cap);
      const verified = verifyPassport({
        envelope: issued.envelope,
        agentThumbprint: fx.reviewerKp.key_thumbprint,
        capabilityEnvelope: cap.envelope,
        qorhubBin: QORHUB_BIN,
      });
      assert.equal(verified.ok, false);
      assert.ok(verified.reasons.includes("FAIL_PASSPORT_AGENT_KEY_MISMATCH"));
    } finally {
      fx.cleanup();
    }
  });

  it("rejects an expired passport", () => {
    const { fx } = setupPassportFixture();
    try {
      const cap = issueSeatCap(fx, "claude-builder");
      const issued = issueSeatPassport(fx, "claude-builder", cap, {
        issuedAt: new Date(Date.now() - 7200 * 1000).toISOString(),
        expiresAt: pastExpiry(),
      });
      const verified = verifyPassport({
        envelope: issued.envelope,
        agentThumbprint: fx.builderKp.key_thumbprint,
        capabilityEnvelope: cap.envelope,
        qorhubBin: QORHUB_BIN,
      });
      assert.equal(verified.ok, false);
      assert.ok(verified.reasons.includes("FAIL_PASSPORT_EXPIRED"));
    } finally {
      fx.cleanup();
    }
  });

  it("rejects a capability digest mismatch", () => {
    const { fx } = setupPassportFixture();
    try {
      const builderCap = issueSeatCap(fx, "claude-builder");
      const reviewerCap = issueSeatCap(fx, "codex-reviewer");
      const issued = issueSeatPassport(fx, "claude-builder", builderCap);
      const verified = verifyPassport({
        envelope: issued.envelope,
        agentThumbprint: fx.builderKp.key_thumbprint,
        capabilityEnvelope: reviewerCap.envelope,
        qorhubBin: QORHUB_BIN,
      });
      assert.equal(verified.ok, false);
      assert.ok(verified.reasons.includes("FAIL_PASSPORT_CAPABILITY_DIGEST_MISMATCH"));
    } finally {
      fx.cleanup();
    }
  });

  it("issues stamps, rejects tampering, and rejects stamps for another agent", () => {
    const { fx } = setupPassportFixture();
    try {
      const builderCap = issueSeatCap(fx, "claude-builder");
      const reviewerCap = issueSeatCap(fx, "codex-reviewer");
      const builderPass = issueSeatPassport(fx, "claude-builder", builderCap);
      const reviewerPass = issueSeatPassport(fx, "codex-reviewer", reviewerCap);
      buildAndReview(fx);
      const decision = evaluateGate({
        cwd: fx.repoDir,
        qorhubBin: QORHUB_BIN,
        passportsDir: undefined,
      });
      // Default fixture policy in this test requires passport, so issue files first.
      assert.equal(decision.decision, "BLOCKED");

      const stamp = issueStamp({
        verifierSeat: "merge-gate",
        passportEnvelope: builderPass.envelope,
        evidence: {
          schema_version: "qorhub-openfactory/gate-decision/v1",
          decision: "PASS",
          reason_codes: [],
          policies: [],
        },
        capabilityEnvelope: builderCap.envelope,
        keyDir: fx.keyDir,
        qorhubBin: QORHUB_BIN,
      });
      const ok = verifyStamp({
        envelope: stamp.envelope,
        passportEnvelope: builderPass.envelope,
        qorhubBin: QORHUB_BIN,
      });
      assert.equal(ok.ok, true, ok.reasons.join(", "));

      const tampered = structuredClone(stamp.envelope);
      tampered.payload.predicate.verdict = "BLOCKED";
      const tamperedCheck = verifyStamp({
        envelope: tampered,
        passportEnvelope: builderPass.envelope,
        qorhubBin: QORHUB_BIN,
      });
      assert.equal(tamperedCheck.ok, false);
      assert.ok(tamperedCheck.reasons.includes("FAIL_STAMP_INVALID_SIGNATURE"));

      const otherAgent = verifyStamp({
        envelope: stamp.envelope,
        passportEnvelope: reviewerPass.envelope,
        qorhubBin: QORHUB_BIN,
      });
      assert.equal(otherAgent.ok, false);
      assert.ok(
        otherAgent.reasons.includes("FAIL_STAMP_AGENT_MISMATCH") ||
          otherAgent.reasons.includes("FAIL_STAMP_PASSPORT_MISMATCH")
      );

      const book = buildStampBook({
        passportEnvelope: builderPass.envelope,
        stampEnvelopes: [stamp.envelope],
      });
      const bookCheck = verifyStampBook({
        book,
        passportEnvelope: builderPass.envelope,
        qorhubBin: QORHUB_BIN,
      });
      assert.equal(bookCheck.ok, true, bookCheck.reasons.join(", "));
    } finally {
      fx.cleanup();
    }
  });

  it("recomputes reputation from evidence and changes when evidence is removed", () => {
    const { fx } = setupPassportFixture();
    try {
      const cap = issueSeatCap(fx, "claude-builder");
      const passport = issueSeatPassport(fx, "claude-builder", cap);
      const passDecision = {
        schema_version: "qorhub-openfactory/gate-decision/v1",
        decision: "PASS",
        reason_codes: [],
        policies: [{ id: "intent_reverification", result: "pass" }],
      };
      const blockedDecision = {
        schema_version: "qorhub-openfactory/gate-decision/v1",
        decision: "BLOCKED",
        reason_codes: ["FAIL_TREE_DRIFT_AFTER_BUILD"],
        policies: [{ id: "intent_reverification", result: "fail" }],
      };
      const passStamp = issueStamp({
        verifierSeat: "merge-gate",
        passportEnvelope: passport.envelope,
        evidence: passDecision,
        capabilityEnvelope: cap.envelope,
        keyDir: fx.keyDir,
        qorhubBin: QORHUB_BIN,
      });
      const driftStamp = issueStamp({
        verifierSeat: "merge-gate",
        passportEnvelope: passport.envelope,
        evidence: blockedDecision,
        capabilityEnvelope: cap.envelope,
        keyDir: fx.keyDir,
        qorhubBin: QORHUB_BIN,
      });

      const first = computeReputation({
        passportEnvelope: passport.envelope,
        stampEnvelopes: [passStamp.envelope, driftStamp.envelope],
        gateDecisions: [passDecision, blockedDecision],
        capabilityEnvelope: cap.envelope,
        qorhubBin: QORHUB_BIN,
      });
      assert.equal(first.ok, true, first.reasons?.join(", "));
      const second = computeReputation({
        passportEnvelope: passport.envelope,
        stampEnvelopes: [passStamp.envelope, driftStamp.envelope],
        gateDecisions: [passDecision, blockedDecision],
        capabilityEnvelope: cap.envelope,
        qorhubBin: QORHUB_BIN,
      });
      assert.deepEqual(first.summary, second.summary);
      assert.equal(first.summary.verified_releases, 1);
      assert.equal(first.summary.drift, 1);
      assert.equal(first.summary.independent_reverification.passed, 1);
      assert.equal(first.summary.independent_reverification.total, 2);
      assert.equal(first.summary.evidence.stamp_digests.length, 2);

      const reduced = computeReputation({
        passportEnvelope: passport.envelope,
        stampEnvelopes: [passStamp.envelope],
        gateDecisions: [passDecision],
        capabilityEnvelope: cap.envelope,
        qorhubBin: QORHUB_BIN,
      });
      assert.equal(reduced.ok, true, reduced.reasons?.join(", "));
      assert.equal(reduced.summary.verified_releases, 1);
      assert.equal(reduced.summary.drift, 0);
      assert.notDeepEqual(reduced.summary, first.summary);
      assert.equal(reduced.summary.evidence.stamp_digests.length, 1);

      const schema = JSON.parse(
        fs.readFileSync(path.join(SPEC, "schemas", "reputation-v0.schema.json"), "utf8")
      );
      const schemaResult = validateSchema(schema, first.summary);
      assert.equal(schemaResult.ok, true, schemaResult.errors.join("; "));
    } finally {
      fx.cleanup();
    }
  });

  it("keeps the gate unchanged unless require_passport is set, then fail-closes and can emit stamps", () => {
    const { fx } = setupPassportFixture();
    try {
      writePolicy(fx, {
        schema_version: "qorhub-openfactory/sod-policy/v1",
        require_distinct_signers: true,
        seats: {
          "claude-builder": {
            roles: ["builder"],
            key_thumbprint: fx.builderKp.key_thumbprint,
          },
          "codex-reviewer": {
            roles: ["reviewer"],
            key_thumbprint: fx.reviewerKp.key_thumbprint,
          },
        },
      });
      buildAndReview(fx);
      const baseline = evaluateGate({ cwd: fx.repoDir, qorhubBin: QORHUB_BIN });
      assert.equal(baseline.status, STATUS_PASS);
      assert.equal(
        baseline.policies.some((policy) => policy.id === "passport_valid"),
        false
      );

      const builderCap = issueSeatCap(fx, "claude-builder");
      const reviewerCap = issueSeatCap(fx, "codex-reviewer");
      const passportsDir = path.join(fx.baseDir, "passports");
      issueSeatPassport(fx, "claude-builder", builderCap, { passportsDir });
      issueSeatPassport(fx, "codex-reviewer", reviewerCap, { passportsDir });

      writePolicy(fx, {
        schema_version: "qorhub-openfactory/sod-policy/v1",
        require_distinct_signers: true,
        require_delegation: true,
        require_passport: true,
        emit_stamps: true,
        delegators: {
          "human-root": {
            roles: ["delegator", "principal"],
            key_thumbprint: JSON.parse(
              fs.readFileSync(path.join(fx.keyDir, "human-root.json"), "utf8")
            ).key_thumbprint,
          },
        },
        seats: {
          "claude-builder": {
            roles: ["builder"],
            key_thumbprint: fx.builderKp.key_thumbprint,
          },
          "codex-reviewer": {
            roles: ["reviewer"],
            key_thumbprint: fx.reviewerKp.key_thumbprint,
          },
        },
      });
      runGit(["add", "-A"], { cwd: fx.repoDir });
      runGit(["commit", "-m", "require passport"], { cwd: fx.repoDir });
      buildAndReview(fx);

      const missing = evaluateGate({
        cwd: fx.repoDir,
        qorhubBin: QORHUB_BIN,
      });
      assert.equal(missing.status, STATUS_BLOCK);
      assert.ok(missing.reason_codes.includes("FAIL_PASSPORT_MISSING"));

      const stampsDir = path.join(fx.baseDir, "stamps");
      const allowed = evaluateGate({
        cwd: fx.repoDir,
        qorhubBin: QORHUB_BIN,
        passportsDir,
        stampSeat: "merge-gate",
        keyDir: fx.keyDir,
        stampsDir,
        emitStamps: true,
      });
      assert.equal(allowed.status, STATUS_PASS, allowed.reason_codes.join(", "));
      assert.equal(
        allowed.policies.find((policy) => policy.id === "passport_valid")?.result,
        "pass"
      );
      assert.equal(allowed.stamps.length, 2);
    } finally {
      fx.cleanup();
    }
  });

  it("runs the passport CLI for issue, verify, stamp, and reputation", () => {
    const { fx } = setupPassportFixture();
    try {
      const cap = issueSeatCap(fx, "claude-builder");
      const capPath = path.join(fx.baseDir, "capability.json");
      const passportPath = path.join(fx.baseDir, "passport.json");
      const stampPath = path.join(fx.baseDir, "stamp.json");
      const decisionPath = path.join(fx.baseDir, "decision.json");
      fs.writeFileSync(capPath, JSON.stringify(cap.envelope, null, 2) + "\n");
      fs.writeFileSync(
        decisionPath,
        JSON.stringify(
          {
            schema_version: "qorhub-openfactory/gate-decision/v1",
            decision: "PASS",
            reason_codes: [],
            policies: [],
          },
          null,
          2
        ) + "\n"
      );

      const issue = spawnSync(
        process.execPath,
        [
          PASSPORT_BIN,
          "issue",
          "--principal-seat",
          "human-root",
          "--agent-seat",
          "claude-builder",
          "--capability",
          capPath,
          "--model-family",
          "claude",
          "--model-vendor",
          "anthropic",
          "--expires",
          futureExpiry(),
          "--key-dir",
          fx.keyDir,
          "--out",
          passportPath,
          "--qorhub-bin",
          QORHUB_BIN,
        ],
        { encoding: "utf8" }
      );
      assert.equal(issue.status, 0, issue.stderr);
      const issued = JSON.parse(issue.stdout);
      assert.equal(issued.ioid, null);

      const verify = spawnSync(
        process.execPath,
        [
          PASSPORT_BIN,
          "verify",
          "--passport",
          passportPath,
          "--capability",
          capPath,
          "--agent-thumbprint",
          fx.builderKp.key_thumbprint,
          "--qorhub-bin",
          QORHUB_BIN,
        ],
        { encoding: "utf8" }
      );
      assert.equal(verify.status, 0, verify.stderr);
      assert.equal(JSON.parse(verify.stdout).ok, true);

      const stamp = spawnSync(
        process.execPath,
        [
          PASSPORT_BIN,
          "stamp",
          "--verifier-seat",
          "merge-gate",
          "--passport",
          passportPath,
          "--evidence",
          decisionPath,
          "--capability",
          capPath,
          "--key-dir",
          fx.keyDir,
          "--out",
          stampPath,
          "--qorhub-bin",
          QORHUB_BIN,
        ],
        { encoding: "utf8" }
      );
      assert.equal(stamp.status, 0, stamp.stderr);

      const reputation = spawnSync(
        process.execPath,
        [
          PASSPORT_BIN,
          "reputation",
          "--passport",
          passportPath,
          "--capability",
          capPath,
          "--stamp",
          stampPath,
          "--decision",
          decisionPath,
          "--qorhub-bin",
          QORHUB_BIN,
        ],
        { encoding: "utf8" }
      );
      assert.equal(reputation.status, 0, reputation.stderr);
      const summary = JSON.parse(reputation.stdout);
      assert.equal(summary.verified_releases, 1);
      assert.equal(summary.schema_version, "qorhub-openfactory/reputation/v0");
      void canonicalJson;
      void passportDigest;
    } finally {
      fx.cleanup();
    }
  });
});
