begin;
set local lock_timeout = '5s';
set local statement_timeout = '30s';

-- =============================================================================
-- FS-15: Batch photo edits before moderation (FairSwap-Web #428)
-- =============================================================================
-- Allows sellers to add, delete, rearrange and select cover photos alongside
-- permitted listing edits before pressing Save Changes, preserving category
-- contracts, material-edit moderation rules, and V1 moderation.
-- =============================================================================

create table app_security.listing_edit_photo_sessions (
  session_id uuid primary key references public.posting_upload_sessions on delete cascade,
  binding_key uuid not null unique default gen_random_uuid(),
  listing_id uuid not null references public.listings on delete cascade,
  owner_id uuid not null references auth.users(id) on delete cascade,
  expected_revision integer not null check (expected_revision >= 0),
  created_at timestamptz not null default now()
);

create index idx_listing_edit_photo_sessions_listing
  on app_security.listing_edit_photo_sessions(listing_id, owner_id);

create table app_security.listing_edit_batch_receipts (
  id uuid primary key default gen_random_uuid(),
  listing_id uuid not null references public.listings on delete cascade,
  owner_id uuid not null references auth.users(id) on delete cascade,
  expected_revision integer not null,
  session_id uuid,
  payload_hash bytea not null,
  result_revision integer not null,
  result_status public.listing_status_enum not null,
  created_at timestamptz not null default now(),
  unique (listing_id, expected_revision, payload_hash)
);

create table app_security.listing_batch_save_locks (
  listing_id uuid primary key references public.listings on delete cascade,
  saving_xid bigint not null
);

alter table app_security.listing_edit_photo_sessions enable row level security;
alter table app_security.listing_edit_batch_receipts enable row level security;
alter table app_security.listing_batch_save_locks enable row level security;

revoke all on app_security.listing_edit_photo_sessions,
  app_security.listing_edit_batch_receipts,
  app_security.listing_batch_save_locks
  from public, anon, authenticated, service_role;

-- 1. Extend impl_posting_session_core_v1 binding lookup to include edit sessions.
do $$
declare
  def text := pg_catalog.pg_get_functiondef('app_security.impl_posting_session_core_v1(uuid,text,uuid,uuid)'::regprocedure);
  alias text;
  needle text;
begin
  foreach alias in array array['candidate','s'] loop
    needle := format('coalesce((select b.binding_key from app_security.specialist_photo_sessions b where b.session_id=%1$s.id),coalesce((select g.category_id from app_security.ordinary_goods_sessions_v3 g where g.session_id=%1$s.id),(select b.category_id from public.wearable_session_bindings_v1 b where b.session_id=%1$s.id)))', alias);
    if (length(def)-length(replace(def,needle,''))) <> length(needle) then
      raise exception 'EDIT_PHOTO_SESSION_CORE_DRIFT';
    end if;
    def := replace(def,needle,format('coalesce((select e.binding_key from app_security.listing_edit_photo_sessions e where e.session_id=%s.id),%s)',alias,needle));
  end loop;
  execute def;
end $$;

-- 2. Prevent legacy creation submit RPCs from accepting an edit photo session.
do $$
declare name text; def text; patched text;
begin
  foreach name in array array['impl_submit_mobile_v2','impl_submit_mobile_v2_before_tablets',
    'impl_submit_accessory_v1','impl_submit_tablet_v1','impl_submit_wearable_v1','ordinary_goods_submit_v3'] loop
    def := pg_get_functiondef(format('app_security.%I(jsonb)',name)::regprocedure);
    patched := replace(def,
      'if exists(select 1 from app_security.specialist_photo_sessions where session_id=(p_payload->>''session_id'')::uuid)',
      'if exists(select 1 from app_security.listing_edit_photo_sessions where session_id=(p_payload->>''session_id'')::uuid)' || E'\n      ' ||
      '  or exists(select 1 from app_security.specialist_photo_sessions where session_id=(p_payload->>''session_id'')::uuid)');
    if patched = def then raise exception 'EDIT_LEGACY_SUBMIT_DRIFT: %', name; end if;
    execute patched;
  end loop;
end $$;

-- 3. Include edit-session binding key in guard_posting_session_replay() on DELETE.
do $$
declare
  def text := pg_catalog.pg_get_functiondef('app_security.guard_posting_session_replay()'::regprocedure);
  needle text := '(select b.binding_key from app_security.specialist_photo_sessions b where b.session_id = old.id),';
  patched text;
begin
  if strpos(def, needle) = 0 then
    raise exception 'EDIT_REPLAY_GUARD_DRIFT';
  end if;
  patched := replace(def, needle,
    '(select e.binding_key from app_security.listing_edit_photo_sessions e where e.session_id = old.id),' || E'\n            ' || needle);
  execute patched;
end $$;

-- 4. Update impl_posting_v2_cleanup to resolve target listing_id and attached
--    listing_media for edit sessions so committed photos are never removed.
create or replace function app_security.impl_posting_v2_cleanup(operation text, session_id uuid default null)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  s public.posting_upload_sessions;
  v_target_listing_id uuid;
  items jsonb := '[]';
begin
  if coalesce(auth.jwt()->>'role', '') <> 'service_role' then
    raise exception using errcode = '42501', message = 'Cleanup service required';
  end if;
  if operation = 'ack' then
    delete from public.posting_upload_sessions
    where id = session_id and state in ('expired', 'submitted') and cleanup_after <= now();
    return '[]';
  elsif operation <> 'claim' then
    raise exception 'Invalid cleanup operation';
  end if;
  for s in
    select * from public.posting_upload_sessions
    where cleanup_after <= now() and state <> 'cleaned'
    order by cleanup_after, id
    limit 50
    for update skip locked
  loop
    if s.state <> 'submitted' then
      update public.posting_upload_sessions set state = 'expired' where id = s.id;
    end if;
    select coalesce(
      (select e.listing_id from app_security.listing_edit_photo_sessions e where e.session_id = s.id),
      s.listing_id
    ) into v_target_listing_id;

    items := items || jsonb_build_array(jsonb_build_object(
      'id', s.id,
      'owner_id', s.owner_id,
      'listing_id', v_target_listing_id,
      'submitted', s.state = 'submitted',
      'attached', coalesce(
        (select jsonb_agg(id) from public.listing_media where listing_id = v_target_listing_id),
        '[]'::jsonb
      ),
      'media', coalesce(
        (select jsonb_agg(jsonb_build_object('id', pm.id, 'attempt', pm.attempt))
         from public.posting_staged_media pm
         where pm.session_id = s.id
           and not exists (
             select 1 from public.listing_media lm
             where lm.listing_id = v_target_listing_id and lm.id = pm.id
           )),
        '[]'::jsonb
      )
    ));
  end loop;
  return items;
end $$;

-- 5. Defer intermediate media/listing revision bumps during an authorized batch save.
create or replace function app_security.trigger_listing_media_rereview(p_listing_id uuid)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_status public.listing_status_enum;
  v_revision integer;
begin
  if exists (
    select 1 from app_security.listing_batch_save_locks l
    where l.listing_id = p_listing_id and l.saving_xid = pg_catalog.txid_current()
  ) then
    return;
  end if;

  select status, revision into v_status, v_revision
  from public.listings
  where id = p_listing_id
  for update;

  if v_status in ('active', 'reserved', 'paused') then
    update public.listings
    set status = 'pending_review'::public.listing_status_enum,
        revision = v_revision + 1,
        submitted_at = pg_catalog.clock_timestamp(),
        updated_at = pg_catalog.clock_timestamp()
    where id = p_listing_id;
  elsif v_status = 'pending_review'::public.listing_status_enum then
    update public.listings
    set revision = v_revision + 1,
        updated_at = pg_catalog.clock_timestamp()
    where id = p_listing_id;
  end if;
end;
$$;

do $$
declare
  def text := pg_catalog.pg_get_functiondef('public.handle_listing_before_update()'::regprocedure);
  needle text := '  -- Check if user is changing content fields on active, reserved, or paused listing';
  patched text;
begin
  if strpos(def, needle) = 0 then
    raise exception 'EDIT_LISTING_BEFORE_UPDATE_DRIFT';
  end if;
  patched := replace(def, needle,
    '  IF EXISTS (SELECT 1 FROM app_security.listing_batch_save_locks l WHERE l.listing_id = NEW.id AND l.saving_xid = pg_catalog.txid_current()) THEN' || E'\n' ||
    '    NEW.updated_at := pg_catalog.clock_timestamp();' || E'\n' ||
    '    RETURN NEW;' || E'\n' ||
    '  END IF;' || E'\n\n' || needle);
  execute patched;
end $$;

-- 6. Category & listing-state edit authorization guard (preserves specialist
--    draft-only rules, tablet read-only rules, and pending-review restrictions).
create function app_security.edit_listing_family_guard(p_listing public.listings)
returns text
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_family text := null;
  v_is_tablet boolean := false;
  v_is_ordinary_goods boolean := false;
begin
  if p_listing.status not in ('draft', 'rejected', 'active', 'reserved', 'paused', 'pending_review') then
    raise exception using errcode = 'PT409', message = 'LISTING_MEDIA_NOT_EDITABLE: Listing cannot be edited in current status';
  end if;

  if pg_catalog.to_regclass('public.listing_tablet_contexts') is not null then
    execute 'select exists(select 1 from public.listing_tablet_contexts where listing_id = $1)'
      into v_is_tablet using p_listing.id;
  end if;
  if not v_is_tablet and pg_catalog.to_regclass('public.tablet_release_v1') is not null then
    execute 'select exists(select 1 from public.tablet_release_v1 where category_id = $1)'
      into v_is_tablet using p_listing.category_id;
  end if;
  if v_is_tablet then
    raise exception using errcode = 'PT409', message = 'LISTING_MEDIA_NOT_EDITABLE: Tablet listings are read-only';
  end if;

  if pg_catalog.to_regprocedure('app_security.submission_family(uuid,uuid)') is not null then
    v_family := app_security.submission_family(p_listing.id, p_listing.category_id);
  else
    if pg_catalog.to_regclass('public.listing_property_contexts') is not null then
      execute 'select case when exists(select 1 from public.listing_property_contexts where listing_id = $1) or exists(select 1 from public.property_category_contracts where category_id = $2) then ''property'' end'
        into v_family using p_listing.id, p_listing.category_id;
    end if;
    if v_family is null and pg_catalog.to_regclass('public.listing_car_contexts') is not null then
      execute 'select case when exists(select 1 from public.listing_car_contexts where listing_id = $1) or exists(select 1 from public.car_category_contracts where category_id = $2) then ''cars'' end'
        into v_family using p_listing.id, p_listing.category_id;
    end if;
    if v_family is null and pg_catalog.to_regclass('public.listing_vehicle_contexts') is not null then
      execute 'select case when exists(select 1 from public.listing_vehicle_contexts where listing_id = $1) or exists(select 1 from public.vehicle_category_contracts where category_id = $2) then ''two-wheelers'' end'
        into v_family using p_listing.id, p_listing.category_id;
    end if;
  end if;

  if v_family is not null then
    if p_listing.status <> 'draft'::public.listing_status_enum then
      raise exception using errcode = 'PT409', message = 'LISTING_MEDIA_NOT_EDITABLE: Specialist listings can only be edited in draft status';
    end if;
    return v_family;
  end if;

  if p_listing.status = 'pending_review'::public.listing_status_enum
     and pg_catalog.to_regclass('app_security.ordinary_goods_contracts_v3') is not null then
    execute 'select exists(select 1 from app_security.ordinary_goods_contracts_v3 where category_id = $1)'
      into v_is_ordinary_goods using p_listing.category_id;
    if v_is_ordinary_goods then
      raise exception using errcode = 'PT409', message = 'LISTING_MEDIA_NOT_EDITABLE: Awaiting review listings are read-only';
    end if;
  end if;

  return null;
end $$;

-- 7. Edit photo session RPC (owner, listing & expected_revision bound).
create function app_security.listing_edit_photo_session(
  p_id uuid,
  p_listing_id uuid,
  p_expected_revision integer,
  p_op text,
  p_media uuid default null,
  p_selected uuid[] default null
) returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  u uuid := app_security.posting_v2_actor();
  v_listing public.listings;
  s public.posting_upload_sessions;
  e app_security.listing_edit_photo_sessions;
  v_core jsonb;
begin
  perform app_security.enforce_verified_actor(u, true);
  if p_id is null or p_listing_id is null or p_expected_revision is null or p_expected_revision < 0
     or p_op is null or p_op not in ('create', 'read', 'reserve', 'remove', 'prepare', 'retire') then
    raise exception using errcode = '22023', message = 'UPLOAD_SESSION_UNAVAILABLE';
  end if;

  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(u::text, 2));

  select * into v_listing
  from public.listings
  where id = p_listing_id
  for update;

  if v_listing.id is null or v_listing.seller_id <> u then
    raise exception using errcode = '42501', message = 'LISTING_NOT_FOUND';
  end if;

  perform app_security.edit_listing_family_guard(v_listing);

  if p_op in ('create', 'reserve', 'remove', 'prepare') and v_listing.revision <> p_expected_revision then
    raise exception using errcode = 'PT409', message = 'LISTING_REVISION_CONFLICT';
  end if;

  if p_op = 'create' then
    if exists (select 1 from public.posting_upload_sessions where id = p_id) then
      raise exception using errcode = '42501', message = 'UPLOAD_SESSION_UNAVAILABLE';
    end if;
    select * into s from public.posting_upload_sessions where owner_id = u and empty_request_id = p_id;
    if s.id is null then
      perform app_security.make_posting_session_room(u, false);
      insert into public.posting_upload_sessions(id, owner_id, draft_protected, empty_request_id)
        values (gen_random_uuid(), u, true, p_id)
        returning * into s;
      insert into app_security.listing_edit_photo_sessions(session_id, listing_id, owner_id, expected_revision)
        values (s.id, p_listing_id, u, p_expected_revision);
    end if;
    p_id := s.id;
  end if;

  select * into s from public.posting_upload_sessions where id = p_id and owner_id = u for update;
  select * into e from app_security.listing_edit_photo_sessions where session_id = s.id;

  if s.id is null and p_op in ('read', 'retire') and not exists (select 1 from public.posting_upload_sessions where id = p_id) then
    if exists (select 1 from app_security.retired_posting_session_ids r where r.id = p_id and r.owner_id = u and r.protected) then
      raise exception using errcode = 'PT409', message = 'UPLOAD_SESSION_PROTECTED';
    end if;
    if p_op = 'retire' or exists (select 1 from app_security.retired_posting_session_ids r where r.id = p_id and r.owner_id = u) then
      raise exception using errcode = 'PT410', message = 'UPLOAD_SESSION_EXPIRED';
    end if;
    raise exception using errcode = '42501', message = 'UPLOAD_SESSION_UNAVAILABLE';
  end if;

  if e.session_id is null or e.listing_id <> p_listing_id or e.owner_id <> u then
    raise exception using errcode = '42501', message = 'UPLOAD_SESSION_UNAVAILABLE';
  end if;

  if p_op in ('reserve', 'remove', 'prepare') and e.expected_revision <> p_expected_revision then
    raise exception using errcode = 'PT409', message = 'LISTING_REVISION_CONFLICT';
  end if;

  if p_op = 'retire' then
    if s.state = 'finalizing' then
      raise exception using errcode = 'PT409', message = 'UPLOAD_SESSION_BUSY';
    end if;
    if s.state = 'open' then
      update public.posting_upload_sessions
      set state = 'expired',
          expires_at = least(expires_at, now()),
          cleanup_after = greatest(cleanup_after, now() + interval '10 minutes')
      where id = s.id
      returning * into s;
    end if;
    return jsonb_build_object(
      'session', jsonb_build_object('id', p_id, 'owner_id', u, 'listing_id', p_listing_id, 'state', 'expired'),
      'media', '[]'::jsonb
    );
  end if;

  if p_op = 'reserve' then
    if p_media is null or exists (select 1 from public.listing_media lm where lm.id = p_media) then
      raise exception using errcode = '22023', message = 'EDIT_MEDIA_ID_CONFLICT';
    end if;
  end if;

  if p_op = 'prepare' then
    if coalesce(cardinality(p_selected), 0) not between 1 and 8
       or (select count(distinct id) from unnest(p_selected) id) <> cardinality(p_selected)
       or (select count(*) from public.posting_staged_media m where m.session_id = p_id and m.state = 'ready' and m.id = any(p_selected)) <> cardinality(p_selected) then
      raise exception using errcode = '22023', message = 'EDIT_INVALID_MEDIA';
    end if;
  end if;

  v_core := app_security.impl_posting_session_core_v1(
    p_id,
    case when p_op = 'create' then 'read' else p_op end,
    p_media,
    e.binding_key
  );

  return jsonb_set(v_core, '{session,listing_id}', to_jsonb(p_listing_id), true);
