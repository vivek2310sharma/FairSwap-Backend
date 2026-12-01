-- Forward-only cleanup for item #26:
-- Drop unused non-locking read RPC public.server_idv_get_pending_revocation_retries(integer),
-- superseded by atomic lease-claiming public.server_idv_claim_revocation_retries(integer, integer).

begin;
set local lock_timeout = '5s';
set local statement_timeout = '30s';

drop function if exists public.server_idv_get_pending_revocation_retries(integer);

commit;
