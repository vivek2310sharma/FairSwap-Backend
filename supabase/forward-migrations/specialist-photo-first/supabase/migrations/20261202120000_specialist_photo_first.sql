begin;
set local lock_timeout = '5s';
set local statement_timeout = '30s';

create table app_security.specialist_photo_sessions (
  session_id uuid primary key references public.posting_upload_sessions on delete cascade,
  binding_key uuid not null unique default gen_random_uuid(),
  chooser text not null,
  category_id uuid not null references public.categories,
  version_id uuid not null,
  creating_xid bigint
);
create table app_security.specialist_photo_receipts (
  session_id uuid primary key,
  listing_id uuid not null unique references public.listings on delete cascade,
  owner_id uuid not null,
  chooser text not null,
  category_id uuid not null,
  version_id uuid not null,
  payload_hash bytea not null
);
alter table app_security.specialist_photo_sessions enable row level security;
alter table app_security.specialist_photo_receipts enable row level security;
revoke all on app_security.specialist_photo_sessions, app_security.specialist_photo_receipts
  from public, anon, authenticated, service_role;

-- Extend the core's existing binding lookup. The private key is never accepted
-- by any public RPC and keeps specialist sessions out of other photo flows.
do $$
declare
  def text := pg_catalog.pg_get_functiondef('app_security.impl_posting_session_core_v1(uuid,text,uuid,uuid)'::regprocedure);
  alias text;
  needle text;
begin
  foreach alias in array array['candidate','s'] loop
    needle := format('coalesce((select g.category_id from app_security.ordinary_goods_sessions_v3 g where g.session_id=%1$s.id),(select b.category_id from public.wearable_session_bindings_v1 b where b.session_id=%1$s.id))', alias);
    if (length(def)-length(replace(def,needle,''))) <> length(needle) then
      raise exception 'SPECIALIST_PHOTO_SESSION_CORE_DRIFT';
    end if;
    def := replace(def,needle,format('coalesce((select b.binding_key from app_security.specialist_photo_sessions b where b.session_id=%s.id),%s)',alias,needle));
  end loop;
  execute def;
end $$;

-- Check before any legacy path returns a successful receipt.
do $$
declare name text; def text; patched text;
begin
  foreach name in array array['impl_submit_mobile_v2','impl_submit_mobile_v2_before_tablets',
    'impl_submit_accessory_v1','impl_submit_tablet_v1','impl_submit_wearable_v1','ordinary_goods_submit_v3'] loop
    def := pg_get_functiondef(format('app_security.%I(jsonb)',name)::regprocedure);
    patched := regexp_replace(def, E'\\mbegin\\M', $guard$begin
      if exists(select 1 from app_security.specialist_photo_sessions where session_id=(p_payload->>'session_id')::uuid)
        or exists(select 1 from app_security.specialist_photo_receipts where session_id=(p_payload->>'session_id')::uuid) then
        raise exception using errcode='42501',message='UPLOAD_SESSION_UNAVAILABLE';
      end if;
    $guard$, 'i');
    if patched=def then raise exception 'SPECIALIST_LEGACY_SUBMIT_DRIFT: %', name; end if;
    execute patched;
  end loop;
end $$;

create function app_security.specialist_photo_family(p_chooser text, p_category uuid, p_version uuid)
returns text language plpgsql stable security definer set search_path='' as $$
declare family text; prefix text; contract text; eligible boolean;
begin
  if app_security.canonical_family_chooser_v1(p_chooser) is distinct from true then
    raise exception using errcode='42501',message='SPECIALIST_CATEGORY_UNAVAILABLE';
  end if;
  case p_chooser
    when 'v2-cars' then family:='cars'; prefix:='car'; contract:='cars-draft-v1';
    when 'v2-motorcycles-scooters' then family:='two-wheelers'; prefix:='vehicle'; contract:='two-wheeler-draft-v1';
    when 'v2-houses-apartments','v2-pg-hostels-guest-houses','v2-flatmates-shared-rooms'
      then family:='property'; prefix:='property'; contract:='property-rental-draft-v1';
    else raise exception using errcode='42501',message='SPECIALIST_CATEGORY_UNAVAILABLE';
  end case;
  execute format($query$
    select exists (
      select 1 from public.%I p join public.%I v on v.id=p.version_id
      join public.categories c on c.id=p.category_id
      where c.id=$1 and v.id=$2 and v.contract_key=$3 and v.new_assignment_enabled
        and c.is_active and c.new_listing_enabled and c.macro_category=$4
        and exists(select 1 from jsonb_array_elements(v.definition->'paths') d
          where d->>'slug'=c.slug and d->'path'=p.source_path and d->'fields'=p.fields)
        and case $5
          when 'v2-houses-apartments' then p.source_path->>1='Residential for Rent'
          when 'v2-pg-hostels-guest-houses' then p.source_path->>1='PG & Co-living' and c.slug<>'rental-flatmates-shared-rooms'
          when 'v2-flatmates-shared-rooms' then c.slug='rental-flatmates-shared-rooms'
          else true end
    )
  $query$,prefix||'_category_contracts',prefix||'_contract_versions')
    into eligible using p_category,p_version,contract,case when family='property' then 'property' else 'vehicles' end,p_chooser;
  if not eligible then raise exception using errcode='42501',message='SPECIALIST_CATEGORY_UNAVAILABLE'; end if;
  return family;
