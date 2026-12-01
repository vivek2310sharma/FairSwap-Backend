begin;
set local lock_timeout = '5s';
set local statement_timeout = '30s';

do $$
declare
  fn_spec record;
  fn_oid oid;
  has_service_role boolean := exists (
    select 1 from pg_catalog.pg_roles where rolname = 'service_role'
  );
  unexpected_dep_count integer;
begin
  for fn_spec in
    select signature, is_required
    from (
      values
        ('public.handle_listing_before_insert()', true),
        ('public.handle_listing_before_update()', true),
        ('public.handle_listing_media_after_insert()', true),
        ('public.handle_listing_media_after_processing_update()', true),
        ('public.handle_listing_media_before_delete()', true),
        ('public.handle_listing_media_before_insert()', true),
        ('public.handle_listing_media_reorder_statement()', true),
        ('public.handle_listing_moderation_enqueue()', true),
        ('public.handle_listing_slug_change()', true),
        ('public.handle_listing_status_transition()', true),
        ('public.rls_auto_enable()', true),
        ('public.trg_fn_listing_transition_notification()', true),
        ('public.validate_listing_cover_photo()', true),
        ('public.handle_support_message_before_insert()', false),
        ('public.handle_support_ticket_before_insert()', false)
    ) as specs(signature, is_required)
  loop
    fn_oid := pg_catalog.to_regprocedure(fn_spec.signature);

    if fn_oid is null then
      if fn_spec.is_required then
        raise exception 'Required trigger function missing: %', fn_spec.signature;
      end if;
      continue;
    end if;

    if not exists (
      select 1
      from pg_catalog.pg_proc p
      where p.oid = fn_oid
        and p.prorettype = any (array[
          'pg_catalog.trigger'::regtype,
          'pg_catalog.event_trigger'::regtype
        ])
    ) then
      raise exception 'Function is not a trigger or event_trigger function: %', fn_spec.signature;
    end if;

    select count(*)
    into unexpected_dep_count
    from pg_catalog.pg_depend d
    where d.refclassid = 'pg_catalog.pg_proc'::regclass
      and d.refobjid = fn_oid
      and d.classid <> all (array[
        'pg_catalog.pg_trigger'::regclass,
        'pg_catalog.pg_event_trigger'::regclass
      ]);

    if unexpected_dep_count > 0 then
      raise exception 'Unexpected non-trigger dependencies found for %', fn_spec.signature;
    end if;

    execute format('revoke execute on function %s from public, anon, authenticated', fn_spec.signature);

    if has_service_role then
      execute format('grant execute on function %s to service_role', fn_spec.signature);
    end if;
  end loop;
end;
$$;

commit;
