begin;
set local lock_timeout = '5s';
set local statement_timeout = '30s';

do $$
declare
  c record;
begin
  for c in
    select conname
    from pg_catalog.pg_constraint
    where conrelid = 'public.email_providers'::regclass
      and contype = 'c'
      and (
        pg_catalog.pg_get_constraintdef(oid) ~ '\mdaily_budget\M'
        or pg_catalog.pg_get_constraintdef(oid) ~ '\mperiod_budget\M'
      )
  loop
    execute pg_catalog.format('alter table public.email_providers drop constraint %I', c.conname);
  end loop;
end
$$;

alter table public.email_providers
  add constraint email_providers_daily_budget_nonnegative check (daily_budget >= 0),
  add constraint email_providers_period_budget_nonnegative check (period_budget >= 0);

update public.email_providers
set daily_budget = 0,
    period_budget = 0,
    enabled = case
      when provider = 'loops' and suspended_reason is null then true
      else enabled
    end;

create or replace function public.email_gateway_activated(p_activate boolean, p_environment text, p_eligible text[])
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
        and provider <> 'resend'
    ) then raise exception 'Email gateway has no eligible provider'; end if;
    update public.email_providers set gateway_activated_at = pg_catalog.clock_timestamp()
      where provider = 'resend';
  end if;
  return true;
end
$$;

create or replace function public.reserve_email_gateway_attempt(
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
      if usage_record.requests_last_second >= 4 then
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

create or replace function app_security.impl_staff_email_gateway(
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
        ) order by p.priority, p.provider) into result
      from public.email_providers p
      cross join lateral app_security.email_gateway_usage(p.provider, pg_catalog.now()) u;
    when 'configure' then
      update public.email_providers p
        set enabled = p_enabled, priority = p_priority,
          daily_budget = coalesce(p_daily, p.daily_budget),
          period_budget = coalesce(p_period, p.period_budget),
          suspended_reason = case when p_enabled then null else p.suspended_reason end
        where p.provider = p_provider and p.provider <> 'resend'
        returning pg_catalog.to_jsonb(p) into result;
      if not found then raise exception 'Unknown transactional provider'; end if;
      perform app_security.log_audit_event('email_gateway_configure', 'email_gateway', null,
        pg_catalog.jsonb_build_object('provider', p_provider, 'enabled', p_enabled, 'priority', p_priority,
          'daily_budget', coalesce(p_daily, 0), 'period_budget', coalesce(p_period, 0)));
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

commit;