end $$;

create function app_security.specialist_photos_ready(p_id uuid,p_media uuid[])
returns boolean language sql stable set search_path='' as $$
  select coalesce(cardinality(p_media),0) between 1 and 8
    and (select count(distinct id) from unnest(p_media) id)=cardinality(p_media)
    and (select count(*) from public.posting_staged_media m where m.session_id=p_id and m.state<>'removed')=cardinality(p_media)
    and (select count(*) from public.posting_staged_media m where m.session_id=p_id and m.state='ready' and m.id=any(p_media))=cardinality(p_media)
$$;

create function app_security.specialist_photo_session(p_id uuid,p_chooser text,p_category uuid,p_version uuid,p_op text,p_media uuid,p_selected uuid[])
returns jsonb language plpgsql security definer set search_path='' as $$
declare
  u uuid := app_security.posting_v2_actor();
  s public.posting_upload_sessions;
  b app_security.specialist_photo_sessions;
  receipt app_security.specialist_photo_receipts;
begin
  perform app_security.enforce_verified_actor(u,true);
  if p_id is null or p_op is null or p_op not in ('create','read','reserve','remove','prepare','retire') then
    raise exception using errcode='22023',message='UPLOAD_SESSION_UNAVAILABLE';
  end if;
  -- Match the shared session-core lock order, including when a receipt is read
  -- after the temporary objects have been cleaned up.
  perform pg_advisory_xact_lock(hashtextextended(u::text,2));
  select * into receipt from app_security.specialist_photo_receipts where session_id=p_id;
  if found then
    if (receipt.owner_id,receipt.chooser,receipt.category_id,receipt.version_id)
      is distinct from (u,p_chooser,p_category,p_version) or p_op in ('reserve','remove') then
      raise exception using errcode='42501',message='UPLOAD_SESSION_UNAVAILABLE';
    end if;
    return jsonb_build_object('session',jsonb_build_object('id',p_id,'owner_id',u,'listing_id',receipt.listing_id,'state','submitted'),'media','[]'::jsonb);
  end if;
  perform app_security.specialist_photo_family(p_chooser,p_category,p_version);
  if p_op='create' then
    -- Treat the original request UUID only as an idempotency key. A stale
    -- media URL can never refer to a newly allocated session after cleanup.
    if exists(select 1 from public.posting_upload_sessions where id=p_id) then
      raise exception using errcode='42501',message='UPLOAD_SESSION_UNAVAILABLE';
    end if;
    select * into s from public.posting_upload_sessions where owner_id=u and empty_request_id=p_id;
    if s.id is null then
      if (select count(*) from public.posting_upload_sessions where owner_id=u and state in ('open','finalizing') and expires_at>now())>=5 then
        raise exception using errcode='PT429',message='UPLOAD_SESSION_LIMIT';
      end if;
      insert into public.posting_upload_sessions(id,owner_id,draft_protected,empty_request_id)
        values(gen_random_uuid(),u,true,p_id) returning * into s;
      insert into app_security.specialist_photo_sessions(session_id,chooser,category_id,version_id)
        values(s.id,p_chooser,p_category,p_version);
    end if;
    p_id := s.id;
  end if;
  select * into s from public.posting_upload_sessions where id=p_id and owner_id=u for update;
  select * into b from app_security.specialist_photo_sessions where session_id=s.id;
  if s.id is null and p_op in ('read','retire') and not exists(select 1 from public.posting_upload_sessions where id=p_id) then
    raise exception using errcode='PT410',message='UPLOAD_SESSION_EXPIRED';
  end if;
  if b.session_id is null or (b.chooser,b.category_id,b.version_id) is distinct from (p_chooser,p_category,p_version) then
    raise exception using errcode='42501',message='UPLOAD_SESSION_UNAVAILABLE';
  end if;
  if p_op='retire' then
    update public.posting_upload_sessions set state='expired', expires_at=least(expires_at,now()),
      cleanup_after=greatest(cleanup_after,now()+interval '10 minutes')
      where id=s.id and state in ('open','finalizing') returning * into s;
    return jsonb_build_object('session',jsonb_build_object('id',p_id,'owner_id',u,
      'listing_id',coalesce(s.listing_id,(select listing_id from public.posting_upload_sessions where id=p_id)),
      'state','expired'),'media','[]'::jsonb);
  end if;
  if p_op='prepare' and not app_security.specialist_photos_ready(p_id,p_selected) then
    raise exception using errcode='22023',message='SPECIALIST_INVALID_MEDIA_OR_CATEGORY';
  end if;
  return app_security.impl_posting_session_core_v1(p_id,case when p_op='create' then 'read' else p_op end,p_media,b.binding_key);
