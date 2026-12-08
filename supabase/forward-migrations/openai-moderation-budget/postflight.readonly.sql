begin read only;
set local statement_timeout = '15s';
select jsonb_build_object(
  'columns_present', (
    select count(*) = 3
    from information_schema.columns
    where table_schema = 'public'
      and table_name = 'listing_moderation_requests'
      and column_name in ('budget_defer_count', 'last_moderation_error_code', 'last_moderation_diagnostics')
  ),
  'tables_rls_forced', (
    select count(*) = 3
      and bool_and(
        c.relrowsecurity
        and c.relforcerowsecurity
        and not pg_catalog.has_table_privilege('public', c.oid, 'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
        and not pg_catalog.has_table_privilege('anon', c.oid, 'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
        and not pg_catalog.has_table_privilege('authenticated', c.oid, 'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
        and not pg_catalog.has_table_privilege('service_role', c.oid, 'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
        and not pg_catalog.has_any_column_privilege('public', c.oid, 'SELECT,INSERT,UPDATE,REFERENCES')
        and not pg_catalog.has_any_column_privilege('anon', c.oid, 'SELECT,INSERT,UPDATE,REFERENCES')
        and not pg_catalog.has_any_column_privilege('authenticated', c.oid, 'SELECT,INSERT,UPDATE,REFERENCES')
        and not pg_catalog.has_any_column_privilege('service_role', c.oid, 'SELECT,INSERT,UPDATE,REFERENCES')
      )
    from pg_catalog.pg_class c
    where c.oid in (
      pg_catalog.to_regclass('app_security.openai_moderation_budget_state'),
      pg_catalog.to_regclass('app_security.openai_moderation_budget_ledger'),
      pg_catalog.to_regclass('app_security.openai_moderation_subcheck_progress')
    )
  ),
  'seed_state_present', exists (
    select 1 from app_security.openai_moderation_budget_state where singleton_id = 1
  ),
  'rpc_acl_least_privilege', (
    select count(*) = 12
      and bool_and(
        pg_catalog.has_function_privilege('service_role', p.oid, 'EXECUTE')
        and not pg_catalog.has_function_privilege('public', p.oid, 'EXECUTE')
        and not pg_catalog.has_function_privilege('anon', p.oid, 'EXECUTE')
        and not pg_catalog.has_function_privilege('authenticated', p.oid, 'EXECUTE')
        and 'search_path=""' = any(p.proconfig)
      )
    from pg_catalog.pg_proc p
    where p.oid in (
      pg_catalog.to_regprocedure('app_security.acquire_openai_moderation_budget(uuid,uuid,integer,integer,integer,integer)'),
      pg_catalog.to_regprocedure('public.acquire_openai_moderation_budget(uuid,uuid,integer,integer,integer,integer)'),
      pg_catalog.to_regprocedure('app_security.complete_openai_moderation_budget(uuid,text,integer,text,integer,integer)'),
      pg_catalog.to_regprocedure('public.complete_openai_moderation_budget(uuid,text,integer,text,integer,integer)'),
      pg_catalog.to_regprocedure('app_security.load_openai_moderation_progress(uuid,uuid,integer,uuid,text)'),
      pg_catalog.to_regprocedure('public.load_openai_moderation_progress(uuid,uuid,integer,uuid,text)'),
      pg_catalog.to_regprocedure('app_security.save_openai_moderation_subcheck(uuid,uuid,integer,uuid,text,text,text,text,text,boolean,boolean,jsonb,jsonb)'),
      pg_catalog.to_regprocedure('public.save_openai_moderation_subcheck(uuid,uuid,integer,uuid,text,text,text,text,text,boolean,boolean,jsonb,jsonb)'),
      pg_catalog.to_regprocedure('app_security.defer_moderation_request_for_budget(uuid,uuid,timestamptz,text,jsonb)'),
      pg_catalog.to_regprocedure('public.defer_moderation_request_for_budget(uuid,uuid,timestamptz,text,jsonb)'),
      pg_catalog.to_regprocedure('app_security.renew_moderation_request_lease(uuid,uuid,integer)'),
      pg_catalog.to_regprocedure('public.renew_moderation_request_lease(uuid,uuid,integer)')
    )
  )
)::text;
commit;