end $$;

create function public.listing_edit_photo_session(
  session_id uuid,
  listing_id uuid,
  expected_revision integer,
  operation text,
  media_id uuid default null,
  selected_ids uuid[] default null
) returns jsonb
language sql
security invoker
set search_path = ''
as $$
  select app_security.listing_edit_photo_session(session_id, listing_id, expected_revision, operation, media_id, selected_ids)
$$;

-- 8. Transactional batch-save RPC: saves listing fields + final photo collection
--    (adds, deletes, reorders, cover), enforces specialist contracts and
--    material-edit rules, and triggers moderation at most once.
create function app_security.impl_seller_batch_save_listing(
  p_listing_id uuid,
  p_expected_revision integer,
  p_listing_fields jsonb default null,
  p_edit_session_id uuid default null,
  p_final_media_ids uuid[] default null,
  p_cover_photo_id uuid default null,
  p_specialist_family text default null,
  p_specialist_version uuid default null,
  p_specialist_details jsonb default null,
  p_specialist_society text default null
) returns jsonb
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_uid uuid := auth.uid();
  v_listing public.listings;
  v_detected_family text;
  v_receipt app_security.listing_edit_batch_receipts;
  v_session public.posting_upload_sessions;
  v_edit_session app_security.listing_edit_photo_sessions;
  v_existing_ready_ids uuid[];
  v_final_ids uuid[];
  v_target_cover_id uuid;
  v_new_media_ids uuid[];
  v_media_id uuid;
  v_staged public.posting_staged_media;
  v_base text;
  v_specialist_changed boolean := false;
  v_listing_changed boolean := false;
  v_media_changed boolean := false;
  v_material_edit boolean := false;
  v_next_status public.listing_status_enum;
  v_next_revision integer;
  v_next_submitted_at timestamptz;
  v_next_rejection_reason text;
  v_title text;
  v_description text;
  v_category_id uuid;
  v_city_id uuid;
  v_locality_id uuid;
  v_condition public.listing_condition_enum;
  v_price_type public.listing_price_type_enum;
  v_price_paise integer;
  v_pin_code text;
  v_landmark text;
  v_category_attributes jsonb;
  v_payload_hash bytea := sha256(convert_to(jsonb_build_array(
    p_listing_fields, p_edit_session_id, p_final_media_ids, p_cover_photo_id,
    p_specialist_family, p_specialist_version, p_specialist_details, p_specialist_society
  )::text, 'UTF8'));
