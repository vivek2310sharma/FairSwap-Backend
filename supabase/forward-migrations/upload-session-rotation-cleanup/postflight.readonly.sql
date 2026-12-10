-- Run in an authorized target as the database operator. Any false value is a
-- failed postflight. This reads function definitions, grants, RLS configuration
-- only. It never writes and never reports physical storage cleanup as complete.
begin read only;

with rotation as (
  select p.oid, p.proowner, p.prosrc, p.prosecdef, p.proacl, p.proconfig
  from pg_catalog.pg_proc p
  where p.oid = pg_catalog.to_regprocedure('app_security.make_posting_session_room(uuid,boolean)')
), budget as (
  select p.oid, p.prosrc, p.prosecdef, p.proacl, p.proconfig
  from pg_catalog.pg_proc p
  where p.oid = pg_catalog.to_regprocedure('app_security.guard_posting_session_replay()')
), cleanup as (
  select p.oid, p.prosrc, p.prosecdef, p.proacl, p.proconfig
  from pg_catalog.pg_proc p
  where p.oid = pg_catalog.to_regprocedure('app_security.impl_posting_v2_cleanup(text,uuid)')
), core as (
  select p.prosrc from pg_catalog.pg_proc p
  where p.oid = pg_catalog.to_regprocedure('app_security.impl_posting_session_core_v1(uuid,text,uuid,uuid)')
), specialist as (
  select p.prosrc from pg_catalog.pg_proc p
  where p.oid = pg_catalog.to_regprocedure('app_security.specialist_photo_session(uuid,text,uuid,uuid,text,uuid,uuid[])')
)
select jsonb_build_object(
  'rotation_function_installed', (select count(*) = 1 from rotation),
  'rotation_is_private_definer', (
    select coalesce(bool_and(r.prosecdef
      and coalesce(r.proconfig @> array['search_path=""'], false)
      and not exists (select 1 from pg_catalog.aclexplode(coalesce(r.proacl, pg_catalog.acldefault('f', r.proowner))) a where a.grantee = 0)
      and not has_function_privilege('anon', r.oid, 'EXECUTE')
      and not has_function_privilege('authenticated', r.oid, 'EXECUTE')
      and not has_function_privilege('service_role', r.oid, 'EXECUTE')), false)
    from rotation r),
  'rotation_makes_media_cleanup_eligible', (
    select coalesce(bool_and(strpos(r.prosrc, 'cleanup_after = now()') > 0), false) from rotation r),
  'rotation_has_no_expired_count_gate', (
    select coalesce(bool_and(strpos(r.prosrc, 'retained') = 0), false) from rotation r),
  'rotation_protects_existing_ad_edits', (
    select coalesce(bool_and(strpos(r.prosrc, 'listing_edit_photo_sessions') > 0), false) from rotation r),
  'rotation_keeps_active_session_cap', (
    select coalesce(bool_and(strpos(r.prosrc, 'if active_count < 5 then return; end if;') > 0
      and strpos(r.prosrc, 'UPLOAD_SESSION_LIMIT') > 0), false)
    from rotation r),
  'rotation_enforces_backlog_limit', (
    select coalesce(bool_and(
      strpos(r.prosrc, '268435456') > 0
      and strpos(r.prosrc, 'expires_at <= now()') > 0
      and strpos(r.prosrc, 'current_setting') = 0
      and strpos(r.prosrc, 'if backlog_bytes >= 268435456') > 0
      and strpos(r.prosrc, 'if backlog_bytes >= 268435456') < strpos(r.prosrc, 'if active_count < 5')
    ), false)
    from rotation r),
  'renewable_budget_unchanged', (
    select coalesce(bool_and(b.prosecdef
      and strpos(b.prosrc, 'UPLOAD_SESSION_HISTORY_LIMIT') > 0
      and strpos(b.prosrc, '50::numeric') > 0), false)
    from budget b),
  'cleanup_worker_contract_unchanged', (
    select coalesce(bool_and(c.prosecdef
      and strpos(replace(c.prosrc, ' ', ''), 'cleanup_after<=now()') > 0
      and not has_function_privilege('anon', c.oid, 'EXECUTE')
      and not has_function_privilege('authenticated', c.oid, 'EXECUTE')), false)
    from cleanup c),
  'allocators_still_rotate', (
    (select coalesce(bool_and(strpos(coalesce(c.prosrc, ''), 'make_posting_session_room(u,p_operation') > 0), false) from core c)
    and (select coalesce(bool_and(strpos(coalesce(s.prosrc, ''), 'make_posting_session_room(u,false)') > 0), false) from specialist s))
);

commit;
