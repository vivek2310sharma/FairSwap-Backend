begin;
set local lock_timeout = '5s';
set local statement_timeout = '30s';

-- 1. QA-15 / QA-09 / QA-14: Owner-scoped readback of authoritative ordinary_goods_contracts_v3
--    definitions for any saved listing (including draft_only, generic vehicles, and generic property).
create or replace function app_security.impl_get_seller_ordinary_goods_context(p_listing_id uuid)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_caller uuid := auth.uid();
  v_category_id uuid;
  v_seller_id uuid;
  v_result jsonb;
begin
  if v_caller is null then
    raise exception using errcode = '42501', message = 'Authentication required';
  end if;

  select l.category_id, l.seller_id
    into v_category_id, v_seller_id
    from public.listings l
   where l.id = p_listing_id;

  if v_seller_id is null or v_seller_id is distinct from v_caller then
    raise exception using errcode = '42501', message = 'Listing unavailable or access denied';
  end if;

  select jsonb_build_object(
           'slug', g.slug,
           'category_id', g.category_id,
           'revision', g.revision,
           'risk', g.risk,
           'posting_flow', g.posting_flow,
           'macro_category', g.macro_category,
           'moderation_mode', g.moderation_mode,
           'draft_only', g.draft_only,
           'fields', g.fields
         )
    into v_result
    from app_security.ordinary_goods_contracts_v3 g
   where g.category_id = v_category_id;

  return v_result;
end;
$$;

revoke all on function app_security.impl_get_seller_ordinary_goods_context(uuid) from public, anon, authenticated, service_role;
grant execute on function app_security.impl_get_seller_ordinary_goods_context(uuid) to authenticated;

create or replace function public.get_seller_ordinary_goods_context(listing_id uuid)
returns jsonb
language sql
stable
security invoker
set search_path = ''
as $$
  select app_security.impl_get_seller_ordinary_goods_context(listing_id);
$$;

revoke all on function public.get_seller_ordinary_goods_context(uuid) from public, anon, authenticated, service_role;
grant execute on function public.get_seller_ordinary_goods_context(uuid) to authenticated;

-- 2. QA-12: Exempt adoption_rehoming from condition-required in impl_seller_submit_listing,
--    matching property_intake_v3 while retaining free-only price enforcement.
do $$
declare
  def text;
  needle text := 'WHERE g.category_id=v_listing.category_id AND g.macro_category=''property''';
begin
  def := replace(pg_catalog.pg_get_functiondef('app_security.impl_seller_submit_listing(uuid)'::regprocedure), E'\r\n', E'\n');
  if (length(def) - length(replace(def, needle, ''))) <> length(needle) then
    raise exception 'POST_AD_QUALITY_SELLER_SUBMIT_DRIFT';
  end if;
  def := replace(
    def,
    needle,
    'WHERE g.category_id=v_listing.category_id AND (g.macro_category=''property'' OR g.posting_flow=''adoption_rehoming'')'
  );
  execute def;
end $$;

-- 3. QA-02 & QA-12: Patch validate_ordinary_goods_v3 so:
--    a) power_safe=true is required only for electronics/electrical or property/adoption_rehoming privacy/welfare checks,
--       never blocking general non-powered items (Books, Furniture, Strollers, Bicycles, etc.).
--    b) adoption_rehoming allows benign negations ("no fee", "no adoption fee", "free of charge", "not for sale")
--       while still strictly blocking commercial sales, breeding, and fees.
do $$
declare
  def text;
  power_needle text := 'or p_answers->''power_safe'' is distinct from ''true''::jsonb';
  pet_needle text := 'if t ~* ''(\m(sale|selling|price|stud|breeder|breeding|charge|fee|cost|paid)\M|for[[:space:]]+sale|paid[[:space:]]+(transfer|adoption)|pupp(y|ies).{0,15}for sale|kittens?.{0,15}for sale)'' then';
