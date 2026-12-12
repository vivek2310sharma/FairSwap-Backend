begin;
set local lock_timeout = '5s';
set local statement_timeout = '30s';

alter table public.phone_models add column storage_options text[]
  check (storage_options is null or (
    cardinality(storage_options) > 0
    and pg_catalog.array_position(storage_options, null) is null
    and storage_options <@ array['8 GB','16 GB','32 GB','64 GB','128 GB','256 GB','512 GB','1 TB','2 TB']
  ));

-- Apple technical specifications, in order: https://support.apple.com/en-us/111831,
-- https://support.apple.com/en-us/111830, https://support.apple.com/en-us/111829,
-- https://support.apple.com/en-us/111828.
update public.phone_models m
set storage_options = specs.capacities, updated_at = pg_catalog.now()
from public.phone_brands b cross join (values
  ('iPhone 15',         array['128 GB','256 GB','512 GB']),
  ('iPhone 15 Plus',    array['128 GB','256 GB','512 GB']),
  ('iPhone 15 Pro',     array['128 GB','256 GB','512 GB','1 TB']),
  ('iPhone 15 Pro Max', array['256 GB','512 GB','1 TB'])
) as specs(model_name, capacities)
where m.brand_id = b.id and b.name = 'Apple' and m.name = specs.model_name and not m.other;

create or replace function public.posting_v2_catalogue() returns jsonb language sql stable security invoker set search_path='' as $$
 select jsonb_build_object('version',2,'revision',coalesce((select max(updated_at)::text from (select updated_at from public.phone_brands union all select updated_at from public.phone_models) r),'seed-v2'),
 'selection',jsonb_build_object('category','mobiles','subcategory','mobile-phones','version',2),
 'listing_category_id',(select listing_category_id from public.posting_category_definitions where category_key='mobiles' and subcategory_key='mobile-phones' and version=2),
 'enabled',coalesce((select d.enabled and c.is_active from public.posting_category_definitions d join public.categories c on c.id=d.listing_category_id where category_key='mobiles' and subcategory_key='mobile-phones' and version=2),false),
 'brands',coalesce((select jsonb_agg(jsonb_build_object('id',id,'name',name,'aliases',aliases,'sort_order',sort_order) order by sort_order,id) from public.phone_brands where enabled),'[]'::jsonb),
 'models',coalesce((select jsonb_agg(jsonb_build_object('id',m.id,'brand_id',m.brand_id,'name',m.name,'aliases',m.aliases,'older_group',m.older_group,'other',m.other,'sort_order',m.sort_order,'storage_options',m.storage_options) order by m.sort_order,m.id) from public.phone_models m join public.phone_brands b on b.id=m.brand_id where m.enabled and b.enabled),'[]'::jsonb))
$$;
-- Keep existing contexts readable. Check new configurations on writes from
-- every client, including direct authenticated submission RPCs.
create function app_security.validate_phone_storage() returns trigger
language plpgsql set search_path = '' as $$
begin
  if tg_op = 'UPDATE' then
    if row(new.brand_id, new.model_id, new.storage) is not distinct from
       row(old.brand_id, old.model_id, old.storage) then
      return new;
    end if;
  end if;
  if exists (
    select 1 from public.phone_models m
    where m.id = new.model_id and m.brand_id = new.brand_id
      and m.storage_options is not null and not (new.storage = any(m.storage_options))
  ) then
    raise exception using errcode = '22023', message = 'Choose a storage capacity available for this model.';
  end if;
  return new;
end $$;

revoke all on function app_security.validate_phone_storage() from public, anon, authenticated, service_role;
create trigger validate_phone_storage before insert or update of brand_id, model_id, storage
on public.listing_mobile_contexts for each row execute function app_security.validate_phone_storage();

