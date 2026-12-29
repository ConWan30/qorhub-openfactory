---
name: qorhub-check
kind: check
description: Fail-closed FIPS 204 ML-DSA-65 separation-of-duties release gate for OpenFactory
---

# QorHub Separation-of-Duties Check

Run the deterministic, zero-LLM QorHub gate before any task can reach the human merge step.

## Check Command

```bash
qorhub-gate
```

## What Must Pass

1. **Builder receipt valid:** Real `qorhub` FIPS 204 ML-DSA-65 signature matches the current worktree `HEAD` and `tree_sha256`.
2. **Reviewer receipt valid:** Real `qorhub` FIPS 204 ML-DSA-65 signature matches the exact same `HEAD` and `tree_sha256` with `Verdict: ready`.
3. **Distinct signers:** Builder and reviewer carry different `qorkey:sha256:...` key thumbprints (blocks skipped review and self-approval).
4. **Handover consistency:** Recorded handover digest matches the signed receipt bytes.
5. **Policy seats allowed:** Both seats and key thumbprints are explicitly permitted by `.qorhub/sod-policy.json`.

## Failure Behavior

If any check fails, `qorhub-gate` exits `1` and emits `Verdict: not ready` with exact `FAIL_*` reason codes. Stop the merge and return the task for correction. Enforce this with a required check.
