-- FS-01 follow-up (#444): a genuine sixth or subsequent photo allocation must
-- rotate the oldest safely eligible session instead of failing because expired
-- sessions still retain staged media.
--
-- The previous build refused to rotate a photo-bearing candidate while five or
-- more expired sessions still held staged media, and a rotated session kept its
-- original 24-hour cleanup deadline. Together those two rules blocked posting
-- and left the rotated temporary media invisible to the cleanup worker.
--
-- This correction keeps every existing safety rule and changes three things:
--   1. the expired-session count no longer gates rotation,
--   2. a rotated session is made immediately cleanup-eligible, and
--   3. an existing-ad photo edit session is never rotated, because its staged
--      photos belong to a saved server listing.
--
-- Storage stays bounded. The renewable 50-session allocation budget still caps
-- new allocations at 50 per 24 hours per seller, at most five sessions stay
-- active, and a fixed server-controlled cleanup-failure safeguard refuses to
-- allocate further sessions once the owner's cleanup-backlog temporary staged
-- media reaches 256 MiB (268435456 bytes). That safeguard is enforced before the
-- active-session early return so it applies regardless of active session count:
-- expired sessions and naturally expired sessions awaiting cleanup (including
-- those whose state has not yet changed to 'expired') are counted, while
-- genuinely active photos (open/finalizing with expires_at > now()), submitted
-- listing photos, and already-cleaned sessions are excluded.
--
-- No row, object or replay key is deleted here. Rotation is a logical expiry
-- only, and physical removal stays with the existing service-only
-- posting_v2_cleanup worker (scripts/cleanup-posting-v2.mjs), which keeps
-- retrying failed deletions.
begin;
set local lock_timeout = '5s';
set local statement_timeout = '30s';

create or replace function app_security.make_posting_session_room(p_owner uuid, p_blank_only boolean)
returns void language plpgsql security definer set search_path = '' as $$
declare
  candidate public.posting_upload_sessions;
  active_count integer;
  backlog_bytes bigint;
  edit_bound boolean;
begin
  -- Fixed 256 MiB server-controlled cleanup-failure safeguard, enforced before
  -- the active-session early return. Only temporary staged media from expired
  -- sessions and naturally expired sessions awaiting cleanup counts; genuinely
  -- active photos (open/finalizing with expires_at > now()), submitted sessions,
  -- and cleaned sessions are excluded.
  -- A media row without a recorded size is counted at the maximum accepted
  -- photo size (5 MiB) so an unfinished upload cannot hide from the bound.
  select coalesce(sum(case when m.file_size is null then 5242880 else m.file_size end), 0)
    into backlog_bytes
  from public.posting_upload_sessions s
  join public.posting_staged_media m on m.session_id = s.id
  where s.owner_id = p_owner
    and s.submitted_at is null
    and (
      s.state = 'expired'
      or (s.state in ('open', 'finalizing') and s.expires_at <= now())
    );

  if backlog_bytes >= 268435456 then
    raise exception using errcode = 'PT429', message = 'UPLOAD_SESSION_LIMIT';
  end if;

  select count(*) into active_count from public.posting_upload_sessions
    where owner_id = p_owner and state in ('open', 'finalizing') and expires_at > now();
  if active_count < 5 then return; end if;
  if active_count > 5 then
    raise exception using errcode = 'PT429', message = 'UPLOAD_SESSION_LIMIT';
  end if;

  for candidate in
    select s.* from public.posting_upload_sessions s
    where s.owner_id = p_owner and s.state = 'open' and s.expires_at > now() and s.submitted_at is null
    order by s.created_at, s.id for update skip locked
  loop
    -- Existing-ad photo edit sessions are bound to a saved server listing, so
    -- their staged photos are still needed and must never be rotated. That
    -- binding arrived with FS-15, so it is probed without a hard dependency
    -- on the optional FS-15 schema.
    edit_bound := false;
    if pg_catalog.to_regclass('app_security.listing_edit_photo_sessions') is not null then
      execute 'select exists (select 1 from app_security.listing_edit_photo_sessions e where e.session_id = $1)'
        into edit_bound using candidate.id;
    end if;
    -- Recheck dependencies after taking the same row lock as reserve and prepare.
    if edit_bound
      or (p_blank_only and (
          candidate.draft_protected or candidate.empty_request_id is null
          or exists (select 1 from public.posting_staged_media m where m.session_id = candidate.id)
        ))
      or exists (select 1 from public.listings l where l.id = candidate.listing_id)
      or exists (select 1 from app_security.specialist_photo_receipts r where r.session_id = candidate.id)
      or exists (select 1 from public.posting_staged_media m where m.session_id = candidate.id
                 and m.state in ('uploading', 'removed') and m.lease_until > now())
      then
      continue;
    end if;
    -- Logical expiry only. The row, its staged objects and its replay key all
    -- survive until the existing service-only cleanup claims and removes them.
    -- cleanup_after = now() makes the rotated temporary media immediately
    -- cleanup-eligible through the existing posting_v2_cleanup lifecycle.
    update public.posting_upload_sessions
      set state = 'expired', expires_at = now(), cleanup_after = now()
      where id = candidate.id;
    return;
  end loop;
  raise exception using errcode = 'PT429', message = 'UPLOAD_SESSION_LIMIT';
end $$;

revoke all on function app_security.make_posting_session_room(uuid,boolean) from public, anon, authenticated, service_role;

commit;
