# Security Model & Hardening Guide

`qorhub-openfactory` is a thin external adapter that delegates all FIPS 204 ML-DSA-65 cryptography to the native Rust `qorhub` binary (`2.0.0-rc.2`).

## 1. Key Isolation & Environment Scrubbing

- **Never put keys in `workers.json`:** OpenFactory's `src/run.mjs` rejects API keys in `workers.json`, and `qorhub-openfactory` keeps all signing material strictly in `QORHUB_KEY_DIR` (default `~/.qorhub-keys`, directory mode `0700`, key file mode `0600`).
- **Strict permission check:** `loadSeatKey()` refuses to load any POSIX key file whose group or other permission bits are non-zero (`(mode & 0o077) !== 0`).
- **Child environment scrubbing:** Before spawning the wrapped coding agent, `qorhub-of-worker` strips `QORHUB_KEY_DIR`, `QORHUB_KEY_FILE`, `QORHUB_SK_B64`, `QORHUB_PRIVATE_KEY`, `QORHUB_PRIVATE_KEY_B64`, and any variable matching `/^QORHUB_(KEY|SK|PRIVATE|SECRET|TOKEN)/i`.

### Recommended Production Isolation (OS UID / `bwrap`)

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
- Always pass `--policy-ref origin/main` to `qorhub-gate`. This loads `.qorhub/sod-policy.json` strictly from the base branch via `git show origin/main:.qorhub/sod-policy.json`, blocking any PR from modifying its own separation-of-duties policy.

## 5. Honest Limits

- Local runs emit `CRYPTOGRAPHIC_CHAIN_VALID_UNANCHORED` because receipts are not anchored to an external transparency log.
- Hardware-backed keys (TPM/CNG) and multi-machine root-controller disjointness are future policy upgrades, not required by v0.1.0.
