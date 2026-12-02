-- Run in an authorized target as the database operator. Any false value is a
-- failed postflight. This reads schema, grants and release gates only.
begin read only;

with expected(chooser, paths) as (values
  ('v2-cars',9), ('v2-motorcycles-scooters',9), ('v2-houses-apartments',5),
  ('v2-pg-hostels-guest-houses',4), ('v2-flatmates-shared-rooms',1)
), specialist_paths as (
  select 'v2-cars' chooser,p.category_id,p.version_id
    from public.car_category_contracts p join public.car_contract_versions v on p.version_id=v.id
    where v.contract_key='cars-draft-v1' and v.new_assignment_enabled
  union all
  select 'v2-motorcycles-scooters',p.category_id,p.version_id
    from public.vehicle_category_contracts p join public.vehicle_contract_versions v on p.version_id=v.id
    where v.contract_key='two-wheeler-draft-v1' and v.new_assignment_enabled
  union all
  select case when p.source_path->>1='Residential for Rent' then 'v2-houses-apartments'
    when p.source_path->>2='Flatmates & Shared Rooms' then 'v2-flatmates-shared-rooms'
    else 'v2-pg-hostels-guest-houses' end,p.category_id,p.version_id
    from public.property_category_contracts p join public.property_contract_versions v on p.version_id=v.id
    where v.contract_key='property-rental-draft-v1' and v.new_assignment_enabled
), rpc as (
  select to_regprocedure(signature) oid from (values
    ('public.specialist_photo_session(uuid,text,uuid,uuid,text,uuid,uuid[])'),
    ('public.specialist_photo_submit(uuid,text,uuid,uuid,jsonb,jsonb,text,uuid[])')
  ) f(signature)
), private_tables as (
  select to_regclass(name) oid from (values
    ('app_security.specialist_photo_sessions'),('app_security.specialist_photo_receipts')
  ) t(name)
)
select jsonb_build_object(
  'authenticated_rpc_only', (select bool_and(oid is not null
    and has_function_privilege('authenticated',oid,'EXECUTE')
    and not has_function_privilege('anon',oid,'EXECUTE')
    and not has_function_privilege('service_role',oid,'EXECUTE')) from rpc),
  'private_tables', (select bool_and(t.oid is not null and c.relrowsecurity
    and not has_table_privilege('anon',t.oid,'SELECT,INSERT,UPDATE,DELETE')
    and not has_table_privilege('authenticated',t.oid,'SELECT,INSERT,UPDATE,DELETE')
    and not has_table_privilege('service_role',t.oid,'SELECT,INSERT,UPDATE,DELETE'))
    from private_tables t left join pg_class c on c.oid=t.oid),
  'binding_trigger', exists(select 1 from pg_trigger where tgrelid='public.listings'::regclass
    and tgname='a_specialist_photo_listing_id' and tgenabled='O'
    and tgfoid=to_regprocedure('app_security.specialist_photo_listing_id()')),
  'exact_active_paths', (select bool_and(app_security.canonical_family_chooser_v1(e.chooser)
    and (select count(*) from specialist_paths p where p.chooser=e.chooser
      and app_security.specialist_photo_family(p.chooser,p.category_id,p.version_id) is not null)=e.paths)
    from expected e),
  'canonical_ids_are_non_writable', (select count(*)=5 and bool_and(not c.new_listing_enabled and not coalesce(g.enabled,false))
    from expected e join public.categories c on c.slug=e.chooser
    left join app_security.ordinary_goods_contracts_v3 g on g.category_id=c.id)
);

commit;
