begin;
set local lock_timeout = '5s';
set local statement_timeout = '30s';

-- Point 7: align proven Test/Production security and posting behavior without
-- copying environment-specific policies, customer data or historical migrations.
-- Derived from the reviewed parity handoff and the exact installed function bodies.
do $parity$
declare
  is_test boolean := pg_catalog.to_regprocedure('app_security.impl_submit_test_family(uuid,integer)') is not null;
  is_prod boolean := pg_catalog.to_regprocedure('app_security.impl_submit_production_family(uuid,integer)') is not null;
  expected text[];
  pins text[][];
  actual text;
  def text;
  message_pair text[];
  needle text := 'if policy.maintenance then raise exception using errcode=''42501'',message=''Listing maintenance is active''; end if;';
  category_guard text := 'if not exists (select 1 from public.categories cat where cat.id = l.category_id and cat.is_active and cat.new_listing_enabled) then raise exception using errcode=''42501'',message=''Listing category is disabled''; end if;';
begin
  if is_test = is_prod
    or is_test is distinct from (pg_catalog.to_regclass('app_security.test_submission_permits') is not null)
    or is_prod is distinct from (pg_catalog.to_regclass('app_security.production_submission_permits') is not null) then
    raise exception 'POST_AD_DATABASE_PARITY_ENVIRONMENT_DRIFT';
  end if;

  -- Tightening implementation ACLs must not break the existing public RPCs.
  if not exists (
    select 1 from pg_catalog.pg_proc w join pg_catalog.pg_proc i on w.proowner=i.proowner
    where w.oid=pg_catalog.to_regprocedure('public.admin_revoke_verification(uuid,text)')
      and i.oid=pg_catalog.to_regprocedure('app_security.impl_admin_revoke_verification(uuid,text)')
      and w.prosecdef and i.prosecdef
      and w.proconfig @> ARRAY['search_path=""']::text[]
      and pg_catalog.strpos(w.prosrc,'app_security.impl_admin_revoke_verification(')>0
  ) or not exists (
    select 1 from pg_catalog.pg_proc w join pg_catalog.pg_proc i on w.proowner=i.proowner
    where w.oid=pg_catalog.to_regprocedure('public.record_media_processing_result(uuid,jsonb,jsonb,text,text)')
      and i.oid=pg_catalog.to_regprocedure('app_security.impl_record_media_processing_result(uuid,jsonb,jsonb,text,text)')
      and w.prosecdef and i.prosecdef
      and w.proconfig @> ARRAY['search_path=""']::text[]
      and pg_catalog.strpos(w.prosrc,'app_security.impl_record_media_processing_result(')>0
  ) or not exists (
    select 1 from pg_catalog.pg_proc w join pg_catalog.pg_proc i on w.proowner=i.proowner
    where w.oid=pg_catalog.to_regprocedure('public.seller_submit_listing(uuid)')
      and i.oid=pg_catalog.to_regprocedure('app_security.impl_seller_submit_listing(uuid)')
      and not w.prosecdef and i.prosecdef
      and pg_catalog.strpos(w.prosrc,'app_security.impl_seller_submit_listing(')>0
  ) then raise exception 'POST_AD_DATABASE_PARITY_WRAPPER_DRIFT'; end if;

  -- Preserve the existing review invalidation authority and its exact trigger.
  if not exists (
    select 1 from pg_catalog.pg_trigger t
    join pg_catalog.pg_attribute a on a.attrelid=t.tgrelid and a.attname='processing_status'
    where t.tgrelid='public.listing_media'::pg_catalog.regclass
      and t.tgname='trg_listing_media_after_processing_update'
      and t.tgfoid='public.handle_listing_media_after_processing_update()'::pg_catalog.regprocedure
      and t.tgtype=17 and t.tgenabled in ('O','A') and t.tgqual is null
      and t.tgnargs=0 and t.tgattr::text=a.attnum::text
  ) then raise exception 'POST_AD_DATABASE_PARITY_MEDIA_TRIGGER_DRIFT'; end if;

  if is_test then
    pins := ARRAY[
      ARRAY['app_security.impl_record_media_processing_result(uuid,jsonb,jsonb,text,text)', 'c19228e3e689d3f0a19b1a52630f8bdb2b6d4b2c2a01e27d7daa8f01f7ae9040', 'c19228e3e689d3f0a19b1a52630f8bdb2b6d4b2c2a01e27d7daa8f01f7ae9040'],
      ARRAY['app_security.test_submission_child_change()', 'edbae8bd6e03065aef3ff9744a331186da16fc675bd82d7bf0e648fdddceb624', 'edbae8bd6e03065aef3ff9744a331186da16fc675bd82d7bf0e648fdddceb624'],
      ARRAY['app_security.impl_submit_test_family(uuid,integer)', 'b28256e39a77cacce70687897b7b8843b39ccc198925d22d764486342c8f2f74', 'b9f34e87f0bacd3ece1f3c59f182d51e441d2a8e118350847eb3b96f47fefca6'],
      ARRAY['app_security.test_submission_lifecycle()', '86258e104eae0f03183f209d121fe94a7dd7cecb1c76517f95b1e7e8638f09d1', '86258e104eae0f03183f209d121fe94a7dd7cecb1c76517f95b1e7e8638f09d1'],
      ARRAY['app_security.submission_family(uuid,uuid)', '321992e6803a93d0bcb7554edebde7fd6a74a91bf75185c9e5435915fe28e5ca', '321992e6803a93d0bcb7554edebde7fd6a74a91bf75185c9e5435915fe28e5ca'],
      ARRAY['public.handle_listing_media_after_processing_update()', 'd6a0fc114113ad229f2896c917d58356af62dccf8dc7c04f45367476288e88f3', 'd6a0fc114113ad229f2896c917d58356af62dccf8dc7c04f45367476288e88f3'],
      ARRAY['app_security.trigger_listing_media_rereview(uuid)', '23b5500787ef89ba06da9e537a57accfaca389c08de413c88bc16156e762fb9f', '23b5500787ef89ba06da9e537a57accfaca389c08de413c88bc16156e762fb9f']
    ];
  else
    pins := ARRAY[
      ARRAY['app_security.impl_record_media_processing_result(uuid,jsonb,jsonb,text,text)', 'aa3e9af2b54b1b1a5ddcd732f3e7ee0db17af615dcbf36e3663ff70d4b877240', '18baf9d375d3ae099032987af5538fc55d0456625455318dccaa6b0ba7c93775'],
      ARRAY['app_security.production_submission_child_change()', '230f612000772bcec1e535f579d1d438301d96eead44aaef9f3b027261172b56', 'c9685cddeb5345b28c41ca1a4d1f444a6cf9525ef90f8d0579e9fcd8dd753d05'],
      ARRAY['app_security.impl_submit_production_family(uuid,integer)', 'f21340011c7e6b52165f145bec441b3f75c11a745dbb380b30d6e662985dbf1f', 'f21340011c7e6b52165f145bec441b3f75c11a745dbb380b30d6e662985dbf1f'],
      ARRAY['app_security.production_submission_lifecycle()', 'aae328e88c2630000b304f08008cf4f3d5487ddf907c0bf0cafa6a9b00386261', 'aae328e88c2630000b304f08008cf4f3d5487ddf907c0bf0cafa6a9b00386261'],
      ARRAY['app_security.production_submission_family(uuid,uuid)', '321992e6803a93d0bcb7554edebde7fd6a74a91bf75185c9e5435915fe28e5ca', '321992e6803a93d0bcb7554edebde7fd6a74a91bf75185c9e5435915fe28e5ca'],
      ARRAY['public.handle_listing_media_after_processing_update()', 'd6a0fc114113ad229f2896c917d58356af62dccf8dc7c04f45367476288e88f3', 'd6a0fc114113ad229f2896c917d58356af62dccf8dc7c04f45367476288e88f3'],
      ARRAY['app_security.trigger_listing_media_rereview(uuid)', '23b5500787ef89ba06da9e537a57accfaca389c08de413c88bc16156e762fb9f', '23b5500787ef89ba06da9e537a57accfaca389c08de413c88bc16156e762fb9f']
    ];
  end if;
  foreach expected slice 1 in array pins loop
    select pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(pg_catalog.replace(p.prosrc,E'\r\n',E'\n'),'UTF8')),'hex')
      into actual from pg_catalog.pg_proc p
      where p.oid=pg_catalog.to_regprocedure(expected[1]) and p.prosecdef
        and p.proconfig @> ARRAY['search_path=""']::text[];
    if actual is distinct from expected[2] and actual is distinct from expected[3] then
      raise exception 'POST_AD_DATABASE_PARITY_SOURCE_DRIFT: %',expected[1];
    end if;
  end loop;

  if is_test then
    def := pg_catalog.replace(pg_catalog.pg_get_functiondef('app_security.impl_submit_test_family(uuid,integer)'::pg_catalog.regprocedure),E'\r\n',E'\n');
    if pg_catalog.strpos(def, category_guard)=0 then
      if (pg_catalog.length(def)-pg_catalog.length(pg_catalog.replace(def,needle,'')))<>pg_catalog.length(needle) then
        raise exception 'POST_AD_DATABASE_PARITY_CATEGORY_GUARD_DRIFT';
      end if;
      execute pg_catalog.replace(def,needle,needle||E'\n '||category_guard);
    end if;
  else
    -- Exactly the working Test worker, adapted only to the Production family
    -- classifier and transaction permits. Ordinary Goods behavior is preserved.
    execute $worker$
