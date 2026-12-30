# Security Model & Hardening Guide

`qorhub-openfactory` is a thin external adapter that delegates all FIPS 204 ML-DSA-65 cryptography to the native Rust `qorhub` binary (`2.0.0-rc.3`).

## 1. Key Isolation & Environment Scrubbing

- **Never put keys in `workers.json`:** OpenFactory's `src/run.mjs` rejects API keys in `workers.json`, and `qorhub-openfactory` keeps all signing material strictly in `QORHUB_KEY_DIR` (default `~/.qorhub-keys`, directory mode `0700`, key file mode `0600`).
- **Strict permission check:** `loadSeatKey()` refuses to load any POSIX key file whose group or other permission bits are non-zero (`(mode & 0o077) !== 0`).
- **Child environment scrubbing:** Before spawning the wrapped coding agent, `qorhub-of-worker` strips `QORHUB_KEY_DIR`, `QORHUB_KEY_FILE`, `QORHUB_SK_B64`, `QORHUB_PRIVATE_KEY`, `QORHUB_PRIVATE_KEY_B64`, and any variable matching `/^QORHUB_(KEY|SK|PRIVATE|SECRET|TOKEN)/i`.

The CLI accepts the signing key as a process argument. A process observer
may see it. Use disposable keys on an isolated test machine. Treat the agent
command and worker configuration as trusted shell code. Exported receipts
contain the full agent stdout, so inspect both before publishing them.

### Additional Isolation (OS UID / `bwrap`)

Environment scrubbing alone is not a hard OS boundary if the wrapped agent runs as the same Linux UID that owns `~/.qorhub-keys`. To enforce a real OS boundary on Linux:

1. **Separate OS user for the wrapped agent:** Run the wrapped CLI agent under an unprivileged UID (e.g., `of-agent`) that has read/write access to the Git worktree but **zero** read permission on `~/.qorhub-keys`, while `qorhub-of-worker` runs as the signer UID.
2. **Bubblewrap (`bwrap`) filesystem sandbox:** Wrap `--agent-cmd` so the key directory is unmounted inside the agent's mount namespace:

```bash
bwrap --ro-bind / / \
  --bind "$PWD" "$PWD" \
  --tmpfs "$HOME/.qorhub-keys" \
  --dev /dev --proc /proc \
  -- claude -p "$OPENFACTORY_TASK"
```

With `--tmpfs "$HOME/.qorhub-keys"`, the wrapped agent sees an empty directory and cannot read any seat private key from disk.

## 2. Hardened Git Snapshots

Every Git subprocess invoked by `qorhub-openfactory` passes:
- `-c core.hooksPath=/dev/null` (blocks untrusted repository hooks)
- `-c core.fsmonitor=false` (blocks arbitrary fsmonitor commands)
- `-c submodule.recurse=false` (blocks submodule traversal)
- `GIT_CONFIG_NOSYSTEM=1` and `GIT_TERMINAL_PROMPT=0`

Worktree snapshots dual-pin both `head_sha` (`git rev-parse HEAD`) and `tree_sha256` (a deterministic SHA-256 over the sorted manifest of all tracked and untracked non-ignored files, their executable/symlink modes, and their content digests) without mutating `.git/index`.

## 3. Out-of-Diff Receipt Storage

Signed envelopes are stored on isolated per-sender Git refs:

```
refs/qorhub/outbox/<seat>
```

Because each seat writes only to its own ref using Git plumbing (`hash-object`, `mktree`, `commit-tree`, `update-ref`):
- Code PR diffs and `git status --porcelain` stay completely clean.
- Concurrent seats never collide on a shared branch or receipt directory.

## 4. Hardened CI Policy Loading

In GitHub Actions:
- Always trigger on `pull_request`, **never** `pull_request_target`.
- The example passes `--policy-ref "$BASE_SHA"` using the PR event's base commit. A changed policy in the candidate checkout cannot authorize that same change.
- Require a trusted workflow and protect changes to it. The check is only as trustworthy as the workflow that runs it.

## 5. Honest Limits

- Local runs emit `CRYPTOGRAPHIC_CHAIN_VALID_UNANCHORED` because receipts are not anchored to an external transparency log.
- Hardware-backed keys (TPM/CNG) and multi-machine root-controller disjointness are future policy upgrades, not required by v0.1.0.
- Model-family diversity, taint labels, and capability scope are only as honest as the wrapper inputs and seat pins. The gate fail-closes on missing, mismatched, expired, widened, or re-verification-failed proof; it does not sandbox the agent OS process.
- Intent acceptance checks may include commands. Keep `.qorhub/intent.json` on the protected base branch, the same way policy is pinned.
- Agent Passport v0 binds a principal signature to an agent key and a root capability digest. It does not sandbox the agent, attest model weights, or anchor identity on chain. The reserved `ioid` field is empty until a later version. Hybrid Ed25519+ML-DSA is out of scope for v0.
- Test integrity compares the worktree to a signed base lock. Keep `.qorhub/test-lock.json` on the protected base branch. A builder-signed test-change exception is rejected. Static skip and assertion scans are heuristic; the file digest is the fail-closed check.