create or replace function app_security.validate_property_components(a jsonb,f jsonb,s text,p jsonb) returns void language plpgsql set search_path='' as $$
declare k text;val jsonb;n numeric;fields jsonb:=p->'fields';expected text:=p->>'basis';dt date;
begin
 if a is null or jsonb_typeof(a)<>'object' or f is null or jsonb_typeof(f)<>'object' then raise exception using errcode='22023',message='Property answers/financial declarations must be objects'; end if;
 for k,val in select * from jsonb_each(a) loop
  if not fields ? k and not(k='area_basis' and fields ? 'area_sqft') then raise exception using errcode='22023',message=k||' does not apply to this category'; end if;
  if k in ('monthly_rent','monthly_rent_per_bed','security_deposit','maintenance','city','locality','society_name') then raise exception using errcode='22023',message='Duplicate financial/location/private attributes are forbidden'; end if;
  if k in ('bhk','bathrooms','floors','total_floors','floor','area_sqft') then
   if jsonb_typeof(val)<>'number' then raise exception using errcode='22023',message='Property numeric answers must be numbers'; end if;
   n:=(val#>>'{}')::numeric;
   if k='area_sqft' then
    if n<=0 or n>1000000000 or n*100<>trunc(n*100) then raise exception using errcode='22023',message='Area is positive square feet with at most two decimals'; end if;
   elsif k='floor' then
    if n<>trunc(n) or n not between -1000 and 1000 then raise exception using errcode='22023',message='Floor is a signed whole level label'; end if;
   elsif n<>trunc(n) or n not between 0 and 10000 or (k in ('floors','total_floors') and n=0) then raise exception using errcode='22023',message='Invalid whole Property count'; end if;
  elsif k in ('attached_bathroom','food_included','ac','wifi','housekeeping','parking') then
   if jsonb_typeof(val)<>'string' or val#>>'{}' not in ('unanswered','yes','no') then raise exception using errcode='22023',message='Amenity requires explicit unanswered/yes/no'; end if;
  elsif k='available_from' then
   if jsonb_typeof(val)<>'string' or val#>>'{}' !~ '^\d{4}-\d{2}-\d{2}$' then raise exception using errcode='22023',message='Enter an actual calendar date'; end if;
   begin dt:=(val#>>'{}')::date; exception when others then raise exception using errcode='22023',message='Enter an actual calendar date'; end;
   if to_char(dt,'YYYY-MM-DD')<>val#>>'{}' then raise exception using errcode='22023',message='Enter an actual calendar date'; end if;
  elsif k='area_basis' then
   if jsonb_typeof(val)<>'string' or val#>>'{}' not in ('unspecified','carpet','built_up','super_built_up') then raise exception using errcode='22023',message='Unsupported area-basis declaration'; end if;
  elsif k in ('furnishing','preferred_tenants','sharing_type','gender','gender_preference') then
   if jsonb_typeof(val)<>'string' or length(trim(val#>>'{}')) not between 1 and 200 then raise exception using errcode='22023',message='Seller text must be 1–200 characters'; end if;
  else raise exception using errcode='22023',message='Unsupported Property answer'; end if;
 end loop;
 if (a->>'floor')::numeric > (a->>'total_floors')::numeric then
  raise exception using errcode='22023',message='Floor level cannot exceed the total number of floors.';
 end if;
 if f-'currency'-'period'-'basis'-'rent'-'deposit'-'maintenance'<>'{}' or f->>'currency' is distinct from 'INR' or f->>'period' is distinct from 'month' then raise exception using errcode='22023',message='Property requires monthly INR declarations only'; end if;
 if expected is not null then
  if f->>'basis' is distinct from expected then raise exception using errcode='22023',message='Rental basis does not match category'; end if;
 elsif f ? 'basis' and (jsonb_typeof(f->'basis')<>'string' or f->>'basis' not in ('advertised_room','occupant_share')) then raise exception using errcode='22023',message='Select room or occupant-share basis'; end if;
 perform app_security.property_amount(f->'rent',true);
 if f->'rent'->>'state'='known' and f->>'basis' is null then raise exception using errcode='22023',message='Known rent requires an explicit rental basis'; end if;
 if f ? 'deposit' then
  if not fields ? 'security_deposit' then raise exception using errcode='22023',message='Deposit does not apply'; end if;
  perform app_security.property_amount(f->'deposit',false);
 end if;
 if f ? 'maintenance' then
  if not fields ? 'maintenance' or jsonb_typeof(f->'maintenance')<>'object' then raise exception using errcode='22023',message='Maintenance does not apply or is incomplete'; end if;
  if f->'maintenance'->>'state'='separate' then
   if (f->'maintenance')-'state'-'amount_paise'-'basis'-'period'<>'{}' or f->'maintenance'->>'period' is distinct from 'month' or f->'maintenance'->>'basis' is distinct from f->>'basis' or f->'maintenance'->>'basis' is null then raise exception using errcode='22023',message='Separate maintenance needs an explicit matching monthly basis'; end if;
   perform app_security.property_amount(jsonb_build_object('state','known','amount_paise',f->'maintenance'->'amount_paise'),true);
  elsif f->'maintenance'->>'state' in ('unanswered','unknown','included_in_rent','none') then
   if f->'maintenance'<>jsonb_build_object('state',f->'maintenance'->>'state') then raise exception using errcode='22023',message='Nonseparate maintenance cannot carry charges'; end if;
  else raise exception using errcode='22023',message='Unsupported maintenance state'; end if;
 end if;
 if s is not null and (not fields ? 'society_name' or length(trim(s)) not between 1 and 200) then raise exception using errcode='22023',message='Society name is bounded private text on applicable paths'; end if;
end $$;

commit;
