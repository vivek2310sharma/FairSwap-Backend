begin;
set local lock_timeout = '5s';
set local statement_timeout = '30s';

-- Legacy callers choose random IDs without an issuance time. Deleting their
-- replay keys on a timer would make old create requests valid again. Keep a
-- bounded account-scoped ledger with no payload or media, erased with the owner.
create table app_security.retired_posting_session_ids (
  id uuid primary key,
  owner_id uuid not null references auth.users(id) on delete cascade,
  request_id uuid,
  binding uuid,
  tablet boolean not null,
  protected boolean not null,
  listing_id uuid references public.listings(id) on delete set null
);
create index retired_posting_session_owner_request
  on app_security.retired_posting_session_ids(owner_id, request_id);
create index retired_posting_session_listing
  on app_security.retired_posting_session_ids(listing_id) where listing_id is not null;
alter table app_security.retired_posting_session_ids enable row level security;
revoke all on app_security.retired_posting_session_ids from public, anon, authenticated, service_role;

create function app_security.guard_posting_session_replay()
returns trigger language plpgsql security definer set search_path = '' as $$
declare
  was_protected boolean;
begin
  if tg_op = 'DELETE' then
    -- Cleanup still removes media from deleted accounts. It must not recreate
    -- account-linked metadata or fail when the auth user has already gone.
    perform 1 from auth.users where id = old.owner_id for key share;
    if found then
      insert into app_security.retired_posting_session_ids(id, owner_id, request_id, binding, tablet, protected, listing_id)
        select old.id, old.owner_id, old.empty_request_id,
          coalesce(
            (select b.binding_key from app_security.specialist_photo_sessions b where b.session_id = old.id),
            (select g.category_id from app_security.ordinary_goods_sessions_v3 g where g.session_id = old.id),
            (select w.category_id from public.wearable_session_bindings_v1 w where w.session_id = old.id),
            (select t.category_id from public.tablet_session_bindings_v1 t where t.session_id = old.id)),
          exists (select 1 from public.tablet_session_bindings_v1 t where t.session_id = old.id),
          old.state = 'submitted' or l.id is not null,
          case when old.state = 'submitted' then l.id end
        from (values (old.listing_id)) session(listing_id)
        left join public.listings l on l.id = session.listing_id and l.seller_id = old.owner_id
        on conflict (id) do nothing;
    end if;
    return old;
  end if;
  -- Serialize issuance with account deletion. A stale authentication context
  -- cannot allocate an old identifier after its account's ledger is erased.
  perform 1 from auth.users where id = new.owner_id for key share;
  if not found then
    raise exception using errcode = '42501', message = 'UPLOAD_SESSION_UNAVAILABLE';
  end if;
  -- Wait for cleanup to record a concurrent deletion. A live idempotent retry
  -- needs no budget and retains the original binding and state checks.
  perform 1 from public.posting_upload_sessions s where s.id = new.id for key share;
  if found then return new; end if;
  if exists (select 1 from app_security.retired_posting_session_ids r
             where r.id = new.id and r.owner_id <> new.owner_id) then
    raise exception using errcode = '42501', message = 'UPLOAD_SESSION_UNAVAILABLE';
  end if;
  select bool_or(r.protected) into was_protected
    from app_security.retired_posting_session_ids r
    where r.owner_id = new.owner_id and (r.id = new.id or r.request_id in (new.id, new.empty_request_id));
  if was_protected then
    raise exception using errcode = 'PT409', message = 'UPLOAD_SESSION_PROTECTED';
  elsif was_protected is not null then
    raise exception using errcode = 'PT410', message = 'UPLOAD_SESSION_EXPIRED';
  end if;
  -- All allocators hold the seller lock. Cleanup moves an entry from live to
  -- retired in one transaction. Fail closed at the lifetime ceiling.
  if (select count(*) from public.posting_upload_sessions where owner_id = new.owner_id)
     + (select count(*) from app_security.retired_posting_session_ids where owner_id = new.owner_id) >= 10000 then
    raise exception using errcode = 'PT429', message = 'UPLOAD_SESSION_HISTORY_LIMIT';
  end if;
  return new;
end $$;

create trigger guard_posting_session_replay
  before insert on public.posting_upload_sessions
  for each row execute function app_security.guard_posting_session_replay();
create trigger remember_posting_session_id
  before delete on public.posting_upload_sessions
  for each row execute function app_security.guard_posting_session_replay();