CREATE OR REPLACE FUNCTION app_security.impl_record_media_processing_result(p_media_id uuid, p_paths jsonb, p_dimensions jsonb, p_status text, p_error text DEFAULT NULL::text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
DECLARE
  v_media record;
  v_listing_id uuid;
  parent public.listings;
  scoped boolean:=false;
  supplied_path text;
BEGIN
  -- All families, including Goods: lock the parent before the media attachment.
  SELECT listing_id INTO v_listing_id
  FROM public.listing_media WHERE id = p_media_id;
  IF v_listing_id IS NULL THEN
    RAISE EXCEPTION 'media record % not found', p_media_id;
  END IF;
  SELECT * INTO parent FROM public.listings WHERE id = v_listing_id FOR UPDATE;
  IF parent.id IS NULL THEN
    RAISE EXCEPTION 'listing record % not found', v_listing_id;
  END IF;
  scoped := app_security.production_submission_family(parent.id,parent.category_id) is not null;
  if scoped then
    if current_setting('role',true) is distinct from 'service_role' then raise exception using errcode='42501',message='Accepted media worker required'; end if;
    if parent.status not in ('draft','pending_review') then raise exception using errcode='42501',message='Unsupported media lifecycle'; end if;
    for supplied_path in select value from jsonb_each_text(coalesce(p_paths,'{}')) loop
      if supplied_path is null or supplied_path not like parent.id::text||'/'||p_media_id::text||'/%' then raise exception using errcode='22023',message='Worker path must belong to the accepted attachment'; end if;
    end loop;
    insert into app_security.production_submission_permits values(parent.id,txid_current(),'worker');
  end if;

  SELECT * INTO v_media
  FROM public.listing_media
  WHERE id = p_media_id
  FOR UPDATE;

  IF v_media.id IS NULL OR v_media.listing_id IS DISTINCT FROM v_listing_id THEN
    RAISE EXCEPTION 'media record % not found or reassociated', p_media_id;
  END IF;

  IF p_status = 'ready' THEN
    UPDATE public.listing_media
    SET original_storage_path = p_paths->>'original',
        thumbnail_storage_path = p_paths->>'thumbnail',
        medium_storage_path = p_paths->>'medium',
        large_storage_path = p_paths->>'large',
        width = (p_dimensions->>'width')::integer,
        height = (p_dimensions->>'height')::integer,
        processing_status = 'ready'::public.media_processing_status_enum,
        processing_error = NULL
    WHERE id = p_media_id;

    PERFORM app_security.log_audit_event(
      'media.processing_completed',
      'listing_media',
      p_media_id,
      jsonb_build_object('listing_id', v_media.listing_id)
    );

  ELSIF p_status = 'failed' THEN
    UPDATE public.listing_media
    SET processing_status = 'failed'::public.media_processing_status_enum,
        processing_error = p_error
    WHERE id = p_media_id;

    PERFORM app_security.log_audit_event(
      'media.processing_failed',
      'listing_media',
      p_media_id,
      jsonb_build_object('listing_id', v_media.listing_id, 'error', p_error)
    );

  ELSIF p_status = 'processing' THEN
    UPDATE public.listing_media
    SET original_storage_path = COALESCE(p_paths->>'original', original_storage_path),
        processing_status = 'processing'::public.media_processing_status_enum
    WHERE id = p_media_id;
  ELSE
    RAISE EXCEPTION 'invalid media status: %', p_status;
  END IF;

  if scoped then delete from app_security.production_submission_permits where listing_id=parent.id and transaction_id=txid_current(); end if;
  RETURN jsonb_build_object('success', true, 'media_id', p_media_id, 'status', p_status);
END;
$function$
$worker$;
    -- The deduplication check stays INSIDE the already-authorized pending
    -- media UPDATE branch. Draft context changes never inspect media columns.
    execute $child$
CREATE OR REPLACE FUNCTION app_security.production_submission_child_change()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare lid uuid;l public.listings;permit text;
begin
 lid:=case when tg_op='DELETE' then old.listing_id else new.listing_id end;
 select * into l from public.listings where id=lid for update;
 if not found then return case when tg_op='DELETE' then old else new end; end if;
 if app_security.production_submission_family(l.id,l.category_id) is null then return case when tg_op='DELETE' then old else new end; end if;
 select operation into permit from app_security.production_submission_permits where listing_id=lid and transaction_id=txid_current();
 if l.status<>'draft' then
  if tg_table_name<>'listing_media' or tg_op<>'UPDATE' or permit is distinct from 'worker' then
   raise exception using errcode='42501',message='Awaiting review content and photos are read-only';
  end if;
  if (to_jsonb(new)-'processing_status'-'processing_error'-'original_storage_path'-'thumbnail_storage_path'-'medium_storage_path'-'large_storage_path'-'width'-'height')
    is distinct from (to_jsonb(old)-'processing_status'-'processing_error'-'original_storage_path'-'thumbnail_storage_path'-'medium_storage_path'-'large_storage_path'-'width'-'height')
    or old.processing_status not in ('uploading','processing') or new.processing_status not in ('processing','ready','failed') then
   raise exception using errcode='42501',message='Worker may only complete an accepted pending attachment';
  end if;
  -- Authorization/lifecycle checks above remain authoritative. For this accepted
  -- pending ready transition, the enabled staging AFTER handler owns invalidation.
  if l.status='pending_review' and old.processing_status is distinct from new.processing_status
     and new.processing_status='ready'::public.media_processing_status_enum
     and exists (
       select 1 from pg_catalog.pg_trigger t
       join pg_catalog.pg_attribute a on a.attrelid=t.tgrelid and a.attname='processing_status'
       where t.tgrelid=tg_relid and t.tgname='trg_listing_media_after_processing_update'
         and t.tgfoid='public.handle_listing_media_after_processing_update()'::pg_catalog.regprocedure
         and t.tgtype=17 and t.tgenabled in ('O','A') and t.tgqual is null
         and t.tgnargs=0 and t.tgattr::text=a.attnum::text
     ) then
    return new;
  end if;
 end if;
 update public.listings set revision=revision+1 where id=lid;
 return case when tg_op='DELETE' then old else new end;
end $function$
$child$;
  end if;

  foreach message_pair slice 1 in array ARRAY[
    ARRAY['app_security.vehicle_listing_guard()', 'Two-wheeler review/publication is disabled for this milestone', 'Two-wheeler status transition not authorized'],
    ARRAY['app_security.car_listing_guard()', 'Car review/publication is disabled for this milestone', 'Car status transition not authorized'],
    ARRAY['app_security.property_listing_guard()', 'Property review/publication disabled', 'Property status transition not authorized'],
    ARRAY['app_security.vehicle_context_complete()', 'Atomic vehicle context/category required; submission disabled', 'Atomic vehicle context/category required; context/category mismatch'],
    ARRAY['app_security.car_context_complete()', 'Atomic car context/category required; submission disabled', 'Atomic car context/category required; context/category mismatch']
  ] loop
    if pg_catalog.to_regprocedure(message_pair[1]) is null then
      raise exception 'POST_AD_DATABASE_PARITY_VALIDATOR_MISSING: %',message_pair[1];
    end if;
    def := pg_catalog.replace(pg_catalog.pg_get_functiondef(message_pair[1]::pg_catalog.regprocedure),E'\r\n',E'\n');
    if pg_catalog.strpos(def,message_pair[3])=0 then
      if (pg_catalog.length(def)-pg_catalog.length(pg_catalog.replace(def,message_pair[2],'')))<>pg_catalog.length(message_pair[2]) then
        raise exception 'POST_AD_DATABASE_PARITY_MESSAGE_DRIFT: %',message_pair[1];
      end if;
      execute pg_catalog.replace(def,message_pair[2],message_pair[3]);
    elsif pg_catalog.strpos(def,message_pair[2])>0 then
      raise exception 'POST_AD_DATABASE_PARITY_MESSAGE_AMBIGUOUS: %',message_pair[1];
    end if;
  end loop;

  -- Verify exact resulting bodies before COMMIT. CREATE OR REPLACE preserves
  -- the existing owners; no role, policy, feature flag or user data is copied.
  foreach expected slice 1 in array pins loop
    select pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(pg_catalog.replace(p.prosrc,E'\r\n',E'\n'),'UTF8')),'hex')
      into actual from pg_catalog.pg_proc p
      where p.oid=pg_catalog.to_regprocedure(expected[1]) and p.prosecdef
        and p.proconfig @> ARRAY['search_path=""']::text[];
    if actual is distinct from expected[3] then
      raise exception 'POST_AD_DATABASE_PARITY_RESULT_DRIFT: %',expected[1];
    end if;
  end loop;
