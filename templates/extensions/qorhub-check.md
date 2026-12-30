---
name: qorhub-check
kind: check
description: Fail-closed FIPS 204 ML-DSA-65 separation-of-duties release gate for OpenFactory
---

# QorHub Separation-of-Duties Check

Run the deterministic, zero-LLM QorHub gate before any task can reach the human merge step.

## Check Command

```bash
qorhub-gate --json
```

## What Must Pass

1. **Builder receipt valid:** Real `qorhub` FIPS 204 ML-DSA-65 signature matches the current worktree `HEAD` and `tree_sha256`.
2. **Reviewer receipt valid:** Real `qorhub` FIPS 204 ML-DSA-65 signature matches the exact same `HEAD` and `tree_sha256` with `Verdict: ready`.
3. **Distinct signers:** Builder and reviewer carry different `qorkey:sha256:...` key thumbprints (blocks skipped review and self-approval).
4. **Handover consistency:** Recorded handover digest matches the signed receipt bytes.
5. **Policy seats allowed:** Both seats and key thumbprints are explicitly permitted by `.qorhub/sod-policy.json`.
6. **Model diversity (optional):** When policy requires it, reviewer and optional approver model family/vendor differ from the builder.
7. **Taint gating (optional):** Tainted work needs the extra review, human approval, or model-diverse review named by policy.
8. **Delegation (optional):** Every receipt stays inside a signed, unexpired, non-widening capability chain.
9. **Intent re-verification (optional):** Intent digest, chain of custody, and independent re-run checks all match.
10. **Test integrity (optional):** Protected tests and configs match the signed base lock, or a valid independent test-change exception covers the exact resulting digests.

## Failure Behavior

If any check fails, `qorhub-gate` exits `1` and emits `Verdict: not ready` with exact `FAIL_*` reason codes. The JSON report lists each policy as `pass`, `fail`, or `skip`, plus `missing_proof` for a `BLOCKED` decision. Stop the merge and return the task for correction. Enforce this with a required check.
