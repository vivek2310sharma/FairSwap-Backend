begin;
set local lock_timeout = '5s';
set local statement_timeout = '30s';

create table public.email_providers (
  provider text primary key check (provider in ('mailtrap', 'brevo', 'loops', 'resend')),
  environment text not null default 'test' check (environment in ('test', 'production')),
  enabled boolean not null default false check (provider <> 'resend' or not enabled),
  priority integer not null check (priority between 1 and 100),
  daily_budget integer not null default 0,
  period_budget integer not null default 0,
  cooldown_until timestamptz,
  suspended_reason text check (suspended_reason in ('unavailable', 'restricted')),
  account_usage jsonb,
  account_usage_at timestamptz,
  account_usage_checked_at timestamptz,
  gateway_activated_at timestamptz check (provider = 'resend' or gateway_activated_at is null),
  check (daily_budget between 0 and case provider
    when 'mailtrap' then case environment when 'test' then 20 else 120 end
    when 'brevo' then case environment when 'test' then 40 else 240 end
    else 0 end),
  check (period_budget between 0 and case when provider in ('mailtrap', 'loops')
    then case environment when 'test' then 500 else 3300 end else 0 end)
);

insert into public.email_providers (provider, priority, daily_budget, period_budget, enabled)
values ('mailtrap', 10, 20, 500, true), ('brevo', 20, 40, 0, true),
       ('loops', 30, 0, 500, false), ('resend', 40, 0, 0, false);

create table public.email_delivery_attempts (
  id uuid primary key default pg_catalog.gen_random_uuid(),
  queue text not null check (queue in ('listing', 'security')),
  job_id uuid not null,
  lock_token uuid not null,
  provider text references public.email_providers(provider),
  recipient_hash text not null check (recipient_hash ~ '^[0-9a-f]{64}$'),
  status text not null check (status in (
    'submitting', 'deferred', 'unavailable', 'restricted', 'rejected', 'ambiguous', 'accepted',
    'delivered', 'failed', 'bounced', 'complained'
  )),
  provider_message_id text check (provider_message_id ~ '^[A-Za-z0-9_+.=@<>:/-]{1,250}$'),
  http_status integer check (http_status between 0 and 599),
  created_at timestamptz not null default pg_catalog.clock_timestamp(),
  updated_at timestamptz not null default pg_catalog.clock_timestamp()
);

create index email_delivery_attempts_job on public.email_delivery_attempts (queue, job_id, created_at desc);
create unique index email_delivery_attempts_message on public.email_delivery_attempts (provider, provider_message_id);
create unique index email_delivery_attempts_no_duplicate on public.email_delivery_attempts (queue, job_id)
  where status in ('submitting', 'restricted', 'ambiguous', 'accepted', 'delivered', 'failed', 'bounced', 'complained');

-- A reservation stays charged if sending may have occurred. Definitive 429s
-- release quota but remain in the request-rate history.
create table public.email_provider_usage (
  attempt_id uuid primary key references public.email_delivery_attempts(id),
  provider text not null references public.email_providers(provider),
  reserved_at timestamptz not null,
  charged boolean not null default true
);
create index email_provider_usage_window on public.email_provider_usage (provider, reserved_at);

create table public.email_suppressions (
  recipient_hash text primary key check (recipient_hash ~ '^[0-9a-f]{64}$'),
  reason text not null check (reason in ('bounced', 'complained')),
  created_at timestamptz not null default pg_catalog.clock_timestamp()
);

alter table public.email_providers enable row level security;
alter table public.email_delivery_attempts enable row level security;
alter table public.email_provider_usage enable row level security;
alter table public.email_suppressions enable row level security;
revoke all on public.email_providers, public.email_delivery_attempts, public.email_provider_usage,
  public.email_suppressions from public, anon, authenticated, service_role;

create function app_security.email_gateway_queue(p_queue text)
returns text language sql immutable set search_path = '' as $$
  select case p_queue when 'listing' then 'email_outbox' when 'security' then 'security_email_outbox' end
$$;

create function app_security.email_gateway_usage(p_provider text, p_now timestamptz)
returns table (daily bigint, monthly bigint, rolling_30d bigint, rolling_31d bigint, rolling_24h bigint, requests_last_second bigint)
language sql stable set search_path = '' as $$
  select count(*) filter (where charged and reserved_at >= pg_catalog.date_trunc('day', p_now, 'UTC')),
         count(*) filter (where charged and reserved_at >= pg_catalog.date_trunc('month', p_now, 'UTC')),
         count(*) filter (where charged and reserved_at > p_now - interval '720 hours'),
         count(*) filter (where charged and reserved_at > p_now - interval '744 hours'),
         count(*) filter (where charged and reserved_at > p_now - interval '24 hours'),
         count(*) filter (where reserved_at > p_now - interval '1 second')
  from public.email_provider_usage
  where provider = p_provider
    and reserved_at >= p_now - interval '744 hours'
