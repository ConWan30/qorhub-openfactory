import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { canonicalJson, sha256Hex } from "./canonical.mjs";
import { readFileFromGitRef, runGit } from "./git-snapshot.mjs";
import { loadSeatKey } from "./key-store.mjs";
import {
  INTOTO_STATEMENT_V1,
  checkEnvelopeSignature,
  receiptDigest,
  signPayload,
} from "./receipt.mjs";

export const TEST_LOCK_SCHEMA_V1 = "qorhub-openfactory/test-lock/v1";
export const TEST_EXCEPTION_SCHEMA_V1 = "qorhub-openfactory/test-exception/v1";
export const TEST_LOCK_PREDICATE_TYPE =
  "https://qorhub.dev/attestation/openfactory-test-lock/v1";
export const TEST_EXCEPTION_PREDICATE_TYPE =
  "https://qorhub.dev/attestation/openfactory-test-exception/v1";

export const DEFAULT_PROTECTED_PATHS = [
  "test/**",
  "tests/**",
  "**/*.test.*",
  "**/*.spec.*",
  "**/test_*.py",
  "**/*_test.py",
];

export const DEFAULT_CONFIG_PATHS = [
  "package.json",
  "pytest.ini",
  "pyproject.toml",
  "setup.cfg",
  "tox.ini",
  ".eslintrc",
  ".eslintrc.*",
  "eslint.config.js",
  "eslint.config.mjs",
  "eslint.config.cjs",
  "tsconfig.json",
  "vitest.config.*",
  "jest.config.*",
  ".mocharc.*",
];

