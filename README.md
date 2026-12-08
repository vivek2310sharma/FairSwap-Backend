> **Operational update — 7 December 2026:** [#203](https://github.com/vivek2310sharma/FairSwap-Backend/issues/203) is closed. Trusted Web/Backend CI uses AWS CodeBuild with GitHub-hosted fallback, exact-commit aggregate gates and authenticated equivalent-PR evidence reuse. The existing reusable release workflow now supports automatic coordinated delivery of reviewed registered candidates; [Saved Searches V1](https://github.com/vivek2310sharma/FairSwap-Web/issues/438) was delivered to both environments ([successful automatic release, attempt 3](https://github.com/vivek2310sharma/FairSwap-Backend/actions/runs/47889998604)). Recovery was required; do not claim first-attempt success or unrestricted hosted authority. [Upload-session rotation/recovery #421](https://github.com/vivek2310sharma/FairSwap-Web/issues/421) is delivered and closed. Backend precedes dependent Web in each environment; unrelated app-only changes omit Backend delivery. Preserve scoped credentials, authenticated receipt checks where required by existing execution, historical migration integrity and safe retry/concurrency. Current source and target ledger, not old receipts, govern execution. Saved searches are owner-private, bounded to 50 per account, with no alerts or native/Admin feature implied.
>
> **Current delivery policy:** Implementation → required automated CI/security checks → successful Test/Staging deployment → Production deployment. Production is included by default unless the owner explicitly limits the task. Coding agents implement, test, commit and push dedicated task feature branches; ChatGPT owns review, PRs, CI management, merges and releases; authorized workflows deploy. See the owner-approved 8 December 2026 rules in AGENTS.md. No routine owner dispatch/approval, hosted functional acceptance, test-account credentials, manual testing or separate post-deployment checks. Preserve required CI, exact candidate integrity, environment isolation, migration safety, exceptional recovery/activation restrictions and provider controls. Stop dependent delivery on actual failure. Do not invent missing release mappings or bypass existing enforcement.
>
> Earlier dated evidence and task-specific instructions below retain their original scope; conflicting old routine approval, dispatch, hosted acceptance or ownership-transition language is superseded. Existing exceptional technical safety checks remain enforced.

# FairSwap-Backend

> **Point 1 current ownership (18 October 2026):** This repository is now the canonical **source** for the 58 historical Supabase migrations and 10 pgTAP SQL tests. Web `main` and `staging` removed their tracked duplicates in merged PRs #160 and #159; Web CI reconstructs the pinned Backend source only inside disposable runners. Owner reports existing application/API and listing submission compatibility testing passed. **Exclusive hosted deployment ownership is NOT complete:** the owner reports all four obsolete personal CLI PATs revoked, but other writer access and protected hosted release approval remain unverified; no backend-hosted release workflow was authorized at that historical checkpoint, and read-only project-isolated token checks do not prove deploy permissions. See [Point 1 source boundary and owner action](docs/operations/POINT1_SOURCE_BOUNDARY_AND_OWNER_ACTION.md) and [deployment cutover checkpoint](docs/operations/BACKEND_ONLY_RELEASE_CUTOVER.md). The Stage 1/2 text below is retained as **historical extraction evidence**, not instructions to revert current runtime settings. Hosted listing moderation is intentionally ON in both Test and Production per owner confirmation; do not toggle it. No source cleanup or documentation update authorizes database writes.

> **Historical Production database state (verified 18 October 2026):** FairSwapProd has **52 applied migrations** (45 baseline + 7 pinned hidden-category additions). See the [deployment receipt](releases/production/category-foundation-v1/production-deployment-20261018.json) and [exact forward plan](releases/production/category-foundation-v1/forward-migration-plan.json). Cars, Two-Wheelers and Property remain disabled; existing Goods moderation remains intact. **Do not run raw `supabase db push` from this repository's 58-file migration directory against Production**; it includes Test-only history. The Stage 1A/1B/2A text below is **historical extraction documentation**, not the current Production status or deployment authority.

FairSwap is an India-first classifieds marketplace. This repository is the planned
canonical source for FairSwap's shared Supabase backend.

Supabase remains the backend runtime; no standalone API server is planned here.
The approved immutable source baseline has been copied locally in Stage 1B;
deployment authority has not been transferred from FairSwap-Web.

Production and Test Supabase environments must remain untouched during repository
initialization and extraction. Further implementation requires separate approval.

## Historical Stage 2A status (superseded — not current state)

The repository has one README-only initialization commit on `main`. The local
`chore/backend-extraction-baseline` branch has local checkpoint
`47eabc28253951b733f607c61ed08bfa45e60248` for the accepted Stage 1A/1B baseline.
The subsequent Stage 2A toolchain, five unchanged unit tests, verifier and
documentation changes remain unstaged, uncommitted and unpushed for CTO review.
Database integration, CI migration, Web cleanup, and deployment handoff have not
started.

## Approved extraction baseline

- Source: [vivek2310sharma/FairSwap-Web](https://github.com/vivek2310sharma/FairSwap-Web).
- Approved commit: `9e65bfc42eab9697a0a144ed8546afe8309eaea3`.
- Audited source inventory: 58 historical SQL migrations, 10 pgTAP SQL test files,
  and the two production-baseline Edge Functions `process-email-outbox` and
  `process-listing-moderation`.
- The moderation worker depends on `src/lib/moderation/{checker,contract,rules}.ts`.
- Staging-only `process-email-outbox-s1-capture` is excluded from canonical Backend
  extraction. Do not delete or modify the utility in Web.

Preserve existing RPCs, RLS, triggers, grants, Vault worker authentication,
moderation rules, and Web/iOS/Android/Admin consumer compatibility. Web retains
Next.js application code, authentication integration, media HTTP routes, and
Vercel deployment.

Historical Stage 1 assumption (superseded): the initial baseline planned for
moderation to remain OFF. Both hosted Test and Production moderation switches
are now intentionally **ON** per the owner's verified configuration decision;
never turn them off as part of Point 1. OpenAI moderation and new approval
logic are separate points, not authorized by this source handover.

## Review documents

- [Agent boundaries](AGENTS.md)
- [Point 1 baseline and preservation contracts](docs/extraction/POINT1_BASELINE.md)
- [Canonical migration SHA-256 manifest](docs/extraction/MIGRATION_MANIFEST.sha256)
- [Deployment ownership and future handoff](docs/operations/DEPLOYMENT_OWNERSHIP.md)

Stage 1B copied exactly 58 migrations, 10 pgTAP files, one Supabase configuration,
six Edge/shared-worker files, three Auth templates, and four moderation files.
All 82 destination blob identities and Git clean-filter results match the pinned
source. All 58 migration SHA-256 pairs match both the source and accepted Stage 0
manifest. See the baseline document for static verification evidence and limits.

## Local unit verification

Use Node `>=24.15.0 <25` and pnpm `10.12.1`. Dependencies are exact pins in the
independent Backend manifest and lockfile; no Next.js or browser test stack.

```sh
corepack pnpm install --frozen-lockfile --ignore-scripts --engine-strict
corepack pnpm verify:migrations
corepack pnpm typecheck
corepack pnpm test:unit
```

Stage 2A results on Node 24.15.0: 58 migrations verified, scoped TypeScript passed,
and five unit-test files passed with 93 tests, zero failures/skips/todos. Tests use
fake RPC clients and injected provider transports; the setup blocks real fetch
and socket connections. `envDir: false` prevents automatic environment-file
loading. No hosted initialization, email delivery, or integration suite runs.

TypeScript checks the evaluator/guard, shared worker cores, five tests, setup and
Vitest config. DOM declaration libraries provide the source-compatible Fetch
types; they do not enable jsdom or a browser runtime. Deno entrypoints, SQL/pgTAP,
database behavior, actual Vault authentication and hosted acceptance are not
validated by these unit checks. See the baseline document for exact scope/results.

No deployment authority or credentials are provisioned here. Stop after Stage 2A;
the next stage requires explicit CTO approval.


## HDR-03 Production preparation — 23 October 2026

Read-only live inspection now records 57 Production versions (ending 20261022110410). The older 52-version snapshot above is historical. The [isolated HDR-03 release package](releases/production/hdr-03/README.md) pins this exact ledger and contains one forward-only migration, verification and recovery preflight. It is prepared for review, not installed or approved; Test acceptance, backup/restore proof and complete Production-clone rehearsal remain open. Never deploy the mixed historical source bundle.


## Post Ad quality release candidate (29 November 2026)

Migration `20261129120000_post_ad_quality_release.sql` adds authenticated-owner-only ordinary-goods context readback, conditional power safety, explicit folding applicability, and free-only pet rehoming condition handling. Existing category, identity, moderation, ownership and publication gates remain authoritative. The migration is pinned in the existing reusable release workflow; deploy to Test and verify before Production. The existing disposable V3 database runner executes the original seven regression assertions plus folding and powered-subtype negatives on the actual migrated schema. No unregistered pgTAP suite is claimed as executed; the immutable 58-migration baseline and its separate pgTAP evidence contract are unchanged. Hosted deployment and verification are pending.


### Repository visibility and database releases (29 November 2026)

The owner has chosen to retain public repositories. The manual reusable Supabase release is visibility-independent: canonical repository, owner-only dispatch on main, exact reviewed SHA, successful push CI, scoped credentials, pinned migration, and existing Test/Production evidence checks remain required. See [GitHub Free Backend releases](docs/operations/GITHUB_FREE_PRIVATE_RELEASE.md). This change does not apply any migration or alter credentials.