end $$;

-- Existing draft writers mint IDs themselves, including the different Test
-- implementations. Accept a reserved ID only inside this RPC's transaction.
-- The local setting is only a lookup hint. The private transaction marker
-- and owner/category match are required even if a caller can set the hint.
create function app_security.specialist_photo_listing_id()
returns trigger language plpgsql security definer set search_path='' as $$
declare reserved uuid;
begin
  select s.listing_id into reserved
    from app_security.specialist_photo_sessions b join public.posting_upload_sessions s on s.id=b.session_id
    where b.session_id=nullif(current_setting('app.specialist_photo_session',true),'')::uuid
      and b.creating_xid=txid_current() and b.category_id=new.category_id
      and s.owner_id=auth.uid() and s.state='finalizing';
  if reserved is not null then
    new.id:=reserved;
  elsif exists(select 1 from public.posting_upload_sessions s
    join app_security.specialist_photo_sessions b on b.session_id=s.id where s.listing_id=new.id) then
    raise exception using errcode='42501',message='UPLOAD_SESSION_UNAVAILABLE';
  end if;
  return new;
end $$;
create trigger a_specialist_photo_listing_id before insert on public.listings
  for each row execute function app_security.specialist_photo_listing_id();

create function app_security.specialist_photo_submit(
  p_id uuid,p_chooser text,p_category uuid,p_version uuid,p_listing jsonb,p_details jsonb,p_society text,p_media uuid[]
) returns jsonb language plpgsql security definer set search_path='' as $$
declare
  snapshot jsonb;
  lid uuid;
  family text;
  photo_id uuid;
  photo public.posting_staged_media;
  base text;
  position integer := 0;
  revision integer;
  result jsonb;
  fingerprint bytea := sha256(convert_to(jsonb_build_array(p_listing,p_details,p_society,p_media)::text,'UTF8'));
