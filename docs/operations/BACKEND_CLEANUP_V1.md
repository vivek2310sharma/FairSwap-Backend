# Backend cleanup v1

## Migration release

Review and dispatch `backend-cleanup-v1` from the integrated main commit with
`target=test`, the reviewed commit as `approved_sha`, and the registry SHA-256
as `expected_candidate_sha256`. Both environments need the Post Ad quality
migration `20261129120000` first. At the 29 November read-only check, Test had
that ledger entry and Production's latest entry was `20261123190000`. Apply
the existing Post Ad release before promoting the cleanup so its migration
can keep its original ledger position.

The isolated Supabase CLI 2.117.0 pipeline uses PR #184's project-bound
Session pooler connection with `verify-full`. It fetches each environment's
history independently and requires exactly the cleanup migration in the dry
run. Production requires the verified Test receipt from the same run and
attempt and verifies that its installed CLI statement digest matches Test.
A fresh Test dispatch can recover from an interrupted release. An already
recorded migration requires the pinned CLI statement digest and a passing
read-only postflight before the workflow issues a fresh receipt.
Use the existing `FAIRSWAP_{TEST,PROD}_DB_PASSWORD`,
`FAIRSWAP_{TEST,PROD}_DB_SSL_ROOT_CERT_PEM`,
`FAIRSWAP_{TEST,PROD}_DB_POOLER_HOST`, and
`FAIRSWAP_{TEST,PROD}_SUPABASE_ACCESS_TOKEN` configuration.

The transaction checks the support indexes under the table lock before
dropping the duplicate. The postal trigger retains its existing body and
binding with an empty search path. The moderation job keeps its schedule,
role and retry implementation, and calls it for due work or expired leases.
The claimed-only expiry index supports both the scheduler probe and stale
lease recovery. Verify the Production receipt records the expected migration
hash, a matching CLI statement digest, and successful postflight.

For a forward rollback, restore the previous cron command
`SELECT app_security.invoke_moderation_retry_batch();` via `cron.alter_job`,
drop `public.idx_moderation_requests_claim_expiry`, and recreate
`idx_support_tickets_user` on `public.support_tickets (user_id, created_at DESC)`
if needed. Keep the postal search path hardening unless a regression requires
`ALTER FUNCTION public.generate_postal_source_record_key() RESET search_path`.
Use a new migration version and retain both CLI ledger entries.

## Moderation worker reconciliation

Read-only comparison found identical 13-file bundles in Test v50 and
Production v37. Seven paths differ from Backend main: the entrypoint, its Deno
import map, the worker dispatcher, the mode selector, the OpenAI adapter, and
the India checker and rules. The hosted bundle uses the earlier baseline/Azure
dispatcher and permissive OpenAI parser. Deliver the main bundle with its
explicit Edge imports, strict OpenAI response validation and shared scan
processing. Invalid provider settings fail closed. A cloud rejection routes to
review even when the provider reports no flags. The worker retains Vault
authorization before claim and the database finalizer's publication checks.

For an authorized release, dispatch `listing-moderation-worker-v1` with
`target=test`, the approved main SHA, and the reviewed bundle digest below.

```sh
node --input-type=module -e 'import {verifyCandidateSha} from "./scripts/release/reusable-candidates.mjs"; console.log(verifyCandidateSha("listing-moderation-worker-v1").sha256)'
```

The existing release workflow requires exact-commit CI, Deno and network-blocked
moderation fixtures. It verifies both cloud flags are false before and after
each rollout via read-only SQL with the existing project database credentials.
The existing project-scoped access tokens read and deploy the single Edge
Function. Each environment verifies the complete downloaded file set and
runtime metadata, including `verify_jwt=false`. A bounded, credential-free POST
must return the application's exact 401 Unauthorized JSON denial, followed by
a fresh version and flag check. Production requires the same run and attempt's
verified Test receipt with this runtime result and the same bundle digest. The
probe cannot claim jobs or call providers; no migration is run.

Retain the independently verified v50/v37 source bundle as the rollback
artifact before authorizing dispatch. If verification fails, stop promotion.
For a separately authorized rollback, restore that reviewed bundle in the
affected project, verify the installed file hashes and JWT setting, and
confirm both cloud flags remain false. An interrupted release can be retried
as a full dispatch. An already-installed byte match is verified without
another upload.

