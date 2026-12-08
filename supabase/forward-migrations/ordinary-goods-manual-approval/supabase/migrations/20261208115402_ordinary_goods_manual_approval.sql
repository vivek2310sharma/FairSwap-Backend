begin;
set local lock_timeout = '5s';
set local statement_timeout = '30s';

-- A null receipt is a pending approval inside the reviewed RPC transaction.
-- Only the publication guard can bind it to a qualifying receipt.
create table app_security.ordinary_goods_manual_approvals (
  listing_id uuid primary key references public.listings(id) on delete cascade,
  listing_revision integer not null,
  receipt_id uuid references app_security.listing_moderation_scan_receipts(id) on delete cascade
);
alter table app_security.ordinary_goods_manual_approvals enable row level security;
alter table app_security.ordinary_goods_manual_approvals force row level security;
revoke all on app_security.ordinary_goods_manual_approvals from public, anon, authenticated, service_role;

do $$
declare
  def text;
  needle text := 'RETURN app_security.impl_moderate_listing(p_listing_id, p_action, p_reason);';
begin
  def := pg_catalog.pg_get_functiondef(
    'app_security.impl_moderate_listing_reviewed(uuid,text,text,integer,public.listing_status_enum)'::regprocedure);
  if length(def)-length(replace(def,needle,'')) <> length(needle) then
    raise exception 'ORDINARY_GOODS_REVIEWED_RPC_DRIFT';
  end if;
  execute replace(def,needle,$patch$
  IF p_action = 'approve' AND v_listing.status = 'pending_review' AND EXISTS (
    SELECT 1 FROM app_security.ordinary_goods_contracts_v3 g
    WHERE g.category_id = v_listing.category_id AND g.macro_category = 'goods'
      AND g.moderation_mode = 'five_check' AND g.posting_flow IN ('generic','accessory')
      AND g.slug NOT IN ('v2-baby-gear-car-seats','v2-other-items')
  ) THEN
    INSERT INTO app_security.ordinary_goods_manual_approvals (listing_id, listing_revision)
      VALUES (v_listing.id, v_listing.revision)
      ON CONFLICT (listing_id) DO UPDATE SET listing_revision = excluded.listing_revision, receipt_id = NULL;
    DECLARE
      v_result jsonb;
    BEGIN
      v_result := app_security.impl_moderate_listing(p_listing_id, p_action, p_reason);
      DELETE FROM app_security.ordinary_goods_manual_approvals
        WHERE listing_id = p_listing_id AND receipt_id IS NULL;
      RETURN v_result;
    END;
  END IF;
  RETURN app_security.impl_moderate_listing(p_listing_id, p_action, p_reason);$patch$);
end $$;

do $$
declare
  def text;
  declarations text := 'b app_security.ordinary_goods_sessions_v3;';
  update_branch text := 'if g.category_id is null then return new; end if;';
  denial text := 'raise exception using errcode=''42501'',message=''ORDINARY_GOODS_CURRENT_CLEAN_SCAN_REQUIRED'';';
