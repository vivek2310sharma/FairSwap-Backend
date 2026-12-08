# GitHub Free Backend releases (public or private)

> **Operational update — 7 December 2026:** [#203](https://github.com/vivek2310sharma/FairSwap-Backend/issues/203) is closed. Trusted Web/Backend CI uses AWS CodeBuild with GitHub-hosted fallback, exact-commit aggregate gates and authenticated equivalent-PR evidence reuse. The existing reusable release workflow now supports automatic coordinated delivery of reviewed registered candidates; [Saved Searches V1](https://github.com/vivek2310sharma/FairSwap-Web/issues/438) was delivered to both environments ([successful automatic release, attempt 3](https://github.com/vivek2310sharma/FairSwap-Backend/actions/runs/47889998604)). Recovery was required; do not claim first-attempt success or unrestricted hosted authority. [Upload-session rotation/recovery #421](https://github.com/vivek2310sharma/FairSwap-Web/issues/421) is delivered and closed. Backend precedes dependent Web in each environment; unrelated app-only changes omit Backend delivery. Preserve scoped credentials, authenticated receipt checks where required by existing execution, historical migration integrity and safe retry/concurrency. Current source and target ledger, not old receipts, govern execution. Saved searches are owner-private, bounded to 50 per account, with no alerts or native/Admin feature implied.
>
> **Current delivery policy:** Implementation → required automated CI/security checks → successful Test/Staging deployment → Production deployment. Production is included by default unless the owner explicitly limits the task. Coding agents implement, test, commit and push dedicated task feature branches; ChatGPT owns review, PRs, CI management, merges and releases; authorized workflows deploy. See the owner-approved 8 December 2026 rules in AGENTS.md. No routine owner dispatch/approval, hosted functional acceptance, test-account credentials, manual testing or separate post-deployment checks. Preserve required CI, exact candidate integrity, environment isolation, migration safety, exceptional recovery/activation restrictions and provider controls. Stop dependent delivery on actual failure. Do not invent missing release mappings or bypass existing enforcement.
>
> Earlier dated evidence and task-specific instructions below retain their original scope; conflicting old routine approval, dispatch, hosted acceptance or ownership-transition language is superseded. Existing exceptional technical safety checks remain enforced.


Owner decision, 29 November 2026: retain public repository visibility; visibility
is not a release prerequisite. The owner reviews the exact Backend main commit
and dispatches the manual release. The active migration workflow requires the
canonical repository, main, the owner as both original and rerun actor, and the
reviewed SHA. It requires successful push CI for that SHA and candidate-specific
Test evidence before Production. Repository secrets rely on owner-only write
access to branches and workflows. Keep privileged releases manual, never pass
credentials to untrusted PR code, and publish only sanitized release receipts.
Review Apps, deploy keys, machine credentials and any workflow that runs code
from a contributor before placing credentials. Existing named repository secrets
work independently of visibility; do not rely on GitHub Environment protections
that may be unavailable on a GitHub Free private repository.
[GitHub Environment availability](https://docs.github.com/en/actions/how-tos/deploy/configure-and-manage-deployments/manage-environments)

## #203 delivery validation

**Engineering delivery update — 3 December 2026 ([#203](https://github.com/vivek2310sharma/FairSwap-Backend/issues/203)):** Backend CI runs applicable independent unit and database checks, with authenticated equivalent-PR evidence reuse proven on `main`. The `backend-ci-success` exact-commit aggregate and full fallback remain. The existing protected release path remains authorized for approved candidates. The narrow routine Test migration path is implemented with reviewed Test-only intent, target ledger evidence, checksum derivation, pinned disposable rehearsal, target default privileges and security checks; hosted execution is unverified and awaits a genuine authorized migration pilot. Protected same-run Test artifact authentication is implemented; automatic coordinated Web/Production promotion is incomplete. Do not invent a migration or bypass existing authority. Historical receipts are not current ledger counts or permission to replay releases.

`migration-delivery.mjs` and `routine-test-delivery.mjs` hold the scoped logic. `reusable-supabase-release.yml` retains the protected release route, with canonical same-run Test artifact identity authentication before download and existing receipt integrity/postflight gates. Artifact API compatibility was checked against a historical genuine release; execution of the new gate is pending. Before enabling automatic Production, verify branch enforcement, Vercel deployment checks, scoped cross-repo authority, environment mappings, serialization and recovery. No provider settings or credentials were changed by #203. Recovery uses the previous compatible Web build or a separately reviewed forward migration. Do not repair the ledger or automatically reverse applied SQL.

## Credential and configuration migration

All repository entries below go in **FairSwap-Backend Actions** irrespective of
visibility. Test means FairSwapTest (`wpppxlnbzqynvhpeuavd`). Prod means FairSwapProd
(`kriuhwppxgxsyyrbjsau`). The table lists names from source. Hosted settings and
credential availability were unverified during patch preparation.

| Existing name and location | Proposed name and location | Scope and required configuration |
| --- | --- | --- |
| `FAIRSWAP_TEST_SUPABASE_ACCESS_TOKEN`, repository secret | Same | Reuse the Test project-scoped PAT. Project Settings, API Keys, and API Key Secrets Read for CLI link. |
| `FAIRSWAP_PROD_SUPABASE_ACCESS_TOKEN`, repository secret | Same | Reuse the Prod project-scoped PAT. Same project permissions as Test. The existing DigiLocker parity path also requires Edge Functions Read-write and Edge Function Secrets Read in Prod. |
| `CHAT_DATABASE_PASSWORD`, Test Environment secret | `FAIRSWAP_TEST_DB_PASSWORD`, repository secret | Test database migration login for `postgres.<Test ref>`. |
| `CHAT_DATABASE_PASSWORD`, Prod Environment secret | `FAIRSWAP_PROD_DB_PASSWORD`, repository secret | Prod database migration login for `postgres.<Prod ref>`. |
| `CHAT_DB_SSL_ROOT_CERT_PEM`, Test Environment secret | `FAIRSWAP_TEST_DB_SSL_ROOT_CERT_PEM`, repository secret | Test project's trusted CA certificate PEM for verified TLS. |
| `CHAT_DB_SSL_ROOT_CERT_PEM`, Prod Environment secret | `FAIRSWAP_PROD_DB_SSL_ROOT_CERT_PEM`, repository secret | Prod project's trusted CA certificate PEM for verified TLS. |
| `CHAT_DB_POOLER_HOST`, Test Environment variable | `FAIRSWAP_TEST_DB_POOLER_HOST`, repository variable | Test Session pooler raw hostname from the project connection settings. The workflow fixes port 5432 and verifies TLS. |
| `CHAT_DB_POOLER_HOST`, Prod Environment variable | `FAIRSWAP_PROD_DB_POOLER_HOST`, repository variable | Prod Session pooler raw hostname from the project connection settings. The workflow fixes port 5432 and verifies TLS. |
| `CHAT_RELEASE_AUDIT_TOKEN`, referenced in protected Environments and reusable evidence steps | `FAIRSWAP_WEB_EVIDENCE_TOKEN`, repository secret | Fine-grained credential for **FairSwap-Web only**, with Actions Read, Contents Read and Deployments Read for the existing cross-repo evidence checks. Reuse an existing credential only if it already has this scope. Retire Backend administration audit access after checking consumers. |
| Automatic `GITHUB_TOKEN` | Same automatic token | Backend Actions Read and Contents Read for exact-commit CI, source and Backend receipts. No stored credential. |
| `FSW_SEC_003_RELEASE_ENABLED`, `FSW_AUTHORITY_PUBLIC_KEY_PEM`, `FSW_SEC_003_PRELAUNCH_AUTHORITY_DEFERRED`, `CHAT_INBOX_RELEASE_ENABLED`, `CHAT_INBOX_ENVIRONMENT_ENABLED`, `CHAT_WEB_FLAG_OFF_CONFIRMED` | Retire from active release configuration | Historical workflow settings. Preserve receipts and existing application flags. |
| `AZURE_CLIENT_ID`, `AZURE_TENANT_ID`, `AZURE_SUBSCRIPTION_ID`, `OPENAI_API_KEY`, `AZURE_MODERATION_SECRET` | No migration | Inactive Azure workflow. Preserve cloud configuration. |
| `GCP_PROJECT_ID`, `GCP_SERVICE_ACCOUNT`, `GCP_WORKLOAD_IDENTITY_PROVIDER`, `GOOGLE_CLOUD_MODERATION_SECRET`, unscoped `SUPABASE_ACCESS_TOKEN` | No migration | Inactive Google workflow. Preserve cloud configuration. |
| `FAIRSWAP_TEST_SERVICE_ROLE_KEY`, `SUPABASE_TEST_SERVICE_ROLE_KEY` | Only `FAIRSWAP_TEST_SERVICE_ROLE_KEY` referenced by inactive Google workflow | Test-only legacy scan key. Leave unprovisioned for this cutover. |
| `FAIRSWAP_PROD_SERVICE_ROLE_KEY`, `SUPABASE_PROD_SERVICE_ROLE_KEY` | Only `FAIRSWAP_PROD_SERVICE_ROLE_KEY` referenced by inactive Google workflow | Prod-only legacy scan key. Leave unprovisioned for this cutover. |
| `SUPABASE_SERVICE_ROLE_KEY`, `SUPABASE_SERVICE_KEY` | Remove Google workflow fallback references | Leave application runtime keys in their existing stores. |

[Supabase scoped PAT permissions](https://supabase.com/docs/guides/platform/personal-access-tokens)

## Cutover order

1. Freeze release dispatches and ensure queued, in-progress and waiting release
   runs are cleared. Confirm owner-only repository write access and inspect
   cross-repository consumers of private source or artifacts. Retain release
   receipts and source revisions needed for audit.
2. Keep the owner-selected repository visibility. Confirm scoped evidence
   credentials can read the relevant repositories and preserve Contents-read
   access to pinned Backend source. Keep releases frozen until configuration
   and reviewed workflow code are in place.
3. Install the reviewed Backend changes and the exact repository entries in the
   table. Use the owner's secure credential source or reissue a scoped credential
   when necessary. Verify names and scopes without exposing values. Leave Azure
   and Google disabled. Their original `environment: FairSwapTest` and
   `environment: FairSwapProd` references preserve historical OIDC subject
   configuration. Any future provider activation needs separately reviewed
   federation trust for the actual OIDC subject and audience. Do not widen
   existing trust or assume a main ref subject matches an Environment subject.
   [GitHub OIDC subject claims](https://docs.github.com/en/actions/reference/security/oidc#example-subject-claims)
4. For a separately authorized release, review the SHA and candidate, confirm
   independent CI on that SHA, then use the applicable workflow's automated Test
   and Production sequence. Inspect the Production postflight receipt for the
   source, project, migration and history checks. For candidates requiring a
   separate Production dispatch, supply only the Test run and other evidence
   required by the existing candidate contract.
5. On a cutover failure, freeze dispatches and remove or rotate the newly scoped
   repository credentials as appropriate. Correct configuration without changing
   visibility. Resolve queued or running releases before changing release policy.
   If a migration was attempted, use the candidate's postflight and recovery
   instructions. Preserve migration ledger entries.

## Workflow disposition

ChatGPT independently verified that both FairSwapTest and FairSwapProd record
`20261025204922_chat_v2_inbox_and_safety` and
`20261031110408_fsw_sec_003_public_search_hardening` as applied. The earlier
[31 October migration snapshot](../../releases/candidates/fsw-sec-003/history-snapshot.json)
also records the Chat migration in both projects.

- **Chat V2 inbox release and protection audit** are retired and archived in
  `docs/operations/archived-workflows/`. CI still exercises the retained release
  scripts and bundle inputs inside `backend-ci.yml`.
- **FSW-SEC-003 prelaunch, protected release and evidence audit** are retired and
  archived in the same folder with their bytes unchanged. The audit has no active
  release consumer. Preserve the archived workflows, release logic, receipts and
  security tests. The reusable pipeline still imports the exact-SHA CI and TLS
  certificate helpers. The retired jobs require no credential migration. The
  active pipeline still uses the named project-specific database credentials above.
- **Azure and Google moderation** deployment and Azure CI workflows are archived
  in the same folder; their disabled entry jobs and environment-bound OIDC
  subjects are preserved verbatim and none can run from there.

## Completed standalone release menu entries (29 November 2026)

The migration ledger records all 15 listed versions in both FairSwapTest and FairSwapProd. Their dispatch choices have been retired; this is a menu cleanup only, not a new migration or an assertion of current schema parity. Historical SQL, registry entries, receipts, and release guards remain unchanged. Keep recovery/adoption, Test-only identity experiments, and category activation/deactivation options available until their evidence dependencies are resolved. Future changes require forward-only candidates, not re-running old releases.

- `moderation-analytics-v1`
- `moderation-azure-v1`
- `moderation-switching-v1`
- `moderation-google-cloud-v1`
- `mobile-catalogue-india-v1`
- `listing-validity-365`
- `taxonomy-v2-foundation`
- `taxonomy-v2-catalogue`
- `idv-digilocker-v1`
- `idv-digilocker-oidc-v2`
- `idv-digilocker-prod-parity`
- `account-security-email-v2`
- `canonical-family-chooser-v1`
- `remaining-categories-launch-v1`
- `v3-provider-neutral-activation`

## Backend cleanup v1

The cleanup is a forward-only SQL candidate using the same project-bound
connection as Post Ad and automatic same-run Test receipt verification.
Promote it after Post Ad quality is recorded in both environments. See
[Backend cleanup release and rollback](BACKEND_CLEANUP_V1.md).

## Release menu closeout (1 December 2026)

PR #198 retired the eight installed Accessories, Tablets and Wearables choices,
three Post Ad choices, three Communication Gateway choices, Backend cleanup,
listing moderation worker and the two completed V3 installation batches.
The individual migrations were checked in their intended hosted ledgers;
family photo parity is Test-only. Gateway and moderation worker deployment
verification succeeded in their existing Test-to-Production runs.

The trigger ACL candidate `20261130160000_backend_trigger_acl_v1` is installed
in both environments. [Run 46611802949](https://github.com/vivek2310sharma/FairSwap-Backend/actions/runs/46611802949)
passed verify, Test, Test receipt verification and Production postflight.
Retire `backend-trigger-acl-v1` from the dispatch menu as well. Its original SQL,
registry, same-run receipts, recovery implementation and tests remain intact.

The six remaining choices are V3 Books, Tables & Chairs and goods-batch
activation/deactivation. The default is goods-batch activation, which still
requires the explicit leaf payload, reviewed SHA, digest and existing evidence.
The default target remains Test. Do not treat selecting a choice as approval.
Historical guard inputs and handlers remain for reproducibility; do not replay
completed releases or delete their migration history. Add future reviewed
candidates to the existing reusable workflow and retire their menu choices once
both intended deployments are verified. No new workflow is needed.
