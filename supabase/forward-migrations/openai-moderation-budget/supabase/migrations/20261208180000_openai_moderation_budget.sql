-- Forward Migration: OpenAI Moderation 5,000 TPM Budget, Sub-Check Progress & Queue Deferral (#229)
-- Sequenced: 20261208180000_openai_moderation_budget.sql

begin;
set local lock_timeout = '5s';
set local statement_timeout = '30s';

-- 1. Extend public.listing_moderation_requests (already RLS-protected, revoked from clients)
alter table public.listing_moderation_requests
  add column if not exists budget_defer_count integer not null default 0,
  add column if not exists last_moderation_error_code text,
  add column if not exists last_moderation_diagnostics jsonb not null default '{}'::jsonb,
  add column if not exists openai_progress jsonb not null default '{}'::jsonb;

-- 2. Single internal singleton state row for cross-worker OpenAI TPM/RPM pacing & cooldowns
create table if not exists app_security.openai_moderation_budget_state (
  singleton_id integer primary key check (singleton_id = 1),
  cooldown_until timestamptz,
  window_entries jsonb not null default '[]'::jsonb,
  last_http_status integer,
  last_error_code text,
  updated_at timestamptz not null default pg_catalog.clock_timestamp()
);

insert into app_security.openai_moderation_budget_state (singleton_id, cooldown_until, window_entries, last_http_status, last_error_code)
values (1, null, '[]'::jsonb, null, null)
on conflict (singleton_id) do nothing;

alter table app_security.openai_moderation_budget_state enable row level security;
alter table app_security.openai_moderation_budget_state force row level security;
revoke all on table app_security.openai_moderation_budget_state from public, anon, authenticated, service_role;

-- 3. Sanitizer helper (token characters only; never reflects secrets, signed URLs, or listing copy)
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

-- 4. Atomic OpenAI budget acquisition (rolling 60s window, cooldowns, optional lease renewal)
create or replace function app_security.acquire_openai_moderation_budget(
  p_request_id uuid,
  p_claim_token uuid,
  p_estimated_tokens integer,
  p_request_count integer default 1,
  p_tpm_limit integer default 4000,
  p_rpm_limit integer default 12,
  p_extend_lease_seconds integer default null
)
returns jsonb
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_now timestamptz := pg_catalog.clock_timestamp();
  v_now_ms bigint := pg_catalog.floor(extract(epoch from v_now) * 1000)::bigint;
  v_req public.listing_moderation_requests%rowtype;
  v_listing_status public.listing_status_enum;
  v_listing_revision integer;
  v_state app_security.openai_moderation_budget_state%rowtype;
  v_tpm_limit integer := least(greatest(coalesce(p_tpm_limit, 4000), 500), 4500);
  v_rpm_limit integer := least(greatest(coalesce(p_rpm_limit, 12), 1), 30);
  v_kept jsonb := '[]'::jsonb;
  v_used_tokens integer := 0;
  v_used_requests integer := 0;
  v_oldest_ms bigint;
  v_entry jsonb;
  v_entry_ms bigint;
  v_wait_until timestamptz;
  v_claim_expires_at timestamptz;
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

  v_claim_expires_at := v_req.claim_expires_at;
  if p_extend_lease_seconds is not null then
    v_claim_expires_at := greatest(
      v_req.claim_expires_at,
      v_now + (least(greatest(p_extend_lease_seconds, 15), 300) || ' seconds')::interval
    );
    update public.listing_moderation_requests
    set claim_expires_at = v_claim_expires_at,
        updated_at = v_now
    where id = p_request_id;
  end if;

  select * into v_state
  from app_security.openai_moderation_budget_state
  where singleton_id = 1
  for update;

  for v_entry in select * from pg_catalog.jsonb_array_elements(coalesce(v_state.window_entries, '[]'::jsonb))
  loop
    v_entry_ms := (v_entry->>'t')::bigint;
    if v_entry_ms >= v_now_ms - 120000 then
      v_kept := v_kept || pg_catalog.jsonb_build_array(v_entry);
      if v_entry_ms > v_now_ms - 60000 and coalesce(v_entry->>'status', '') <> 'released' then
        v_used_tokens := v_used_tokens + coalesce((v_entry->>'tokens')::integer, 0);
        v_used_requests := v_used_requests + coalesce((v_entry->>'reqs')::integer, 1);
        if v_oldest_ms is null or v_entry_ms < v_oldest_ms then
          v_oldest_ms := v_entry_ms;
        end if;
      end if;
    end if;
  end loop;

  if v_state.cooldown_until is not null and v_state.cooldown_until > v_now then
    update app_security.openai_moderation_budget_state
    set window_entries = v_kept, updated_at = v_now
    where singleton_id = 1;

    return jsonb_build_object(
      'allowed', false,
      'reason', 'OPENAI_COOLDOWN_ACTIVE',
      'wait_until', v_state.cooldown_until,
      'used_tokens', v_used_tokens,
      'used_requests', v_used_requests,
      'tpm_limit', v_tpm_limit,
      'rpm_limit', v_rpm_limit,
      'claim_expires_at', v_claim_expires_at
    );
  end if;

  if p_estimated_tokens > v_tpm_limit then
    update app_security.openai_moderation_budget_state
    set window_entries = v_kept, updated_at = v_now
    where singleton_id = 1;

    return jsonb_build_object(
      'allowed', false,
      'reason', 'OPENAI_ESTIMATE_EXCEEDS_TPM_CAP',
      'wait_until', null,
      'used_tokens', v_used_tokens,
      'used_requests', v_used_requests,
      'tpm_limit', v_tpm_limit,
      'rpm_limit', v_rpm_limit,
      'claim_expires_at', v_claim_expires_at
    );
  end if;

  if (v_used_tokens + p_estimated_tokens > v_tpm_limit) or (v_used_requests + p_request_count > v_rpm_limit) then
    v_wait_until := greatest(
      coalesce(pg_catalog.to_timestamp((v_oldest_ms + 61000)::double precision / 1000.0), v_now + interval '15 seconds'),
      v_now + interval '5 seconds'
    );
    update app_security.openai_moderation_budget_state
    set window_entries = v_kept, updated_at = v_now
    where singleton_id = 1;

    return jsonb_build_object(
      'allowed', false,
      'reason', case when v_used_requests + p_request_count > v_rpm_limit then 'OPENAI_RPM_BUDGET_EXHAUSTED' else 'OPENAI_TPM_BUDGET_EXHAUSTED' end,
      'wait_until', v_wait_until,
      'used_tokens', v_used_tokens,
      'used_requests', v_used_requests,
      'tpm_limit', v_tpm_limit,
      'rpm_limit', v_rpm_limit,
      'claim_expires_at', v_claim_expires_at
    );
  end if;

  v_reservation_id := gen_random_uuid();
  v_kept := v_kept || pg_catalog.jsonb_build_array(
    jsonb_build_object(
      'id', v_reservation_id::text,
      't', v_now_ms,
      'tokens', p_estimated_tokens,
      'reqs', p_request_count,
      'status', 'reserved'
    )
  );

  update app_security.openai_moderation_budget_state
  set window_entries = v_kept,
      updated_at = v_now
  where singleton_id = 1;

  return jsonb_build_object(
    'allowed', true,
    'reservation_id', v_reservation_id,
    'used_tokens', v_used_tokens + p_estimated_tokens,
    'used_requests', v_used_requests + p_request_count,
    'tpm_limit', v_tpm_limit,
    'rpm_limit', v_rpm_limit,
    'claim_expires_at', v_claim_expires_at
  );
end;
$$;

revoke all on function app_security.acquire_openai_moderation_budget(uuid, uuid, integer, integer, integer, integer, integer) from public, anon, authenticated;
grant execute on function app_security.acquire_openai_moderation_budget(uuid, uuid, integer, integer, integer, integer, integer) to service_role;

create or replace function public.acquire_openai_moderation_budget(
  p_request_id uuid,
  p_claim_token uuid,
  p_estimated_tokens integer,
  p_request_count integer default 1,
  p_tpm_limit integer default 4000,
  p_rpm_limit integer default 12,
  p_extend_lease_seconds integer default null
)
returns jsonb
language plpgsql
volatile
security invoker
set search_path = ''
as $$
begin
  return app_security.acquire_openai_moderation_budget(
    p_request_id, p_claim_token, p_estimated_tokens, p_request_count, p_tpm_limit, p_rpm_limit, p_extend_lease_seconds
  );
end;
$$;

revoke all on function public.acquire_openai_moderation_budget(uuid, uuid, integer, integer, integer, integer, integer) from public, anon, authenticated;
grant execute on function public.acquire_openai_moderation_budget(uuid, uuid, integer, integer, integer, integer, integer) to service_role;

-- 5. Complete reservation and propagate 429 / reset-header cooldown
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
  v_state app_security.openai_moderation_budget_state%rowtype;
  v_updated jsonb := '[]'::jsonb;
  v_found boolean := false;
  v_entry jsonb;
  v_cool_secs integer;
  v_new_cooldown timestamptz;
begin
  if p_status not in ('succeeded', 'rate_limited', 'failed', 'released') then
    raise exception 'INVALID_BUDGET_COMPLETION_STATUS';
  end if;

  select * into v_state
  from app_security.openai_moderation_budget_state
  where singleton_id = 1
  for update;

  v_new_cooldown := v_state.cooldown_until;
  for v_entry in select * from pg_catalog.jsonb_array_elements(coalesce(v_state.window_entries, '[]'::jsonb))
  loop
    if (v_entry->>'id') = p_reservation_id::text then
      v_found := true;
      v_entry := v_entry || jsonb_build_object(
        'status', p_status,
        'tokens', case
          when p_status = 'released' then 0
          when p_actual_tokens is not null then least(greatest(p_actual_tokens, 0), 32768)
          else coalesce((v_entry->>'tokens')::integer, 0)
        end
      );
    end if;
    v_updated := v_updated || pg_catalog.jsonb_build_array(v_entry);
  end loop;

  if not v_found then
    raise exception 'BUDGET_RESERVATION_NOT_FOUND';
  end if;

  if p_status = 'rate_limited' or coalesce(p_cooldown_seconds, 0) > 0 then
    v_cool_secs := least(greatest(coalesce(p_cooldown_seconds, 60), 5), 900);
    v_new_cooldown := greatest(coalesce(v_new_cooldown, v_now), v_now + (v_cool_secs || ' seconds')::interval);
  end if;

  update app_security.openai_moderation_budget_state
  set window_entries = v_updated,
      cooldown_until = v_new_cooldown,
      last_http_status = coalesce(p_http_status, last_http_status),
      last_error_code = coalesce(v_safe_error, last_error_code),
      updated_at = v_now
  where singleton_id = 1;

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

-- 6. Load persisted sub-check progress + authoritative claim timing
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
  v_progress jsonb;
  v_items jsonb := '[]'::jsonb;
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

  v_progress := coalesce(v_req.openai_progress, '{}'::jsonb);
  if (v_progress->>'input_digest') is distinct from p_input_digest
     or (v_progress->>'generation_id') is distinct from v_req.generation_id::text
     or (v_progress->>'listing_revision') is distinct from v_req.listing_revision::text then
    if v_progress <> '{}'::jsonb then
      update public.listing_moderation_requests
      set openai_progress = '{}'::jsonb,
          updated_at = v_now
      where id = p_request_id;
    end if;
    v_items := '[]'::jsonb;
  else
    select coalesce(
      pg_catalog.jsonb_agg(
        e.value || jsonb_build_object('item_key', e.key)
        order by e.key
      ),
      '[]'::jsonb
    )
    into v_items
    from pg_catalog.jsonb_each(coalesce(v_progress->'items', '{}'::jsonb)) as e;
  end if;

  return jsonb_build_object(
    'items', v_items,
    'budget_defer_count', v_req.budget_defer_count,
    'claimed_at', v_req.claimed_at,
    'claim_expires_at', v_req.claim_expires_at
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

-- 7. Persist individual sub-check progress on listing_moderation_requests (never loses prior flags)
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
  v_progress jsonb;
  v_items jsonb;
  v_existing jsonb;
  v_incoming_flags jsonb := case when pg_catalog.jsonb_typeof(p_flags) = 'array' then p_flags else '[]'::jsonb end;
  v_merged_completed boolean := coalesce(p_completed, false);
  v_merged_flagged boolean := coalesce(p_flagged, false);
  v_merged_flags jsonb := v_incoming_flags;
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
  if p_item_key is null or pg_catalog.length(p_item_key) not between 1 and 128 then
    raise exception 'INVALID_ITEM_KEY';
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

  v_progress := coalesce(v_req.openai_progress, '{}'::jsonb);
  if (v_progress->>'input_digest') is distinct from p_input_digest
     or (v_progress->>'generation_id') is distinct from v_req.generation_id::text
     or (v_progress->>'listing_revision') is distinct from v_req.listing_revision::text then
    v_items := '{}'::jsonb;
  else
    v_items := coalesce(v_progress->'items', '{}'::jsonb);
  end if;

  v_existing := v_items->p_item_key;
  if v_existing is not null and (v_existing->>'item_sha256') = p_item_sha256 then
    v_merged_completed := coalesce((v_existing->>'completed')::boolean, false) or v_merged_completed;
    v_merged_flagged := coalesce((v_existing->>'flagged')::boolean, false) or v_merged_flagged;
    if pg_catalog.jsonb_typeof(v_existing->'flags') = 'array'
       and pg_catalog.jsonb_array_length(v_existing->'flags') > 0
       and pg_catalog.jsonb_array_length(v_incoming_flags) = 0 then
      v_merged_flags := v_existing->'flags';
    end if;
  end if;

  v_items := v_items || jsonb_build_object(
    p_item_key,
    jsonb_build_object(
      'item_type', p_item_type,
      'item_sha256', p_item_sha256,
      'model', coalesce(nullif(p_model, ''), 'omni-moderation-latest'),
      'completed', v_merged_completed,
      'flagged', v_merged_flagged,
      'flags', v_merged_flags,
      'diagnostics', coalesce(p_diagnostics, '{}'::jsonb)
    )
  );

  update public.listing_moderation_requests
  set openai_progress = jsonb_build_object(
        'input_digest', p_input_digest,
        'listing_revision', v_req.listing_revision,
        'generation_id', v_req.generation_id::text,
        'items', v_items
      ),
      updated_at = v_now
  where id = p_request_id;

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

-- 8. Release lease & defer safely, or cleanly fail-close and release claim on 24-defer cap
create or replace function app_security.defer_moderation_request_for_budget(
  p_request_id uuid,
  p_claim_token uuid,
  p_next_attempt_at timestamptz,
  p_reason text default 'OPENAI_BUDGET_DEFERRED',
  p_diagnostics jsonb default '{}'::jsonb,
  p_release_on_limit boolean default true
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
  v_progress jsonb;
  v_saved_flags jsonb := '[]'::jsonb;
  v_item record;
  v_flag jsonb;
  v_outcome public.moderation_outcome_enum;
  v_decision public.moderation_decision_state;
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
    v_progress := coalesce(v_req.openai_progress, '{}'::jsonb);
    if (v_progress->>'listing_revision') = v_req.listing_revision::text
       and (v_progress->>'generation_id') = v_req.generation_id::text then
      for v_item in select * from pg_catalog.jsonb_each(coalesce(v_progress->'items', '{}'::jsonb))
      loop
        if pg_catalog.jsonb_typeof(v_item.value->'flags') = 'array'
           and pg_catalog.jsonb_array_length(v_item.value->'flags') > 0 then
          for v_flag in select * from pg_catalog.jsonb_array_elements(v_item.value->'flags')
          loop
            v_saved_flags := v_saved_flags || pg_catalog.jsonb_build_array(
              jsonb_build_object('rule', 'check_openai_moderation') || v_flag
            );
          end loop;
        elsif coalesce((v_item.value->>'flagged')::boolean, false) then
          v_saved_flags := v_saved_flags || pg_catalog.jsonb_build_array(
            jsonb_build_object('rule', 'check_openai_moderation', 'category', 'unspecified', 'score', 1)
          );
        end if;
      end loop;
    end if;

    if coalesce(p_release_on_limit, true) then
      if pg_catalog.jsonb_array_length(v_saved_flags) > 0 then
        v_outcome := 'needs_review'::public.moderation_outcome_enum;
        v_decision := 'routed_to_admin'::public.moderation_decision_state;
      else
        v_outcome := 'checks_incomplete'::public.moderation_outcome_enum;
        v_decision := 'escalated_to_admin'::public.moderation_decision_state;
      end if;

      update public.listing_moderation_requests
      set status = 'failed'::public.moderation_request_status,
          claim_token = null,
          claimed_at = null,
          claim_expires_at = null,
          last_moderation_error_code = 'BUDGET_DEFER_LIMIT_EXCEEDED',
          last_moderation_diagnostics = coalesce(p_diagnostics, '{}'::jsonb),
          updated_at = v_now
      where id = p_request_id;

      insert into public.listing_moderation_results (
        request_id, listing_id, listing_revision, generation_id, outcome,
        ruleset_version, scope, completed_rules, failed_rules, flags, errors, decision
      ) values (
        v_req.id, v_req.listing_id, v_req.listing_revision, v_req.generation_id,
        v_outcome, 'india_baseline_v1.0.0', 'baseline_two_check',
        ARRAY[]::text[], ARRAY['check_openai_moderation']::text[],
        v_saved_flags,
        jsonb_build_object('reason', 'BUDGET_DEFER_LIMIT_EXCEEDED', 'diagnostics', coalesce(p_diagnostics, '{}'::jsonb)),
        v_decision
      );

      return jsonb_build_object(
        'deferred', false,
        'status', 'failed',
        'decision', v_decision::text,
        'reason', 'BUDGET_DEFER_LIMIT_EXCEEDED',
        'budget_defer_count', v_req.budget_defer_count,
        'preserved_flags_count', pg_catalog.jsonb_array_length(v_saved_flags)
      );
    end if;

    update public.listing_moderation_requests
    set last_moderation_error_code = 'BUDGET_DEFER_LIMIT_EXCEEDED',
        last_moderation_diagnostics = coalesce(p_diagnostics, '{}'::jsonb),
        updated_at = v_now
    where id = p_request_id;

    return jsonb_build_object(
      'deferred', false,
      'status', 'claimed',
      'reason', 'BUDGET_DEFER_LIMIT_EXCEEDED',
      'budget_defer_count', v_req.budget_defer_count,
      'preserved_flags_count', pg_catalog.jsonb_array_length(v_saved_flags)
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

revoke all on function app_security.defer_moderation_request_for_budget(uuid, uuid, timestamptz, text, jsonb, boolean) from public, anon, authenticated;
grant execute on function app_security.defer_moderation_request_for_budget(uuid, uuid, timestamptz, text, jsonb, boolean) to service_role;

create or replace function public.defer_moderation_request_for_budget(
  p_request_id uuid,
  p_claim_token uuid,
  p_next_attempt_at timestamptz,
  p_reason text default 'OPENAI_BUDGET_DEFERRED',
  p_diagnostics jsonb default '{}'::jsonb,
  p_release_on_limit boolean default true
)
returns jsonb
language plpgsql
volatile
security invoker
set search_path = ''
as $$
begin
  return app_security.defer_moderation_request_for_budget(
    p_request_id, p_claim_token, p_next_attempt_at, p_reason, p_diagnostics, p_release_on_limit
  );
end;
$$;

revoke all on function public.defer_moderation_request_for_budget(uuid, uuid, timestamptz, text, jsonb, boolean) from public, anon, authenticated;
grant execute on function public.defer_moderation_request_for_budget(uuid, uuid, timestamptz, text, jsonb, boolean) to service_role;

commit;
