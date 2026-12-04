-- Read-only. The same predicate gates rehearsal, Test, and Production.
with functions(signature, definer, marker, visibility) as (
  values
    ('app_security.guard_posting_session_replay()', true, 'posting_session_allocation_budgets', 'private'),
    ('app_security.make_posting_session_room(uuid,boolean)', true, 'p_blank_only', 'private'),
    ('app_security.read_retired_posting_session(uuid,uuid,uuid,boolean)', false, 'retired.protected', 'private'),
    ('app_security.impl_posting_session_core_v1(uuid,text,uuid,uuid)', true, 'make_posting_session_room(u,p_operation', 'core'),
    ('app_security.specialist_photo_session(uuid,text,uuid,uuid,text,uuid,uuid[])', true, 'make_posting_session_room(u,false)', 'rpc'),
    ('app_security.ordinary_goods_session_v3(text,uuid,text,uuid)', true, 'read_retired_posting_session', 'rpc'),
    ('app_security.impl_tablet_v1_session(uuid,text)', true, 'read_retired_posting_session', 'rpc')
), inspected as (
  select f.*, p.oid, p.prosrc, p.proowner, p.proacl, p.prosecdef, p.proconfig
  from functions f left join pg_catalog.pg_proc p on p.oid = pg_catalog.to_regprocedure(f.signature)
), triggers as (
  select t.tgname, t.tgtype, t.tgenabled, t.tgfoid
  from pg_catalog.pg_trigger t
  where t.tgrelid = pg_catalog.to_regclass('public.posting_upload_sessions') and not t.tgisinternal
    and t.tgname in ('guard_posting_session_replay', 'remember_posting_session_id')
), private_tables(tbl) as (
  values ('app_security.retired_posting_session_ids'), ('app_security.posting_session_allocation_budgets')
), relations as (
  select p.tbl, c.* from private_tables p
  left join pg_catalog.pg_class c on c.oid = pg_catalog.to_regclass(p.tbl)
), roles(role) as (values ('anon'), ('authenticated'), ('service_role'))
select case
  when pg_catalog.to_regclass('app_security.posting_session_allocation_budgets') is null
    and exists (select 1 from inspected where signature = 'app_security.guard_posting_session_replay()'
      and oid is not null and strpos(prosrc, marker) = 0)
    and pg_catalog.to_regclass('app_security.retired_posting_session_ids') is not null
    and pg_catalog.to_regclass('app_security.specialist_photo_receipts') is not null
    then 'absent'
  when (select count(*) from relations r where r.oid is not null and r.relkind = 'r' and r.relrowsecurity
    and not exists (select 1 from pg_catalog.aclexplode(coalesce(r.relacl, acldefault('r', r.relowner))) a where a.grantee = 0)
    and not exists (select 1 from roles where has_table_privilege(roles.role, r.oid, 'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER,MAINTAIN')
      or has_any_column_privilege(roles.role, r.oid, 'SELECT,INSERT,UPDATE,REFERENCES'))
    and exists (select 1 from pg_catalog.pg_constraint c where c.conrelid=r.oid and c.contype='f'
      and c.confrelid=pg_catalog.to_regclass('auth.users') and c.confdeltype='c' and c.convalidated)) = 2
    and not exists (select 1 from inspected p where p.oid is null or strpos(p.prosrc, p.marker) = 0
      or p.prosecdef is distinct from p.definer
      or not coalesce(p.proconfig @> array['search_path=""'], false)
      or exists (select 1 from pg_catalog.aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a where a.grantee = 0)
      or exists (select 1 from roles where has_function_privilege(roles.role, p.oid, 'EXECUTE')
        is distinct from (p.visibility = 'rpc' and roles.role = 'authenticated')))
    and (select count(*) from triggers where tgenabled = 'O'
      and tgfoid = pg_catalog.to_regprocedure('app_security.guard_posting_session_replay()')
      and ((tgname = 'guard_posting_session_replay' and tgtype = 7)
        or (tgname = 'remember_posting_session_id' and tgtype = 11))) = 2
    and pg_catalog.to_regclass('app_security.specialist_photo_receipts') is not null
    then 'secure'
  else 'unsafe'
end;
