# QorHub for OpenFactory

**Experimental release · v0.2.0-alpha.1**

Did two authorized keys sign the exact change you are about to merge?
This adapter wraps [OpenFactory](https://github.com/AgentlyLabs/OpenFactory)
workers and checks their signed handovers against the current Git snapshot.
It uses the native [QorHub CLI](https://github.com/ConWan30/qorhub/releases/tag/v2.0.0-rc.3)
for ML-DSA-65 signatures and has no npm dependencies.

This repository is also the first data source for a QorHub Factory control
plane: model-diverse review, signed taint tracking, narrowing delegation,
request-to-release re-verification, and an anti-cheat test integrity gate.
Existing v1 receipts still verify.

- Read-only dashboard: [dashboard/](./dashboard/) ([how to open](./dashboard/README.md))
- Open specification: [docs/spec/](./docs/spec/)
- Agent Passport v0 demo bundle: [demo/passport/bundle.json](./demo/passport/bundle.json)

## Run the demo

Install Git, Node.js 18+ with npm, and QorHub 2.0.0-rc.3. Put `qorhub` on
your PATH or set `QORHUB_BIN` to its absolute path. Use a POSIX shell.

```bash
git clone --branch v0.1.0-alpha.1 https://github.com/ConWan30/qorhub-openfactory.git
cd qorhub-openfactory
npm run demo
```

Scripted workers use temporary Git repositories and fresh keys. No agent
accounts are needed. See the [recorded demo](demo/output.txt).

| Scenario | Expected gate decision |
| --- | --- |
| Builder finishes without review | Block · `FAIL_MISSING_REVIEWER_RECEIPT` |
| A distinct reviewer checks that v equals 2 | Pass · `CRYPTOGRAPHIC_CHAIN_VALID_UNANCHORED` |
| Someone changes v to 999 after approval | Block · `FAIL_TREE_DRIFT_AFTER_BUILD` and `FAIL_TREE_DRIFT_AFTER_REVIEW` |
| Both seats use the same key, even with matching policy entries | Block · `FAIL_SELF_APPROVAL_SAME_SIGNER` |

Compare the key suffixes and tree hashes printed at each step. The demo
exits successfully only when all four verdicts, gate exit codes and reason
codes match. It tests enforcement of signed attestations. Review quality
and isolation of live agents are outside this demo.

## Architecture

```
OpenFactory (~/.openfactory/workers.json)
   │
   ├─► qorhub-of-worker --role builder  --seat claude-builder  ──► runs claude (scrubbed env)
   │                                                               └─► signs ML-DSA-65 receipt ──► refs/qorhub/outbox/claude-builder
   │
   ├─► qorhub-of-worker --role reviewer --seat codex-reviewer  ──► runs codex (scrubbed env)
   │                                                               └─► signs ML-DSA-65 receipt ──► refs/qorhub/outbox/codex-reviewer
   │
   └─► qorhub-gate (extensions/qorhub-check.md & GitHub Actions)
          ├─ Reads .qorhub/sod-policy.json (in CI: from the PR event’s base commit)
          ├─ Runs 5 fail-closed checks via real qorhub ML-DSA-65 binary
          └─ Outputs:
               PASS -> exit 0, CRYPTOGRAPHIC_CHAIN_VALID_UNANCHORED, Verdict: ready
               FAIL -> exit 1, FAIL_CLOSED_BLOCK + FAIL_* codes,     Verdict: not ready
```

## Configure the adapter

From the adapter checkout, run `export PATH="$PWD/bin:$PATH"` before
starting OpenFactory. Keep the adapter outside the project being reviewed.
Use disposable keys and a trusted test environment. Read the
[security guide](SECURITY.md) before using any real handovers.

### Step 1: Generate separate seat keys (`0600` in `~/.qorhub-keys`)

```bash
./bin/qorhub-keygen.mjs --seat claude-builder
./bin/qorhub-keygen.mjs --seat codex-reviewer
```

In the target project, copy the printed `qorkey:sha256:...` thumbprints into `.qorhub/sod-policy.json` (see `templates/sod-policy.json.example`) and commit it to `main`.

### Step 2: Configure OpenFactory workers & check extension

Merge the entries in `templates/workers.json.example` into the workers
array in `~/.openfactory/workers.json`. See [OpenFactory custom workers](https://github.com/AgentlyLabs/OpenFactory/blob/main/docs/run.md#your-workers).
Choose `claude-builder` to build and `codex-reviewer` to review. The example
rejects reversed assignments. Both CLIs must already be authenticated.
The alpha tests this configuration with scripted stand-ins. Live agent
orchestration remains unverified.

### Step 3: Check the signed snapshot

Run `qorhub-gate` in the reviewed worktree. The gate checks the commit,
tracked and non-ignored untracked content, signatures, handover digests,
authorized seats, distinct keys and the review verdict. Receipts live on
local Git refs outside the code diff. Committing after review changes HEAD
and requires new receipts.

`templates/extensions/qorhub-check.md` provides instructions for a check.
To enforce the result on GitHub, copy `templates/github-workflow-qorhub-gate.yml`
to `.github/workflows/qorhub-gate.yml` in the target project and configure
the required check as described below.

## GitHub Actions receipt handoff

The template targets same-repository PRs into main on Linux x86_64. It checks
out the event's exact PR head, uses the policy at the event's base SHA, and
runs a pinned adapter from a separate checkout with a checksum-pinned
QorHub 2.0.0-rc.3 binary. Keep the policy on main. Protect workflow changes
with required owner review and require the gate check before merging.
The workflow alone cannot enforce branch protection.

Have the builder commit before its wrapper exits. Review the same clean
commit and collect both receipts in the local outbox. From that checkout,
with the adapter installed on PATH, prepare and inspect the pair locally.

```bash
pair=$(qorhub-export) && git show "$pair:builder.json" && git show "$pair:reviewer.json"
```

The parentless commit includes both handover texts, which may contain
sensitive output. Only publish if both are safe for everyone with repository
access. With origin pointing at the base repository, publish before opening
the PR or pushing the feature branch, from the same unchanged checkout.

```bash
git push origin "${pair:?}:refs/heads/qorhub-receipts/$(git rev-parse HEAD)"
```

A missing receipt branch fails the fetch. If receipts arrive late, rerun
the check. Each new head needs fresh signatures and its own receipt branch.
Exclude `qorhub-receipts/**` from unrelated push-triggered deployment jobs.
The export command does not push anything or include earlier outbox history.

## Continuous integration

`.github/workflows/ci.yml` runs on every pull request and on pushes to `main`.

- The `test` job installs the pinned QorHub CLI, runs `npm test`, and runs the signed-review demo.
- The `gate` job fetches any `refs/qorhub/outbox/*` receipts and the `qorhub-receipts/<head>` export branch, then runs `scripts/ci-gate.mjs`.
- When receipts or `.qorhub/sod-policy.json` are present, the gate is fail-closed and `ConWan30/qorhub-action@v1` repeats the classic separation-of-duties check against the base policy.
- When neither receipts nor policy exist, the change is treated as a human pull request. CI writes a `SKIPPED` gate-decision JSON, uploads it as the `qorhub-gate-decision` artifact, and does not fail the check.
- The workflow always uploads `qorhub-gate --json` / skip output and writes a short job summary.

Human pull requests against this adapter repository have no agent receipts. Consuming projects that require signed handoffs should commit `.qorhub/sod-policy.json` on `main` and publish receipts; missing proof then blocks the merge.

## Running the Test Suite

```bash
npm test
```

Every test runs against real temporary Git repositories and the real `qorhub` FIPS 204 ML-DSA-65 binary with zero mocked cryptography.

## Drop-in setup for OpenFactory `factory/` repos

OpenFactory keeps its own work in a `factory/` directory: seats `lead`,
`builder`, and `reviewer`, plus workflows `bug`, `feature`, `review`, and
`upkeep`. This adapter can read that layout and map it onto the existing
QorHub gate. Receipt, delegation, intent, test-integrity, and passport
schemas stay factory-neutral. The preset is optional. A gate run that
omits `--factory-dir` keeps the previous behavior.

The mapping is:

| OpenFactory seat | QorHub role | What the gate checks |
| --- | --- | --- |
| `lead` | intent / delegation issuer (`delegator`, `principal`) | Distinct key from builder and reviewer; cannot sign the reviewer receipt |
| `builder` | `builder` | Existing builder receipt and seat rules |
| `reviewer` | `reviewer` (independent reviewer seat) | Existing reviewer receipt; must be a different key from lead and builder |

Seat names may stay `lead` / `builder` / `reviewer`, or keep older names
such as `claude-builder` and `codex-reviewer` when those seats already
carry the matching QorHub roles. The lead key must still be listed on a
`lead` seat, or in `delegators` / `principals`.

Workflow defaults, applied in memory when `--factory-dir` and
`--workflow` are set:

| Workflow | Distinct lead / builder / reviewer keys | Test integrity |
| --- | --- | --- |
| `bug` | required | on (`require_test_integrity`) |
| `feature` | required | on |
| `upkeep` | required | on, matching OpenFactory's rule against skipping, deleting, or loosening a test |
| `review` | required | left to the base policy |

`--require-model-diversity` turns on builder/reviewer family and vendor
checks for that run. Delegation and intent re-verification stay off
unless the base policy already enables them: OpenFactory's factory has
no verifier seat, and those proofs are separate.

```bash
# Inspect a repo that already has factory/ or .factory/
qorhub-factory-preset inspect --factory-dir factory

# Write a factory-neutral sod-policy/v1 for the feature workflow
qorhub-keygen --seat lead
qorhub-keygen --seat builder
qorhub-keygen --seat reviewer
qorhub-factory-preset init --factory-dir factory --workflow feature \
  --lead-thumbprint qorkey:sha256:... \
  --builder-thumbprint qorkey:sha256:... \
  --reviewer-thumbprint qorkey:sha256:...

# Gate the reviewed tree. In CI, also pass --policy-ref so factory/ is
# read from the base commit.
qorhub-gate --factory-dir factory --workflow feature --json
```

Copy `templates/openfactory-factory/` if you want a local example of the
layout, `templates/sod-policy.openfactory-factory.json.example` for the
policy shape, and `templates/workers.openfactory-factory.json.example`
for worker seat names. Pin `.qorhub/sod-policy.json` on the base branch.
For `bug`, `feature`, and `upkeep`, also pin a signed
`.qorhub/test-lock.json`.

A missing `factory/` fails with `FAIL_FACTORY_PRESET_MISSING`. Malformed
`factory.json`, a lead that edits or reviews, or a missing standard
workflow fails with `FAIL_FACTORY_PRESET_INVALID`. A missing `--workflow`
fails with `FAIL_FACTORY_WORKFLOW_MISSING`. An unknown workflow fails
with `FAIL_FACTORY_WORKFLOW_UNKNOWN`. The lead signing as reviewer fails
with `FAIL_LEAD_SELF_APPROVAL`. Shared keys across the three seats fail
with `FAIL_FACTORY_SEATS_NOT_DISTINCT`.

OpenFactory lets a lone lead also build when no second agent is
available, and still sends review to a fresh session. This preset keeps
the three keys distinct, which is the stricter QorHub separation-of-duties
rule.

## Factory control plane

New receipts use `qorhub-openfactory/receipt/v2`. The signed payload keeps
the v1 fields and adds optional in-toto Statement v1 fields plus a
versioned `predicate`. Envelopes still verify with the existing ML-DSA-65
path and also carry a DSSE view (`payloadType`, `payload_b64`,
`signatures`). Policy stays `sod-policy/v1`; the new controls are optional
fields. A policy that omits them behaves like the original gate.

`qorhub-gate --json` emits `qorhub-openfactory/gate-decision/v1`:
`decision` (`PASS` or `BLOCKED`), per-policy `pass`/`fail`/`skip` rows with
reasons, and `missing_proof` for a blocked release.

### 1. Model-diverse separation of duties

Distinct keys are not enough when two seats share a model family. Each
receipt can carry signed `predicate.model.family` and
`predicate.model.vendor` (for example `claude`/`anthropic`,
`codex`/`openai`, `gemini`/`google`). Policy can pin those values per seat
and require the reviewer, and optionally the approver, to use a different
family and/or vendor.

```json
"require_model_diversity": {
  "reviewer_family": true,
  "reviewer_vendor": true,
  "approver_family": false
}
```

Same-key approval still fails with `FAIL_SELF_APPROVAL_SAME_SIGNER`.
Same-model approval fails with `FAIL_SAME_MODEL_FAMILY` or
`FAIL_SAME_MODEL_VENDOR`. Missing identity fails closed with
`FAIL_MODEL_IDENTITY_MISSING`.

### 2. Untrusted-input taint tracking

A receipt can record signed taint: whether the agent consumed untrusted
input, the source type (`web`, `issue_comment`, `pr_comment`, `mcp_tool`,
`third_party`, `other`), and a content digest. Reviewer receipts inherit
the builder receipt digest. The gate also recomputes taint from the
builder receipt, so a later seat cannot wash the label.

```json
"taint_policy": {
  "require_disclosure": true,
  "require_extra_review_when_tainted": true,
  "require_human_approval_when_tainted": true,
  "require_model_diverse_review_when_tainted": true
}
```

Tainted work without the extra proof fails with
`FAIL_TAINTED_WORK_REQUIRES_EXTRA_REVIEW`,
`FAIL_TAINTED_WORK_REQUIRES_HUMAN_APPROVAL`, or
`FAIL_TAINTED_WORK_REQUIRES_MODEL_DIVERSE_REVIEW`.

### 3. Signed, narrowing delegation

A human or other authorized delegator signs a scoped, expiring capability:
allowed paths, actions, tools, and expiry. An agent may delegate only a
narrower subset. Capabilities live on `refs/qorhub/capabilities/<seat>`.
Receipts record the observed actions and the capability chain digest.

```bash
qorhub-delegate issue --issuer-seat human-root --subject-seat claude-builder \
  --paths app.js --actions write,read --tools node --expires 2026-12-31T00:00:00Z
qorhub-delegate attenuate --issuer-seat claude-builder --subject-seat claude-subbuilder \
  --parent <digest> --paths app.js --actions write --tools node --expires 2026-12-31T00:00:00Z
```

Set `"require_delegation": true` and list `delegators` in policy. The gate
rejects expired chains (`FAIL_DELEGATION_EXPIRED`), widened children
(`FAIL_DELEGATION_WIDENED`), broken parents (`FAIL_DELEGATION_CHAIN_BROKEN`),
and actions outside the leaf capability (`FAIL_ACTION_OUTSIDE_DELEGATION`).

### 4. Request-to-release proof

Hash the human request and acceptance checks, bind that digest into
capabilities and receipts, then have an independent verifier seat re-run
the checks and sign the observed results. The gate re-runs the same checks
against the current worktree. A claimed pass that does not match the
re-run fails closed.

```bash
qorhub-intent --request "Upgrade v to 2" \
  --check '{"id":"app-v2","type":"file_equals","path":"app.js","content":"export const v = 2;\n"}'
```

Set `"require_intent_reverification": true`. Keep `.qorhub/intent.json` on
the base branch, the same way policy is pinned. Missing verifier proof is
`FAIL_MISSING_VERIFIER_RECEIPT`. A forged pass is
`FAIL_ACCEPTANCE_CHECK_FAILED` and `FAIL_VERIFIER_CLAIM_MISMATCH`.

See `templates/sod-policy.factory.json.example` and
`templates/intent.json.example`.

### 5. Anti-cheat test integrity

Coding agents sometimes keep CI green by editing the tests that should
catch a broken fix: rewriting assertions, adding `.skip` / `xit` /
`pytest.mark.skip`, or loosening the test runner config. Re-running a
weakened suite still passes. The Test Integrity Gate hashes the protected
suite on the base commit and fail-closes if the candidate weakens it.

```bash
qorhub-test-integrity lock --signer-seat human-root --base-ref HEAD \
  --out .qorhub/test-lock.json
```

The signed `test-lock/v1` envelope records each protected path, its
SHA-256 digest, and baseline assertion/skip counts where those counts can
be read statically. Pin the lock on `main` with the policy.

```json
"require_test_integrity": true,
"test_integrity": {
  "protected_paths": ["test/**", "**/*.test.*", "**/*.spec.*"],
  "config_paths": ["package.json", "pytest.ini", "eslint.config.*"]
}
```

When a legitimate change must update a test, an independent human or
`test_author` seat signs a `test-exception/v1` that names the exact paths
and resulting digests. The builder key cannot sign that exception.

```bash
qorhub-test-integrity exception --signer-seat human-root \
  --path test/app.test.mjs \
  --justification "Expected value changed with the public API" \
  --out .qorhub/test-exception.json
```

`qorhub-gate --json` then emits a `test_integrity` policy row. A modified
protected test fails with `FAIL_PROTECTED_TEST_MODIFIED`. An added skip
fails with `FAIL_TEST_SKIP_INTRODUCED`. A dropped assertion fails with
`FAIL_ASSERTION_COUNT_REDUCED`. A missing lock fails with
`FAIL_TEST_LOCK_MISSING`. Policies that omit `require_test_integrity`
keep the previous gate behavior.

#### Worked example

1. Commit the suite, policy, and a human-signed `.qorhub/test-lock.json` on `main`.
2. The builder changes `app.js` and leaves `test/app.test.mjs` untouched.
3. A distinct reviewer signs `Verdict: ready`.
4. `qorhub-gate --json` returns `PASS` and `test_integrity: pass`.
5. If the builder instead adds `it.skip` or deletes an assertion, the gate
   returns `BLOCKED` even when the remaining tests still pass.
6. If the API change requires a new assertion, `human-root` or
   `test-author` signs an exception for that path and digest. The gate
   then accepts that exact file content.

## Agent Passport v0

An Agent Passport is a portable, verifiable credential an agent carries.
It binds the agent's ML-DSA-65 key to a principal, names the root
capability that bounds its permissions, records declared model identity,
and can collect verifier stamps plus a recomputable reputation summary.
Passport v0 uses ML-DSA-65 only. Hybrid Ed25519+ML-DSA, as used in the
core QorHub repository, is future work. The reserved `ioid` field stays
`null`; v0 does not talk to IoTeX or any other chain.

Permissions stay in the existing `capability/v1` chain. The passport
stores `root_capability_digest` rather than copying the grant.

```bash
qorhub-keygen --seat human-root
qorhub-keygen --seat merge-gate
qorhub-delegate issue --issuer-seat human-root --subject-seat claude-builder \
  --paths app.js --actions write,read --tools node --expires 2026-12-31T00:00:00Z \
  --capabilities-dir ./capabilities
# capability file lands in ./capabilities/claude-builder/<capability_id>.json
qorhub-passport issue --principal-seat human-root --agent-seat claude-builder \
  --capability ./capabilities/claude-builder/<capability_id>.json \
  --model-family claude --model-vendor anthropic \
  --expires 2026-12-31T00:00:00Z --out passport.json
qorhub-passport verify --passport passport.json \
  --capability ./capabilities/claude-builder/<capability_id>.json
qorhub-gate --json > gate-decision.json
qorhub-passport stamp --verifier-seat merge-gate --passport passport.json \
  --evidence gate-decision.json \
  --capability ./capabilities/claude-builder/<capability_id>.json --out stamp.json
qorhub-passport reputation --passport passport.json \
  --capability ./capabilities/claude-builder/<capability_id>.json \
  --stamp stamp.json --decision gate-decision.json
```

Verification is fail-closed: a forged principal signature, wrong agent
key, expired passport, capability digest mismatch, tampered stamp, or
stamp for another agent is rejected. Reputation is recomputed only from
signed receipts, stamps, and gate decisions.

Set `"require_passport": true` to make the gate demand a valid passport
for each agent seat. Set `"emit_stamps": true` and pass `--stamp-seat`
to write stamps after a `PASS`. Policies that omit these fields keep the
previous gate behavior.

Regenerate the committed demo bundle from real CLI runs with
`npm run passport:demo`. Copy it into the dashboard with
`npm run dashboard:passport`. The static dashboard **Passports** tab
displays that bundle and does not verify signatures.

### Worked example

1. Pin policy and intent on `main`.
2. Human issues builder, reviewer, and verifier capabilities bound to the intent digest.
3. Builder writes `app.js` and signs a receipt that records model, taint, actions, and intent.
4. A different-family reviewer signs `Verdict: ready`.
5. If the builder consumed a PR comment, an independent reviewer and a human approver also sign.
6. The verifier re-runs the acceptance checks and signs the observed results.
7. `qorhub-gate --json` returns `PASS` only when every enabled policy matches the current tree.

## Dashboard and specification

The [Factory dashboard](./dashboard/README.md) is a static, read-only viewer
of `gate-decision/v1` JSON and Agent Passport bundles. It ships with sample
data generated from real `qorhub-gate --json` and `qorhub-passport` runs,
including the original demo cases and pass/fail runs for the four Factory
policies. It does not verify signatures. Open it with:

```bash
python3 -m http.server 4173 --directory dashboard
```

The [open specification](./docs/spec/SPEC.md) defines receipt, capability,
intent, policy, gate-decision, Agent Passport v0, test-lock /
test-exception formats, the optional OpenFactory `factory/` preset,
JSON Schemas, failure codes, in-toto/DSSE mapping, and conformance rules.
`npm test` validates the schemas against the published test vectors.

## Honest Limits

- **Unanchored local chain (`CRYPTOGRAPHIC_CHAIN_VALID_UNANCHORED`):** A passing gate confirms real ML-DSA-65 signatures, distinct seat keys, worktree integrity, handover consistency, and policy compliance. It does not by itself anchor receipts to an external transparency log.
- **Same-UID local threat model:** Scrubbing environment variables stops accidental leakage and basic env reads, but if a wrapped agent runs under the exact same OS user that owns `~/.qorhub-keys`, a compromised agent could read files on disk. See [SECURITY.md](./SECURITY.md) for OS user separation and `bwrap` sandboxing.
- **Single-laptop key minting:** Two keys may belong to one operator. A signed verdict cannot establish the quality of a review or independent control of the keys.
- **Declared model and taint:** Model family and untrusted-input records are signed operator/wrapper claims, optionally pinned by policy. They do not remotely attest the live model weights or prove that every untrusted byte was disclosed.
- **Delegation is authorization, not confinement:** The gate checks signed capabilities against recorded actions. OS sandboxing of the wrapped agent remains a separate control.
- **Test integrity hashing is authoritative; pattern counts are heuristic:** SHA-256 comparison against the signed base lock detects any protected file change. Skip, only, lint-suppress, assertion, and empty-body detectors are static scans, not a full language parser.

## License

Apache-2.0. See [LICENSE](./LICENSE).