create function app_security.read_retired_posting_session(p_owner uuid, p_id uuid, p_binding uuid, p_tablet boolean)
returns jsonb language plpgsql stable set search_path = '' as $$
declare
  retired app_security.retired_posting_session_ids;
begin
  select * into retired from app_security.retired_posting_session_ids r
    where r.owner_id = p_owner and r.id = p_id and r.binding is not distinct from p_binding and r.tablet = p_tablet;
  if not found then return null; end if;
  if retired.listing_id is not null and exists (
    select 1 from public.listings l where l.id = retired.listing_id and l.seller_id = p_owner
  ) then
    return jsonb_build_object('session', jsonb_build_object('id', p_id, 'owner_id', p_owner,
      'listing_id', retired.listing_id, 'state', 'submitted'), 'media', '[]'::jsonb);
  end if;
  if retired.protected then raise exception using errcode = 'PT409', message = 'UPLOAD_SESSION_PROTECTED'; end if;
  raise exception using errcode = 'PT410', message = 'UPLOAD_SESSION_EXPIRED';
end $$;

-- Call only on a new allocation while holding the existing seller lock.
create function app_security.make_posting_session_room(p_owner uuid, p_blank_only boolean)
returns void language plpgsql security definer set search_path = '' as $$
declare
  candidate public.posting_upload_sessions;
  retained integer;
  active_count integer;
begin
  select count(*) into active_count from public.posting_upload_sessions
    where owner_id = p_owner and state in ('open', 'finalizing') and expires_at > now();
  if active_count < 5 then return; end if;
  if active_count > 5 then
    raise exception using errcode = 'PT429', message = 'UPLOAD_SESSION_LIMIT';
  end if;

  -- Bound the extra storage retained until the original cleanup deadline.
  select count(*) into retained from public.posting_upload_sessions s
    where s.owner_id = p_owner and s.state = 'expired'
    and exists (select 1 from public.posting_staged_media m where m.session_id = s.id);

  for candidate in
    select s.* from public.posting_upload_sessions s
    where s.owner_id = p_owner and s.state = 'open' and s.expires_at > now() and s.submitted_at is null
    order by s.created_at, s.id for update skip locked
  loop
    -- Recheck dependencies after taking the same row lock as reserve and prepare.
    if (p_blank_only and (
        candidate.draft_protected or candidate.empty_request_id is null
        or exists (select 1 from public.posting_staged_media m where m.session_id = candidate.id)
      ))
      or exists (select 1 from public.listings l where l.id = candidate.listing_id)
      or exists (select 1 from app_security.specialist_photo_receipts r where r.session_id = candidate.id)
      or exists (select 1 from public.posting_staged_media m where m.session_id = candidate.id
                 and m.state in ('uploading', 'removed') and m.lease_until > now())
      or (retained >= 5 and exists (select 1 from public.posting_staged_media m where m.session_id = candidate.id)) then
      continue;
    end if;
    update public.posting_upload_sessions set state = 'expired', expires_at = now()
      where id = candidate.id;
    return;
  end loop;
  raise exception using errcode = 'PT429', message = 'UPLOAD_SESSION_LIMIT';
end $$;

revoke all on function app_security.guard_posting_session_replay(),
  app_security.make_posting_session_room(uuid,boolean),
  app_security.read_retired_posting_session(uuid,uuid,uuid,boolean) from public, anon, authenticated, service_role;

-- Preserve the installed category, authorization and submission logic.
do $$
declare
  core regprocedure := 'app_security.impl_posting_session_core_v1(uuid,text,uuid,uuid)'::regprocedure;
  specialist regprocedure := 'app_security.specialist_photo_session(uuid,text,uuid,uuid,text,uuid,uuid[])'::regprocedure;
  def text;
  patched text;