begin
  def := pg_catalog.pg_get_functiondef('app_security.validate_ordinary_goods_v3(uuid,text,text,text,text,integer,jsonb)'::regprocedure);
  if (length(def) - length(replace(def, power_needle, ''))) <> length(power_needle) then
    raise exception 'POST_AD_QUALITY_POWER_SAFE_DRIFT';
  end if;
  if (length(def) - length(replace(def, pet_needle, ''))) <> length(pet_needle) then
    raise exception 'POST_AD_QUALITY_PET_GUARD_DRIFT';
  end if;

  def := replace(
    def,
    power_needle,
    'or (((((g.risk in (''electronics'',''electrical'') and not (g.slug = ''v2-aquariums-fish-supplies'' and (p_answers->>''item_type'') in (''Empty tank'',''Tank decoration''))) or g.posting_flow in (''property'',''adoption_rehoming'') or g.slug = ''v2-electric-cycles-low-speed-evs'') or ((g.risk = ''general'' or (g.slug = ''v2-aquariums-fish-supplies'' and (p_answers->>''item_type'') in (''Empty tank'',''Tank decoration''))) and pg_catalog.regexp_replace(concat_ws('' '', p_title, p_description, (select string_agg(value,'' '') from jsonb_each_text(p_answers))), ''\m(no battery|without battery|unpowered|pedal only|no motor|non[- ]?electric)\M'', '''', ''gi'') ~* ''\m(electric|battery|batteries|charger|charging|cordless|motor|motorized|led|solar|usb|rechargeable|plug[- ]?in|watt|volt|smart / digital|quartz / battery)\M'')) and p_answers->''power_safe'' is distinct from ''true''::jsonb) or ((g.risk = ''general'' or (g.slug = ''v2-aquariums-fish-supplies'' and (p_answers->>''item_type'') in (''Empty tank'',''Tank decoration''))) and g.posting_flow not in (''property'',''adoption_rehoming'') and (p_answers ? ''power_safe'') and jsonb_typeof(p_answers->''power_safe'') is distinct from ''boolean'')) or (g.slug = ''v2-strollers-prams'' and (((p_answers->>''folding'') = ''Not applicable (non-folding)'' and pg_catalog.regexp_replace(concat_ws('' '', p_title, p_description), ''\m(non[- ]?fold(ing|able)|not[[:space:]]+foldable|(does[[:space:]]+not|doesn''''t|cannot|can''''t)[[:space:]]+fold(?![[:space:]]+(securely|properly|fully|correctly|easily|smoothly|anymore|now|due|because)\M))\M'', '''', ''gi'') ~* ''\mfold(s|ed|ing|able)?\M'') or ((p_answers->>''folding'') is distinct from ''Not applicable (non-folding)'' and (p_answers->>''folding'') is distinct from ''Locks securely'')))'
  );

  def := replace(
    def,
    pet_needle,
    'if pg_catalog.regexp_replace(t, ''\m(not for sale|no adoption fee|no fee|without fee|without any fee|no charge|free of charge|no cost|zero cost|zero fee)\M'', '''', ''gi'') ~* ''(\m(sale|selling|price|stud|breeder|breeding|charge|fee|cost|paid)\M|for[[:space:]]+sale|paid[[:space:]]+(transfer|adoption)|pupp(y|ies).{0,15}for sale|kittens?.{0,15}for sale)'' then'
  );

  execute def;
end $$;

-- 4. Field relevance refinements from FIELD-AUDIT.csv:
--    - Do not require universal accessory compatibility or unknown make/model on baby/aquarium/parts.
--    - Clarify projector brightness unit (ANSI lumens) and speaker/watch dropdowns.
update app_security.ordinary_goods_contracts_v3
   set fields = '[{"key":"part_type","label":"Part type","kind":"text","required":true,"choices":["Floor mat","Seat cover","Storage organiser","Weather cover","Trim"]},{"key":"compatibility","label":"Compatible makes and models (or Universal)","kind":"text","required":true},{"key":"authenticity","label":"Source","kind":"text","required":true,"choices":["Original manufacturer","Third-party compatible"]}]'::jsonb
 where slug = 'v2-car-accessories-parts';

update app_security.ordinary_goods_contracts_v3
   set fields = '[{"key":"part_type","label":"Part type","kind":"text","required":true,"choices":["Weather cover","Luggage bag","Decorative trim","Seat cover"]},{"key":"compatibility","label":"Compatible makes and models (or Universal)","kind":"text","required":true},{"key":"authenticity","label":"Source","kind":"text","required":true,"choices":["Original manufacturer","Third-party compatible"]}]'::jsonb
 where slug = 'v2-bike-accessories-parts';

update app_security.ordinary_goods_contracts_v3
   set fields = '[{"key":"item_type","label":"Item type","required":true,"kind":"text","choices":["Stroller","Pram"]},{"key":"model","label":"Make and model","required":false,"kind":"text"},{"key":"brakes","label":"Brakes","required":true,"kind":"text","choices":["Working"]},{"key":"folding","label":"Folding","required":true,"kind":"text","choices":["Locks securely","Not applicable (non-folding)"]},{"key":"included","label":"Included parts and wear","required":true,"kind":"text"}]'::jsonb
 where slug = 'v2-strollers-prams';

update app_security.ordinary_goods_contracts_v3
   set fields = '[{"key":"item_type","label":"Item type","required":true,"kind":"text","choices":["Crib","Cot","Kids table","Kids chair"]},{"key":"model","label":"Make and model","required":false,"kind":"text"},{"key":"structure","label":"Structure","required":true,"kind":"text","choices":["Stable and complete"]},{"key":"included","label":"Included parts and fixings","required":true,"kind":"text"}]'::jsonb
 where slug = 'v2-cribs-cots-kids-furniture';

update app_security.ordinary_goods_contracts_v3
   set fields = '[{"key":"item_type","label":"Item type","required":true,"kind":"text","choices":["Baby bath","Changing mat"]},{"key":"model","label":"Make and model","required":false,"kind":"text"},{"key":"included","label":"Included parts","required":false,"kind":"text"}]'::jsonb
 where slug = 'v2-baby-gear-car-seats';

update app_security.ordinary_goods_contracts_v3
   set fields = '[{"key":"item_type","label":"Item type","required":true,"kind":"text","choices":["Empty tank","Filter","Pump","Tank light","Tank decoration"]},{"key":"model","label":"Make and model","required":false,"kind":"text"},{"key":"capacity","label":"Dimensions or rated capacity","required":false,"kind":"text"}]'::jsonb
 where slug = 'v2-aquariums-fish-supplies';

update app_security.ordinary_goods_contracts_v3
   set fields = '[{"key":"brand","label":"Brand","required":false,"kind":"text"},{"key":"model","label":"Model","required":false,"kind":"text"},{"key":"resolution","label":"Native resolution","required":false,"kind":"text"},{"key":"brightness","label":"Brightness (ANSI lumens)","required":false,"kind":"number","min":1.0,"max":50000.0}]'::jsonb
 where slug = 'v2-projectors';

update app_security.ordinary_goods_contracts_v3
   set fields = '[{"key":"item_type","label":"Audio equipment type","required":true,"kind":"text","choices":["Soundbar","Bluetooth speaker","Home theatre system","Bookshelf / studio speakers","Subwoofer","Other"]},{"key":"brand","label":"Brand","required":false,"kind":"text"},{"key":"model","label":"Model","required":false,"kind":"text"},{"key":"channels","label":"Channel layout","required":false,"kind":"text","choices":["2.0 Stereo","2.1","5.1","7.1","Soundbar","Mono / Portable","Other"]}]'::jsonb
 where slug = 'v2-speakers-home-theatre';

update app_security.ordinary_goods_contracts_v3
   set fields = '[{"key":"item_type","label":"Watch type","required":true,"kind":"text","choices":["Analog watch","Digital watch","Chronograph","Vintage / Dress watch","Other"]},{"key":"brand","label":"Brand","required":false,"kind":"text"},{"key":"model","label":"Model","required":false,"kind":"text"},{"key":"movement","label":"Movement or power source","required":false,"kind":"text","choices":["Quartz / Battery","Automatic / Mechanical","Solar","Digital","Other"]}]'::jsonb
 where slug = 'v2-watches';

commit;