$$;

create function public.email_gateway_activated(p_activate boolean, p_environment text, p_eligible text[])
returns boolean language plpgsql security definer set search_path = '' as $$
declare
  activated_at timestamptz;
begin
  if not p_activate then
    return (select gateway_activated_at is not null from public.email_providers where provider = 'resend');
  end if;
  -- Match reservation and refresh lock ordering.
  perform 1 from public.email_providers order by provider for update;
  if p_environment is null or (select count(*) from public.email_providers) <> 4 or exists (
    select 1 from public.email_providers where environment <> p_environment
  ) then
    raise exception 'Email gateway environment configuration mismatch';
  end if;
  select gateway_activated_at into activated_at from public.email_providers where provider = 'resend';
  if activated_at is null then
    if not exists (
      select 1 from public.email_providers where enabled and suspended_reason is null
        and provider = any(p_eligible)
        and (provider = 'loops' or daily_budget > 0)
        and (provider = 'brevo' or period_budget > 0)
    ) then raise exception 'Email gateway has no eligible provider with budget'; end if;
    update public.email_providers set gateway_activated_at = pg_catalog.clock_timestamp()
      where provider = 'resend';
  end if;
  return true;
end
$$;

create function public.reserve_email_gateway_attempt(
  p_queue text, p_job uuid, p_lock uuid, p_eligible text[], p_recipient_hash text
) returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  queue_table text := app_security.email_gateway_queue(p_queue);
  n_attempts integer;
  previous public.email_delivery_attempts%rowtype;
  choice public.email_providers%rowtype;
  usage_record record;
  reservation uuid;
  outcome text;
  observed_at timestamptz;
