begin read only;
set local statement_timeout = '15s';
select pg_catalog.jsonb_build_object(
  'iphone_15_capacities', (
    select count(*) = 4 and bool_and(m.storage_options is not distinct from specs.capacities)
    from public.phone_models m join public.phone_brands b on b.id = m.brand_id
    join (values
      ('iPhone 15',         array['128 GB','256 GB','512 GB']),
      ('iPhone 15 Plus',    array['128 GB','256 GB','512 GB']),
      ('iPhone 15 Pro',     array['128 GB','256 GB','512 GB','1 TB']),
      ('iPhone 15 Pro Max', array['256 GB','512 GB','1 TB'])
    ) as specs(model_name, capacities) on specs.model_name = m.name
    where b.name = 'Apple' and not m.other
  ),
  'storage_write_guard', exists (
    select 1 from pg_catalog.pg_trigger t
    where t.tgrelid = 'public.listing_mobile_contexts'::regclass
      and t.tgfoid = 'app_security.validate_phone_storage()'::regprocedure
      and t.tgenabled = 'O'
  ),
  'catalogue_contract', pg_catalog.strpos(
    pg_catalog.pg_get_functiondef('public.posting_v2_catalogue()'::regprocedure), 'm.storage_options'
  ) > 0,
  'property_floor_contract', pg_catalog.strpos(
    pg_catalog.pg_get_functiondef('app_security.validate_property_components(jsonb,jsonb,text,jsonb)'::regprocedure),
    'Floor level cannot exceed the total number of floors.'
  ) > 0
);
commit;
