# Backend CI consolidation

> **Operational update — 7 December 2026:** [#203](https://github.com/vivek2310sharma/FairSwap-Backend/issues/203) is closed. Trusted Web/Backend CI uses AWS CodeBuild with GitHub-hosted fallback, exact-commit aggregate gates and authenticated equivalent-PR evidence reuse. The existing reusable release workflow now supports automatic coordinated delivery of reviewed registered candidates; [Saved Searches V1](https://github.com/vivek2310sharma/FairSwap-Web/issues/438) was delivered to both environments ([successful automatic release, attempt 3](https://github.com/vivek2310sharma/FairSwap-Backend/actions/runs/47889998604)). Recovery was required; do not claim first-attempt success or unrestricted hosted authority. [Upload-session rotation/recovery #421](https://github.com/vivek2310sharma/FairSwap-Web/issues/421) is delivered and closed. Backend precedes dependent Web in each environment; unrelated app-only changes omit Backend delivery. Preserve scoped credentials, authenticated receipt checks where required by existing execution, historical migration integrity and safe retry/concurrency. Current source and target ledger, not old receipts, govern execution. Saved searches are owner-private, bounded to 50 per account, with no alerts or native/Admin feature implied.
>
> **Current delivery policy:** Implementation → required automated CI/security checks → successful Test/Staging deployment → Production deployment. Production is included by default unless the owner explicitly limits the task. Coding agents implement, test, commit and push dedicated task feature branches; ChatGPT owns review, PRs, CI management, merges and releases; authorized workflows deploy. See the owner-approved 8 December 2026 rules in AGENTS.md. No routine owner dispatch/approval, hosted functional acceptance, test-account credentials, manual testing or separate post-deployment checks. Preserve required CI, exact candidate integrity, environment isolation, migration safety, exceptional recovery/activation restrictions and provider controls. Stop dependent delivery on actual failure. Do not invent missing release mappings or bypass existing enforcement.
>
> Earlier dated evidence and task-specific instructions below retain their original scope; conflicting old routine approval, dispatch, hosted acceptance or ownership-transition language is superseded. Existing exceptional technical safety checks remain enforced.


Active workflows: `backend-ci.yml`, `reusable-supabase-release.yml` (GitHub Free-compatible,
separate FairSwapTest / FairSwapProd credentials) and the manual read-only
`backend-scoped-token-check.yml`. Never exceed five.

## Archived (bytes unchanged) in `docs/operations/archived-workflows/`

Retired: `chat-v2-inbox-release`, `fsw-sec-003-{prelaunch,protected-release,evidence-audit}`,
`deploy-azure-moderation`, `deploy-google-moderation`, `azure-moderation-ci`.
Merged into `backend-ci.yml`: `chat-inbox-native-pg17`, `chat-v2-inbox-pg17`, `idv-v1-native-pg17`,
`admin-moderation-analytics-db-tests`, `profile-onboarding-db-tests`, `hdr-03-production-package`.

### Historical evidence

The archived workflow files are byte-identical to their previous versions, but that does **not** keep the
combined source hashes unchanged, because other hashed inputs changed in the same patch:

- FSW-SEC-003 evidence audit: `sourceHash()` also covers `fsw-sec-003-evidence-audit.mjs`,
  `inbox-protection.mjs` and `tests/fsw-sec-003/evidence-audit.test.mjs`. All three changed, so the value differs
  from any earlier run. Only the file lookup changed (the receipt `workflow` identity string and hashed label are
  unchanged); the hash algorithm and `verifyReceipt` semantics are untouched.
- Chat inbox `bundleHash()` covers `run-chat-inbox-pg17.sh`, `inbox-protection.mjs` and
  `tests/chat-v2-inbox-only/protected-release.test.mjs`, which changed; the two Chat workflow files now resolve from
  the archive. A previously approved bundle SHA no longer matches.

Both receipts are bound to a freshly computed hash inside a single run and expire after 24 hours, and both
workflows are disabled, so no existing receipt is re-verified against current source. Existing receipt files and
their verification code are unmodified. Re-enabling either workflow would require re-approving the new hash.

## `backend-ci.yml` jobs

| Job | Notes |
| --- | --- |
| `changes` | Fail-open filter (`scripts/ci/changed-areas.mjs`): source, unknown paths and unverified file lists run the database jobs; only allowlisted prose additions or modifications can skip, and only the literal `false` from an uncapped GitHub compare of the event base SHA to the exact tested merge SHA excuses a skip (non-ancestor, malformed or 300-file-capped results run both jobs). Everything under `supabase/` (every forward migration), `docs/extraction/` (migration manifest), `scripts/`, `releases/`, `tests/` and `.github/` is always relevant. |
| `unit-integrity` | Quality and integrity checks, network-blocked Vitest discovery, disposable SQL fixtures and offline delivery-contract tests. Reuses the pnpm cache. |
| `database-pg15`, `forward-db-pg15` | Docker Supabase PG 15.8. Skipped only when `changes` proves them irrelevant. `forward-db-pg15` runs Moderation Analytics, profile onboarding and Unified Auth with a fresh stack per package, exact baseline version comparison and a shared CLI download. |
| `ratings-native-pg17` | One checksum-pinned PG 17.6 install and one Supabase CLI install shared by Ratings, Posting, Tablets, Wearables, Taxonomy, public search, IDV, HDR-03 and Chat inbox. No step is conditional. |
| `ratings-hosted-readiness-pg17`, `chat-inbox-native-pg17` | Gate jobs; `chat-inbox-native-pg17` keeps the existing required-check name. |
| `backend-ci-success` | Required aggregate. Every job must be `success`; `database-pg15` / `forward-db-pg15` may be `skipped` only if `changes` succeeded and its output is exactly `false`. A skipped security job otherwise fails the gate. |

The PG15 and native PG17 jobs run independently of unit-integrity. PR runs cancel when superseded; `main` runs never cancel. Routine artifacts keep 7 days.

## Known limits

- PG15 is kept temporarily; no additional PostgreSQL tooling was built.
- Linux-only scripts (`run-idv-pg17.sh`, `run-hdr03-pg17.sh`, `run-chat-inbox-pg17.sh --pg-bin`, `run-forward-packages-db.sh`) and the Corepack/pnpm cache are unverified until a hosted run.

- The PG15 Supabase-image suites (baseline, 9 pgTAP suites, security snapshot, Moderation Analytics, profile
  onboarding) are not on PG17. The pinned prebuilt PG17 is stock PostgreSQL: no pgTAP and none of the
  `pg_net`, `pg_cron`, `supabase_vault` extensions that the 58 baseline migrations create. Moving them needs new
  pinned tooling and a reviewed fidelity decision.
- The runtime target is not demonstrated; it needs a hosted run to measure.

## Backend cleanup verification

The reusable release suite runs once in the required native PostgreSQL job.
The unit job additionally runs the moderation provider suite and the
disposable Backend cleanup SQL and receipt checks. The standalone Chat
inbox runner uses the same checksum-pinned PostgreSQL 17.6 installer on
Ubuntu 24.04 amd64. Other supported runners must supply the pinned binaries with `--pg-bin`.
The CI job passes its already installed binary directory.
