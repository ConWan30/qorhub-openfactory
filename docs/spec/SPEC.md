# QorHub Factory open specification

**Version:** `qorhub-factory/spec/v1`  
**Status:** experimental, aligned with `qorhub-openfactory` v0.2.0-alpha.1, Agent Passport v0, the Test Integrity Gate, and the optional OpenFactory `factory/` preset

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
`emit_stamps`, `principals`, `require_test_integrity`, `test_integrity`,
`test_exception_authors`.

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
| `FAIL_TEST_LOCK_MISSING` | Required signed test-lock is absent |
| `FAIL_TEST_LOCK_INVALID` | Test-lock signature, schema, or base digest check failed |
| `FAIL_TEST_LOCK_SIGNER_NOT_ALLOWED` | Test-lock signer is not an authorized principal or test author |
| `FAIL_PROTECTED_TEST_MODIFIED` | A locked test file was changed or deleted without a valid exception |
| `FAIL_TEST_CONFIG_WEAKENED` | A locked test or linter config was changed, deleted, or newly added without a valid exception |
| `FAIL_TEST_SKIP_INTRODUCED` | A protected test gained `.skip`, `xit`, `xdescribe`, `.todo`, or pytest/unittest skip markers |
| `FAIL_TEST_ONLY_INTRODUCED` | A protected test gained `.only`, `fit`, or `fdescribe` |
| `FAIL_TEST_LINT_SUPPRESSED` | A protected test gained `eslint-disable`, `@ts-ignore`, or `@ts-nocheck` |
| `FAIL_ASSERTION_COUNT_REDUCED` | Static assertion count dropped on an existing protected test file |
| `FAIL_TEST_EMPTY_BODY` | A protected test gained an empty test body |
| `FAIL_TEST_EXCEPTION_INVALID` | Test-change exception is malformed, unbound, or has a bad signature |
| `FAIL_TEST_EXCEPTION_SELF_SIGNED` | Builder key signed its own test-change exception |
| `FAIL_TEST_EXCEPTION_SIGNER_NOT_ALLOWED` | Exception signer is not a human principal or authorized test author |
| `FAIL_TEST_EXCEPTION_DIGEST_MISMATCH` | Exception resulting digest does not match the worktree file |
| `FAIL_FACTORY_PRESET_MISSING` | `--factory-dir` was set and the OpenFactory factory directory or `factory.json` is absent |
| `FAIL_FACTORY_PRESET_INVALID` | Factory manifest, required roles, or required workflows are malformed |
| `FAIL_FACTORY_WORKFLOW_MISSING` | Factory preset is on and `--workflow` was omitted |
| `FAIL_FACTORY_WORKFLOW_UNKNOWN` | Named workflow is not present in the factory |
| `FAIL_FACTORY_SEAT_UNMAPPED` | Policy has no seat for lead, builder, or reviewer |
| `FAIL_FACTORY_SEATS_NOT_DISTINCT` | Lead, builder, and reviewer keys are not three distinct keys |
| `FAIL_LEAD_SELF_APPROVAL` | Lead seat or lead key signed the reviewer receipt |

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

## 10. Test Integrity Gate

The Test Integrity Gate stops a coding agent from weakening its own tests
while still producing a green re-run. Hash comparison against a signed
base lock is the cryptographic authority. Static counts and pattern
matches are heuristic detectors for common reward-hacking edits.

### 10.1 Test-lock statement

`qorhub-openfactory/test-lock/v1` is wrapped in `envelope/v1` with the
DSSE view. The payload is an in-toto Statement v1:

- `predicateType`: `https://qorhub.dev/attestation/openfactory-test-lock/v1`
- `subject[0].digest.gitCommit`: the base commit that was hashed
- `predicate.files[]`: `{ path, kind, sha256, assertion_count, skip_count, only_count, lint_suppression_count, empty_test_count }`
- `predicate.protected_paths` / `config_paths`: the globs used to select files
- `predicate.signer_seat` / `signer_thumbprint`

`kind` is `test` or `config`. Digests are SHA-256 of the raw file bytes
on the named base commit. Issue the lock with `qorhub-test-integrity lock`
before the builder starts, and pin `.qorhub/test-lock.json` on the base
branch the same way policy is pinned.

The lock signer MUST be a principal, human, delegator, or seat with role
`test_author` or `test_locker`. A builder seat key MUST NOT sign the lock.

### 10.2 Gate comparison

When policy sets `"require_test_integrity": true`:

1. The gate MUST load the lock from `--test-lock`, from `--policy-ref`
   when that flag is set, or from the worktree lock path.
2. A missing lock MUST fail closed with `FAIL_TEST_LOCK_MISSING`.
3. The lock MUST verify as ML-DSA-65 and, when the base commit is
   available, the recorded digests MUST match a fresh hash of that commit.
4. The gate MUST compare the current worktree against the lock.
5. A changed or deleted locked test file without a valid exception MUST
   fail with `FAIL_PROTECTED_TEST_MODIFIED`.
6. A changed, deleted, or newly added locked config file without a valid
   exception MUST fail with `FAIL_TEST_CONFIG_WEAKENED`.
7. Added or changed test files MUST be scanned for skip/only/lint-suppress
   markers, assertion-count drops, and empty bodies.

Default protected globs include `test/**`, `tests/**`, `**/*.test.*`,
`**/*.spec.*`, `**/test_*.py`, and `**/*_test.py`. Default config globs
include `package.json`, `pytest.ini`, `pyproject.toml`, ESLint configs,
`tsconfig.json`, and common runner configs. Policy MAY replace those lists
under `test_integrity`.

A new protected test file MAY be added when it does not introduce skip,
only, lint-suppress, or empty-body patterns. Existing files stay locked.

### 10.3 Test-change exception

`qorhub-openfactory/test-exception/v1` authorizes an exact set of path
and digest pairs:

- `predicate.allowed_paths`
- `predicate.justification`
- `predicate.resulting_digests` (`null` means the path may be deleted)
- optional `predicate.lock_digest`

The exception signer MUST be a human principal or an authorized
independent test-author seat. The builder key MUST NOT sign the
exception. Same-key builder self-exception MUST fail closed with
`FAIL_TEST_EXCEPTION_SELF_SIGNED` and `FAIL_SELF_APPROVAL_SAME_SIGNER`.

A valid exception covers only the named paths whose worktree digest
matches `resulting_digests`. Other protected changes still fail. A
tampered exception MUST fail closed.

### 10.4 Gate integration

Test-integrity checks stay off unless policy sets
`"require_test_integrity": true`. Existing policies therefore keep their
current gate output. When enabled, `qorhub-gate --json` emits a
`test_integrity` policy row and lists missing proof on `BLOCKED`.

## 11. OpenFactory `factory/` preset

The OpenFactory preset is an optional adapter. It MUST NOT change
receipt, capability, intent, passport, test-lock, or policy schema
identifiers. Core records stay factory-neutral.

When `qorhub-gate` is given `--factory-dir`:

1. The gate MUST read `factory.json`, `roles/lead.md`, `roles/builder.md`,
   `roles/reviewer.md`, and workflows `bug`, `feature`, `review`, and
   `upkeep` from that directory, or from `--policy-ref` when that flag is
   set.
2. `factory.json` MUST declare `"openfactory": 1`. Role pages MUST carry
   the OpenFactory frontmatter fields `name` and `does`. The lead MUST
   NOT edit or review. The builder MUST be allowed to edit. The reviewer
   MUST review and MUST NOT edit.
3. `--workflow` MUST name a workflow present in that factory.
4. Policy MUST map `lead` to a delegator/principal issuer, `builder` to
   the builder seat, and `reviewer` to the independent reviewer seat.
   Those three keys MUST be distinct. The lead MUST NOT sign the
   reviewer receipt.
5. Workflow defaults MAY overlay the in-memory policy: `bug`, `feature`,
   and `upkeep` enable `require_test_integrity`; `review` leaves test
   integrity to the base policy. `--require-model-diversity` MAY enable
   builder/reviewer model diversity for that run.
6. A missing or malformed factory MUST fail closed. Omitting
   `--factory-dir` MUST leave previous gate behavior unchanged.

`qorhub-factory-preset inspect|policy|init` reads the same layout and
writes a factory-neutral `sod-policy/v1` document.

## 12. Conformance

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
5. When `require_test_integrity` is set, it fail-closes on the test
   integrity codes in §8 and accepts an untouched locked suite, or a
   suite covered by a valid independent exception, otherwise.
6. When `--factory-dir` is set, it fail-closes on the factory preset
   codes in §8 and accepts a valid OpenFactory layout with distinct
   lead, builder, and reviewer keys otherwise.

The repository test suite validates the schemas against `vectors/` and
against live gate output.

## 13. Test vectors

See `docs/spec/vectors/`. Valid vectors MUST schema-validate. Invalid
vectors MUST fail schema validation.
