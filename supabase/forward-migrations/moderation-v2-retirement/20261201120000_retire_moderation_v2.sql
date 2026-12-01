-- Scoped forward migration to retire Moderation V2 safely in FairSwapTest and FairSwapProd.
-- Fail-closed on active V2 settings, unexpected shared-table triggers, or remaining dependencies.
-- Disables Test's five shared-table V2 triggers, returns V2-protected pending_review listings
-- to V1 moderation (never auto-approving), drops the three public V2 input wrappers,
-- and preserves all historical V2 evidence as well as IDV/consent/revocation infrastructure.
begin;
set local lock_timeout = '5s';
set local statement_timeout = '30s';

-- Acquire deterministic table locks across catalog inspection, trigger retirement,
-- and V1 moderation queue restoration.
lock table only public.listings, only public.listing_media, only public.listing_moderation_requests
  in share row exclusive mode;

do $$
declare
  v2_enabled text;
  v2_mode text;
  v1_switch text;
  dep_record record;
  trg_record record;
  matched_triggers integer := 0;
  enabled_v2_triggers integer := 0;
  has_seal_bundles boolean := pg_catalog.to_regclass('app_moderation_v2.seal_bundles') is not null;
  requeued_count integer := 0;
  wrapper_oid oid;
  wrapper_sig text;