begin
  if v_uid is null then
    raise exception using errcode = '42501', message = 'UNAUTHENTICATED: Authentication required';
  end if;

  if app_security.get_account_status(v_uid) <> 'active' then
    raise exception using errcode = '42501', message = 'ACCOUNT_RESTRICTED: Account is not active';
  end if;

  if not app_security.has_current_policy_acceptance(v_uid) then
    raise exception using errcode = '42501', message = 'POLICY_ACCEPTANCE_REQUIRED: Policy acceptance required';
  end if;

  if p_listing_id is null or p_expected_revision is null or p_expected_revision < 0 then
    raise exception using errcode = '22023', message = 'INVALID_MEDIA_REQUEST: Invalid batch save request';
  end if;

  select * into v_listing
  from public.listings
  where id = p_listing_id
  for update;

  if v_listing.id is null or v_listing.seller_id <> v_uid then
    raise exception using errcode = '42501', message = 'LISTING_NOT_FOUND: Listing not found';
  end if;

  -- Idempotent duplicate Save check before revision conflict check.
  select * into v_receipt
  from app_security.listing_edit_batch_receipts r
  where r.listing_id = p_listing_id
    and r.owner_id = v_uid
    and r.expected_revision = p_expected_revision
    and r.payload_hash = v_payload_hash;

  if found and v_listing.revision = v_receipt.result_revision then
    return jsonb_build_object(
      'success', true,
      'duplicate', true,
      'changed', true,
      'listing_id', p_listing_id,
      'revision', v_receipt.result_revision,
      'status', v_receipt.result_status
    );
  end if;

  v_detected_family := app_security.edit_listing_family_guard(v_listing);

  if v_detected_family is not null then
    if p_specialist_family is distinct from v_detected_family
       or p_specialist_version is null
       or p_specialist_details is null
       or p_listing_fields is null then
      raise exception using errcode = '22023', message = 'SPECIALIST_CONTRACT_REQUIRED';
    end if;
  elsif p_specialist_family is not null then
    raise exception using errcode = '22023', message = 'INVALID_SPECIALIST_FAMILY';
  end if;

  if v_listing.revision <> p_expected_revision then
    raise exception using errcode = 'PT409', message = 'LISTING_REVISION_CONFLICT: Listing was modified elsewhere';
  end if;

  -- Lock all media rows for this listing deterministically.
  perform 1 from public.listing_media where listing_id = p_listing_id order by id for update;

  select coalesce(array_agg(id order by display_order asc, created_at asc), '{}'::uuid[])
  into v_existing_ready_ids
  from public.listing_media
  where listing_id = p_listing_id
    and processing_status = 'ready'::public.media_processing_status_enum;

  if p_edit_session_id is not null then
    select * into v_session
    from public.posting_upload_sessions
    where id = p_edit_session_id and owner_id = v_uid
    for update;

    select * into v_edit_session
    from app_security.listing_edit_photo_sessions
    where session_id = v_session.id;

    if v_session.id is null or v_edit_session.session_id is null
       or v_edit_session.listing_id <> p_listing_id or v_edit_session.owner_id <> v_uid then
      raise exception using errcode = '42501', message = 'UPLOAD_SESSION_UNAVAILABLE';
    end if;

    if v_edit_session.expected_revision <> p_expected_revision then
      raise exception using errcode = 'PT409', message = 'LISTING_REVISION_CONFLICT: Listing was modified elsewhere';
    end if;

    if v_session.state = 'submitted' then
      raise exception using errcode = 'PT409', message = 'EDIT_SESSION_ALREADY_SUBMITTED';
    end if;

    if v_session.expires_at <= now() or v_session.state not in ('open', 'finalizing') then
      raise exception using errcode = 'PT410', message = 'UPLOAD_SESSION_EXPIRED';
    end if;
  end if;

  if p_final_media_ids is null then
    v_final_ids := v_existing_ready_ids;
    v_target_cover_id := coalesce(p_cover_photo_id, v_listing.cover_photo_id);
    if v_target_cover_id is not null and not (v_target_cover_id = any(v_final_ids)) then
      raise exception using errcode = '22023', message = 'INVALID_MEDIA_REQUEST: Cover photo must be in final media set';
    end if;
  else
    v_final_ids := p_final_media_ids;
    if coalesce(cardinality(v_final_ids), 0) > 8 then
      raise exception using errcode = 'PT409', message = 'PHOTO_LIMIT_REACHED: Maximum 8 photos allowed per listing';
    end if;

    if v_listing.status in ('active', 'reserved', 'paused', 'pending_review')
       and coalesce(cardinality(v_final_ids), 0) < 1 then
      raise exception using errcode = '22023', message = 'INVALID_MEDIA_REQUEST: At least 1 photo is required';
    end if;

    if (select count(distinct id) from unnest(v_final_ids) id) <> coalesce(cardinality(v_final_ids), 0) then
      raise exception using errcode = '22023', message = 'INVALID_MEDIA_REQUEST: Duplicate media IDs provided';
    end if;

    v_new_media_ids := '{}'::uuid[];
    foreach v_media_id in array v_final_ids loop
      if v_media_id = any(v_existing_ready_ids) then
        continue;
      end if;

      if p_edit_session_id is null then
        raise exception using errcode = '22023', message = 'INVALID_MEDIA_REQUEST: Unknown media ID without edit session';
      end if;

      select * into v_staged
      from public.posting_staged_media
      where id = v_media_id and session_id = p_edit_session_id and state = 'ready';

      if v_staged.id is null then
        raise exception using errcode = '22023', message = 'EDIT_PHOTO_NOT_READY: Staged photo is not ready';
      end if;

      v_base := p_listing_id::text || '/' || v_staged.id::text || '/';
      if (
        select count(*) from storage.objects
        where (bucket_id = 'listing-originals' and name = v_base || 'original.webp')
           or (bucket_id = 'listing-derivatives' and name in (v_base || 'thumb.webp', v_base || 'medium.webp', v_base || 'large.webp'))
      ) <> 4 then
        raise exception using errcode = '22023', message = 'EDIT_PHOTO_NOT_PREPARED';
      end if;

      v_new_media_ids := array_append(v_new_media_ids, v_media_id);
    end loop;

    if coalesce(cardinality(v_final_ids), 0) = 0 then
      v_target_cover_id := null;
    elsif p_cover_photo_id is not null then
      if not (p_cover_photo_id = any(v_final_ids)) then
        raise exception using errcode = '22023', message = 'INVALID_MEDIA_REQUEST: Cover photo must be in final media set';
      end if;
      v_target_cover_id := p_cover_photo_id;
    elsif v_listing.cover_photo_id is not null and v_listing.cover_photo_id = any(v_final_ids) then
      v_target_cover_id := v_listing.cover_photo_id;
    else
      v_target_cover_id := v_final_ids[1];
    end if;
  end if;

  -- Detect genuine specialist context changes without treating every call as changed.
  if v_detected_family = 'cars' then
    execute $q$
      select not exists (
        select 1 from public.listing_car_contexts c
        where c.listing_id = $1
          and c.mode is not distinct from ($2->>'mode')
          and c.brand_id is not distinct from nullif($2->>'brand_id', '')::uuid
          and c.model_id is not distinct from nullif($2->>'model_id', '')::uuid
          and c.brand_text is not distinct from ($2->>'brand_text')
          and c.model_text is not distinct from ($2->>'model_text')
      )
    $q$ into v_specialist_changed using p_listing_id, p_specialist_details;
  elsif v_detected_family = 'two-wheelers' then
    execute $q$
      select not exists (
        select 1 from public.listing_vehicle_contexts c
        where c.listing_id = $1
          and c.mode is not distinct from ($2->>'mode')
          and c.brand_id is not distinct from nullif($2->>'brand_id', '')::uuid
          and c.model_id is not distinct from nullif($2->>'model_id', '')::uuid
          and c.brand_text is not distinct from ($2->>'brand_text')
          and c.model_text is not distinct from ($2->>'model_text')
      )
    $q$ into v_specialist_changed using p_listing_id, p_specialist_details;
  elsif v_detected_family = 'property' then
    execute $q$
      select not exists (
        select 1 from public.listing_property_contexts c
        where c.listing_id = $1
          and c.financial is not distinct from $2
          and c.society_name is not distinct from $3
      )
    $q$ into v_specialist_changed using p_listing_id, p_specialist_details, p_specialist_society;
  end if;

  -- Resolve permitted listing fields (fall back to existing column values when omitted).
  v_title := case when p_listing_fields is not null and p_listing_fields ? 'title' then p_listing_fields->>'title' else v_listing.title end;
  v_description := case when p_listing_fields is not null and p_listing_fields ? 'description' then p_listing_fields->>'description' else v_listing.description end;
  v_category_id := case when p_listing_fields is not null and p_listing_fields ? 'category_id' then (p_listing_fields->>'category_id')::uuid else v_listing.category_id end;
  v_city_id := case when p_listing_fields is not null and p_listing_fields ? 'city_id' then nullif(p_listing_fields->>'city_id', '')::uuid else v_listing.city_id end;
  v_locality_id := case when p_listing_fields is not null and p_listing_fields ? 'locality_id' then nullif(p_listing_fields->>'locality_id', '')::uuid else v_listing.locality_id end;
  v_condition := case when p_listing_fields is not null and p_listing_fields ? 'condition' then nullif(p_listing_fields->>'condition', '')::public.listing_condition_enum else v_listing.condition end;
  v_price_type := case when p_listing_fields is not null and p_listing_fields ? 'price_type' then nullif(p_listing_fields->>'price_type', '')::public.listing_price_type_enum else v_listing.price_type end;
  v_price_paise := case when p_listing_fields is not null and p_listing_fields ? 'price_paise' then nullif(p_listing_fields->>'price_paise', '')::integer else v_listing.price_paise end;
  v_pin_code := case when p_listing_fields is not null and p_listing_fields ? 'pin_code' then nullif(p_listing_fields->>'pin_code', '') else v_listing.pin_code end;
  v_landmark := case when p_listing_fields is not null and p_listing_fields ? 'landmark' then nullif(p_listing_fields->>'landmark', '') else v_listing.landmark end;
  v_category_attributes := case when p_listing_fields is not null and p_listing_fields ? 'category_attributes' then coalesce(p_listing_fields->'category_attributes', '{}'::jsonb) else v_listing.category_attributes end;

  v_listing_changed :=
    (v_title is distinct from v_listing.title)
    or (v_description is distinct from v_listing.description)
    or (v_category_id is distinct from v_listing.category_id)
    or (v_city_id is distinct from v_listing.city_id)
    or (v_locality_id is distinct from v_listing.locality_id)
    or (v_condition is distinct from v_listing.condition)
    or (v_price_type is distinct from v_listing.price_type)
    or (v_price_paise is distinct from v_listing.price_paise)
    or (v_pin_code is distinct from v_listing.pin_code)
    or (v_landmark is distinct from v_listing.landmark)
    or (v_category_attributes is distinct from v_listing.category_attributes)
    or v_specialist_changed;

  v_media_changed :=
    (v_final_ids is distinct from v_existing_ready_ids)
    or (v_target_cover_id is distinct from v_listing.cover_photo_id)
    or exists (
      select 1 from public.listing_media
      where listing_id = p_listing_id and not (id = any(v_final_ids))
    );

  if not v_listing_changed and not v_media_changed then
    -- Retire any opened temporary edit session on unchanged save so it cannot leak.
    if p_edit_session_id is not null and v_session.state = 'open' then
      update public.posting_upload_sessions
      set state = 'expired',
          expires_at = least(expires_at, now()),
          cleanup_after = now()
      where id = p_edit_session_id;
    end if;

    return jsonb_build_object(
      'success', true,
      'duplicate', false,
      'changed', false,
      'listing_id', p_listing_id,
      'revision', v_listing.revision,
      'status', v_listing.status
    );
  end if;

  -- Preserve handle_listing_before_update material-edit semantics:
  -- location-only changes on active/reserved/paused/pending_review are non-material.
  if v_listing.status in ('active', 'reserved', 'paused', 'pending_review') then
    v_material_edit := v_media_changed
      or (v_title is distinct from v_listing.title)
      or (v_description is distinct from v_listing.description)
      or (v_category_id is distinct from v_listing.category_id)
      or (v_condition is distinct from v_listing.condition)
      or (v_price_type is distinct from v_listing.price_type)
      or (v_price_paise is distinct from v_listing.price_paise)
      or (v_category_attributes is distinct from v_listing.category_attributes)
      or (v_target_cover_id is distinct from v_listing.cover_photo_id)
      or v_specialist_changed;
  elsif v_listing.status = 'rejected' then
    v_material_edit := v_media_changed
      or (v_title is distinct from v_listing.title)
      or (v_description is distinct from v_listing.description)
      or (v_category_id is distinct from v_listing.category_id)
      or (v_city_id is distinct from v_listing.city_id)
      or (v_locality_id is distinct from v_listing.locality_id)
      or (v_condition is distinct from v_listing.condition)
      or (v_price_type is distinct from v_listing.price_type)
      or (v_price_paise is distinct from v_listing.price_paise)
      or (v_pin_code is distinct from v_listing.pin_code)
      or (v_category_attributes is distinct from v_listing.category_attributes)
      or (v_target_cover_id is distinct from v_listing.cover_photo_id);
  end if;

  -- Activate transaction-scoped batch save lock so intermediate media/listing
  -- triggers defer status/revision transitions to the single final UPDATE.
  insert into app_security.listing_batch_save_locks(listing_id, saving_xid)
  values (p_listing_id, pg_catalog.txid_current())
  on conflict (listing_id) do update set saving_xid = excluded.saving_xid;

  if p_final_media_ids is not null then
    delete from public.listing_media
    where listing_id = p_listing_id
      and not (id = any(v_final_ids));

    if coalesce(cardinality(v_new_media_ids), 0) > 0 then
      foreach v_media_id in array v_new_media_ids loop
        select * into strict v_staged
        from public.posting_staged_media
        where id = v_media_id and session_id = p_edit_session_id and state = 'ready';

        v_base := p_listing_id::text || '/' || v_staged.id::text || '/';

        insert into public.listing_media(
          id, listing_id, uploader_id, original_filename, content_type, file_size_bytes, display_order
        ) values (
          v_staged.id, p_listing_id, v_uid, 'photo.webp', 'image/webp', v_staged.file_size, 0
        );

        update public.listing_media
        set original_storage_path = v_base || 'original.webp',
            thumbnail_storage_path = v_base || 'thumb.webp',
            medium_storage_path = v_base || 'medium.webp',
            large_storage_path = v_base || 'large.webp',
            width = v_staged.width,
            height = v_staged.height,
            processing_status = 'ready'::public.media_processing_status_enum,
            processing_error = null
        where id = v_staged.id;
      end loop;
    end if;

    if coalesce(cardinality(v_final_ids), 0) > 0 then
      update public.listing_media m
      set display_order = pos.new_order
      from (
        select unnest(v_final_ids) as id, generate_subscripts(v_final_ids, 1) - 1 as new_order
      ) pos
      where m.id = pos.id
        and m.listing_id = p_listing_id
        and m.display_order is distinct from pos.new_order;
    end if;
  end if;

  if v_detected_family is not null and v_listing_changed then
    case v_detected_family
      when 'cars' then
        perform public.save_car_draft(p_listing_id, p_listing_fields, p_specialist_version, p_specialist_details);
      when 'two-wheelers' then
        perform public.save_two_wheeler_draft(p_listing_id, p_listing_fields, p_specialist_version, p_specialist_details);
      when 'property' then
        perform public.save_property_draft(p_listing_id, p_listing_fields, p_specialist_version, p_specialist_details, p_specialist_society);
    end case;
  end if;

  v_next_status := v_listing.status;
  v_next_revision := v_listing.revision;
  v_next_submitted_at := v_listing.submitted_at;
  v_next_rejection_reason := v_listing.rejection_reason;

  if v_listing.status in ('active', 'reserved', 'paused') and v_material_edit then
    v_next_status := 'pending_review'::public.listing_status_enum;
    v_next_revision := v_listing.revision + 1;
    v_next_submitted_at := pg_catalog.clock_timestamp();
  elsif v_listing.status = 'pending_review'::public.listing_status_enum and v_material_edit then
    v_next_revision := v_listing.revision + 1;
  elsif v_listing.status = 'rejected'::public.listing_status_enum and v_material_edit then
    v_next_status := 'draft'::public.listing_status_enum;
    v_next_revision := v_listing.revision + 1;
    v_next_rejection_reason := null;
  elsif v_listing.status = 'draft'::public.listing_status_enum
     and (v_detected_family is null or pg_catalog.to_regprocedure('app_security.test_submission_lifecycle()') is null) then
    v_next_revision := v_listing.revision + 1;
  end if;

  -- Single authoritative UPDATE: fires trg_listing_moderation_enqueue at most once
  -- and captures post-trigger revision/status (including specialist draft triggers).
  update public.listings
  set title = v_title,
      description = v_description,
      category_id = v_category_id,
      city_id = v_city_id,
      locality_id = v_locality_id,
      condition = v_condition,
      price_type = v_price_type,
      price_paise = v_price_paise,
      pin_code = v_pin_code,
      landmark = v_landmark,
      category_attributes = v_category_attributes,
      cover_photo_id = v_target_cover_id,
      status = v_next_status,
      revision = v_next_revision,
      submitted_at = v_next_submitted_at,
      rejection_reason = v_next_rejection_reason,
      updated_at = pg_catalog.clock_timestamp()
  where id = p_listing_id
  returning revision, status into v_next_revision, v_next_status;

  delete from app_security.listing_batch_save_locks where listing_id = p_listing_id;

  if p_edit_session_id is not null then
    update public.posting_upload_sessions
    set state = 'submitted',
        submitted_at = now()
    where id = p_edit_session_id;
  end if;

  insert into app_security.listing_edit_batch_receipts(
    listing_id, owner_id, expected_revision, session_id, payload_hash, result_revision, result_status
  ) values (
    p_listing_id, v_uid, p_expected_revision, p_edit_session_id, v_payload_hash, v_next_revision, v_next_status
  );

  perform app_security.log_audit_event(
    'listing.batch_saved',
    'listings',
    p_listing_id,
    jsonb_build_object(
      'expected_revision', p_expected_revision,
      'result_revision', v_next_revision,
      'result_status', v_next_status,
      'material_edit', v_material_edit,
      'has_edit_session', p_edit_session_id is not null
    )
  );

  return jsonb_build_object(
    'success', true,
    'duplicate', false,
    'changed', true,
    'listing_id', p_listing_id,
    'revision', v_next_revision,
    'status', v_next_status
  );
