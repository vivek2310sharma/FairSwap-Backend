# Moderation V2 Retirement (`moderation-v2-retirement-v1`)

Single scoped forward migration: `20261201120000_retire_moderation_v2.sql` (SHA-256: `7ac36f31148a6f083daceb596e62725798dd2b3ea32ac3fa80b5dd9612c980c1`, statements SHA-256: `eb2c6815a5080e7ff3535043c003229bbb5b733ee3d2f7ac66660a7ff8ee84a2`).

## Scope & Behaviour
- **Fail-closed preconditions:** Verifies `moderation_v2_enabled = 'false'`, `moderation_v2_mode = 'disabled'`, 0 approved policies in `app_moderation_v2.policy_registry`, active V1 moderation triggers (`trg_listing_moderation_enqueue`, `trg_moderation_request_immediate_dispatch`), valid `moderation_automation_enabled`, and zero remaining `cron.job`, `pg_proc`, `pg_policy`, or `pg_depend` references to `app_moderation_v2` or the three public V2 input wrappers.
- **Shared-table V2 triggers:** Verifies that non-internal triggers owned by `app_moderation_v2` on shared tables match only the five audited Test triggers (`zzzy_p3_capture_actor` / `zzzz_p3_registry_guard` on `public.listings` and `public.listing_media`, `aaa_p3_exclude_v1` on `public.listing_moderation_requests`) with count `5` (Test) or `0` (Production), and disables any enabled ones.
- **Safe return to V1 moderation:** Re-enqueues any V2-protected `pending_review` listings lacking an active V1 `listing_moderation_requests` row (`pending`/`claimed`/`retry`) as `'pending'` in V1. Never automatically approves or publishes any listing.
- **Public RPC retirement:** Drops `public.claim_moderation_v2_input(text, text, integer)`, `public.heartbeat_moderation_v2_input(text, uuid, uuid, text, integer)`, and `public.finalize_moderation_v2_input(text, uuid, uuid, text, jsonb)` with `RESTRICT`.
- **Preservation:** Preserves all `app_moderation_v2` tables and historical rows (`requests`, `seal_bundles`, `seal_objects`, `input_claims`, `input_results`), `app_system_settings`, V1 moderation, and active IDV (`trg_identity_gate`), consent withdrawal, and revocation infrastructure.

## Rollback / Forward-Fix
Any error rolls back the transaction atomically. If a forward fix is needed after commit, restore the three `public.*_moderation_v2_input` wrappers from `supabase/forward-migrations/moderation-v2/20261019102255_moderation_v2_input_lease.sql` and, in Test, re-enable the five triggers if required.