begin
  def := pg_catalog.pg_get_functiondef(core);
  patched := regexp_replace(def,
    '(?s)   and \(select count\(\*\) from public.posting_upload_sessions where owner_id=u and state in \(''open'',''finalizing''\) and expires_at>now\(\)\)>=5 then.*?\n  end if;\n  insert into public.posting_upload_sessions',
    E'  then\n   perform app_security.make_posting_session_room(u,p_operation=''create_empty'');\n  end if;\n  insert into public.posting_upload_sessions');
  if patched = def then raise exception 'FS01_POSTING_SESSION_CORE_DRIFT'; end if;
  def := replace(patched, 'new_id uuid;', 'new_id uuid; response jsonb;');
  patched := replace(def,
    $old$ if s.id is null then raise exception using errcode='42501',message='UPLOAD_SESSION_UNAVAILABLE'; end if;$old$,
    $new$ if s.id is null then
  if p_operation = 'read' then
    response := app_security.read_retired_posting_session(u,p_session_id,p_binding,false);
    if response is not null then return response; end if;
  end if;
  raise exception using errcode='42501',message='UPLOAD_SESSION_UNAVAILABLE';
 end if;$new$);
  if patched = def then raise exception 'FS01_POSTING_SESSION_READ_DRIFT'; end if;
  def := patched;
  patched := replace(def,
    $old$ if s.expires_at<=now() or s.state in ('expired','cleaned') then raise exception using errcode='PT410',message='UPLOAD_SESSION_EXPIRED'; end if;$old$,
    $new$ if s.expires_at<=now() or s.state in ('expired','cleaned') then
  if exists (select 1 from public.listings l where l.id=s.listing_id and l.seller_id=u) then
    raise exception using errcode='PT409',message='UPLOAD_SESSION_PROTECTED';
  end if;
  raise exception using errcode='PT410',message='UPLOAD_SESSION_EXPIRED';
 end if;$new$);
  if patched = def then raise exception 'FS01_POSTING_SESSION_EXPIRY_DRIFT'; end if;
  execute patched;

  def := pg_catalog.pg_get_functiondef(specialist);
  patched := replace(def, $old$      if (select count(*) from public.posting_upload_sessions where owner_id=u and state in ('open','finalizing') and expires_at>now())>=5 then
        raise exception using errcode='PT429',message='UPLOAD_SESSION_LIMIT';
      end if;$old$, '      perform app_security.make_posting_session_room(u,false);');
  if patched = def then raise exception 'FS01_SPECIALIST_SESSION_DRIFT'; end if;
  def := patched;
  patched := replace(def,
    $old$    raise exception using errcode='PT410',message='UPLOAD_SESSION_EXPIRED';
  end if;
  if b.session_id$old$,
    $new$    if exists (select 1 from app_security.retired_posting_session_ids r
               where r.id=p_id and r.owner_id=u and r.protected) then
      raise exception using errcode='PT409',message='UPLOAD_SESSION_PROTECTED';
    end if;
    if p_op='retire' or exists (select 1 from app_security.retired_posting_session_ids r
               where r.id=p_id and r.owner_id=u) then
      raise exception using errcode='PT410',message='UPLOAD_SESSION_EXPIRED';
    end if;
    raise exception using errcode='42501',message='UPLOAD_SESSION_UNAVAILABLE';
  end if;
  if b.session_id$new$);
  if patched = def then raise exception 'FS01_SPECIALIST_READ_DRIFT'; end if;
  execute patched;

  -- Goods checks its binding before reaching the core. Report known expiry
  -- after cleanup has removed that binding along with the session.
  def := replace(pg_catalog.pg_get_functiondef('app_security.ordinary_goods_session_v3(text,uuid,text,uuid)'::regprocedure),
    'declare g app_security.ordinary_goods_contracts_v3;', 'declare response jsonb; g app_security.ordinary_goods_contracts_v3;');
  patched := replace(def,
    $old$  if (p_operation <> 'create' or exists(select 1 from public.posting_upload_sessions where id=p_id and owner_id=u))$old$,
    $new$  if p_operation = 'read' and not exists(select 1 from public.posting_upload_sessions where id=p_id) then
    response := app_security.read_retired_posting_session(u,p_id,g.category_id,false);
    if response is not null then return response; end if;
  end if;
  if (p_operation <> 'create' or exists(select 1 from public.posting_upload_sessions where id=p_id and owner_id=u))$new$);
  if patched = def then raise exception 'FS01_GOODS_SESSION_DRIFT'; end if;
  execute patched;

  def := pg_catalog.pg_get_functiondef('app_security.impl_tablet_v1_session(uuid,text)'::regprocedure);
  patched := replace(def, $old$ if existing is null and p_operation in ('read','claim_draft','abandon_empty')$old$,
    $new$ if existing is null and p_operation='read' then
  result := app_security.read_retired_posting_session(u,p_session_id,cat,true);
  if result is not null then return result; end if;
 end if;
 if existing is null and p_operation in ('read','claim_draft','abandon_empty')$new$);
  if patched = def then raise exception 'FS01_TABLET_SESSION_DRIFT'; end if;
  execute patched;
end $$;

commit;
