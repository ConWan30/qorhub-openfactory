# QorHub for OpenFactory

**Experimental release · v0.1.0-alpha.1**

Did two authorized keys sign the exact change you are about to merge?
This adapter wraps [OpenFactory](https://github.com/AgentlyLabs/OpenFactory)
workers and checks their signed handovers against the current Git snapshot.
It uses the native [QorHub CLI](https://github.com/ConWan30/qorhub/releases/tag/v2.0.0-rc.3)
for ML-DSA-65 signatures and has no npm dependencies.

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

## Running the Test Suite

```bash
npm test
```

Every test runs against real temporary Git repositories and the real `qorhub` FIPS 204 ML-DSA-65 binary with zero mocked cryptography.

## Honest Limits

- **Unanchored local chain (`CRYPTOGRAPHIC_CHAIN_VALID_UNANCHORED`):** A passing gate confirms real ML-DSA-65 signatures, distinct seat keys, worktree integrity, handover consistency, and policy compliance. It does not by itself anchor receipts to an external transparency log.
- **Same-UID local threat model:** Scrubbing environment variables stops accidental leakage and basic env reads, but if a wrapped agent runs under the exact same OS user that owns `~/.qorhub-keys`, a compromised agent could read files on disk. See [SECURITY.md](./SECURITY.md) for OS user separation and `bwrap` sandboxing.
- **Single-laptop key minting:** Two keys may belong to one operator. A signed verdict cannot establish the quality of a review or independent control of the keys.

## License

Apache-2.0. See [LICENSE](./LICENSE).
