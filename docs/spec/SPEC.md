# QorHub Factory open specification

**Version:** `qorhub-factory/spec/v1`  
**Status:** experimental, aligned with `qorhub-openfactory` v0.2.0-alpha.1 and Agent Passport v0

This document defines the records other agent tools can emit so QorHub can
verify them. The authority is the fail-closed gate in this repository, not
the dashboard viewer.

## 1. Canonicalization and signatures

- Sign and hash UTF-8 bytes of canonical JSON: objects use lexicographically
  sorted keys, arrays keep order, `undefined` object fields are omitted.
- Default algorithm is FIPS 204 ML-DSA-65 via the `qorhub` CLI.
- Key thumbprint is `qorkey:sha256:` plus the SHA-256 of the raw public key.
- A verifier MUST recompute the thumbprint from `public_key_b64` and MUST
  reject a mismatch with `signature.key_thumbprint` or the payload signer
  field.

## 2. Receipt payloads

### 2.1 `qorhub-openfactory/receipt/v1`

Required fields: `schema_version`, `run_id`, `role` (`builder`|`reviewer`),
`seat`, `head_sha`, `tree_sha256`, `verdict`, `handover_sha256`,
`signer_thumbprint`, `timestamp_utc`.

v1 receipts remain valid. Optional factory policy that needs model, taint,
delegation, or intent data MUST fail closed if those fields are absent.

### 2.2 `qorhub-openfactory/receipt/v2`

v2 keeps every v1 field and MAY add:

| Field | Meaning |
| --- | --- |
| `_type` | `https://in-toto.io/Statement/v1` |
| `subject` | Worktree subject with `sha256` and `gitCommit` digests |
| `predicateType` | `https://qorhub.dev/attestation/openfactory-agent-work/v1` |
| `predicate.model` | Signed `family`, `vendor`, optional `name` |
| `predicate.taint` | Untrusted-input disclosure and inherited receipt digests |
| `predicate.delegation` | Leaf capability digest and chain digests |
| `predicate.intent` | Intent digest bound to the human request |
| `predicate.actions` / `tools` | Observed actions checked against a capability |
| `predicate.verification` | Independent re-run of acceptance checks |

Roles: `builder`, `reviewer`, `approver`, `independent_reviewer`, `verifier`.

## 3. Envelope and DSSE mapping

Native envelope: `qorhub-openfactory/envelope/v1` with `payload`,
`handover_text`, and `signature`.

When present, the DSSE view is:

- `payloadType`: `application/vnd.in-toto+json`
- `payload_b64`: base64 of the canonical payload bytes
- `signatures[]`: `{ keyid: key_thumbprint, sig: signature_b64 }`

The signed message is the canonical payload, not the DSSE PAE. Tools that
need strict DSSE interoperability SHOULD treat the native envelope as the
QorHub wire format and the DSSE fields as a compatibility view.

in-toto Statement v1 mapping for v2 payloads:

- `_type` = Statement v1
- `subject[0].digest.sha256` = `tree_sha256`
- `subject[0].digest.gitCommit` = `head_sha`
- `predicateType` / `predicate` carry factory evidence

## 4. Capability / delegation

`qorhub-openfactory/capability/v1` is a signed, expiring grant:

- `allowed_paths`, `allowed_actions`, `allowed_tools`
- `expires_utc`, optional `not_before_utc`
- `parent_capability_digest` for attenuation
- optional `intent_digest`

Verification rules:

1. Every hop MUST have a valid ML-DSA-65 signature.
2. The root issuer MUST be listed in policy `delegators` or as a seat with
   role `delegator` or `human`.
3. A child MUST be signed by the parent subject.
4. A child MUST be a subset of the parent paths, actions, tools, and expiry.
5. Expired, widened, or broken chains MUST be rejected.
6. Receipt actions and tools MUST fall inside the leaf capability.

Path patterns: exact path, `dir/**`, or `**`.

## 5. Intent

`qorhub-openfactory/intent/v1` records the human `request`, optional
`acceptance_criteria`, and `acceptance_checks`.

Intent digest = SHA-256 of canonical JSON of the intent document.

When `require_intent_reverification` is true:

1. The intent document MUST be loadable, preferably from the base ref.
2. Builder, reviewer, and verifier receipts MUST bind the same digest.
3. If delegation is also required, at least one capability MUST bind it.
4. The verifier MUST re-run the checks and sign the observed results.
5. The gate MUST re-run the checks and reject a claimed pass that does not
   match.

Check types: `file_equals`, `file_contains`, `command`.

## 6. Policy

`qorhub-openfactory/sod-policy/v1` requires `seats`. Optional factory
fields: `require_model_diversity`, `taint_policy`, `require_delegation`,
`require_intent_reverification`, `delegators`, `require_passport`,
`emit_stamps`, `principals`.

Load policy from the base branch in CI so a candidate cannot weaken it.

