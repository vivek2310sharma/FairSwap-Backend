begin;
set local lock_timeout = '5s';
set local statement_timeout = '30s';

-- Preserve the existing transition trigger and its seller notification logic.
CREATE OR REPLACE FUNCTION app_security.trg_fn_enqueue_listing_email()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_seller_id uuid;
  v_listing_title text;
  v_slug text;
  v_email_enabled boolean;
BEGIN
  -- Resolve listing details
  SELECT seller_id, title, slug
  INTO v_seller_id, v_listing_title, v_slug
  FROM public.listings
  WHERE id = NEW.listing_id;

  IF v_seller_id IS NULL THEN
    RETURN NEW;
  END IF;

  -- Listing approved (pending_review -> active)
  IF NEW.from_status = 'pending_review' AND NEW.to_status = 'active' THEN
    SELECT CASE
      WHEN notification_preferences->'email_notifications' = 'false'::jsonb THEN false
      WHEN notification_preferences->'email_notifications' = 'true'::jsonb THEN true
      WHEN notification_preferences IS NULL
        OR notification_preferences->'email_notifications' IS NULL
        OR jsonb_typeof(notification_preferences->'email_notifications') = 'null' THEN true
      ELSE false
    END
    INTO v_email_enabled
    FROM public.user_accounts
    WHERE user_id = v_seller_id;

    IF v_email_enabled IS NULL THEN
      v_email_enabled := true;
    END IF;

    IF v_email_enabled IS TRUE THEN
      INSERT INTO public.email_outbox (
        event_type,
        recipient_user_id,
        listing_id,
        transition_id,
        payload
      ) VALUES (
        'listing_approved',
        v_seller_id,
        NEW.listing_id,
        NEW.id,
        jsonb_build_object(
          'listing_title', v_listing_title,
          'listing_slug', v_slug,
          'revision', NEW.revision_at_transition,
          'link_path', '/listings/' || COALESCE(v_slug, NEW.listing_id::text)
        )
      ) ON CONFLICT (transition_id, event_type, recipient_user_id) DO NOTHING;
    END IF;
  END IF;

  -- Listing rejected (pending_review -> rejected)
  IF NEW.from_status = 'pending_review' AND NEW.to_status = 'rejected' THEN
    SELECT CASE
      WHEN notification_preferences->'email_notifications' = 'false'::jsonb THEN false
      WHEN notification_preferences->'email_notifications' = 'true'::jsonb THEN true
      WHEN notification_preferences IS NULL
        OR notification_preferences->'email_notifications' IS NULL
        OR jsonb_typeof(notification_preferences->'email_notifications') = 'null' THEN true
      ELSE false
    END
    INTO v_email_enabled
    FROM public.user_accounts
    WHERE user_id = v_seller_id;

    IF v_email_enabled IS NULL THEN
      v_email_enabled := true;
    END IF;

    IF v_email_enabled IS TRUE THEN
      INSERT INTO public.email_outbox (
        event_type,
        recipient_user_id,
        listing_id,
        transition_id,
        payload
      ) VALUES (
        'listing_rejected',
        v_seller_id,
        NEW.listing_id,
        NEW.id,
        jsonb_build_object(
          'listing_title', v_listing_title,
          'listing_slug', v_slug,
          'revision', NEW.revision_at_transition,
          'rejection_reason', COALESCE(NEW.reason, 'Moderation requirements not met.'),
          'link_path', '/account/listings/' || NEW.listing_id::text || '/edit'
        )
      ) ON CONFLICT (transition_id, event_type, recipient_user_id) DO NOTHING;
    END IF;
  END IF;

  RETURN NEW;
END;
$$;


create function app_security.trg_fn_enqueue_listing_review_outcome_email()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  -- Use the latest status transition as the outbox key, including when a
  -- pending listing's revision changed without a new status transition.
  insert into public.email_outbox (event_type, recipient_user_id, listing_id, transition_id, payload)
  select
    'listing_submitted_for_review',
    sr.user_id,
    l.id,
    t.id,
    pg_catalog.jsonb_build_object(
      'listing_title', l.title,
      'listing_slug', l.slug,
      'revision', new.listing_revision,
      'link_path', '/admin/listings/' || l.id::text
    )
  from public.listings l
  cross join lateral (
    select st.id, st.to_status
    from public.listing_status_transitions st
    where st.listing_id = l.id
    order by st.created_at desc, st.id desc
    limit 1
  ) t
  join public.staff_roles sr on sr.user_id <> l.seller_id
  join public.user_accounts ua on ua.user_id = sr.user_id
  where l.id = new.listing_id
    and l.status = 'pending_review'
    and l.revision = new.listing_revision
    and t.to_status = 'pending_review'
    and sr.role in ('administrator', 'moderator')
    and ua.account_status = 'active'
    -- A replacement request can exist at the same listing revision.
    and not exists (
      select 1
      from public.listing_moderation_requests r
      where r.listing_id = l.id and r.status in ('pending', 'claimed', 'retry')
    )
  on conflict (transition_id, event_type, recipient_user_id) do nothing;

  return new;
end;
$$;

revoke all on function app_security.trg_fn_enqueue_listing_review_outcome_email()
  from public, anon, authenticated, service_role;

create trigger trg_email_outbox_listing_review_outcome
after insert on public.listing_moderation_results
for each row
when (new.decision in ('routed_to_admin', 'escalated_to_admin'))
execute function app_security.trg_fn_enqueue_listing_review_outcome_email();

commit;
