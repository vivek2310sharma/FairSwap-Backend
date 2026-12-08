# Backend release authority and scoped Chat V2 exception

> **Operational update — 7 December 2026:** [#203](https://github.com/vivek2310sharma/FairSwap-Backend/issues/203) is closed. Trusted Web/Backend CI uses AWS CodeBuild with GitHub-hosted fallback, exact-commit aggregate gates and authenticated equivalent-PR evidence reuse. The existing reusable release workflow now supports automatic coordinated delivery of reviewed registered candidates; [Saved Searches V1](https://github.com/vivek2310sharma/FairSwap-Web/issues/438) was delivered to both environments ([successful automatic release, attempt 3](https://github.com/vivek2310sharma/FairSwap-Backend/actions/runs/47889998604)). Recovery was required; do not claim first-attempt success or unrestricted hosted authority. [Upload-session rotation/recovery #421](https://github.com/vivek2310sharma/FairSwap-Web/issues/421) is delivered and closed. Backend precedes dependent Web in each environment; unrelated app-only changes omit Backend delivery. Preserve scoped credentials, authenticated receipt checks where required by existing execution, historical migration integrity and safe retry/concurrency. Current source and target ledger, not old receipts, govern execution. Saved searches are owner-private, bounded to 50 per account, with no alerts or native/Admin feature implied.
>
> **Current delivery policy:** Implementation → required automated CI/security checks → successful Test/Staging deployment → Production deployment. Production is included by default unless the owner explicitly limits the task. Coding agents implement, test, commit and push dedicated task feature branches; ChatGPT owns review, PRs, CI management, merges and releases; authorized workflows deploy. See the owner-approved 8 December 2026 rules in AGENTS.md. No routine owner dispatch/approval, hosted functional acceptance, test-account credentials, manual testing or separate post-deployment checks. Preserve required CI, exact candidate integrity, environment isolation, migration safety, exceptional recovery/activation restrictions and provider controls. Stop dependent delivery on actual failure. Do not invent missing release mappings or bypass existing enforcement.
>
> Earlier dated evidence and task-specific instructions below retain their original scope; conflicting old routine approval, dispatch, hosted acceptance or ownership-transition language is superseded. Existing exceptional technical safety checks remain enforced.


The Chat foundation is recorded in both project ledgers in the 31 October 2026
[snapshot](../../releases/candidates/fsw-sec-003/history-snapshot.json). The
procedure below is historical. See the [private release cutover](GITHUB_FREE_PRIVATE_RELEASE.md)
for active workflows and credential configuration.

## Scoped authorization — 28 October 2026

The owner authorizes the Chat V2 foundation release using existing Supabase
credentials, multiple deploy tools and no backups, in FairSwapTest then FairSwapProd.
This authorization supersedes older exclusive-transfer, token-retirement, backup,
manual-attestation and owner-staging-testing prerequisites for this release only.
It does not claim old credentials are revoked, privileged writers are retired or
exclusive Backend authority has transferred. Broader ownership cutover remains
unverified; keep necessary Web runtime keys and existing CI/environment protections.
No hosted deployment, GitHub administration, commit or push occurred in preparation.

Coding agents may create, commit and push dedicated task branches under AGENTS.md; ChatGPT owns PRs, merges, CI and hosted orchestration. The one-dispatch
workflow is prepared locally, not installed or dispatched by this task. All existing
branch checks, including backend-ci-success and chat-inbox-native-pg17 (now a job inside
`backend-ci.yml`, same check name), remain required.
FairSwapTest and FairSwapProd retain their separate owner approval protections.
No manual/exploratory testing or owner testing before deployment is required.

## Chat V2 deployment contract

Use the reviewed main source SHA and bundle digest. A single deploy dispatch runs
automatic native PG17/CLI checks, Test deployment/postflight, validates its immutable
same-run/attempt receipt, then Production deployment/postflight. No preliminary
failing audit, manually prepared comment/JSON, manual ledger update or success-path
rerun. Existing credentials and environment names are retained. Current Test and
Production histories are captured independently at runtime, never inferred from
historical migration counts or copied between projects.

No new SQL migrations; reviewed foundation source 20261025204922 is unchanged.
Use isolated authentic CLI-fetched history plus the single guarded candidate,
exact ledger/identity/dependency guards, atomic CLI-managed history, RLS/catalog
checks and automatic postflight. Never apply the mixed raw historical directory,
fabricate/repair ledger entries or erase additive history. Existing candidate state
or discrepancies stop the workflow for protected automated recovery.

All five new database Chat flags and Web Chat remain OFF. No scheduler or worker
activation. Production verification checks the approved source/bundle/run/attempt,
PG17, unchanged prior history, CLI candidate history/execution marker, expected
RLS/grants/catalog and OFF evidence in the successful automated receipt.
Hosted acceptance remains NOT RUN until the protected workflow executes.

Add required CHAT_DB_POOLER_HOST independently to FairSwapTest and FairSwapProd,
using each project's raw Session pooler hostname. Both clients use port 5432,
postgres.<expected-project-ref> and verified TLS; retain existing passwords.
Retain CHAT_INBOX_RELEASE_ENABLED,
CHAT_INBOX_ENVIRONMENT_ENABLED and CHAT_WEB_FLAG_OFF_CONFIRMED; remove obsolete
CHAT_APPROVED_LEDGER_JSON, CHAT_RELEASE_ADMIN_ATTESTATION_JSON and
CHAT_BACKEND_AUTHORITY_RECEIPT. Retain environment-only CHAT_DATABASE_PASSWORD and
CHAT_RELEASE_AUDIT_TOKEN. The GitHub audit token must expose complete protection
metadata, including bypass lists; unavailable evidence fails closed.

Rollback: disable Chat flags, git revert/restore previous deployment; retain additive
schema, messages and migration history, never erase additive history.

See [protected release procedure](../../releases/candidates/chat-v2-inbox-only/PROTECTED_RELEASE.md)
and [automatic protection audit](../../releases/candidates/chat-v2-inbox-only/ADMIN_ATTESTATION.md).

Owner-reported history difference: FairSwapTest includes DigiLocker version
20261028091220; FairSwapProd does not. Runtime capture uses each target independently
and preserves that difference; this task did not query either hosted ledger.