## 7. Gate decision

`qorhub-openfactory/gate-decision/v1` is the machine-readable result:

- `decision`: `PASS`, `BLOCKED`, or `SKIPPED` (CI human-PR skip only)
- `reason_codes`, `missing_proof`
- `policies[]` with `pass` / `fail` / `skip`
- receipt summaries for builder, reviewer, and optional later roles

`PASS` requires every enabled check to succeed. Missing proof MUST appear
in `missing_proof` when `decision` is `BLOCKED`.

CI MAY emit `SKIPPED` / `SKIPPED_NO_AGENT_RECEIPTS` when a human change has
neither receipts nor policy. That skip is a CI convenience, not a gate PASS.

## 8. Failure codes

| Code | Meaning |
| --- | --- |
| `FAIL_POLICY_MISSING_OR_INVALID` | Policy absent or malformed |
| `FAIL_MISSING_BUILDER_RECEIPT` | No builder receipt |
| `FAIL_MISSING_REVIEWER_RECEIPT` | No reviewer receipt |
| `FAIL_INVALID_SIGNATURE` | ML-DSA-65 check failed |
| `FAIL_UNSUPPORTED_RECEIPT_SCHEMA` | Unknown receipt schema |
| `FAIL_BUILDER_HEAD_MISMATCH` / `FAIL_REVIEWER_HEAD_MISMATCH` | HEAD mismatch |
| `FAIL_TREE_DRIFT_AFTER_BUILD` / `FAIL_TREE_DRIFT_AFTER_REVIEW` | Worktree changed |
| `FAIL_REVIEWER_VERDICT_NOT_READY` | Reviewer did not sign ready |
| `FAIL_SELF_APPROVAL_SAME_SIGNER` | Same key used for two seats |
| `FAIL_HANDOVER_MISMATCH` | Handover digest mismatch |
| `FAIL_POLICY_SEAT_OR_KEY_NOT_ALLOWED` | Seat or key not authorized |
| `FAIL_SAME_MODEL_FAMILY` / `FAIL_SAME_MODEL_VENDOR` | Diversity policy failed |
| `FAIL_MODEL_IDENTITY_MISSING` / `FAIL_MODEL_IDENTITY_MISMATCH` | Model fields missing or unpinned |
| `FAIL_TAINT_RECORD_MISSING` | Required taint disclosure absent |
| `FAIL_TAINT_PROPAGATION_BROKEN` | Later receipt washed inherited taint |
| `FAIL_TAINTED_WORK_REQUIRES_EXTRA_REVIEW` | Extra review missing |
| `FAIL_TAINTED_WORK_REQUIRES_HUMAN_APPROVAL` | Human approval missing |
| `FAIL_TAINTED_WORK_REQUIRES_MODEL_DIVERSE_REVIEW` | Tainted review not diverse |
| `FAIL_DELEGATION_MISSING` | Required capability missing |
| `FAIL_DELEGATION_EXPIRED` | Capability expired |
| `FAIL_DELEGATION_WIDENED` | Child capability wider than parent |
| `FAIL_DELEGATION_CHAIN_BROKEN` | Parent missing or issuer mismatch |
| `FAIL_DELEGATION_ISSUER_NOT_ALLOWED` | Root issuer not authorized |
| `FAIL_ACTION_OUTSIDE_DELEGATION` | Observed action outside grant |
| `FAIL_INTENT_MISSING` | Intent document missing |
| `FAIL_INTENT_DIGEST_MISMATCH` | Bound digest does not match intent |
| `FAIL_INTENT_NOT_BOUND_TO_DELEGATION` | Capability lacks intent digest |
| `FAIL_MISSING_VERIFIER_RECEIPT` | Independent verifier missing |
| `FAIL_VERIFIER_NOT_INDEPENDENT` | Verifier key reused |
| `FAIL_ACCEPTANCE_CHECK_FAILED` | Gate re-run failed |
| `FAIL_VERIFIER_CLAIM_MISMATCH` | Signed verifier result disagrees with re-run |
| `FAIL_VERIFIER_RESULT_MISSING` | Verifier did not record a re-run |
| `FAIL_PASSPORT_MISSING` | Required agent passport absent |
| `FAIL_PASSPORT_PRINCIPAL_SIGNATURE` | Passport principal signature failed |
| `FAIL_PASSPORT_PRINCIPAL_NOT_ALLOWED` | Passport principal is not authorized |
| `FAIL_PASSPORT_AGENT_KEY_MISMATCH` | Passport agent key does not match the seat |
| `FAIL_PASSPORT_EXPIRED` | Passport is expired |
| `FAIL_PASSPORT_NOT_YET_VALID` | Passport `issued_at` is in the future |
| `FAIL_PASSPORT_CAPABILITY_DIGEST_MISMATCH` | Root capability digest does not match |
| `FAIL_PASSPORT_SCHEMA` | Passport payload is malformed |
| `FAIL_STAMP_INVALID_SIGNATURE` | Stamp signature failed or payload was tampered |
| `FAIL_STAMP_AGENT_MISMATCH` | Stamp names a different agent |
| `FAIL_STAMP_PASSPORT_MISMATCH` | Stamp is bound to a different passport |
| `FAIL_STAMP_EVIDENCE_MISMATCH` | Stamp evidence digest does not match |
| `FAIL_STAMP_SCHEMA` / `FAIL_STAMP_BOOK_SCHEMA` | Stamp or stamp book is malformed |