begin
  -- 1. Fail-closed settings and schema checks.
  select setting_value into v2_enabled
  from public.app_system_settings
  where setting_key = 'moderation_v2_enabled';

  select setting_value into v2_mode
  from public.app_system_settings
  where setting_key = 'moderation_v2_mode';

  if v2_enabled is distinct from 'false' or v2_mode is distinct from 'disabled' then
    raise exception 'Moderation V2 must be disabled before retirement (enabled=%, mode=%)',
      v2_enabled, v2_mode;
  end if;

  select setting_value into v1_switch
  from public.app_system_settings
  where setting_key = 'moderation_automation_enabled';

  if v1_switch is null or v1_switch not in ('true', 'false') then
    raise exception 'V1 moderation_automation_enabled setting is missing or invalid: %', v1_switch;
  end if;

  if not exists (
    select 1 from pg_catalog.pg_namespace where nspname = 'app_moderation_v2'
  ) then
    raise exception 'Missing app_moderation_v2 schema';
  end if;

  if exists (
    select 1 from app_moderation_v2.policy_registry where is_approved = true
  ) then
    raise exception 'Moderation V2 policy_registry still has approved policies';
  end if;

  -- 2. Verify V1 moderation triggers remain active and intact.
  if (
    select tgenabled
    from pg_catalog.pg_trigger
    where tgrelid = 'public.listings'::regclass
      and tgname = 'trg_listing_moderation_enqueue'
      and not tgisinternal
  ) is distinct from 'O' then
    raise exception 'V1 trg_listing_moderation_enqueue trigger on public.listings is missing or disabled';
  end if;

  if (
    select tgenabled
    from pg_catalog.pg_trigger
    where tgrelid = 'public.listing_moderation_requests'::regclass
      and tgname = 'trg_moderation_request_immediate_dispatch'
      and not tgisinternal
  ) is distinct from 'O' then
    raise exception 'V1 trg_moderation_request_immediate_dispatch trigger is missing or disabled';
  end if;

  -- 3. Fail-closed dependency checks across cron jobs, routines, policies, and pg_depend.
  if pg_catalog.to_regclass('cron.job') is not null then
    for dep_record in
      select jobid, jobname
      from cron.job
      where active
        and (
          command ~* 'app_moderation_v2'
          or command ~* 'claim_moderation_v2_input'
          or command ~* 'heartbeat_moderation_v2_input'
          or command ~* 'finalize_moderation_v2_input'
        )
    loop
      raise exception 'Active cron job % (%) still references Moderation V2',
        dep_record.jobname, dep_record.jobid;
    end loop;
  end if;

  for dep_record in
    select n.nspname as schema_name, p.proname as proc_name
    from pg_catalog.pg_proc p
    join pg_catalog.pg_namespace n on n.oid = p.pronamespace
    where n.nspname not in ('pg_catalog', 'information_schema', 'app_moderation_v2')
      and p.oid is distinct from pg_catalog.to_regprocedure('public.claim_moderation_v2_input(text,text,integer)')
      and p.oid is distinct from pg_catalog.to_regprocedure('public.heartbeat_moderation_v2_input(text,uuid,uuid,text,integer)')
      and p.oid is distinct from pg_catalog.to_regprocedure('public.finalize_moderation_v2_input(text,uuid,uuid,text,jsonb)')
      and (
        p.prosrc ~* 'app_moderation_v2'
        or p.prosrc ~* 'claim_moderation_v2_input'
        or p.prosrc ~* 'heartbeat_moderation_v2_input'
        or p.prosrc ~* 'finalize_moderation_v2_input'
      )
  loop
    raise exception 'Routine %.% still references Moderation V2',
      dep_record.schema_name, dep_record.proc_name;
  end loop;

  for dep_record in
    select n.nspname as schema_name, c.relname as table_name, pol.polname as policy_name
    from pg_catalog.pg_policy pol
    join pg_catalog.pg_class c on c.oid = pol.polrelid
    join pg_catalog.pg_namespace n on n.oid = c.relnamespace
    where n.nspname <> 'app_moderation_v2'
      and (
        coalesce(pg_catalog.pg_get_expr(pol.polqual, pol.polrelid), '') ~* 'app_moderation_v2|claim_moderation_v2_input|heartbeat_moderation_v2_input|finalize_moderation_v2_input'
        or coalesce(pg_catalog.pg_get_expr(pol.polwithcheck, pol.polrelid), '') ~* 'app_moderation_v2|claim_moderation_v2_input|heartbeat_moderation_v2_input|finalize_moderation_v2_input'
      )
  loop
    raise exception 'RLS policy % on %.% still references Moderation V2',
      dep_record.policy_name, dep_record.schema_name, dep_record.table_name;
  end loop;

  foreach wrapper_sig in array array[
    'public.claim_moderation_v2_input(text,text,integer)',
    'public.heartbeat_moderation_v2_input(text,uuid,uuid,text,integer)',
    'public.finalize_moderation_v2_input(text,uuid,uuid,text,jsonb)'
  ] loop
    wrapper_oid := pg_catalog.to_regprocedure(wrapper_sig);
    if wrapper_oid is not null then
      if exists (
        select 1
        from pg_catalog.pg_depend d
        where d.refclassid = 'pg_catalog.pg_proc'::regclass
          and d.refobjid = wrapper_oid
      ) then
        raise exception 'Database object still depends on %', wrapper_sig;
      end if;
    end if;
  end loop;

  -- 4. Inventory and retire shared-table V2 triggers (5 on Test, 0 on Production).
  for trg_record in
    select
      cn.nspname as table_schema,
      c.relname as table_name,
      t.tgname as trigger_name,
      t.tgenabled as trigger_enabled,
      p.proname as proc_name
    from pg_catalog.pg_trigger t
    join pg_catalog.pg_class c on c.oid = t.tgrelid
    join pg_catalog.pg_namespace cn on cn.oid = c.relnamespace
    join pg_catalog.pg_proc p on p.oid = t.tgfoid
    join pg_catalog.pg_namespace pn on pn.oid = p.pronamespace
    where not t.tgisinternal
      and t.tgconstraint = 0
      and c.relkind = 'r'
      and cn.nspname <> 'app_moderation_v2'
      and pn.nspname = 'app_moderation_v2'
    order by cn.nspname, c.relname, t.tgname
  loop
    if not (
      (trg_record.table_schema = 'public' and trg_record.table_name = 'listings'
        and trg_record.trigger_name = 'zzzy_p3_capture_actor' and trg_record.proc_name = 'p3_capture_actor')
      or (trg_record.table_schema = 'public' and trg_record.table_name = 'listings'
        and trg_record.trigger_name = 'zzzz_p3_registry_guard' and trg_record.proc_name = 'p3_row_guard')
      or (trg_record.table_schema = 'public' and trg_record.table_name = 'listing_media'
        and trg_record.trigger_name = 'zzzy_p3_capture_actor' and trg_record.proc_name = 'p3_capture_actor')
      or (trg_record.table_schema = 'public' and trg_record.table_name = 'listing_media'
        and trg_record.trigger_name = 'zzzz_p3_registry_guard' and trg_record.proc_name = 'p3_row_guard')
      or (trg_record.table_schema = 'public' and trg_record.table_name = 'listing_moderation_requests'
        and trg_record.trigger_name = 'aaa_p3_exclude_v1' and trg_record.proc_name = 'p3_exclude_v1')
    ) then
      raise exception 'Unexpected Moderation V2 shared-table trigger % on %.% (fn app_moderation_v2.%)',
        trg_record.trigger_name, trg_record.table_schema, trg_record.table_name, trg_record.proc_name;
    end if;

    matched_triggers := matched_triggers + 1;

    if trg_record.trigger_enabled <> 'D' then
      execute pg_catalog.format(
        'alter table only %I.%I disable trigger %I',
        trg_record.table_schema,
        trg_record.table_name,
        trg_record.trigger_name
      );
    end if;
  end loop;

  if matched_triggers not in (0, 5) then
    raise exception 'Expected 0 (Production) or 5 (Test) Moderation V2 shared-table triggers, found %',
      matched_triggers;
  end if;

  select count(*) into enabled_v2_triggers
  from pg_catalog.pg_trigger t
  join pg_catalog.pg_class c on c.oid = t.tgrelid
  join pg_catalog.pg_namespace cn on cn.oid = c.relnamespace
  join pg_catalog.pg_proc p on p.oid = t.tgfoid
  join pg_catalog.pg_namespace pn on pn.oid = p.pronamespace
  where not t.tgisinternal
    and t.tgenabled <> 'D'
    and cn.nspname <> 'app_moderation_v2'
    and pn.nspname = 'app_moderation_v2';

  if enabled_v2_triggers <> 0 then
    raise exception 'Enabled Moderation V2 triggers remain outside app_moderation_v2: %', enabled_v2_triggers;
  end if;

  -- 5. Safely return any V2-protected pending_review listings to V1 moderation
  --    at their current listing revision without ever approving or publishing them automatically.
  if has_seal_bundles then
    execute $requeue$
      with protected as (
        select l.id, l.revision, l.title, l.description
        from public.listings l
        where l.status = 'pending_review'::public.listing_status_enum
          and (
            exists (
              select 1 from app_moderation_v2.requests v2r where v2r.listing_id = l.id
            )
            or exists (
              select 1 from app_moderation_v2.seal_bundles sb where sb.listing_id = l.id
            )
          )
      ),
      superseded_stale as (
        update public.listing_moderation_requests r
        set status = 'superseded'::public.moderation_request_status,
            updated_at = pg_catalog.clock_timestamp()
        from protected p
        where r.listing_id = p.id
          and r.listing_revision <> p.revision
          and r.status in ('pending', 'claimed', 'retry')
      ),
      inserted as (
        insert into public.listing_moderation_requests (
          listing_id,
          listing_revision,
          generation_id,
          status,
          evaluated_title,
          evaluated_description,
          created_at,
          updated_at
        )
        select
          p.id,
          p.revision,
          pg_catalog.gen_random_uuid(),
          'pending'::public.moderation_request_status,
          p.title,
          p.description,
          pg_catalog.clock_timestamp(),
          pg_catalog.clock_timestamp()
        from protected p
        where not exists (
          select 1
          from public.listing_moderation_requests r
          where r.listing_id = p.id
            and r.listing_revision = p.revision
            and r.status in ('pending', 'claimed', 'retry')
        )
        returning 1
      )
      select count(*) from inserted
    $requeue$ into requeued_count;
  else
    with protected as (
      select l.id, l.revision, l.title, l.description
      from public.listings l
      where l.status = 'pending_review'::public.listing_status_enum
        and exists (
          select 1 from app_moderation_v2.requests v2r where v2r.listing_id = l.id
        )
    ),
    superseded_stale as (
      update public.listing_moderation_requests r
      set status = 'superseded'::public.moderation_request_status,
          updated_at = pg_catalog.clock_timestamp()
      from protected p
      where r.listing_id = p.id
        and r.listing_revision <> p.revision
        and r.status in ('pending', 'claimed', 'retry')
    ),
    inserted as (
      insert into public.listing_moderation_requests (
        listing_id,
        listing_revision,
        generation_id,
        status,
        evaluated_title,
        evaluated_description,
        created_at,
        updated_at
      )
      select
        p.id,
        p.revision,
        pg_catalog.gen_random_uuid(),
        'pending'::public.moderation_request_status,
        p.title,
        p.description,
        pg_catalog.clock_timestamp(),
        pg_catalog.clock_timestamp()
      from protected p
      where not exists (
        select 1
        from public.listing_moderation_requests r
        where r.listing_id = p.id
          and r.listing_revision = p.revision
          and r.status in ('pending', 'claimed', 'retry')
      )
      returning 1
    )
    select count(*) into requeued_count from inserted;
  end if;
end;
$$;

-- 6. Drop the three public V2 input wrapper RPCs fail-closed (RESTRICT).
drop function if exists public.claim_moderation_v2_input(text, text, integer) restrict;
drop function if exists public.heartbeat_moderation_v2_input(text, uuid, uuid, text, integer) restrict;
drop function if exists public.finalize_moderation_v2_input(text, uuid, uuid, text, jsonb) restrict;

commit;