begin
  execute pg_catalog.format(
    'select attempt_count from public.%I where id = $1 and status = ''processing'' and lock_token = $2 for update',
    queue_table) into n_attempts using p_job, p_lock;
  if n_attempts is null then raise exception 'Email gateway lease lost'; end if;

  select * into previous from public.email_delivery_attempts
    where queue = p_queue and job_id = p_job and status not in ('deferred', 'unavailable')
    order by created_at desc, id desc limit 1 for update;

  if previous.status in ('accepted', 'delivered', 'failed', 'bounced', 'complained') then
    outcome := 'accepted';
  elsif previous.status = 'restricted' then
    outcome := 'restricted';
  elsif previous.status in ('submitting', 'ambiguous')
    or (n_attempts > 1 and not exists (
      select 1 from public.email_delivery_attempts where queue = p_queue and job_id = p_job
    )) then
    outcome := 'ambiguous';
    if previous.id is null then
      insert into public.email_delivery_attempts (queue, job_id, lock_token, recipient_hash, status)
        values (p_queue, p_job, p_lock, p_recipient_hash, outcome);
    else
      update public.email_delivery_attempts set status = outcome, updated_at = pg_catalog.clock_timestamp()
        where id = previous.id;
    end if;
  elsif exists (select 1 from public.email_suppressions where recipient_hash = p_recipient_hash) then
    outcome := 'suppressed';
  else
    -- Lock every provider in the same order before checking capacity. A waiter
    -- sees committed reservations at READ COMMITTED even across Edge instances.
    perform 1 from public.email_providers order by provider for update;
    observed_at := pg_catalog.clock_timestamp();
    for choice in select * from public.email_providers
      where enabled and suspended_reason is null and provider = any(p_eligible)
        and (cooldown_until is null or cooldown_until <= observed_at)
      order by priority, provider
    loop
      select * into usage_record from app_security.email_gateway_usage(choice.provider, observed_at);
      if (choice.provider <> 'loops' and greatest(usage_record.daily, usage_record.rolling_24h) >= choice.daily_budget)
        or (choice.provider = 'mailtrap' and greatest(usage_record.monthly, usage_record.rolling_31d) >= choice.period_budget)
        or (choice.provider = 'loops' and usage_record.rolling_30d >= choice.period_budget)
        or usage_record.requests_last_second >= 4 then
        continue;
      end if;
      insert into public.email_delivery_attempts (queue, job_id, lock_token, provider, recipient_hash, status)
        values (p_queue, p_job, p_lock, choice.provider, p_recipient_hash, 'submitting')
        returning id into reservation;
      insert into public.email_provider_usage (attempt_id, provider, reserved_at)
        values (reservation, choice.provider, observed_at);
      return pg_catalog.jsonb_build_object('status', 'reserved', 'provider', choice.provider, 'attempt', reservation);
    end loop;
    outcome := 'deferred';
  end if;

  if outcome = 'deferred' then
    execute pg_catalog.format(
      'update public.%I set status = ''retry'', locked_at = null, lock_token = null,
        attempt_count = greatest(0, attempt_count - 1), next_attempt_at = pg_catalog.clock_timestamp() + interval ''60 seconds'',
        last_error_code = ''GATEWAY_DEFERRED'', last_error_message = null, last_error_status = null,
        updated_at = pg_catalog.clock_timestamp() where id = $1', queue_table) using p_job;
  elsif outcome = 'accepted' then
    execute pg_catalog.format(
      'update public.%I set status = ''sent'', locked_at = null, lock_token = null,
        sent_at = coalesce(sent_at, $2), provider_message_id = $3,
        last_error_code = null, last_error_message = null, last_error_status = null,
        updated_at = pg_catalog.clock_timestamp() where id = $1', queue_table)
      using p_job, previous.updated_at, previous.provider_message_id;
  else
    execute pg_catalog.format(
      'update public.%I set status = ''dead_letter'', locked_at = null, lock_token = null,
        last_error_code = $2, last_error_message = null, last_error_status = null,
        updated_at = pg_catalog.clock_timestamp() where id = $1', queue_table)
      using p_job, 'GATEWAY_' || pg_catalog.upper(outcome);
  end if;
  return pg_catalog.jsonb_build_object('status', outcome);
end
$$;

create function public.finish_email_gateway_attempt(
  p_queue text, p_job uuid, p_lock uuid, p_attempt uuid,
  p_status text, p_message_id text, p_http_status integer, p_cooldown integer
) returns boolean language plpgsql security definer set search_path = '' as $$
declare
  queue_table text := app_security.email_gateway_queue(p_queue);
  current_attempt public.email_delivery_attempts%rowtype;
  held boolean;
begin
  if p_status is null or p_status not in ('deferred', 'unavailable', 'restricted', 'rejected', 'accepted', 'ambiguous')
    or (p_status = 'deferred' and p_http_status is distinct from 429)
    or (p_status = 'restricted' and p_http_status is distinct from 403) then
    raise exception 'Invalid email gateway outcome';
  end if;

  execute pg_catalog.format(
    'select true from public.%I where id = $1 and status = ''processing'' and lock_token = $2 for update',
    queue_table) into held using p_job, p_lock;
  if held is distinct from true then return false; end if;

  select * into current_attempt from public.email_delivery_attempts
    where id = p_attempt and queue = p_queue and job_id = p_job and lock_token = p_lock for update;
  if not found then return false; end if;
  if p_status = 'unavailable' and p_http_status is distinct from 401
    and not (current_attempt.provider = 'loops' and p_http_status is not distinct from 404) then
    raise exception 'Invalid email provider suspension';
  end if;
  if current_attempt.status = 'submitting' then
    update public.email_delivery_attempts set status = p_status, provider_message_id = p_message_id,
      http_status = p_http_status, updated_at = pg_catalog.clock_timestamp() where id = p_attempt;
  elsif current_attempt.status in ('accepted', 'delivered', 'failed', 'bounced', 'complained') then
    -- An authenticated event can arrive before the send response.
    p_status := 'accepted';
    p_message_id := coalesce(current_attempt.provider_message_id, p_message_id);
    update public.email_delivery_attempts set provider_message_id = p_message_id,
      http_status = p_http_status where id = p_attempt;
  else
    return false;
  end if;

  if p_status in ('unavailable', 'restricted') then
    update public.email_provider_usage set charged = false where attempt_id = p_attempt;
    update public.email_providers set suspended_reason =
      case when suspended_reason = 'restricted' then suspended_reason else p_status end
      where provider = current_attempt.provider;
    if p_status = 'unavailable' then return true; end if;
  end if;

  if p_status = 'deferred' then
    update public.email_provider_usage set charged = false where attempt_id = p_attempt;
    update public.email_providers
      set cooldown_until = greatest(cooldown_until, pg_catalog.clock_timestamp()
        + pg_catalog.make_interval(secs => greatest(60, least(p_cooldown, 86400))))
      where provider = current_attempt.provider;
    return true;
  elsif p_status = 'accepted' then
    execute pg_catalog.format(
      'update public.%I set status = ''sent'', locked_at = null, lock_token = null,
        sent_at = pg_catalog.clock_timestamp(), provider_message_id = $2,
        last_error_code = null, last_error_message = null, last_error_status = null,
        updated_at = pg_catalog.clock_timestamp() where id = $1', queue_table) using p_job, p_message_id;
  else
    execute pg_catalog.format(
      'update public.%I set status = ''dead_letter'', locked_at = null, lock_token = null,
        last_error_code = $2, last_error_status = $3, last_error_message = null,
        updated_at = pg_catalog.clock_timestamp() where id = $1', queue_table)
      using p_job, 'GATEWAY_' || pg_catalog.upper(p_status), p_http_status;
  end if;
  return true;
end
$$;

create function public.record_email_gateway_event(
  p_provider text, p_attempt uuid, p_message_id text, p_status text
) returns boolean language plpgsql security definer set search_path = '' as $$
declare
  matched public.email_delivery_attempts%rowtype;
  queue_table text;
  states text[] := array['submitting', 'ambiguous', 'accepted', 'failed', 'delivered', 'bounced', 'complained'];
begin
  if p_provider is null or p_provider not in ('mailtrap', 'brevo') or p_status is null
    or p_status not in ('accepted', 'failed', 'delivered', 'bounced', 'complained')
    or p_message_id is null or p_message_id !~ '^[A-Za-z0-9_+.=@<>:/-]{1,250}$' then
    raise exception 'Invalid email gateway event';
  end if;
  select * into matched from public.email_delivery_attempts
    where provider = p_provider
      and ((p_attempt is not null and id = p_attempt) or (p_attempt is null and provider_message_id = p_message_id))
      and (provider_message_id is null or provider_message_id = p_message_id);
  if not found then return true; end if;

  -- Use the same queue-before-attempt lock order as the worker.
  queue_table := app_security.email_gateway_queue(matched.queue);
  execute pg_catalog.format('select 1 from public.%I where id = $1 for update', queue_table)
    using matched.job_id;
  select * into matched from public.email_delivery_attempts
    where id = matched.id and (provider_message_id is null or provider_message_id = p_message_id) for update;
  if not found then return true; end if;

  -- Idempotent monotonic application handles repeated and out-of-order events.
  if coalesce(pg_catalog.array_position(states, matched.status), 100)
    >= pg_catalog.array_position(states, p_status) then return true; end if;
  update public.email_delivery_attempts set status = p_status, provider_message_id = p_message_id,
    updated_at = pg_catalog.clock_timestamp() where id = matched.id;

  if matched.status = 'ambiguous' then
    execute pg_catalog.format(
      'update public.%I set status = ''sent'', sent_at = pg_catalog.clock_timestamp(),
        provider_message_id = $2, last_error_code = null, last_error_status = null,
        last_error_message = null, updated_at = pg_catalog.clock_timestamp()
      where id = $1 and status = ''dead_letter'' and last_error_code = ''GATEWAY_AMBIGUOUS''',
      queue_table) using matched.job_id, p_message_id;
  end if;

  if p_status in ('bounced', 'complained') then
    insert into public.email_suppressions (recipient_hash, reason) values (matched.recipient_hash, p_status)
      on conflict (recipient_hash) do update set reason = excluded.reason
      where public.email_suppressions.reason <> 'complained';
  end if;
  return true;
end
$$;

create function app_security.impl_staff_email_gateway(
  p_action text, p_provider text, p_enabled boolean, p_priority integer,
  p_daily integer, p_period integer, p_queue text, p_job uuid, p_before timestamptz, p_limit integer
) returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  result jsonb;
  queue_table text;
  row_limit integer := greatest(1, least(coalesce(p_limit, 50), 100));
begin
  if app_security.is_active_staff_aal2('administrator') is distinct from true then
    raise exception using errcode = '42501', message = 'Administrator AAL2 required';
  end if;

  case p_action
    when 'providers' then
      select pg_catalog.jsonb_agg(pg_catalog.to_jsonb(p) || pg_catalog.to_jsonb(u)
        || pg_catalog.jsonb_build_object(
          'usage_source', 'local_reservations',
          'health', case when not p.enabled then 'disabled'
            when p.suspended_reason is not null then p.suspended_reason
            when p.cooldown_until > pg_catalog.now() then 'cooldown' else 'ready' end,
          'account_usage_source', case when p.account_usage_at is not null then 'provider_reported' end,
          'available', p.enabled and p.suspended_reason is null and coalesce(p.cooldown_until <= pg_catalog.now(), true)
            and u.requests_last_second < 4
            and (p.provider = 'loops' or greatest(u.daily, u.rolling_24h) < p.daily_budget)
            and (p.provider <> 'mailtrap' or greatest(u.monthly, u.rolling_31d) < p.period_budget)
            and (p.provider <> 'loops' or u.rolling_30d < p.period_budget)
        ) order by p.priority, p.provider) into result
      from public.email_providers p
      cross join lateral app_security.email_gateway_usage(p.provider, pg_catalog.now()) u;
    when 'configure' then
      update public.email_providers p
        set enabled = p_enabled, priority = p_priority, daily_budget = p_daily, period_budget = p_period,
          suspended_reason = case when p_enabled then null else p.suspended_reason end
        where p.provider = p_provider and p.provider <> 'resend'
        returning pg_catalog.to_jsonb(p) into result;
      if not found then raise exception 'Unknown transactional provider'; end if;
      perform app_security.log_audit_event('email_gateway_configure', 'email_gateway', null,
        pg_catalog.jsonb_build_object('provider', p_provider, 'enabled', p_enabled, 'priority', p_priority,
          'daily_budget', p_daily, 'period_budget', p_period));
    when 'retry' then
      queue_table := app_security.email_gateway_queue(p_queue);
      execute pg_catalog.format(
        'update public.%I q set status = ''retry'', attempt_count = 0,
          next_attempt_at = pg_catalog.clock_timestamp(), updated_at = pg_catalog.clock_timestamp()
          where q.id = $1 and q.status = ''dead_letter'' and q.last_error_code = ''GATEWAY_REJECTED''
            and exists (select 1 from public.email_delivery_attempts a where a.queue = $2 and a.job_id = q.id
              and a.status = ''rejected'' and a.http_status in (404, 413, 422))
            and not exists (select 1 from public.email_delivery_attempts a where a.queue = $2 and a.job_id = q.id
              and (a.status not in (''rejected'', ''deferred'', ''unavailable'')
                or exists (select 1 from public.email_suppressions s where s.recipient_hash = a.recipient_hash)))
          returning pg_catalog.to_jsonb(true)', queue_table) into result using p_job, p_queue;
      if result is null then return 'false'::jsonb; end if;
      perform app_security.log_audit_event('email_gateway_retry', 'email_gateway', p_job,
        pg_catalog.jsonb_build_object('queue', p_queue));
    when 'jobs' then
      queue_table := app_security.email_gateway_queue(p_queue);
      execute pg_catalog.format(
        'select pg_catalog.jsonb_agg(pg_catalog.to_jsonb(j) order by j.created_at desc, j.id desc) from (
           select q.id, q.event_type, q.created_at, q.updated_at, q.next_attempt_at, q.attempt_count,
             case when a.status = ''submitting'' and a.created_at < pg_catalog.now() - interval ''10 minutes'' then ''ambiguous''
               when a.status = ''submitting'' then ''pending''
               when a.status in (''rejected'', ''deferred'', ''unavailable'') and q.status <> ''dead_letter'' then ''pending''
               when a.status in (''rejected'', ''restricted'') or q.last_error_code = ''GATEWAY_SUPPRESSED'' then ''failed''
               else coalesce(a.status, case q.status when ''sent'' then ''accepted''
                 when ''dead_letter'' then ''failed'' else ''pending'' end) end as delivery_status
           from public.%I q left join lateral (
             select a.status, a.created_at from public.email_delivery_attempts a where a.queue = $1 and a.job_id = q.id
             order by a.created_at desc, a.id desc limit 1
           ) a on true
           where ($2 is null or q.created_at < $2) and ($3 is null or q.id = $3)
           order by q.created_at desc, q.id desc limit $4
         ) j', queue_table) into result using p_queue, p_before, p_job, row_limit;
    when 'attempts' then
      select pg_catalog.jsonb_agg(pg_catalog.to_jsonb(a) order by a.created_at desc, a.id desc) into result
      from (select id, provider, provider_message_id, status, http_status, created_at, updated_at
        from public.email_delivery_attempts where queue = p_queue and job_id = p_job
          and (p_before is null or created_at < p_before)
        order by created_at desc, id desc limit row_limit) a;
    when 'audit' then
      select pg_catalog.jsonb_agg(pg_catalog.to_jsonb(a) order by a.created_at desc, a.id desc) into result
      from (select id, actor_id, action, target_id, details, created_at from public.audit_logs
        where target_entity = 'email_gateway' and (p_before is null or created_at < p_before)
        order by created_at desc, id desc limit row_limit) a;
    else raise exception 'Unknown email gateway action';
  end case;
  return coalesce(result, '[]'::jsonb);
end
$$;

create function public.staff_email_gateway(
  action text, provider text default null, enabled boolean default null, priority integer default null,
  daily_budget integer default null, period_budget integer default null, queue text default null,
  job uuid default null, before_at timestamptz default null, page_size integer default 50
) returns jsonb language sql security invoker set search_path = '' as $$
  select app_security.impl_staff_email_gateway(action, provider, enabled, priority,
    daily_budget, period_budget, queue, job, before_at, page_size)
$$;

-- Aggregation is a server-to-server contract. Neither project's Admin JWT can
-- access the other environment or call this export.
create function public.email_gateway_aggregate()
returns jsonb language sql security definer set search_path = '' as $$
  select pg_catalog.jsonb_agg(pg_catalog.jsonb_build_object(
    'provider', p.provider, 'environment', p.environment, 'daily', u.daily,
    'monthly', u.monthly, 'rolling_30d', u.rolling_30d
  ) order by p.provider)
  from public.email_providers p
  cross join lateral app_security.email_gateway_usage(p.provider, pg_catalog.now()) u
$$;

create function public.claim_email_gateway_usage_refresh(p_providers text[])
returns setof text language sql security definer set search_path = '' as $$
  with due as (
    select provider from public.email_providers
    where provider = any(p_providers)
      and (account_usage_checked_at is null or account_usage_checked_at < pg_catalog.now() - interval '15 minutes')
    order by provider for update skip locked
  )
  update public.email_providers p set account_usage_checked_at = pg_catalog.clock_timestamp()
  from due where p.provider = due.provider
  returning p.provider
$$;

create function public.store_email_gateway_account_usage(
  p_provider text, p_daily_used integer, p_daily_limit integer,
  p_period_used integer, p_period_limit integer, p_plan_credits integer
) returns void language sql security definer set search_path = '' as $$
  update public.email_providers set account_usage_at = pg_catalog.clock_timestamp(),
    account_usage = pg_catalog.jsonb_strip_nulls(pg_catalog.jsonb_build_object(
      'daily_used', p_daily_used, 'daily_limit', p_daily_limit,
      'period_used', p_period_used, 'period_limit', p_period_limit, 'plan_credits', p_plan_credits))
  where provider = p_provider
$$;

revoke all on function app_security.email_gateway_queue(text),
  app_security.email_gateway_usage(text, timestamptz),
  app_security.impl_staff_email_gateway(text,text,boolean,integer,integer,integer,text,uuid,timestamptz,integer),
  public.staff_email_gateway(text,text,boolean,integer,integer,integer,text,uuid,timestamptz,integer),
  public.email_gateway_activated(boolean,text,text[]),
  public.reserve_email_gateway_attempt(text,uuid,uuid,text[],text),
  public.finish_email_gateway_attempt(text,uuid,uuid,uuid,text,text,integer,integer),
  public.record_email_gateway_event(text,uuid,text,text),
  public.store_email_gateway_account_usage(text,integer,integer,integer,integer,integer),
  public.claim_email_gateway_usage_refresh(text[]),
  public.email_gateway_aggregate()
from public, anon, authenticated, service_role;

grant execute on function
  app_security.impl_staff_email_gateway(text,text,boolean,integer,integer,integer,text,uuid,timestamptz,integer),
  public.staff_email_gateway(text,text,boolean,integer,integer,integer,text,uuid,timestamptz,integer)
to authenticated;
grant execute on function public.email_gateway_activated(boolean,text,text[]),
  public.reserve_email_gateway_attempt(text,uuid,uuid,text[],text),
  public.finish_email_gateway_attempt(text,uuid,uuid,uuid,text,text,integer,integer),
  public.record_email_gateway_event(text,uuid,text,text),
  public.store_email_gateway_account_usage(text,integer,integer,integer,integer,integer),
  public.claim_email_gateway_usage_refresh(text[]),
  public.email_gateway_aggregate()
to service_role;

commit;