end $$;

create function public.seller_batch_save_listing(
  listing_id uuid,
  expected_revision integer,
  listing_fields jsonb default null,
  edit_session_id uuid default null,
  final_media_ids uuid[] default null,
  cover_photo_id uuid default null,
  specialist_family text default null,
  specialist_version uuid default null,
  specialist_details jsonb default null,
  specialist_society text default null
) returns jsonb
language sql
security invoker
set search_path = ''
as $$
  select app_security.impl_seller_batch_save_listing(
    listing_id, expected_revision, listing_fields, edit_session_id,
    final_media_ids, cover_photo_id, specialist_family,
    specialist_version, specialist_details, specialist_society
  )
$$;

create function app_security.impl_check_seller_batch_save_receipt(
  p_listing_id uuid,
  p_expected_revision integer,
  p_listing_fields jsonb default null,
  p_edit_session_id uuid default null,
  p_final_media_ids uuid[] default null,
  p_cover_photo_id uuid default null,
  p_specialist_family text default null,
  p_specialist_version uuid default null,
  p_specialist_details jsonb default null,
  p_specialist_society text default null
) returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_uid uuid := auth.uid();
  v_listing public.listings;
  v_receipt app_security.listing_edit_batch_receipts;
  v_payload_hash bytea := sha256(convert_to(jsonb_build_array(
    p_listing_fields, p_edit_session_id, p_final_media_ids, p_cover_photo_id,
    p_specialist_family, p_specialist_version, p_specialist_details, p_specialist_society
  )::text, 'UTF8'));