## 9. Agent Passport v0

Agent Passport v0 is a portable credential an agent carries. It proves
which agent it is, which principal it works for, which root capability
bounds its permissions, and how relying parties have stamped its work.
Passport v0 uses FIPS 204 ML-DSA-65 only, matching this repository's
envelopes. Hybrid Ed25519+ML-DSA signatures, as used in the core
`ConWan30/qorhub` repository, are out of scope for v0 and remain possible
future work.

### 9.1 Passport statement

`qorhub-openfactory/passport/v0` is wrapped in `envelope/v1` with the DSSE
view. The payload is an in-toto Statement v1:

- `predicateType`: `https://qorhub.dev/attestation/openfactory-agent-passport/v0`
- `subject[0].digest.sha256`: SHA-256 of the agent public key, the same
  digest used in `qorkey:sha256:...`
- `predicate.agent_thumbprint` / `agent_seat`
- `predicate.principal_thumbprint` / `principal_seat`
- `predicate.root_capability_digest`: digest of the root `capability/v1`
- `predicate.model.family` / `vendor`
- `predicate.issued_at` / `expires_at`
- `predicate.ioid`: reserved for a future IoTeX ioID anchor and MUST be
  `null` unless a later version fills `identifier`, `chain_id`,
  `nft_contract`, `token_id`, `machine_bound_account`, and
  `cross_signature`. v0 MUST NOT make on-chain calls.

The principal key signs the passport. The agent key is bound, not used as
the passport signer. Permissions stay in the existing narrowing capability
chain; the passport only names the root grant.

Verification is fail-closed:

1. The envelope MUST verify as ML-DSA-65 under the principal key.
2. The presented agent key MUST match `agent_thumbprint`.
3. `issued_at` MUST be in the past and `expires_at` MUST be in the future.
4. The supplied capability chain MUST resolve to `root_capability_digest`
   and MUST bind the agent key.
5. When policy sets `require_passport`, the principal MUST be listed in
   `principals`, `delegators`, or as a human/delegator seat.

### 9.2 Stamps and stamp books

`qorhub-openfactory/stamp/v0` is a verifier-signed record of one observed
action. The merge gate is the first relying party. A stamp names the
agent, passport digest, receipt or gate-decision digest, verdict
(`VERIFIED`, `BLOCKED`, or `DRIFT`), verifier identity, and timestamp.

`qorhub-openfactory/stamp-book/v0` collects stamp envelopes for one
passport. Anyone can verify the book offline: every stamp MUST verify,
MUST name the same agent, and MUST bind the same passport digest.

### 9.3 Earned reputation

`qorhub-openfactory/reputation/v0` is a deterministic summary computed
only from a verified passport plus signed receipts, stamps, and
gate-decision evidence. It reports verified releases, blocked decisions,
drift, independent re-verification pass rate, and taint exposure count.
The output includes the digests of the evidence actually used. There is
no self-asserted score. Anyone with the same evidence MUST recompute the
same summary. Removing a stamp or its evidence MUST change the summary.
A forged stamp MUST fail closed rather than being counted.

Gate-decision digests exclude an optional `stamps` field so a decision
can carry emitted stamps without changing the evidence digest.

### 9.4 Gate integration

Passport checks stay off unless policy sets `"require_passport": true`.
Existing policies therefore keep their current gate output. When enabled,
the gate requires a valid unexpired passport for each agent seat.
`"emit_stamps": true` or `--emit-stamps` signs stamps for a `PASS`
decision when `--stamp-seat` can load a verifier key.

## 10. Conformance

A producer is conformant if:

1. It emits v1 or v2 receipts inside envelope v1.
2. It canonicalizes and signs as specified in §1.
3. Optional factory fields, when present, match the schemas in `schemas/`.
4. A capability it issues is a subset of its parent when attenuated.

A verifier is conformant if:

1. It accepts valid v1 receipts when factory options are off.
2. It fail-closes on the codes in §8.
3. It treats unknown required proof as missing, not as success.
4. When `require_passport` is set, it fail-closes on the passport codes
   in §8 and accepts a valid passport otherwise.

The repository test suite validates the schemas against `vectors/` and
against live gate output.

## 11. Test vectors

See `docs/spec/vectors/`. Valid vectors MUST schema-validate. Invalid
vectors MUST fail schema validation.
