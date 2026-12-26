# qorhub-openfactory

Zero-fork, zero-cloud, zero-dependency Node.js ESM adapter that connects the native Rust **QorHub** (`qorhub 2.0.0-rc.2`, FIPS 204 ML-DSA-65) signing and checking CLI to [AgentlyLabs/OpenFactory](https://github.com/AgentlyLabs/OpenFactory) with zero changes to OpenFactory core.

## The Problem

OpenFactory runs multiple coding agents (Claude Code, Codex, Gemini CLI, Grok Build) in isolated Git worktrees, but its workflow rules are prompt-based: agents are asked to perform a second-agent review and pass plain-text handover notes. In practice, agents such as Codex can skip the second-agent review or pass unsigned handovers.

`qorhub-openfactory` replaces that honor system with a deterministic, fail-closed cryptographic rail:

- **Every builder and reviewer step is signed** with native Rust FIPS 204 **ML-DSA-65** via the shipped `qorhub` binary.
- **Dual-pinned Git snapshots** bind every receipt to both `head_sha` and a deterministic `tree_sha256` of the full worktree (tracked + untracked non-ignored files).
- **Out-of-diff receipt storage** writes signed envelopes onto isolated per-sender Git refs (`refs/qorhub/outbox/<seat>`), keeping code PR diffs and `git status` completely clean.
- **Zero-LLM fail-closed gate** (`qorhub-gate`) blocks merge with `Verdict: not ready` and exact `FAIL_*` reason codes if review was skipped, the same key signed both roles, files changed after review, a signature fails, or handover text disagrees with signed bytes.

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
          ├─ Reads .qorhub/sod-policy.json (in CI: strictly from origin/main)
          ├─ Runs 5 fail-closed checks via real qorhub ML-DSA-65 binary
          └─ Outputs:
               PASS -> exit 0, CRYPTOGRAPHIC_CHAIN_VALID_UNANCHORED, Verdict: ready
               FAIL -> exit 1, FAIL_CLOSED_BLOCK + FAIL_* codes,     Verdict: not ready
```

## 3-Step Quickstart

### Prerequisites
- Node.js 18+ (zero external npm packages required)
- Git
- Shipped `qorhub` binary (`2.0.0-rc.2`) on `PATH` or at `~/.local/bin/qorhub` (or set `QORHUB_BIN`)

### Step 1: Generate isolated seat keys (`0600` in `~/.qorhub-keys`)

```bash
./bin/qorhub-keygen.mjs --seat claude-builder
./bin/qorhub-keygen.mjs --seat codex-reviewer
```

Copy the printed `qorkey:sha256:...` thumbprints into `.qorhub/sod-policy.json` (see `templates/sod-policy.json.example`) and commit it to `main`.

### Step 2: Configure OpenFactory workers & check extension

- Copy `templates/workers.json.example` into `~/.openfactory/workers.json` (notice zero keys or secrets live inside `workers.json`).
- Copy `templates/extensions/qorhub-check.md` into your repo's OpenFactory check extensions directory.
- Optional CI enforcement: copy `templates/github-workflow-qorhub-gate.yml` to `.github/workflows/qorhub-gate.yml`.

### Step 3: Run OpenFactory as usual

When OpenFactory executes the builder and reviewer steps, `qorhub-of-worker` forwards stdout/stderr untouched (preserving `Verdict: ready` / `Verdict: not ready`), signs each step out-of-diff to `refs/qorhub/outbox/<seat>`, and `qorhub-gate` enforces all five checks before merge.

## Running the Test Suite

```bash
npm test
```

Every test runs against real temporary Git repositories and the real `qorhub` FIPS 204 ML-DSA-65 binary with zero mocked cryptography.

## Honest Limits

- **Unanchored local chain (`CRYPTOGRAPHIC_CHAIN_VALID_UNANCHORED`):** A passing gate confirms real ML-DSA-65 signatures, distinct seat keys, worktree integrity, handover consistency, and policy compliance. It does not by itself anchor receipts to an external transparency log.
- **Same-UID local threat model:** Scrubbing environment variables stops accidental leakage and basic env reads, but if a wrapped agent runs under the exact same OS user that owns `~/.qorhub-keys`, a compromised agent could read files on disk. See [SECURITY.md](./SECURITY.md) for OS user separation and `bwrap` sandboxing.
- **Single-laptop key minting:** Distinct key thumbprints block skipped reviews and same-key self-approval; stronger controller disjointness requires separate machines or OS-isolated signing daemons.

## License

Apache-2.0. See [LICENSE](./LICENSE).