begin
  if v_uid is null then
    raise exception using errcode = '42501', message = 'UNAUTHENTICATED: Authentication required';
  end if;
  select * into v_listing from public.listings where id = p_listing_id;
  if v_listing.id is null or v_listing.seller_id <> v_uid then
    return jsonb_build_object('found', false);
  end if;
  select * into v_receipt
  from app_security.listing_edit_batch_receipts r
  where r.listing_id = p_listing_id
    and r.owner_id = v_uid
    and r.expected_revision = p_expected_revision
    and r.payload_hash = v_payload_hash;
  if found and v_listing.revision = v_receipt.result_revision then
    return jsonb_build_object(
      'found', true,
      'duplicate', true,
      'changed', true,
      'listing_id', p_listing_id,
      'revision', v_receipt.result_revision,
      'status', v_receipt.result_status
    );
  end if;
  return jsonb_build_object('found', false);
end $$;

create function public.check_seller_batch_save_receipt(
  listing_id uuid,
  expected_revision integer,
  listing_fields jsonb default null,
  edit_session_id uuid default null,
  final_media_ids uuid[] default null,
  cover_photo_id uuid default null,
  specialist_family text default null,
  specialist_version uuid default null,
  specialist_details jsonb default null,
  specialist_society text default null
) returns jsonb
language sql
security invoker
set search_path = ''
as $$
  select app_security.impl_check_seller_batch_save_receipt(
    listing_id, expected_revision, listing_fields, edit_session_id,
    final_media_ids, cover_photo_id, specialist_family,
    specialist_version, specialist_details, specialist_society
  )
