begin;
set local lock_timeout = '5s';
set local statement_timeout = '30s';

-- Storage trade-off: app_security.retired_posting_session_ids retains minimal
-- per-session replay keys (~80 bytes/row, no payload or media) until account
-- deletion (ON DELETE CASCADE) so legacy random UUID create requests cannot be
-- replayed after any delay. Lifetime growth per owner is bounded by the
-- renewable 50-session/24h allocation budget below rather than pruning keys.
create table app_security.posting_session_allocation_budgets (
  owner_id uuid primary key references auth.users(id) on delete cascade,
  tokens numeric(10, 4) not null check (tokens >= 0),
  refilled_at timestamptz not null default now()
);
alter table app_security.posting_session_allocation_budgets enable row level security;
revoke all on app_security.posting_session_allocation_budgets from public, anon, authenticated, service_role;

create or replace function app_security.guard_posting_session_replay()
returns trigger language plpgsql security definer set search_path = '' as $$
declare
  was_protected boolean;
  current_tokens numeric;
  last_refill timestamptz;
  available numeric;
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
  -- Enforce a renewable, abuse-resistant per-owner allocation budget (capacity 50,
  -- refilling at 50 per 24h = 1 token per 1728s) without a permanent lifetime ceiling.
  insert into app_security.posting_session_allocation_budgets(owner_id, tokens, refilled_at)
    values (new.owner_id, 50, now())
    on conflict (owner_id) do nothing;
  select b.tokens, b.refilled_at into current_tokens, last_refill
    from app_security.posting_session_allocation_budgets b
    where b.owner_id = new.owner_id
    for update;
  available := least(
    50::numeric,
    current_tokens + greatest(0::numeric, extract(epoch from (now() - last_refill))) / 1728.0
  );
  if available < 1 then
    raise exception using errcode = 'PT429', message = 'UPLOAD_SESSION_HISTORY_LIMIT';
  end if;
  update app_security.posting_session_allocation_budgets
    set tokens = round(available - 1, 4), refilled_at = now()
    where owner_id = new.owner_id;
  return new;
end $$;

revoke all on function app_security.guard_posting_session_replay() from public, anon, authenticated, service_role;

commit;
