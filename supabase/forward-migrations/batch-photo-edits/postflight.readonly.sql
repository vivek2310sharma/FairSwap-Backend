-- Run in an authorized target as the database operator. Any false value is a
-- failed postflight. This reads schema, grants and active moderation state only.
begin read only;

with rpc as (
  select to_regprocedure(signature) oid from (values
    ('public.listing_edit_photo_session(uuid,uuid,integer,text,uuid,uuid[])'),
    ('public.seller_batch_save_listing(uuid,integer,jsonb,uuid,uuid[],uuid,text,uuid,jsonb,text)'),
    ('public.check_seller_batch_save_receipt(uuid,integer,jsonb,uuid,uuid[],uuid,text,uuid,jsonb,text)')
  ) f(signature)
), private_tables as (
  select to_regclass(name) oid from (values
    ('app_security.listing_edit_photo_sessions'),
    ('app_security.listing_edit_batch_receipts'),
    ('app_security.listing_batch_save_locks')
  ) t(name)
)
select jsonb_build_object(
  'authenticated_rpc_only', (select bool_and(oid is not null
    and has_function_privilege('authenticated', oid, 'EXECUTE')
    and not has_function_privilege('anon', oid, 'EXECUTE')
    and not has_function_privilege('service_role', oid, 'EXECUTE')) from rpc),
  'private_tables', (select bool_and(t.oid is not null and c.relrowsecurity
    and not has_table_privilege('anon', t.oid, 'SELECT,INSERT,UPDATE,DELETE')
    and not has_table_privilege('authenticated', t.oid, 'SELECT,INSERT,UPDATE,DELETE')
    and not has_table_privilege('service_role', t.oid, 'SELECT,INSERT,UPDATE,DELETE'))
    from private_tables t left join pg_class c on c.oid = t.oid),
  'v1_moderation_triggers_active', (
    select count(*) = 2
    from pg_catalog.pg_trigger
    where (tgrelid = 'public.listings'::regclass and tgname = 'trg_listing_moderation_enqueue' and tgenabled = 'O')
       or (tgrelid = 'public.listing_moderation_requests'::regclass and tgname = 'trg_moderation_request_immediate_dispatch' and tgenabled = 'O')
  ),
  'v2_triggers_still_disabled', not exists (
    select 1
    from pg_catalog.pg_trigger t
    join pg_catalog.pg_class c on c.oid = t.tgrelid
    join pg_catalog.pg_namespace cn on cn.oid = c.relnamespace
    join pg_catalog.pg_proc p on p.oid = t.tgfoid
    join pg_catalog.pg_namespace pn on pn.oid = p.pronamespace
    where not t.tgisinternal
      and t.tgenabled <> 'D'
      and cn.nspname <> 'app_moderation_v2'
      and pn.nspname = 'app_moderation_v2'
  )
);

commit;