$$;

revoke all on function
  app_security.edit_listing_family_guard(public.listings),
  app_security.listing_edit_photo_session(uuid, uuid, integer, text, uuid, uuid[]),
  public.listing_edit_photo_session(uuid, uuid, integer, text, uuid, uuid[]),
  app_security.impl_seller_batch_save_listing(uuid, integer, jsonb, uuid, uuid[], uuid, text, uuid, jsonb, text),
  public.seller_batch_save_listing(uuid, integer, jsonb, uuid, uuid[], uuid, text, uuid, jsonb, text),
  app_security.impl_check_seller_batch_save_receipt(uuid, integer, jsonb, uuid, uuid[], uuid, text, uuid, jsonb, text),
  public.check_seller_batch_save_receipt(uuid, integer, jsonb, uuid, uuid[], uuid, text, uuid, jsonb, text)
  from public, anon, authenticated, service_role;

grant execute on function
  app_security.listing_edit_photo_session(uuid, uuid, integer, text, uuid, uuid[]),
  public.listing_edit_photo_session(uuid, uuid, integer, text, uuid, uuid[]),
  app_security.impl_seller_batch_save_listing(uuid, integer, jsonb, uuid, uuid[], uuid, text, uuid, jsonb, text),
  public.seller_batch_save_listing(uuid, integer, jsonb, uuid, uuid[], uuid, text, uuid, jsonb, text),
  app_security.impl_check_seller_batch_save_receipt(uuid, integer, jsonb, uuid, uuid[], uuid, text, uuid, jsonb, text),
  public.check_seller_batch_save_receipt(uuid, integer, jsonb, uuid, uuid[], uuid, text, uuid, jsonb, text)
  to authenticated;

commit;