end
$parity$;

-- The only public media result RPC remains service-role-only. Admin identity
-- revocation keeps its same-owner SECURITY DEFINER wrapper and its staff guard.
revoke all on function app_security.impl_record_media_processing_result(uuid,jsonb,jsonb,text,text) from public,anon,authenticated;
grant execute on function app_security.impl_record_media_processing_result(uuid,jsonb,jsonb,text,text) to service_role;
revoke all on function app_security.impl_admin_revoke_verification(uuid,text) from public,anon,authenticated;
grant execute on function app_security.impl_admin_revoke_verification(uuid,text) to service_role;

-- The seller entry is an INVOKER wrapper: keep its grants consistent with the
-- implementation. Both require an authenticated seller, not anon or service.
revoke all on function public.seller_submit_listing(uuid),app_security.impl_seller_submit_listing(uuid) from public,anon,service_role;
grant execute on function public.seller_submit_listing(uuid),app_security.impl_seller_submit_listing(uuid) to authenticated;

-- Trigger/validator helpers are called by trusted postgres-owned functions.
-- No authenticated or service-role direct execution is needed.
revoke all on function
  app_security.vehicle_listing_guard(),
  app_security.car_listing_guard(),
  app_security.property_listing_guard(),
  app_security.vehicle_context_complete(),
  app_security.car_context_complete(),
  app_security.property_context_complete(),
  app_security.validate_vehicle_answers(jsonb,jsonb,jsonb),
  app_security.validate_car_answers(jsonb,jsonb,jsonb),
  app_security.validate_property_components(jsonb,jsonb,text,jsonb),
  app_security.generate_listing_slug(text)
from public,anon,authenticated,service_role;

commit;
