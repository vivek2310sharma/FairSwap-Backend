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

On 29 November, Test v47 and Production v33 of `process-listing-moderation`
used older dispatch code that rejected Google and dual-cloud selection. Both
projects had automation on and both cloud switches off. The source bundle
keeps those settings and the database publication gate, resolves Edge imports,
shares single-cloud scan processing, and handles incomplete or uncategorized
OpenAI results without auto-publishing. Cloud scans remain conditional on a
clean baseline. The worker uses the existing Supabase secret-key configuration
and Vault authentication.

Worker delivery is independent of the migration. For an authorized worker
release, verify the reviewed bundle in Test and then Production, with the
same provider flags. Check authenticated queue processing and incomplete and
flagged results through automated fixtures. If the worker regresses, restore
the previous bundle for the affected environment.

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