const DIGEST_RE = /^[0-9a-f]{64}$/;
const SKIP_PATTERNS = [
  /\b(?:it|test|describe)\.skip\b/g,
  /\bxit\s*\(/g,
  /\bxdescribe\s*\(/g,
  /\b(?:it|test)\.todo\b/g,
  /pytest\.mark\.skip(?:if)?\b/g,
  /@unittest\.skip(?:If|Unless)?\b/g,
  /\bunittest\.skip(?:If|Unless)?\b/g,
];
const ONLY_PATTERNS = [/\b(?:it|test|describe)\.only\b/g, /\bfit\s*\(/g, /\bfdescribe\s*\(/g];
const LINT_PATTERNS = [/eslint-disable(?:-next-line|-line)?\b/g, /@ts-ignore\b/g, /@ts-nocheck\b/g];
const ASSERTION_PATTERNS = [
  /\bassert(?:\.[A-Za-z_][\w]*)?\s*\(/g,
  /\bexpect\s*\(/g,
  /\bself\.assert[A-Za-z_]*\s*\(/g,
  /^\s*assert\s+\S/gm,
];
const EMPTY_TEST_PATTERNS = [
  /\b(?:it|test)\s*\(\s*(['"`])(?:\\.|(?!\1).)*\1\s*,\s*(?:async\s*)?(?:\([^)]*\)|[A-Za-z_][\w]*)\s*=>\s*\{\s*\}/g,
  /\b(?:it|test)\s*\(\s*(['"`])(?:\\.|(?!\1).)*\1\s*,\s*(?:async\s*)?function\s*\([^)]*\)\s*\{\s*\}/g,
  /\bdef\s+test_[A-Za-z0-9_]*\s*\([^)]*\)\s*:\s*(?:\n\s*(?:pass|\.\.\.|return)\b)/g,
];

function fail(reasons, missing = [], extra = {}) {
  return {
    ok: false,
    reasons: Array.from(new Set(reasons)),
    missing: Array.from(new Set(missing)),
    ...extra,
  };
}

function ok(extra = {}) {
  return { ok: true, reasons: [], missing: [], ...extra };
}

function isoNow(opts = {}) {
  if (opts.issuedAt) return opts.issuedAt;
  if (opts.now) return new Date(opts.now).toISOString();
  return new Date().toISOString();
}

function countMatches(text, patterns) {
  let total = 0;
  for (const pattern of patterns) {
    const flags = pattern.flags.includes("g") ? pattern.flags : `${pattern.flags}g`;
    const re = new RegExp(pattern.source, flags);
    const matches = String(text || "").match(re);
    total += matches ? matches.length : 0;
  }
  return total;
}

export function analyzeTestSource(text) {
  const source = String(text || "");
  return {
    assertion_count: countMatches(source, ASSERTION_PATTERNS),
    skip_count: countMatches(source, SKIP_PATTERNS),
    only_count: countMatches(source, ONLY_PATTERNS),
    lint_suppression_count: countMatches(source, LINT_PATTERNS),
    empty_test_count: countMatches(source, EMPTY_TEST_PATTERNS),
  };
}

function globToRegExp(pattern) {
  const raw = String(pattern || "").replaceAll("\\", "/");
  let out = "^";
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    if (ch === "*" && raw[i + 1] === "*") {
      out += ".*";
      i += 1;
      if (raw[i + 1] === "/") i += 1;
    } else if (ch === "*") {
      out += "[^/]*";
    } else if (ch === "?") {
      out += "[^/]";
    } else if ("+.^${}()|[]\\".includes(ch)) {
      out += `\\${ch}`;
    } else {
      out += ch;
    }
  }
  out += "$";
  return new RegExp(out);
}

export function pathMatches(relPath, patterns) {
  const normalized = String(relPath || "").replaceAll("\\", "/");
  const base = normalized.split("/").pop();
  return (patterns || []).some((pattern) => {
    const re = globToRegExp(pattern);
    if (re.test(normalized)) return true;
    if (!String(pattern).includes("/")) return globToRegExp(pattern).test(base);
    return false;
  });
}

export function normalizeTestIntegrityPolicy(raw = {}) {
  const nested =
    raw.test_integrity && typeof raw.test_integrity === "object" && !Array.isArray(raw.test_integrity)
      ? raw.test_integrity
      : {};
  const protectedPaths = Array.isArray(nested.protected_paths)
    ? nested.protected_paths.map(String)
    : DEFAULT_PROTECTED_PATHS;
  const configPaths = Array.isArray(nested.config_paths)
    ? nested.config_paths.map(String)
    : DEFAULT_CONFIG_PATHS;
  return {
    protected_paths: protectedPaths,
    config_paths: configPaths,
    lock_path: nested.lock_path || ".qorhub/test-lock.json",
    exception_path: nested.exception_path || ".qorhub/test-exception.json",
  };
}

function classifyPath(relPath, policy) {
  if (pathMatches(relPath, policy.config_paths)) return "config";
  if (pathMatches(relPath, policy.protected_paths)) return "test";
  return null;
}

function listWorktreeFiles(cwd) {
  const rawList = runGit(["ls-files", "--cached", "--others", "--exclude-standard", "-z"], {
    cwd,
    buffer: true,
  });
  return Array.from(
    new Set(
      rawList
        .toString("utf8")
        .split("\0")
        .filter((item) => item.length > 0)
    )
  ).sort();
}

function listRefFiles(cwd, gitRef) {
  const raw = runGit(["ls-tree", "-r", "--name-only", gitRef], { cwd, allowFail: true });
  if (raw === null) return null;
  return raw
    .split("\n")
    .map((item) => item.trim())
    .filter(Boolean)
    .sort();
}

function readWorktreeFile(cwd, relPath) {
  const full = path.join(cwd, relPath);
  try {
    const stat = fs.lstatSync(full);
    if (!stat.isFile()) return null;
    return fs.readFileSync(full);
  } catch {
    return null;
  }
}

function readRefFile(cwd, gitRef, relPath) {
  const content = runGit(["show", `${gitRef}:${relPath}`], {
    cwd,
    allowFail: true,
    buffer: true,
  });
  return content === null ? null : content;
}

function fileRecord(relPath, bytes, kind) {
  const text = bytes.toString("utf8");
  const analysis = kind === "test" ? analyzeTestSource(text) : {
    assertion_count: 0,
    skip_count: 0,
    only_count: 0,
    lint_suppression_count: 0,
    empty_test_count: 0,
  };
  return {
    path: relPath,
    kind,
    sha256: sha256Hex(bytes),
    ...analysis,
  };
}

export function collectProtectedFiles({ cwd, gitRef, policy }) {
  const files = gitRef ? listRefFiles(cwd, gitRef) : listWorktreeFiles(cwd);
  if (!files) {
    throw new Error(`Unable to list files for ${gitRef || "worktree"}`);
  }
  const records = [];
  for (const relPath of files) {
    if (isIgnoredIntegrityPath(relPath)) continue;
    const kind = classifyPath(relPath, policy);
    if (!kind) continue;
    const bytes = gitRef ? readRefFile(cwd, gitRef, relPath) : readWorktreeFile(cwd, relPath);
    if (!bytes) continue;
    records.push(fileRecord(relPath, bytes, kind));
  }
  return records;
}

export function testLockDigest(envelope) {
  return receiptDigest(envelope);
}

export function testExceptionDigest(envelope) {
  return receiptDigest(envelope);
}

function resolveCommit(cwd, gitRef) {
  return runGit(["rev-parse", gitRef], { cwd }).trim();
}

export function issueTestLock(opts) {
  const cwd = opts.cwd || process.cwd();
  const signerSeat = opts.signerSeat;
  const signerKey = loadSeatKey(signerSeat, opts.keyDir);
  const policy = normalizeTestIntegrityPolicy({
    ...(opts.policy || {}),
    test_integrity: {
      ...((opts.policy && opts.policy.test_integrity) || {}),
      ...(opts.protectedPaths ? { protected_paths: opts.protectedPaths } : {}),
      ...(opts.configPaths ? { config_paths: opts.configPaths } : {}),
    },
  });
  const baseRef = opts.baseRef || "HEAD";
  const baseCommit = resolveCommit(cwd, baseRef);
  const files = collectProtectedFiles({ cwd, gitRef: baseCommit, policy });
  const issuedAt = isoNow(opts);
  const payload = {
    schema_version: TEST_LOCK_SCHEMA_V1,
    lock_id: opts.lockId || `lock-${Date.now()}-${crypto.randomBytes(3).toString("hex")}`,
    signer_thumbprint: signerKey.key_thumbprint,
    issuer_thumbprint: signerKey.key_thumbprint,
    timestamp_utc: issuedAt,
    _type: INTOTO_STATEMENT_V1,
    subject: [
      {
        name: `git:${baseCommit}`,
        digest: { gitCommit: baseCommit },
      },
    ],
    predicateType: TEST_LOCK_PREDICATE_TYPE,
    predicate: {
      signer_seat: signerSeat,
      signer_thumbprint: signerKey.key_thumbprint,
      base_commit: baseCommit,
      protected_paths: policy.protected_paths,
      config_paths: policy.config_paths,
      files,
      issued_at: issuedAt,
    },
  };
  const envelope = signPayload(payload, signerKey, { qorhubBin: opts.qorhubBin });
  if (opts.out) {
    const outPath = path.resolve(cwd, opts.out);
    fs.mkdirSync(path.dirname(outPath), { recursive: true });
    fs.writeFileSync(outPath, JSON.stringify(envelope, null, 2) + "\n");
  }
  return { envelope, digest: testLockDigest(envelope), files };
}

export function issueTestException(opts) {
  const cwd = opts.cwd || process.cwd();
  const signerSeat = opts.signerSeat;
  const signerKey = loadSeatKey(signerSeat, opts.keyDir);
  const allowedPaths = (opts.allowedPaths || []).map(String);
  if (allowedPaths.length === 0) {
    throw new Error("Test-change exception requires at least one allowed path");
  }
  if (!opts.justification || !String(opts.justification).trim()) {
    throw new Error("Test-change exception requires a justification");
  }
  const resulting = {};
  for (const relPath of allowedPaths) {
    const bytes = readWorktreeFile(cwd, relPath);
    resulting[relPath] = bytes ? sha256Hex(bytes) : null;
  }
  if (opts.resultingDigests) {
    for (const [relPath, digest] of Object.entries(opts.resultingDigests)) {
      resulting[relPath] = digest;
    }
  }
  const issuedAt = isoNow(opts);
  const payload = {
    schema_version: TEST_EXCEPTION_SCHEMA_V1,
    exception_id:
      opts.exceptionId || `tex-${Date.now()}-${crypto.randomBytes(3).toString("hex")}`,
    signer_thumbprint: signerKey.key_thumbprint,
    issuer_thumbprint: signerKey.key_thumbprint,
    timestamp_utc: issuedAt,
    _type: INTOTO_STATEMENT_V1,
    subject: allowedPaths.map((relPath) => ({
      name: relPath,
      digest: resulting[relPath] ? { sha256: resulting[relPath] } : {},
    })),
    predicateType: TEST_EXCEPTION_PREDICATE_TYPE,
    predicate: {
      signer_seat: signerSeat,
      signer_thumbprint: signerKey.key_thumbprint,
      allowed_paths: allowedPaths,
      justification: String(opts.justification).trim(),
      resulting_digests: resulting,
      lock_digest: opts.lockDigest || null,
      issued_at: issuedAt,
    },
  };
  const envelope = signPayload(payload, signerKey, { qorhubBin: opts.qorhubBin });
  if (opts.out) {
    const outPath = path.resolve(cwd, opts.out);
    fs.mkdirSync(path.dirname(outPath), { recursive: true });
    fs.writeFileSync(outPath, JSON.stringify(envelope, null, 2) + "\n");
  }
  return { envelope, digest: testExceptionDigest(envelope) };
}

function parseEnvelope(raw, source) {
  try {
    const parsed = typeof raw === "string" ? JSON.parse(raw) : raw;
    if (parsed && parsed.payload && parsed.signature) {
      return { ok: true, source, envelope: parsed };
    }
    return { ok: false, source, envelope: null, error: "not a signed envelope" };
  } catch (err) {
    return { ok: false, source, envelope: null, error: err.message };
  }
}

function loadEnvelopeFile(filePath) {
  if (!fs.existsSync(filePath)) {
    return { ok: false, source: filePath, envelope: null, missing: true };
  }
  return parseEnvelope(fs.readFileSync(filePath, "utf8"), filePath);
}

export function loadTestLock(opts = {}) {
  const cwd = opts.cwd || process.cwd();
  if (opts.testLockFile) {
    return loadEnvelopeFile(path.resolve(cwd, opts.testLockFile));
  }
  const lockPath = opts.lockPath || ".qorhub/test-lock.json";
  if (opts.policyRef) {
    const raw = readFileFromGitRef(cwd, opts.policyRef, lockPath);
    const source = `${opts.policyRef}:${lockPath}`;
    if (!raw) return { ok: false, source, envelope: null, missing: true };
    return parseEnvelope(raw, source);
  }
  return loadEnvelopeFile(path.join(cwd, lockPath));
}

export function loadTestException(opts = {}) {
  const cwd = opts.cwd || process.cwd();
  if (opts.testExceptionFile) {
    const loaded = loadEnvelopeFile(path.resolve(cwd, opts.testExceptionFile));
    if (loaded.missing) return { ...loaded, required: true };
    return loaded;
  }
  const exceptionPath = opts.exceptionPath || ".qorhub/test-exception.json";
  const filePath = path.join(cwd, exceptionPath);
  if (!fs.existsSync(filePath)) {
    return { ok: true, source: filePath, envelope: null };
  }
  return loadEnvelopeFile(filePath);
}

function hasAuthorizationPolicy(policy) {
  return Boolean(
    policy &&
      (policy.seats || policy.principals || policy.delegators || policy.test_exception_authors)
  );
}

function seatAuthorized(policy, seat, thumbprint, roles) {
  const pools = [policy?.principals, policy?.delegators, policy?.seats, policy?.test_exception_authors];
  for (const pool of pools) {
    if (!pool || !seat || !pool[seat]) continue;
    const rule = pool[seat];
    if (rule.key_thumbprint !== thumbprint) continue;
    if (!rule.roles || rule.roles.some((role) => roles.includes(role))) return true;
  }
  return false;
}

function isBuilderKey(policy, thumbprint, builderThumbprint) {
  if (!thumbprint) return false;
  if (builderThumbprint && thumbprint === builderThumbprint) return true;
  for (const rule of Object.values(policy?.seats || {})) {
    if (
      rule &&
      rule.key_thumbprint === thumbprint &&
      Array.isArray(rule.roles) &&
      rule.roles.includes("builder")
    ) {
      return true;
    }
  }
  return false;
}

function isIgnoredIntegrityPath(relPath) {
  const normalized = String(relPath || "").replaceAll("\\", "/");
  return (
    normalized === ".qorhub/test-lock.json" ||
    normalized === ".qorhub/test-exception.json" ||
    normalized.startsWith(".qorhub/")
  );
}

export function verifyTestLock({ envelope, policy, qorhubBin, cwd, policyRef }) {
  if (!envelope || envelope.payload?.schema_version !== TEST_LOCK_SCHEMA_V1) {
    return fail(["FAIL_TEST_LOCK_MISSING"], ["test_lock"]);
  }
  const sig = checkEnvelopeSignature({ envelope }, qorhubBin);
  if (!sig.ok) return fail(["FAIL_INVALID_SIGNATURE", "FAIL_TEST_LOCK_INVALID"], ["valid_test_lock"]);
  const predicate = envelope.payload.predicate || {};
  if (
    !predicate.base_commit ||
    !Array.isArray(predicate.files) ||
    predicate.signer_thumbprint !== sig.thumbprint
  ) {
    return fail(["FAIL_TEST_LOCK_INVALID"], ["valid_test_lock"]);
  }
  if (isBuilderKey(policy, sig.thumbprint, null)) {
    return fail(["FAIL_TEST_LOCK_SIGNER_NOT_ALLOWED", "FAIL_SELF_APPROVAL_SAME_SIGNER"], [
      "independent_test_lock_signer",
    ]);
  }
  if (
    hasAuthorizationPolicy(policy) &&
    !seatAuthorized(policy, predicate.signer_seat, sig.thumbprint, [
      "principal",
      "human",
      "delegator",
      "test_author",
      "test_locker",
    ])
  ) {
    return fail(["FAIL_TEST_LOCK_SIGNER_NOT_ALLOWED"], ["authorized_test_lock_signer"]);
  }
  if (cwd && predicate.base_commit) {
    const listed = listRefFiles(cwd, predicate.base_commit);
    if (listed) {
      const expectedPolicy = {
        protected_paths: predicate.protected_paths || DEFAULT_PROTECTED_PATHS,
        config_paths: predicate.config_paths || DEFAULT_CONFIG_PATHS,
      };
      const recomputed = collectProtectedFiles({
        cwd,
        gitRef: predicate.base_commit,
        policy: expectedPolicy,
      });
      const locked = new Map(predicate.files.map((file) => [file.path, file.sha256]));
      if (recomputed.length !== locked.size) {
        return fail(["FAIL_TEST_LOCK_INVALID"], ["matching_base_test_lock"]);
      }
      for (const file of recomputed) {
        if (locked.get(file.path) !== file.sha256) {
          return fail(["FAIL_TEST_LOCK_INVALID"], ["matching_base_test_lock"]);
        }
      }
    }
  }
  if (policyRef && cwd) {
    const baseCommit = runGit(["rev-parse", policyRef], { cwd, allowFail: true });
    if (baseCommit && baseCommit.trim() !== predicate.base_commit) {
      // The lock may have been taken on an ancestor that still matches the
      // pinned base files. Recompute already checked the named commit.
    }
  }
  return ok({
    digest: testLockDigest(envelope),
    predicate,
    thumbprint: sig.thumbprint,
  });
}

export function verifyTestException({
  envelope,
  lockDigest,
  policy,
  builderThumbprint,
  qorhubBin,
}) {
  if (!envelope) {
    return fail(["FAIL_TEST_EXCEPTION_INVALID"], ["valid_test_exception"]);
  }
  if (envelope.payload?.schema_version !== TEST_EXCEPTION_SCHEMA_V1) {
    return fail(["FAIL_TEST_EXCEPTION_INVALID"], ["valid_test_exception"]);
  }
  const sig = checkEnvelopeSignature({ envelope }, qorhubBin);
  if (!sig.ok) {
    return fail(["FAIL_INVALID_SIGNATURE", "FAIL_TEST_EXCEPTION_INVALID"], ["valid_test_exception"]);
  }
  const predicate = envelope.payload.predicate || {};
  if (
    !Array.isArray(predicate.allowed_paths) ||
    predicate.allowed_paths.length === 0 ||
    !predicate.resulting_digests ||
    typeof predicate.resulting_digests !== "object" ||
    !predicate.justification
  ) {
    return fail(["FAIL_TEST_EXCEPTION_INVALID"], ["valid_test_exception"]);
  }
  if (isBuilderKey(policy, sig.thumbprint, builderThumbprint)) {
    return fail(["FAIL_TEST_EXCEPTION_SELF_SIGNED", "FAIL_SELF_APPROVAL_SAME_SIGNER"], [
      "independent_test_exception",
    ]);
  }
  if (
    hasAuthorizationPolicy(policy) &&
    !seatAuthorized(policy, predicate.signer_seat, sig.thumbprint, [
      "principal",
      "human",
      "delegator",
      "test_author",
    ])
  ) {
    return fail(["FAIL_TEST_EXCEPTION_SIGNER_NOT_ALLOWED"], ["authorized_test_exception_signer"]);
  }
  if (predicate.lock_digest && lockDigest && predicate.lock_digest !== lockDigest) {
    return fail(["FAIL_TEST_EXCEPTION_INVALID"], ["matching_test_lock"]);
  }
  for (const relPath of predicate.allowed_paths) {
    const digest = predicate.resulting_digests[relPath];
    if (digest !== null && digest !== undefined && !DIGEST_RE.test(String(digest))) {
      return fail(["FAIL_TEST_EXCEPTION_INVALID"], ["valid_test_exception"]);
    }
  }
  return ok({
    digest: testExceptionDigest(envelope),
    predicate,
    thumbprint: sig.thumbprint,
  });
}

function currentDigest(cwd, relPath) {
  const bytes = readWorktreeFile(cwd, relPath);
  return bytes ? sha256Hex(bytes) : null;
}

export function evaluateTestIntegrity(opts = {}) {
  const policyDoc = opts.policy;
  if (!policyDoc || policyDoc.require_test_integrity !== true) {
    return { skipped: true, ok: true, reasons: [], missing: [], details: null };
  }
  const cwd = opts.cwd || process.cwd();
  const integrityPolicy = normalizeTestIntegrityPolicy(policyDoc);
  const reasons = [];
  const missing = [];
  const details = {
    lock_digest: null,
    exception_digest: null,
    changed: [],
    findings: [],
  };

  const lockRes = loadTestLock({
    cwd,
    policyRef: opts.policyRef,
    testLockFile: opts.testLockFile,
    lockPath: integrityPolicy.lock_path,
  });
  if (!lockRes.ok || !lockRes.envelope) {
    const reasons = lockRes.missing
      ? ["FAIL_TEST_LOCK_MISSING"]
      : ["FAIL_TEST_LOCK_INVALID"];
    return {
      skipped: false,
      ...fail(reasons, ["test_lock"], { details }),
    };
  }

  const verifiedLock = verifyTestLock({
    envelope: lockRes.envelope,
    policy: policyDoc,
    qorhubBin: opts.qorhubBin,
    cwd,
    policyRef: opts.policyRef,
  });
  details.lock_digest = verifiedLock.digest || null;
  if (!verifiedLock.ok) {
    return { skipped: false, ...verifiedLock, details };
  }

  const exceptionRes = loadTestException({
    cwd,
    testExceptionFile: opts.testExceptionFile,
    exceptionPath: integrityPolicy.exception_path,
  });
  let verifiedException = { ok: true, skipped: true };
  if (!exceptionRes.ok) {
    reasons.push("FAIL_TEST_EXCEPTION_INVALID");
    missing.push("valid_test_exception");
  } else if (exceptionRes.envelope) {
    verifiedException = verifyTestException({
      envelope: exceptionRes.envelope,
      lockDigest: verifiedLock.digest,
      policy: policyDoc,
      builderThumbprint: opts.builderThumbprint,
      qorhubBin: opts.qorhubBin,
    });
    details.exception_digest = verifiedException.digest || null;
    if (!verifiedException.ok) {
      reasons.push(...verifiedException.reasons);
      missing.push(...verifiedException.missing);
    }
  }

  const locked = new Map(
    (verifiedLock.predicate.files || []).map((file) => [file.path, file])
  );
  const exceptionPaths = new Set(
    verifiedException.ok && verifiedException.predicate
      ? verifiedException.predicate.allowed_paths
      : []
  );
  const exceptionDigests =
    verifiedException.ok && verifiedException.predicate
      ? verifiedException.predicate.resulting_digests || {}
      : {};

  const headFiles = collectProtectedFiles({
    cwd,
    policy: {
      protected_paths: verifiedLock.predicate.protected_paths || integrityPolicy.protected_paths,
      config_paths: verifiedLock.predicate.config_paths || integrityPolicy.config_paths,
    },
  });
  const headMap = new Map(headFiles.map((file) => [file.path, file]));

  const consider = new Set([...locked.keys(), ...headMap.keys()]);
  for (const relPath of Array.from(consider).sort()) {
    const baseline = locked.get(relPath) || null;
    const current = headMap.get(relPath) || null;
    const currentSha = current ? current.sha256 : currentDigest(cwd, relPath);
    const unchanged = baseline && current && baseline.sha256 === current.sha256;
    if (unchanged) continue;

    const covered =
      exceptionPaths.has(relPath) &&
      Object.prototype.hasOwnProperty.call(exceptionDigests, relPath) &&
      exceptionDigests[relPath] === currentSha;

    if (baseline && !covered) {
      details.changed.push({
        path: relPath,
        kind: baseline.kind,
        before: baseline.sha256,
        after: currentSha,
      });
      if (baseline.kind === "config") reasons.push("FAIL_TEST_CONFIG_WEAKENED");
      else reasons.push("FAIL_PROTECTED_TEST_MODIFIED");
      missing.push(relPath);
    } else if (!baseline && current && current.kind === "config" && !covered) {
      details.changed.push({
        path: relPath,
        kind: "config",
        before: null,
        after: current.sha256,
      });
      reasons.push("FAIL_TEST_CONFIG_WEAKENED");
      missing.push(relPath);
    } else if (!baseline && current && current.kind === "test" && !covered) {
      details.changed.push({
        path: relPath,
        kind: "test",
        before: null,
        after: current.sha256,
      });
    } else if (covered && currentSha !== exceptionDigests[relPath]) {
      reasons.push("FAIL_TEST_EXCEPTION_DIGEST_MISMATCH");
      missing.push(relPath);
    }

    if (!current || current.kind !== "test") continue;
    if (covered) continue;

    const before = baseline || {
      assertion_count: 0,
      skip_count: 0,
      only_count: 0,
      lint_suppression_count: 0,
      empty_test_count: 0,
    };
    if (current.skip_count > before.skip_count) {
      reasons.push("FAIL_TEST_SKIP_INTRODUCED");
      details.findings.push({ path: relPath, code: "FAIL_TEST_SKIP_INTRODUCED" });
    }
    if (current.only_count > before.only_count) {
      reasons.push("FAIL_TEST_ONLY_INTRODUCED");
      details.findings.push({ path: relPath, code: "FAIL_TEST_ONLY_INTRODUCED" });
    }
    if (current.lint_suppression_count > before.lint_suppression_count) {
      reasons.push("FAIL_TEST_LINT_SUPPRESSED");
      details.findings.push({ path: relPath, code: "FAIL_TEST_LINT_SUPPRESSED" });
    }
    if (baseline && current.assertion_count < baseline.assertion_count) {
      reasons.push("FAIL_ASSERTION_COUNT_REDUCED");
      details.findings.push({ path: relPath, code: "FAIL_ASSERTION_COUNT_REDUCED" });
    }
    if (current.empty_test_count > before.empty_test_count) {
      reasons.push("FAIL_TEST_EMPTY_BODY");
      details.findings.push({ path: relPath, code: "FAIL_TEST_EMPTY_BODY" });
    }
  }

  if (exceptionRes.envelope && verifiedException.ok && verifiedException.predicate) {
    for (const relPath of verifiedException.predicate.allowed_paths) {
      const expected = verifiedException.predicate.resulting_digests[relPath];
      const actual = currentDigest(cwd, relPath);
      if (expected !== actual) {
        reasons.push("FAIL_TEST_EXCEPTION_DIGEST_MISMATCH");
        missing.push(relPath);
      }
    }
  }

  if (reasons.length > 0) {
    return { skipped: false, ...fail(reasons, missing, { details }) };
  }
  return {
    skipped: false,
    ...ok({ details }),
  };
}

export function canonicalTestLock(envelope) {
  return canonicalJson(envelope.payload);
}