## Scope retained

Read-only catalog checks found no exact duplicate RLS policies in `public`
or `storage` in either project. Web, Admin, Android and iOS contract review
did not justify dropping public RPCs or legacy identity functions. Active
DigiLocker diagnostics, provider settings, historical migrations and release
evidence are retained. The disabled moderation experiments have no live
worker entrypoints in this source snapshot and their historical SQL is retained.

## Local verification

Compared against GitHub main at
`083f43f96a64476ed89318de1602864565b0720f` using an isolated source snapshot.
The existing Backend and Post Ad checkouts were preserved. Hosted checks
read only catalog, migration ledger, workflow source and worker metadata or
source. No hosted mutations or deployments were made.

| Check | Result |
| --- | --- |
| Immutable migration manifest and TypeScript | 58 byte hashes and typecheck passed |
| Unit, identity and moderation suites | 93 unit, 193 identity and 70 moderation tests passed |
| Release and CI contract regressions | 210 release tests and 177 additional contract tests passed. Six existing release tests requiring the native `psql` runner were skipped. |
| Disposable database regressions | Cleanup PGlite fixture, Post Ad ordinary-goods fixture and 115 public-search checks passed |
| Native migration rehearsal | Supabase CLI 2.117.0 on disposable macOS PostgreSQL 17.6 fetched the prior ledger, found exactly one pending migration, applied it and passed postflight. The original local digest pin was superseded by the verified hosted Test digest below. The cron catalog was a fixture. |
| Tooling and worker bundle | All three pinned Ubuntu PostgreSQL package checksums matched. Deno 2.5.6 checked the moderation entrypoint. |
| Remaining verification | Linux-native CI, Docker PG15 jobs, hosted postflight and worker rollout were not run locally. |

## Hosted Test receipt recovery (29 November 2026)

Release run [46295184246](https://github.com/vivek2310sharma/FairSwap-Backend/actions/runs/46295184246) applied the migration on Test but stopped at `REUSABLE_RELEASE_SQL_PROMOTION_SOURCE_LEDGER_MISMATCH`. Production was skipped. Independent read-only verification compared all ten recorded statements, in order, against the exact committed SQL (only outer statement separators and inter-statement whitespace were excluded). Every statement matched and no source remained unmatched. The original source SHA-256 remains `bea768d801c5072344a94c25e6ad36680d127a7318514c0658cfaab4d71f4364`. The actual PostgreSQL JSONB statement-array SHA-256 is `3b42db62d8562b50e27b52d1ec112a2f55c867d0c25cdde328b07aa5523036d3`. The existing cleanup postflight query returned true on Test. The cause of the original local pin discrepancy has not been established. Production had no cleanup ledger entry at verification. Correct only the registry statement digest; do not edit the migration or ledger. After independent CI passes, dispatch from the newly reviewed main SHA with target=test and the unchanged SQL SHA. The existing recorded-migration recovery path must verify the corrected pin, run postflight, and issue fresh same-run Test evidence before Production applies the migration. Production must match the same statement digest and pass postflight. No release guard is waived.

## 30 November follow-up: download verification and dispatch menu

Run 46396780511 attempt 2 reached the management API but rejected the downloaded multipart file set before deployment. Both hosted versions and their previous bundle digest were unchanged. The pinned Supabase CLI v2.117.0 download source uses the `Supabase-Path` header when present and otherwise preserves the raw Content-Disposition filename. Match that representation in a bounded in-memory decoder, including file:// paths, rather than relying on parsed File names. Reject unknown or duplicate source paths, malformed/oversize multipart bodies and duplicate metadata; retain exact file count, manifest digest, metadata re-read, TLS, flags, runtime-denial and promotion verification. This addresses plausible wire-format causes; the actual failing wire representation is not captured, so hosted acceptance remains mandatory.

Read-only ledger checks confirmed the three Test-only DigiLocker migrations and seven individual V3 preparation migrations are installed in their intended projects. Retire those ten direct dispatch options only; retain both V3 batch recovery operations, activation/deactivation options, registry entries, immutable SQL and historical receipts. The communication-gateway release retains its own canonical and reviewed legacy layouts, previous digest pins, prerequisites and promotion gates; both workers use the same bounded download decoder.
