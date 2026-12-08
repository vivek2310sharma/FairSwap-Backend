-- Forward Migration: OpenAI Moderation 5,000 TPM Budget, Sub-Check Progress & Queue Deferral (#229)
-- Sequenced: 20261208180000_openai_moderation_budget.sql
--
-- Security & Reliability Design:
-- 1. Adds bounded budget deferral tracking & sanitized diagnostics columns on
--    public.listing_moderation_requests.
-- 2. Creates app_security.openai_moderation_budget_state (singleton lock row for atomic
--    cross-worker 60s TPM/RPM window enforcement and global 429/Reset cooldown) and
--    app_security.openai_moderation_budget_ledger (rolling 60s reservation/consumption log).
-- 3. Creates app_security.openai_moderation_subcheck_progress keyed to
--    (request_id, listing_id, listing_revision, generation_id, input_digest, item_key)
--    so completed text/photo sub-checks survive quota deferrals and retries without
--    re-consuming OpenAI tokens, while invalidating stale/edited revisions.
-- 4. Exposes strictly service_role-only SECURITY DEFINER RPCs (via public.* SECURITY INVOKER
--    wrappers with search_path = '') for atomic budget acquisition, completion/cooldown
--    updates, progress load/save, lease renewal, and attempt-preserving queue deferral.
-- 5. Preserves all existing moderation queues, scan receipts, #228 manual approval,
--    Wearables W-AZ-1, India fraud rules, and restricted category gates.

begin;
set local lock_timeout = '5s';
set local statement_timeout = '30s';

-- 1. Extend public.listing_moderation_requests with bounded deferral counter and sanitized diagnostics
alter table public.listing_moderation_requests
  add column if not exists budget_defer_count integer not null default 0,
  add column if not exists last_moderation_error_code text,
  add column if not exists last_moderation_diagnostics jsonb not null default '{}'::jsonb;

-- 2. Global singleton lock & cooldown state for OpenAI /v1/moderations
create table if not exists app_security.openai_moderation_budget_state (
  singleton_id integer primary key check (singleton_id = 1),
  cooldown_until timestamptz,
  last_http_status integer,
  last_error_code text,
  updated_at timestamptz not null default pg_catalog.clock_timestamp()
);

insert into app_security.openai_moderation_budget_state (singleton_id, cooldown_until, last_http_status, last_error_code)
values (1, null, null, null)
on conflict (singleton_id) do nothing;

-- 3. Rolling 60s token & request reservation ledger
create table if not exists app_security.openai_moderation_budget_ledger (
  id uuid primary key default gen_random_uuid(),
  request_id uuid not null references public.listing_moderation_requests(id) on delete cascade,
  estimated_tokens integer not null check (estimated_tokens > 0 and estimated_tokens <= 32768),
  actual_tokens integer check (actual_tokens is null or (actual_tokens >= 0 and actual_tokens <= 32768)),
  request_count integer not null default 1 check (request_count > 0 and request_count <= 20),
  status text not null default 'reserved' check (status in ('reserved', 'succeeded', 'rate_limited', 'failed', 'released')),
  http_status integer,
  error_code text,
  created_at timestamptz not null default pg_catalog.clock_timestamp(),
  completed_at timestamptz
);

create index if not exists idx_openai_budget_ledger_created_at
  on app_security.openai_moderation_budget_ledger (created_at);

-- 4. Per-item OpenAI moderation progress (bound to revision, generation_id, input_digest & item_sha256)
create table if not exists app_security.openai_moderation_subcheck_progress (
  request_id uuid not null references public.listing_moderation_requests(id) on delete cascade,
  listing_id uuid not null references public.listings(id) on delete cascade,
  listing_revision integer not null,
  generation_id uuid not null,
  input_digest text not null check (input_digest ~ '^[a-f0-9]{64}$'),
  item_key text not null check (pg_catalog.length(item_key) between 1 and 128),
  item_type text not null check (item_type in ('combined', 'text', 'image')),
  item_sha256 text not null check (item_sha256 ~ '^[a-f0-9]{64}$'),
  model text not null,
  completed boolean not null default false,
  flagged boolean not null default false,
  flags jsonb not null default '[]'::jsonb,
  diagnostics jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default pg_catalog.clock_timestamp(),
  updated_at timestamptz not null default pg_catalog.clock_timestamp(),
  primary key (request_id, item_key)
);

-- Strict RLS & zero direct table privileges on all internal tables
alter table app_security.openai_moderation_budget_state enable row level security;
alter table app_security.openai_moderation_budget_state force row level security;
revoke all on table app_security.openai_moderation_budget_state from public, anon, authenticated, service_role;

alter table app_security.openai_moderation_budget_ledger enable row level security;
alter table app_security.openai_moderation_budget_ledger force row level security;
revoke all on table app_security.openai_moderation_budget_ledger from public, anon, authenticated, service_role;

alter table app_security.openai_moderation_subcheck_progress enable row level security;
alter table app_security.openai_moderation_subcheck_progress force row level security;
revoke all on table app_security.openai_moderation_subcheck_progress from public, anon, authenticated, service_role;

-- 5. Sanitizer helper (alphanumeric/token only; never echoes secrets, URLs, or listing text)
create or replace function app_security.sanitize_moderation_error_token(
  p_raw text
)
returns text
language sql
immutable
security definer
set search_path = ''
as $$
  select nullif(
    pg_catalog.left(
      pg_catalog.regexp_replace(coalesce(p_raw, ''), '[^A-Za-z0-9_.:-]', '_', 'g'),
      64
    ),
    ''
  );
$$;

revoke all on function app_security.sanitize_moderation_error_token(text) from public, anon, authenticated, service_role;

-- 6. Atomic OpenAI budget acquisition RPC (rolling 60s TPM + RPM + global cooldown)
create or replace function app_security.acquire_openai_moderation_budget(
  p_request_id uuid,
  p_claim_token uuid,
  p_estimated_tokens integer,
  p_request_count integer default 1,
  p_tpm_limit integer default 4000,
  p_rpm_limit integer default 12
)
returns jsonb
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_now timestamptz := pg_catalog.clock_timestamp();
  v_req public.listing_moderation_requests%rowtype;
  v_listing_status public.listing_status_enum;
  v_listing_revision integer;
  v_state app_security.openai_moderation_budget_state%rowtype;
  v_tpm_limit integer := least(greatest(coalesce(p_tpm_limit, 4000), 500), 4500);
  v_rpm_limit integer := least(greatest(coalesce(p_rpm_limit, 12), 1), 30);
  v_used_tokens integer := 0;
  v_used_requests integer := 0;
  v_oldest_at timestamptz;
  v_wait_until timestamptz;
  v_reservation_id uuid;
begin
  if p_estimated_tokens is null or p_estimated_tokens <= 0 or p_estimated_tokens > 32768 then
    raise exception 'INVALID_ESTIMATED_TOKENS';
  end if;
  if p_request_count is null or p_request_count <= 0 or p_request_count > 20 then
    raise exception 'INVALID_REQUEST_COUNT';
  end if;

  select * into v_req
  from public.listing_moderation_requests
  where id = p_request_id
  for update;

  if not found or v_req.status <> 'claimed' or v_req.claim_token is distinct from p_claim_token or v_req.claim_expires_at < v_now then
    raise exception 'CLAIM_NOT_ACTIVE_OR_EXPIRED';
  end if;

  select status, revision into v_listing_status, v_listing_revision
  from public.listings
  where id = v_req.listing_id;

  if not found or v_listing_status <> 'pending_review'::public.listing_status_enum or v_listing_revision <> v_req.listing_revision then
    raise exception 'LISTING_STATE_STALE';
  end if;

  -- Serialize all concurrent Edge Workers on the singleton budget state row
  select * into v_state
  from app_security.openai_moderation_budget_state
  where singleton_id = 1
  for update;

  -- Prune expired rolling window rows (> 120s old)
  delete from app_security.openai_moderation_budget_ledger
  where created_at < v_now - interval '120 seconds';

  select
    coalesce(pg_catalog.sum(coalesce(l.actual_tokens, l.estimated_tokens)), 0)::integer,
    coalesce(pg_catalog.sum(l.request_count), 0)::integer,
    pg_catalog.min(l.created_at)
  into v_used_tokens, v_used_requests, v_oldest_at
  from app_security.openai_moderation_budget_ledger l
  where l.created_at > v_now - interval '60 seconds'
    and l.status <> 'released';

  if v_state.cooldown_until is not null and v_state.cooldown_until > v_now then
    return jsonb_build_object(
      'allowed', false,
      'reason', 'OPENAI_COOLDOWN_ACTIVE',
      'wait_until', v_state.cooldown_until,
      'used_tokens', v_used_tokens,
      'used_requests', v_used_requests,
      'tpm_limit', v_tpm_limit,
      'rpm_limit', v_rpm_limit
    );
  end if;

  if p_estimated_tokens > v_tpm_limit then
    return jsonb_build_object(
      'allowed', false,
      'reason', 'OPENAI_ESTIMATE_EXCEEDS_TPM_CAP',
      'wait_until', null,
      'used_tokens', v_used_tokens,
      'used_requests', v_used_requests,
      'tpm_limit', v_tpm_limit,
      'rpm_limit', v_rpm_limit
    );
  end if;

  if (v_used_tokens + p_estimated_tokens > v_tpm_limit) or (v_used_requests + p_request_count > v_rpm_limit) then
    v_wait_until := greatest(
      coalesce(v_oldest_at + interval '61 seconds', v_now + interval '15 seconds'),
      v_now + interval '5 seconds'
    );
    return jsonb_build_object(
      'allowed', false,
      'reason', case when v_used_requests + p_request_count > v_rpm_limit then 'OPENAI_RPM_BUDGET_EXHAUSTED' else 'OPENAI_TPM_BUDGET_EXHAUSTED' end,
      'wait_until', v_wait_until,
      'used_tokens', v_used_tokens,
      'used_requests', v_used_requests,
      'tpm_limit', v_tpm_limit,
      'rpm_limit', v_rpm_limit
    );
  end if;

  insert into app_security.openai_moderation_budget_ledger (
    request_id, estimated_tokens, request_count, status, created_at
  ) values (
    p_request_id, p_estimated_tokens, p_request_count, 'reserved', v_now
  )
  returning id into v_reservation_id;

  return jsonb_build_object(
    'allowed', true,
    'reservation_id', v_reservation_id,
    'used_tokens', v_used_tokens + p_estimated_tokens,
    'used_requests', v_used_requests + p_request_count,
    'tpm_limit', v_tpm_limit,
    'rpm_limit', v_rpm_limit
  );
end;
$$;

revoke all on function app_security.acquire_openai_moderation_budget(uuid, uuid, integer, integer, integer, integer) from public, anon, authenticated;
grant execute on function app_security.acquire_openai_moderation_budget(uuid, uuid, integer, integer, integer, integer) to service_role;

create or replace function public.acquire_openai_moderation_budget(
  p_request_id uuid,
  p_claim_token uuid,
  p_estimated_tokens integer,
  p_request_count integer default 1,
  p_tpm_limit integer default 4000,
  p_rpm_limit integer default 12
)
returns jsonb
language plpgsql
volatile
security invoker
set search_path = ''
as $$
begin
  return app_security.acquire_openai_moderation_budget(
    p_request_id, p_claim_token, p_estimated_tokens, p_request_count, p_tpm_limit, p_rpm_limit
  );
end;
$$;

revoke all on function public.acquire_openai_moderation_budget(uuid, uuid, integer, integer, integer, integer) from public, anon, authenticated;
grant execute on function public.acquire_openai_moderation_budget(uuid, uuid, integer, integer, integer, integer) to service_role;

-- 7. Complete budget reservation & record global cooldown on 429 / Reset headers
create or replace function app_security.complete_openai_moderation_budget(
  p_reservation_id uuid,
  p_status text,
  p_http_status integer default null,
  p_error_code text default null,
  p_cooldown_seconds integer default null,
  p_actual_tokens integer default null
)
returns jsonb
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_now timestamptz := pg_catalog.clock_timestamp();
  v_safe_error text := app_security.sanitize_moderation_error_token(p_error_code);
  v_cool_secs integer;
  v_new_cooldown timestamptz;
begin
  if p_status not in ('succeeded', 'rate_limited', 'failed', 'released') then
    raise exception 'INVALID_BUDGET_COMPLETION_STATUS';
  end if;

  select cooldown_until into v_new_cooldown
  from app_security.openai_moderation_budget_state
  where singleton_id = 1
  for update;

  update app_security.openai_moderation_budget_ledger
  set status = p_status,
      http_status = p_http_status,
      error_code = v_safe_error,
      actual_tokens = case
        when p_status = 'released' then 0
        when p_actual_tokens is not null then least(greatest(p_actual_tokens, 0), 32768)
        else actual_tokens
      end,
      completed_at = v_now
  where id = p_reservation_id;

  if not found then
    raise exception 'BUDGET_RESERVATION_NOT_FOUND';
  end if;

  if p_status = 'rate_limited' or coalesce(p_cooldown_seconds, 0) > 0 then
    v_cool_secs := least(greatest(coalesce(p_cooldown_seconds, 60), 5), 900);
    v_new_cooldown := greatest(coalesce(v_new_cooldown, v_now), v_now + (v_cool_secs || ' seconds')::interval);
    update app_security.openai_moderation_budget_state
    set cooldown_until = v_new_cooldown,
        last_http_status = p_http_status,
        last_error_code = v_safe_error,
        updated_at = v_now
    where singleton_id = 1;
  elsif p_http_status is not null or v_safe_error is not null then
    update app_security.openai_moderation_budget_state
    set last_http_status = coalesce(p_http_status, last_http_status),
        last_error_code = coalesce(v_safe_error, last_error_code),
        updated_at = v_now
    where singleton_id = 1;
  end if;

  return jsonb_build_object(
    'ok', true,
    'cooldown_until', v_new_cooldown
  );
end;
$$;

revoke all on function app_security.complete_openai_moderation_budget(uuid, text, integer, text, integer, integer) from public, anon, authenticated;
grant execute on function app_security.complete_openai_moderation_budget(uuid, text, integer, text, integer, integer) to service_role;

create or replace function public.complete_openai_moderation_budget(
  p_reservation_id uuid,
  p_status text,
  p_http_status integer default null,
  p_error_code text default null,
  p_cooldown_seconds integer default null,
  p_actual_tokens integer default null
)
returns jsonb
language plpgsql
volatile
security invoker
set search_path = ''
as $$
begin
  return app_security.complete_openai_moderation_budget(
    p_reservation_id, p_status, p_http_status, p_error_code, p_cooldown_seconds, p_actual_tokens
  );
end;
$$;

revoke all on function public.complete_openai_moderation_budget(uuid, text, integer, text, integer, integer) from public, anon, authenticated;
grant execute on function public.complete_openai_moderation_budget(uuid, text, integer, text, integer, integer) to service_role;

-- 8. Load persisted sub-check progress bound strictly to claim, revision, generation & input_digest
create or replace function app_security.load_openai_moderation_progress(
  p_request_id uuid,
  p_claim_token uuid,
  p_listing_revision integer,
  p_generation_id uuid,
  p_input_digest text
)
returns jsonb
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_now timestamptz := pg_catalog.clock_timestamp();
  v_req public.listing_moderation_requests%rowtype;
  v_listing_status public.listing_status_enum;
  v_listing_revision integer;
  v_items jsonb;
begin
  if p_input_digest is null or p_input_digest !~ '^[a-f0-9]{64}$' then
    raise exception 'INVALID_INPUT_DIGEST';
  end if;

  select * into v_req
  from public.listing_moderation_requests
  where id = p_request_id
  for update;

  if not found or v_req.status <> 'claimed' or v_req.claim_token is distinct from p_claim_token or v_req.claim_expires_at < v_now then
    raise exception 'CLAIM_NOT_ACTIVE_OR_EXPIRED';
  end if;

  if v_req.listing_revision <> p_listing_revision or v_req.generation_id <> p_generation_id then
    raise exception 'REVISION_OR_GENERATION_MISMATCH';
  end if;

  select status, revision into v_listing_status, v_listing_revision
  from public.listings
  where id = v_req.listing_id;

  if not found or v_listing_status <> 'pending_review'::public.listing_status_enum or v_listing_revision <> v_req.listing_revision then
    raise exception 'LISTING_STATE_STALE';
  end if;

  -- Purge any stale progress rows that do not match this exact revision, generation & input_digest
  delete from app_security.openai_moderation_subcheck_progress
  where request_id = p_request_id
    and (
      listing_id is distinct from v_req.listing_id
      or listing_revision is distinct from v_req.listing_revision
      or generation_id is distinct from v_req.generation_id
      or input_digest is distinct from p_input_digest
    );

  select coalesce(
    pg_catalog.jsonb_agg(
      jsonb_build_object(
        'item_key', p.item_key,
        'item_type', p.item_type,
        'item_sha256', p.item_sha256,
        'model', p.model,
        'completed', p.completed,
        'flagged', p.flagged,
        'flags', p.flags,
        'diagnostics', p.diagnostics
      )
      order by p.item_key
    ),
    '[]'::jsonb
  )
  into v_items
  from app_security.openai_moderation_subcheck_progress p
  where p.request_id = p_request_id
    and p.listing_id = v_req.listing_id
    and p.listing_revision = v_req.listing_revision
    and p.generation_id = v_req.generation_id
    and p.input_digest = p_input_digest;

  return jsonb_build_object(
    'items', v_items,
    'budget_defer_count', v_req.budget_defer_count
  );
end;
$$;

revoke all on function app_security.load_openai_moderation_progress(uuid, uuid, integer, uuid, text) from public, anon, authenticated;
grant execute on function app_security.load_openai_moderation_progress(uuid, uuid, integer, uuid, text) to service_role;

create or replace function public.load_openai_moderation_progress(
  p_request_id uuid,
  p_claim_token uuid,
  p_listing_revision integer,
  p_generation_id uuid,
  p_input_digest text
)
returns jsonb
language plpgsql
volatile
security invoker
set search_path = ''
as $$
begin
  return app_security.load_openai_moderation_progress(
    p_request_id, p_claim_token, p_listing_revision, p_generation_id, p_input_digest
  );
end;
$$;

revoke all on function public.load_openai_moderation_progress(uuid, uuid, integer, uuid, text) from public, anon, authenticated;
grant execute on function public.load_openai_moderation_progress(uuid, uuid, integer, uuid, text) to service_role;

-- 9. Persist individual completed sub-check progress (never loses prior flags)
create or replace function app_security.save_openai_moderation_subcheck(
  p_request_id uuid,
  p_claim_token uuid,
  p_listing_revision integer,
  p_generation_id uuid,
  p_input_digest text,
  p_item_key text,
  p_item_type text,
  p_item_sha256 text,
  p_model text,
  p_completed boolean,
  p_flagged boolean,
  p_flags jsonb default '[]'::jsonb,
  p_diagnostics jsonb default '{}'::jsonb
)
returns jsonb
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_now timestamptz := pg_catalog.clock_timestamp();
  v_req public.listing_moderation_requests%rowtype;
  v_listing_status public.listing_status_enum;
  v_listing_revision integer;
begin
  if p_input_digest is null or p_input_digest !~ '^[a-f0-9]{64}$' then
    raise exception 'INVALID_INPUT_DIGEST';
  end if;
  if p_item_sha256 is null or p_item_sha256 !~ '^[a-f0-9]{64}$' then
    raise exception 'INVALID_ITEM_SHA256';
  end if;
  if p_item_type not in ('combined', 'text', 'image') then
    raise exception 'INVALID_ITEM_TYPE';
  end if;

  select * into v_req
  from public.listing_moderation_requests
  where id = p_request_id
  for update;

  if not found or v_req.status <> 'claimed' or v_req.claim_token is distinct from p_claim_token or v_req.claim_expires_at < v_now then
    raise exception 'CLAIM_NOT_ACTIVE_OR_EXPIRED';
  end if;

  if v_req.listing_revision <> p_listing_revision or v_req.generation_id <> p_generation_id then
    raise exception 'REVISION_OR_GENERATION_MISMATCH';
  end if;

  select status, revision into v_listing_status, v_listing_revision
  from public.listings
  where id = v_req.listing_id;

  if not found or v_listing_status <> 'pending_review'::public.listing_status_enum or v_listing_revision <> v_req.listing_revision then
    raise exception 'LISTING_STATE_STALE';
  end if;

  delete from app_security.openai_moderation_subcheck_progress
  where request_id = p_request_id
    and (
      listing_id is distinct from v_req.listing_id
      or listing_revision is distinct from v_req.listing_revision
      or generation_id is distinct from v_req.generation_id
      or input_digest is distinct from p_input_digest
    );

  insert into app_security.openai_moderation_subcheck_progress (
    request_id, listing_id, listing_revision, generation_id, input_digest,
    item_key, item_type, item_sha256, model, completed, flagged, flags, diagnostics,
    created_at, updated_at
  ) values (
    p_request_id, v_req.listing_id, v_req.listing_revision, v_req.generation_id, p_input_digest,
    p_item_key, p_item_type, p_item_sha256, coalesce(nullif(p_model, ''), 'omni-moderation-latest'),
    coalesce(p_completed, false), coalesce(p_flagged, false), coalesce(p_flags, '[]'::jsonb), coalesce(p_diagnostics, '{}'::jsonb),
    v_now, v_now
  )
  on conflict (request_id, item_key) do update set
    model = excluded.model,
    completed = case
      when app_security.openai_moderation_subcheck_progress.item_sha256 = excluded.item_sha256
        then app_security.openai_moderation_subcheck_progress.completed or excluded.completed
      else excluded.completed
    end,
    flagged = case
      when app_security.openai_moderation_subcheck_progress.item_sha256 = excluded.item_sha256
        then app_security.openai_moderation_subcheck_progress.flagged or excluded.flagged
      else excluded.flagged
    end,
    flags = case
      when app_security.openai_moderation_subcheck_progress.item_sha256 = excluded.item_sha256
        and pg_catalog.jsonb_array_length(app_security.openai_moderation_subcheck_progress.flags) > 0
        and pg_catalog.jsonb_array_length(excluded.flags) = 0
        then app_security.openai_moderation_subcheck_progress.flags
      else excluded.flags
    end,
    item_sha256 = excluded.item_sha256,
    item_type = excluded.item_type,
    diagnostics = excluded.diagnostics,
    updated_at = v_now;

  return jsonb_build_object('ok', true);
end;
$$;

revoke all on function app_security.save_openai_moderation_subcheck(uuid, uuid, integer, uuid, text, text, text, text, text, boolean, boolean, jsonb, jsonb) from public, anon, authenticated;
grant execute on function app_security.save_openai_moderation_subcheck(uuid, uuid, integer, uuid, text, text, text, text, text, boolean, boolean, jsonb, jsonb) to service_role;

create or replace function public.save_openai_moderation_subcheck(
  p_request_id uuid,
  p_claim_token uuid,
  p_listing_revision integer,
  p_generation_id uuid,
  p_input_digest text,
  p_item_key text,
  p_item_type text,
  p_item_sha256 text,
  p_model text,
  p_completed boolean,
  p_flagged boolean,
  p_flags jsonb default '[]'::jsonb,
  p_diagnostics jsonb default '{}'::jsonb
)
returns jsonb
language plpgsql
volatile
security invoker
set search_path = ''
as $$
begin
  return app_security.save_openai_moderation_subcheck(
    p_request_id, p_claim_token, p_listing_revision, p_generation_id, p_input_digest,
    p_item_key, p_item_type, p_item_sha256, p_model, p_completed, p_flagged, p_flags, p_diagnostics
  );
end;
$$;

revoke all on function public.save_openai_moderation_subcheck(uuid, uuid, integer, uuid, text, text, text, text, text, boolean, boolean, jsonb, jsonb) from public, anon, authenticated;
grant execute on function public.save_openai_moderation_subcheck(uuid, uuid, integer, uuid, text, text, text, text, text, boolean, boolean, jsonb, jsonb) to service_role;

-- 10. Clean lease release & queue deferral when waiting for OpenAI token/rate-limit capacity
create or replace function app_security.defer_moderation_request_for_budget(
  p_request_id uuid,
  p_claim_token uuid,
  p_next_attempt_at timestamptz,
  p_reason text default 'OPENAI_BUDGET_DEFERRED',
  p_diagnostics jsonb default '{}'::jsonb
)
returns jsonb
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_now timestamptz := pg_catalog.clock_timestamp();
  v_max_defers constant integer := 24;
  v_req public.listing_moderation_requests%rowtype;
  v_listing_status public.listing_status_enum;
  v_listing_revision integer;
  v_safe_reason text := coalesce(app_security.sanitize_moderation_error_token(p_reason), 'OPENAI_BUDGET_DEFERRED');
  v_next_at timestamptz;
begin
  select * into v_req
  from public.listing_moderation_requests
  where id = p_request_id
  for update;

  if not found or v_req.status <> 'claimed' or v_req.claim_token is distinct from p_claim_token or v_req.claim_expires_at < v_now then
    raise exception 'CLAIM_NOT_ACTIVE_OR_EXPIRED';
  end if;

  select status, revision into v_listing_status, v_listing_revision
  from public.listings
  where id = v_req.listing_id;

  if not found or v_listing_status <> 'pending_review'::public.listing_status_enum or v_listing_revision <> v_req.listing_revision then
    update public.listing_moderation_requests
    set status = 'superseded'::public.moderation_request_status,
        claim_token = null,
        claimed_at = null,
        claim_expires_at = null,
        last_moderation_error_code = 'LISTING_CHANGED_BEFORE_DEFER',
        last_moderation_diagnostics = coalesce(p_diagnostics, '{}'::jsonb),
        updated_at = v_now
    where id = p_request_id;

    return jsonb_build_object(
      'deferred', false,
      'status', 'superseded',
      'reason', 'LISTING_CHANGED_OR_STALE'
    );
  end if;

  if v_req.budget_defer_count >= v_max_defers then
    update public.listing_moderation_requests
    set last_moderation_error_code = 'BUDGET_DEFER_LIMIT_EXCEEDED',
        last_moderation_diagnostics = coalesce(p_diagnostics, '{}'::jsonb),
        updated_at = v_now
    where id = p_request_id;

    return jsonb_build_object(
      'deferred', false,
      'status', 'claimed',
      'reason', 'BUDGET_DEFER_LIMIT_EXCEEDED',
      'budget_defer_count', v_req.budget_defer_count
    );
  end if;

  v_next_at := least(
    greatest(coalesce(p_next_attempt_at, v_now + interval '15 seconds'), v_now + interval '5 seconds'),
    v_now + interval '15 minutes'
  );

  update public.listing_moderation_requests
  set status = 'retry'::public.moderation_request_status,
      claim_token = null,
      claimed_at = null,
      claim_expires_at = null,
      next_attempt_at = v_next_at,
      attempt_count = greatest(0, attempt_count - 1),
      budget_defer_count = budget_defer_count + 1,
      last_moderation_error_code = v_safe_reason,
      last_moderation_diagnostics = coalesce(p_diagnostics, '{}'::jsonb),
      updated_at = v_now
  where id = p_request_id;

  return jsonb_build_object(
    'deferred', true,
    'status', 'retry',
    'reason', v_safe_reason,
    'next_attempt_at', v_next_at,
    'budget_defer_count', v_req.budget_defer_count + 1
  );
end;
$$;

revoke all on function app_security.defer_moderation_request_for_budget(uuid, uuid, timestamptz, text, jsonb) from public, anon, authenticated;
grant execute on function app_security.defer_moderation_request_for_budget(uuid, uuid, timestamptz, text, jsonb) to service_role;

create or replace function public.defer_moderation_request_for_budget(
  p_request_id uuid,
  p_claim_token uuid,
  p_next_attempt_at timestamptz,
  p_reason text default 'OPENAI_BUDGET_DEFERRED',
  p_diagnostics jsonb default '{}'::jsonb
)
returns jsonb
language plpgsql
volatile
security invoker
set search_path = ''
as $$
begin
  return app_security.defer_moderation_request_for_budget(
    p_request_id, p_claim_token, p_next_attempt_at, p_reason, p_diagnostics
  );
end;
$$;

revoke all on function public.defer_moderation_request_for_budget(uuid, uuid, timestamptz, text, jsonb) from public, anon, authenticated;
grant execute on function public.defer_moderation_request_for_budget(uuid, uuid, timestamptz, text, jsonb) to service_role;

-- 11. Lease renewal for long multi-photo runs that stay actively within Edge wall-clock bounds
create or replace function app_security.renew_moderation_request_lease(
  p_request_id uuid,
  p_claim_token uuid,
  p_lease_seconds integer default 60
)
returns jsonb
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_now timestamptz := pg_catalog.clock_timestamp();
  v_secs integer := least(greatest(coalesce(p_lease_seconds, 60), 15), 300);
  v_expires_at timestamptz := v_now + (v_secs || ' seconds')::interval;
  v_req public.listing_moderation_requests%rowtype;
  v_listing_status public.listing_status_enum;
  v_listing_revision integer;
begin
  select * into v_req
  from public.listing_moderation_requests
  where id = p_request_id
  for update;

  if not found or v_req.status <> 'claimed' or v_req.claim_token is distinct from p_claim_token or v_req.claim_expires_at < v_now then
    raise exception 'CLAIM_NOT_ACTIVE_OR_EXPIRED';
  end if;

  select status, revision into v_listing_status, v_listing_revision
  from public.listings
  where id = v_req.listing_id;

  if not found or v_listing_status <> 'pending_review'::public.listing_status_enum or v_listing_revision <> v_req.listing_revision then
    raise exception 'LISTING_STATE_STALE';
  end if;

  update public.listing_moderation_requests
  set claim_expires_at = v_expires_at,
      updated_at = v_now
  where id = p_request_id;

  return jsonb_build_object(
    'renewed', true,
    'claim_expires_at', v_expires_at
  );
end;
$$;

revoke all on function app_security.renew_moderation_request_lease(uuid, uuid, integer) from public, anon, authenticated;
grant execute on function app_security.renew_moderation_request_lease(uuid, uuid, integer) to service_role;

create or replace function public.renew_moderation_request_lease(
  p_request_id uuid,
  p_claim_token uuid,
  p_lease_seconds integer default 60
)
returns jsonb
language plpgsql
volatile
security invoker
set search_path = ''
as $$
begin
  return app_security.renew_moderation_request_lease(p_request_id, p_claim_token, p_lease_seconds);
end;
$$;

revoke all on function public.renew_moderation_request_lease(uuid, uuid, integer) from public, anon, authenticated;
grant execute on function public.renew_moderation_request_lease(uuid, uuid, integer) to service_role;

commit;
