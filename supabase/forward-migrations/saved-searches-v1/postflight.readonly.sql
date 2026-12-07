-- Run in an authorized target as the database operator. Any false value is a
-- failed postflight. This reads schema, grants and RLS configuration only.
begin read only;

select jsonb_build_object(
  'table_rls_forced', (
    select coalesce(c.relrowsecurity and c.relforcerowsecurity, false)
    from pg_catalog.pg_class c
    where c.oid = 'public.saved_searches'::regclass
  ),
  'minimal_grants', (
    select not has_table_privilege('anon', 'public.saved_searches', 'SELECT,INSERT,UPDATE,DELETE')
       and has_table_privilege('authenticated', 'public.saved_searches', 'SELECT')
       and has_table_privilege('authenticated', 'public.saved_searches', 'DELETE')
       and not has_table_privilege('authenticated', 'public.saved_searches', 'INSERT')
       and not has_table_privilege('authenticated', 'public.saved_searches', 'UPDATE')
  ),
  'save_search_rpc_acl', (
    select to_regprocedure('public.save_search(text,jsonb)') is not null
       and has_function_privilege('authenticated', 'public.save_search(text,jsonb)', 'EXECUTE')
       and not has_function_privilege('anon', 'public.save_search(text,jsonb)', 'EXECUTE')
       and to_regprocedure('app_security.impl_save_search(text,jsonb)') is not null
       and has_function_privilege('authenticated', 'app_security.impl_save_search(text,jsonb)', 'EXECUTE')
       and not has_function_privilege('anon', 'app_security.impl_save_search(text,jsonb)', 'EXECUTE')
  ),
  'export_wrapper_acl', (
    select to_regprocedure('app_security.impl_fulfill_data_export(uuid)') is not null
       and to_regprocedure('app_security.impl_fulfill_data_export_before_saved_searches(uuid)') is not null
       and has_function_privilege('authenticated', 'app_security.impl_fulfill_data_export(uuid)', 'EXECUTE')
       and not has_function_privilege('authenticated', 'app_security.impl_fulfill_data_export_before_saved_searches(uuid)', 'EXECUTE')
       and not has_function_privilege('service_role', 'app_security.impl_fulfill_data_export_before_saved_searches(uuid)', 'EXECUTE')
  )
);

commit;