begin
  snapshot := app_security.specialist_photo_session(p_id,p_chooser,p_category,p_version,'read',null,null);
  lid := (snapshot->'session'->>'listing_id')::uuid;
  if snapshot->'session'->>'state'='submitted' then
    if not exists(select 1 from app_security.specialist_photo_receipts where session_id=p_id and payload_hash=fingerprint) then
      raise exception using errcode='PT409',message='SPECIALIST_ALREADY_SUBMITTED';
    end if;
    return jsonb_build_object('listing_id',lid);
  end if;
  if snapshot->'session'->>'state' is distinct from 'finalizing'
    or (p_listing->>'category_id')::uuid is distinct from p_category
    or not app_security.specialist_photos_ready(p_id,p_media) then
    raise exception using errcode='22023',message='SPECIALIST_INVALID_MEDIA_OR_CATEGORY';
  end if;
  family := app_security.specialist_photo_family(p_chooser,p_category,p_version);
  update app_security.specialist_photo_sessions set creating_xid=txid_current() where session_id=p_id;
  perform set_config('app.specialist_photo_session',p_id::text,true);
  case family
    when 'cars' then result:=to_jsonb(public.save_car_draft(null,p_listing,p_version,p_details));
    when 'two-wheelers' then result:=to_jsonb(public.save_two_wheeler_draft(null,p_listing,p_version,p_details));
    when 'property' then result:=to_jsonb(public.save_property_draft(null,p_listing,p_version,p_details,p_society));
  end case;
  perform set_config('app.specialist_photo_session','',true);
  update app_security.specialist_photo_sessions set creating_xid=null where session_id=p_id;
  if (result #>> '{}')::uuid is distinct from lid then raise exception 'SPECIALIST_DRAFT_UNACKNOWLEDGED'; end if;
  foreach photo_id in array p_media loop
    select * into strict photo from public.posting_staged_media
      where id=photo_id and session_id=p_id and state='ready';
    base := lid::text||'/'||photo.id::text||'/';
    if (select count(*) from storage.objects where (bucket_id='listing-originals' and name=base||'original.webp')
      or (bucket_id='listing-derivatives' and name in (base||'thumb.webp',base||'medium.webp',base||'large.webp')))<>4 then
      raise exception 'SPECIALIST_PHOTO_NOT_PREPARED';
    end if;
    insert into public.listing_media(id,listing_id,uploader_id,original_filename,content_type,file_size_bytes,display_order)
      values(photo.id,lid,auth.uid(),'photo.webp','image/webp',photo.file_size,position);
    update public.listing_media set original_storage_path=base||'original.webp',thumbnail_storage_path=base||'thumb.webp',
      medium_storage_path=base||'medium.webp',large_storage_path=base||'large.webp',width=photo.width,height=photo.height,processing_status='ready'
      where id=photo.id;
    position := position+1;
  end loop;

  -- All writes above hold the new listing's row lock. Read the resulting
  -- revision in this transaction, after media triggers have advanced it.
  select l.revision into strict revision from public.listings l where l.id=lid and l.seller_id=auth.uid() for update;
  if pg_catalog.to_regclass('app_security.production_submission_policies') is not null then
    result := public.seller_submit_family_listing(lid,revision);
  else
    result := public.seller_submit_listing(lid,revision);
  end if;
  if result->>'success' is distinct from 'true' then raise exception 'SPECIALIST_SUBMISSION_UNACKNOWLEDGED'; end if;

  insert into app_security.specialist_photo_receipts(session_id,listing_id,owner_id,chooser,category_id,version_id,payload_hash)
    values(p_id,lid,auth.uid(),p_chooser,p_category,p_version,fingerprint);
  update public.posting_upload_sessions set state='submitted',submitted_at=now() where id=p_id;
  return jsonb_build_object('listing_id',lid);
end $$;

create function public.specialist_photo_session(session_id uuid,chooser text,category_id uuid,version_id uuid,operation text,media_id uuid default null,selected_ids uuid[] default null)
returns jsonb language sql security invoker set search_path='' as $$
  select app_security.specialist_photo_session(session_id,chooser,category_id,version_id,operation,media_id,selected_ids)
$$;
create function public.specialist_photo_submit(session_id uuid,chooser text,category_id uuid,version_id uuid,listing jsonb,details jsonb,society text,media_ids uuid[])
returns jsonb language sql security invoker set search_path='' as $$
  select app_security.specialist_photo_submit(session_id,chooser,category_id,version_id,listing,details,society,media_ids)
$$;
revoke all on function app_security.specialist_photo_family(text,uuid,uuid),app_security.specialist_photo_listing_id(),app_security.specialist_photos_ready(uuid,uuid[])
  from public,anon,authenticated,service_role;
revoke all on function app_security.specialist_photo_session(uuid,text,uuid,uuid,text,uuid,uuid[]),public.specialist_photo_session(uuid,text,uuid,uuid,text,uuid,uuid[]),
  app_security.specialist_photo_submit(uuid,text,uuid,uuid,jsonb,jsonb,text,uuid[]),public.specialist_photo_submit(uuid,text,uuid,uuid,jsonb,jsonb,text,uuid[])
  from public,anon,authenticated,service_role;
grant execute on function app_security.specialist_photo_session(uuid,text,uuid,uuid,text,uuid,uuid[]),public.specialist_photo_session(uuid,text,uuid,uuid,text,uuid,uuid[]),
  app_security.specialist_photo_submit(uuid,text,uuid,uuid,jsonb,jsonb,text,uuid[]),public.specialist_photo_submit(uuid,text,uuid,uuid,jsonb,jsonb,text,uuid[])
  to authenticated;

commit;