begin
  def := pg_catalog.pg_get_functiondef('app_security.ordinary_goods_listing_guard_v3()'::regprocedure);
  if length(def)-length(replace(def,declarations,'')) <> length(declarations)
    or length(def)-length(replace(def,update_branch,'')) <> length(update_branch)
    or length(def)-length(replace(def,denial,'')) <> length(denial)
    or strpos(def, 'g.moderation_mode=''staff_intake'' and app_security.is_active_staff_aal2') = 0 then
    raise exception 'ORDINARY_GOODS_PUBLICATION_GUARD_DRIFT';
  end if;
  def := replace(def,declarations,declarations || ' manual_receipt uuid;');
  def := replace(def,update_branch,update_branch || $patch$
    -- Invalidate the approval on a new review or a change to the reviewed content.
    if (new.status in ('draft','pending_review') and new.status is distinct from old.status)
      or row(new.revision,new.title,new.description,new.city_id,new.locality_id,new.pin_code,new.landmark,
             new.condition,new.price_type,new.price_paise,new.category_attributes)
        is distinct from row(old.revision,old.title,old.description,old.city_id,old.locality_id,old.pin_code,old.landmark,
                             old.condition,old.price_type,old.price_paise,old.category_attributes)
    then
      delete from app_security.ordinary_goods_manual_approvals where listing_id = new.id;
    end if;$patch$);
  execute replace(def,denial,$patch$
    -- The clean automatic publication predicate above remains the first path.
    if tg_op = 'UPDATE' and g.macro_category = 'goods' and g.moderation_mode = 'five_check'
      and g.posting_flow in ('generic','accessory') and g.slug not in ('v2-baby-gear-car-seats','v2-other-items')
      and not exists (select 1 from public.car_category_contracts where category_id = new.category_id)
      and not exists (select 1 from public.vehicle_category_contracts where category_id = new.category_id)
      and not exists (select 1 from public.property_category_contracts where category_id = new.category_id)
    then
      select s.id into manual_receipt
      from app_security.ordinary_goods_manual_approvals a
      join public.listing_moderation_requests q on q.id = (
        select latest.id from public.listing_moderation_requests latest
        where latest.listing_id = new.id
        order by latest.created_at desc, latest.id desc limit 1
      )
      join public.listing_moderation_results r on r.request_id = q.id
        and r.listing_id = q.listing_id and r.listing_revision = q.listing_revision
        and r.generation_id = q.generation_id
      join app_security.listing_moderation_scan_receipts s on s.request_id = r.request_id
        and s.listing_id = r.listing_id and s.listing_revision = r.listing_revision
        and s.generation_id = r.generation_id and s.ruleset_version = r.ruleset_version and s.scope = r.scope
      where a.listing_id = new.id and a.listing_revision = new.revision
        and ((a.receipt_id is null and old.status = 'pending_review' and new.status = 'active')
          or (a.receipt_id = s.id and old.status in ('active','reserved','paused')))
        and q.status = 'completed' and q.listing_revision = new.revision
        and q.evaluated_title = new.title and q.evaluated_description = new.description
        and not exists (select 1 from public.listing_moderation_requests busy
          where busy.listing_id = new.id and busy.status in ('pending','claimed','retry'))
        and r.decision = 'escalated_to_admin' and r.outcome = 'checks_incomplete'
        and r.failed_rules = array['check_openai_moderation']
        and r.completed_rules @> array['check_india_fraud_rules']
        and not r.completed_rules @> array['check_openai_moderation']
        and r.flags = '[]'::jsonb
        and s.verdict = 'INCOMPLETE' and s.failed_checks = r.failed_rules
        and s.completed_checks = r.completed_rules and s.flags = '[]'::jsonb
        -- Dual mode records one incomplete receipt when the baseline fails
        -- before either provider runs. Its finalizer consumes provider receipts only.
        and (s.consumed or (s.ruleset_version = 'india_dual_cloud_v1.0.0' and s.scope = 'multimodal_eight_check'))
        and s.media_digest = r.errors->>'media_digest'
        and to_jsonb(s.scanned_media_count) = r.errors->'scanned_media_count'
        and not exists (select 1 from app_security.listing_moderation_scan_receipts flagged
          where flagged.request_id = q.id and flagged.generation_id = q.generation_id
            and (flagged.verdict in ('FLAG','REJECT') or flagged.flags <> '[]'::jsonb))
        and s.scanned_media_count > 0
        and s.scanned_media_count = jsonb_array_length(s.manifest)
        and s.scanned_media_count = (select count(*) from public.listing_media where listing_id = new.id)
        and not exists (select 1 from public.listing_media m where m.listing_id = new.id
          and (m.processing_status is distinct from 'ready' or not exists (
            select 1 from jsonb_array_elements(s.manifest) j
            where j->>'id' = m.id::text and j->>'path' = m.original_storage_path
              and j->>'sha256' = (select h.content_sha256 from app_security.listing_media_verified_hashes h
                where h.media_id = m.id and h.listing_id = new.id and h.generation_id = s.generation_id
                  and h.original_storage_path = m.original_storage_path
                order by h.verified_at desc, h.id desc limit 1)
          )))
      order by s.created_at desc, s.id desc limit 1;
      if manual_receipt is not null then
        update app_security.ordinary_goods_manual_approvals set receipt_id = manual_receipt
          where listing_id = new.id and receipt_id is null;
        return new;
      end if;
    end if;
    raise exception using errcode='42501',message='ORDINARY_GOODS_CURRENT_CLEAN_SCAN_REQUIRED';$patch$);
end $$;

commit;
