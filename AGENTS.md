# FairSwap-Backend agent instructions

> **Operational update — 7 December 2026:** [#203](https://github.com/vivek2310sharma/FairSwap-Backend/issues/203) is closed. Trusted Web/Backend CI uses AWS CodeBuild with GitHub-hosted fallback, exact-commit aggregate gates and authenticated equivalent-PR evidence reuse. The existing reusable release workflow now supports automatic coordinated delivery of reviewed registered candidates; [Saved Searches V1](https://github.com/vivek2310sharma/FairSwap-Web/issues/438) was delivered to both environments ([successful automatic release, attempt 3](https://github.com/vivek2310sharma/FairSwap-Backend/actions/runs/47889998604)). Recovery was required; do not claim first-attempt success or unrestricted hosted authority. [Upload-session rotation/recovery #421](https://github.com/vivek2310sharma/FairSwap-Web/issues/421) is delivered and closed. Backend precedes dependent Web in each environment; unrelated app-only changes omit Backend delivery. Preserve scoped credentials, authenticated receipt checks where required by existing execution, historical migration integrity and safe retry/concurrency. Current source and target ledger, not old receipts, govern execution. Saved searches are owner-private, bounded to 50 per account, with no alerts or native/Admin feature implied.
>
> **Current delivery policy:** Implementation → required automated CI/security checks → successful Test/Staging deployment → Production deployment. Production is included by default unless the owner explicitly limits the task. Coding agents implement, test, commit and push dedicated task feature branches; ChatGPT owns review, PRs, CI management, merges and releases; authorized workflows deploy. See the owner-approved 8 December 2026 rules in AGENTS.md. No routine owner dispatch/approval, hosted functional acceptance, test-account credentials, manual testing or separate post-deployment checks. Preserve required CI, exact candidate integrity, environment isolation, migration safety, exceptional recovery/activation restrictions and provider controls. Stop dependent delivery on actual failure. Do not invent missing release mappings or bypass existing enforcement.
>
> Earlier dated evidence and task-specific instructions below retain their original scope; conflicting old routine approval, dispatch, hosted acceptance or ownership-transition language is superseded. Existing exceptional technical safety checks remain enforced.


FairSwap is an India-first peer-to-peer classifieds marketplace. This repository is the **canonical source** for its shared Supabase backend: 58 historical SQL migrations, 10 pgTAP files, `supabase/config.toml`, three Auth email templates, two Edge Functions (`process-email-outbox`, `process-listing-moderation`), their shared worker cores, and the moderation evaluator in `src/lib/moderation`. Supabase is the runtime; there is no API server. Do not scaffold standalone services.

Historical stage assignments and one-off approvals do not grant current authority. Use the FairSwap Deployment Policy and active operations runbooks. Report hosted facts according to their actual evidence.

## Authority

- Verify official origin, exact task-provided base SHA and a clean isolated checkout before editing. Stop on mismatch and preserve existing local work.
- Coding agents implement and test locally, create dedicated task feature branches from the exact verified baseline, commit only task-related files and push only their own task branches to the verified origin using existing authorized credentials. Handoff: remote branch URL, exact pushed commit SHA, base SHA and actual test results/blockers; no routine ZIP/patch. ChatGPT owns independent review, PRs, CI/Actions management, merges and releases; authorized workflows deploy. Never push directly to main, staging or shared/protected/release branches, force-push, open/merge PRs, manually dispatch Actions, edit remote issues or perform hosted operations. Automatic existing checks triggered by feature-branch pushes are allowed. Workflow-source changes require explicit task scope. Fetch/pull requires explicit task permission and safety preflight. Do not widen permissions or bypass protection. This owner-approved 8 December 2026 policy supersedes older local-only/no-push instructions. Only authorized workflows or operators can perform hosted release operations.

- Follow the latest explicit human instruction. Plans, repository files and passing checks never authorize the next step; approval for a scoped task covers only that scope.
- Read before work: `docs/operations/POINT1_SOURCE_BOUNDARY_AND_OWNER_ACTION.md`, `docs/operations/BACKEND_ONLY_RELEASE_CUTOVER.md`, `docs/operations/DEPLOYMENT_OWNERSHIP.md`, and `docs/extraction/POINT1_BASELINE.md`. For release credentials and visibility-independent releases, follow `docs/operations/GITHUB_FREE_PRIVATE_RELEASE.md`.
- Backend `main` is the integration branch. Keep `backend-ci-success` as the aggregate and verify actual branch enforcement before relying on it.
- Merging alone never authorizes hosted writes. The routine Test trigger requires an exact owner-authorized merged commit, explicit marker, reviewed Test-only intent and successful CI. Keep it unused until the authorized pilot.

## Ownership and deployment authority

- Backend owns the shared SQL, config, templates, Edge worker source and moderation modules. Web owns Next.js, Vercel, Server Actions, Auth session integration, media HTTP routes and the generated `src/types/database.ts`; Web runtime Supabase keys stay in Web. Admin, iOS and Android are separate repos that consume this backend.
- Web keeps temporary byte-pinned mirrors of the worker cores, entrypoints, `deno.json` files, Auth templates, four moderation modules and `config.toml`; Web CI materializes Backend source at the reviewed pin in Web’s materializer. Do not restore duplicate SQL to Web and do not blindly delete Web's `supabase/`. `process-email-outbox-s1-capture` is Test-only, excluded from Backend, and must not reach Production.
- The existing workflow supports automated routine delivery of reviewed exact-main candidates; exceptional dispatch/recovery paths remain restricted. Preserve exact-commit CI, successful Test deployment and the named repository credentials. Keep repository and workflow access owner-controlled; feature-branch handoff uses existing authorized credentials only and does not expand permissions or hosted-release authority. The release runbook supersedes historical GitHub Environment approval instructions. Inventory any remaining external privileged writers before claiming exclusive hosted authority.
- Do not request or disclose old token values. Do not revoke Web runtime keys. Two repo-level Actions secrets hold project-scoped PATs; `backend-scoped-token-check.yml` is a manual, read-only check restricted to the owner on `main`. Never run or modify it without the owner. It proves read isolation only, not release authority.

## Environments and migrations

| Environment | Project ref | Historical baseline (18 October 2026; not current ledger) |
|---|---|---|
| Production (FairSwapProd, PG 17.6) | `kriuhwppxgxsyyrbjsau` | 52 = 45 baseline + 7 forward-only (final `20261017205807`) |
| Test (FairSwapTest) | `wpppxlnbzqynvhpeuavd` | 61 = 58 source + 3 Test-only |
| This repo `supabase/migrations/` | n/a | 58, immutable |

- The 58 files are immutable: names, order and exact bytes, pinned by `docs/extraction/MIGRATION_MANIFEST.sha256` (digest `eb2dfee7…1dd`). Do not edit, rename, add, remove or reorder them; CI fails if you do. New database work is a new, separately approved, forward-only, environment-specific migration, tested on Test first.
- **Never run `supabase db push` (or any apply) from the raw 58-file directory against Production or Test.** The historical October Production release was built from an isolated workspace of the 45 baseline files plus 7 forward files renamed to CLI-issued versions and checked against `releases/production/category-foundation-v1/forward-migration-plan.json` and the receipt `production-deployment-20261018.json` (authoritative for that historical release only; the plan and `manifest.json` carry historical statuses). Verify with `node scripts/release/verify-production-52-baseline.mjs <absolute isolated workspace>` (no SQL, no network; refuses the Backend root).
- Test-only and never for Production: `enable_test_*` migrations (two-wheeler, car, property, family submission), `20261011092234_test_family_submission_v1`, `20261012120000_post_ad_current_base_compatibility` (source-review proposal, not applied), `20261010214201_staff_listing_review_context`, and everything under `releases/test-only/` (those are receipts, not auto-run migrations). Production's finalizer intentionally differs from Test's; never copy the Test function to Production.
- Historical category rollout snapshots are not current flag evidence. Preserve publication guards; do not activate categories or flip `releaseGates` without explicit authorization.
- Production changes require isolated environment-specific history, reviewed forward-only candidates, applicable recovery prerequisites, compatibility and negative tests in CI, safe target-specific migration execution, successful Test deployment and the rollback or forward-fix procedure. Separate routine hosted functional and post-deployment verification is not part of the target policy. The historical 52-version receipt applies to its recorded release.
- New migrations follow the existing hardening header: `begin; set local lock_timeout='5s'; set local statement_timeout='30s';`.
- No hosted SQL, migration, reset, Auth, Storage, Vault, worker-activation or deployment operation without explicit authorization. Never query or change hosted config (including the moderation switch) as part of repository work.

## SQL conventions and invariants (do not break)

- Only `public` is API-exposed; `app_security` is private. New table: `ENABLE ROW LEVEL SECURITY` (use `FORCE` where the neighbors do), `REVOKE ALL … FROM PUBLIC, anon, authenticated`, then explicit minimal (often column-level) grants. Append-only evidence tables (for example `listing_moderation_results`) keep UPDATE/DELETE revoked.
- New function recipe: logic in `app_security.impl_*` as `SECURITY DEFINER SET search_path=''`; a thin `public.<name>` `SECURITY INVOKER SET search_path=''` wrapper for client calls (wrapper params unprefixed, impl params `p_`); `REVOKE ALL FROM PUBLIC` (and anon where non-public) then an explicit `GRANT`; fully qualified names (`pg_catalog.clock_timestamp()`, `public.*`). Staff functions check `app_security.is_active_staff_aal2(role)` inside the body (active account, JWT `aal2`, staff role; `administrator` satisfies every role).
- Preserve RPC names, parameter names, overloads (both `seller_submit_listing` overloads), result shapes, error codes (`PT409 MODERATION_REVIEW_CONFLICT`, `0A000 DEPRECATED_RPC`, `42501`, `POLICY_ACCEPTANCE_REQUIRED:`, `LISTING_MEDIA_NOT_EDITABLE:`), grants, RLS and triggers. Web, iOS, Android and Admin depend on them. Do not re-grant `public.moderate_listing` or `app_security.impl_moderate_listing` to clients, and do not re-grant staff location functions to anon. Keep `listings_insert_policy` (active account, policy accepted, category eligible) and the minimal listings column grants.
- Listing statuses: `draft, pending_review, active, reserved, sold, rejected, paused, expired, removed`. Review-visible edits bump `revision` and invalidate moderator tokens; lock order is listing row, then media; `moderate_listing_reviewed` takes `FOR UPDATE` and rejects stale revision or status; moderators cannot review their own listings.
- Moderation queue: one active request per listing, lease tokens, generation ids, append-only results. The finalizer requires ruleset `prototype_v0.1.1` and scope `title_description`, and must never auto-approve when the kill switch is off or missing. Dispatch triggers and cron must never raise or roll back the transaction.
- Secrets: the moderation worker secret lives only in Vault and is verified by the service-role-only RPC `verify_moderation_worker_secret`; never put secrets in Edge env, `cron.job` text or source. The email worker secret is also an Edge env var (`EMAIL_WORKER_SECRET`). Storage buckets stay private; clients get no direct access to `listing_moderation_*`, `email_outbox` or `app_system_settings`.
- Both Edge Functions use the service-role key with `verify_jwt=false`; safety rests on the worker secret, SQL grants and the kill switch. Keep the order: format check, config check, Vault verification (fail closed), then claim.

## Moderation status

- V1 is live: three regex rules (prohibited wording, shortened link, payment-before-viewing) on title and description only. It does not detect Hindi/Hinglish scams and does no image moderation.
- `app_system_settings.moderation_automation_enabled` defaults to `'false'` in migrations and CI asserts `false` on the local database. Per owner-confirmed 17–18 Oct 2026 receipts it is intentionally **ON** in hosted Test and Production. Do not toggle it or assume either state; the Vault copy can only veto.
- V2 (`docs/moderation/MODERATION_V2_CONTRACT.md`, policy `fairswap_moderation_v2.0.0`) is **design only**. It does not authorize implementation, SQL, provider calls or rollout. Do not add OpenAI calls or new approval logic.
- Changes to `src/lib/moderation/*` affect the Edge worker and the Web mirror. Rule IDs, ruleset version and scope are asserted by tests and the DB finalizer; bump them only in coordination with the DB.

## Commands and CI

Node `>=24.15.0 <25` (CI uses 24.15.0), pnpm 10.12.1 via corepack, exact dependency pins checked against `scripts/ci/toolchain.json`.

```bash
corepack pnpm install --frozen-lockfile --ignore-scripts --engine-strict
corepack pnpm verify:migrations   # 58 files match the manifest exactly
corepack pnpm typecheck           # tsc --noEmit over configured sources and test directories
corepack pnpm test:unit           # discover unit tests with network blocked
```

The stable aggregate is `backend-ci-success`. Quality and unit verification, the native PG17 suites and applicable Docker PG15 jobs execute independently. The `changes` classifier permits PG15 skips only for proven allowlisted prose edits. Existing compatibility contexts continue to be required by the aggregate.

- Vitest discovers `src/__tests__/**/*.test.ts` and `tests/unit/**/*.test.ts`. Strict typechecking includes both directories. The report verifier checks every discovered file, assertion totals, and zero failures or skips. The network-blocking setup remains byte-pinned by the toolchain and verifier. Tests use mocked clients with no hosted environment variables.
- Keep exact-commit `backend-ci-success`. `scripts/ci/reuse-pr.mjs` authenticates full passing PR evidence for the same reviewed tree and inputs; missing or changed proof triggers full applicable CI. Live reuse is proven by #203. The existing reusable release workflow implements the reviewed automatic path and restricted exceptional recovery. #421 and #203 are closed after successful Test/Production delivery. Delivery tests grant no unrelated hosted authority.
- Adding a pgTAP file or changing a plan count requires updating `requiredSuites` in `scripts/ci/verify-db-results.mjs` (9 suites, 270 assertions). `schema_email_outbox.test.sql` is deliberately excluded (its standalone run FAILED: 34 planned, 32 authored, 31 emitted); do not call it passing.
- `scripts/ci/run-local-db.sh` needs native Linux amd64, Docker 28+, and `sudo iptables`/`nsenter`. Run it only on a disposable machine, never on Windows, Docker Desktop or a laptop. It never uses `--linked`, `--db-url` or `--project-ref`.
- The CTO or integration owner exclusively edits `package.json`, `pnpm-lock.yaml`, `vitest.config.*`, `tsconfig.json`, `supabase/config.toml` and CI workflows unless you are explicitly told otherwise.
- Not tested anywhere in this repo: Edge entrypoints and the Deno runtime, the real Resend path, and hosted Vault auth.

## Code conventions

- ESM, TypeScript strict, zod 3.24.x. Parse every external boundary (config, payloads, claimed jobs, RPC results) with `safeParse` and fail closed with generic messages. Imports are extensionless relative paths, plus `@/` in tests. Edge entrypoints use a `declare const Deno` shim and guard `Deno.serve`.
- Moderation evaluator is pure: no network or DB. `checker.ts` calls rules through the `rulesModule` namespace so `vi.spyOn` works; do not switch to direct named imports. Flags carry only rule id, field and a fixed reason, never raw text, URLs or PII.
- Email worker (`supabase/functions/_shared/email-outbox-worker.ts`): auth by `x-email-worker-secret` or Bearer (plain `===` comparison); RPC `data === true` is required or the run returns 500; backoff 60/300/900/3600/7200 s, max 5 attempts; Resend `Idempotency-Key` per job. Preserve outbox deduplication, idempotency, lease recovery and cron contracts.

## Safety and evidence

- Never expose credentials, tokens, private user data or backup contents. Use credential-free remote URLs. Do not commit `.env*` (ignored), keys, dumps or `artifacts/`.
- Do not modify Web, Admin, iOS or Android from Backend work unless explicitly authorized; preserve existing work in other checkouts.
- Report exact changed files, branch/base, commands and actual results. Separate source inspection, local verification and hosted acceptance. Use PASS only for checks that ran; otherwise NOT RUN, BLOCKED or UNVERIFIED. Web/iOS/Android/Admin compatibility with this backend is owner-reported, not an executed cross-platform test.

## Standard delivery policy (4 December 2026)
- Implementation → required automated CI and security checks → successful Test/Staging deployment → Production deployment. Production is included by default; separate owner approval or staging-only delivery applies only when explicitly requested in chat.
- No additional routine hosted functional/E2E tests, test-account credentials, owner staging testing or separate post-deployment health/migration verification. Deployment execution must succeed before dependent promotion. Keep required CI, application security, exact source, safe migration execution, environment isolation and rollback intact.
- Preserve the existing proven CI architecture. Use authorized workflows and existing credentials; coding agents never perform hosted deployments. Do not invent missing staging mappings or platform release permissions. The policy is the intended process; existing executable enforcement remains until reviewed replacements pass required CI. Do not bypass still-enforced gates or claim unexecuted tests passed.
