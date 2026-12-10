-- Forward migration for FairSwap-Backend #246:
-- Only Pets -> Dogs (v2-dogs) and Pets -> Other Pets (v2-other-pets) always require manual Admin approval.
-- All other eligible categories (including the 28 specialist subcategories and 8 V3 non-pet vehicles/property
-- subcategories) follow the shared mobile-phone quad-mode moderation and automatic publication pipeline.

begin;
set local lock_timeout = '5s';
set local statement_timeout = '30s';

-- 1. Update category moderation contracts and goods_v3_macro_check so only v2-dogs and v2-other-pets
--    remain in moderation_mode = 'staff_intake'. Preserve all draft_only, enabled, posting_flow and macro allowlists.
alter table app_security.ordinary_goods_contracts_v3
  drop constraint goods_v3_macro_check;

update app_security.ordinary_goods_contracts_v3
set moderation_mode = 'five_check'
where slug not in ('v2-dogs', 'v2-other-pets')
  and moderation_mode is distinct from 'five_check';

update app_security.ordinary_goods_contracts_v3
set moderation_mode = 'staff_intake'
where slug in ('v2-dogs', 'v2-other-pets')
  and moderation_mode is distinct from 'staff_intake';

alter table app_security.ordinary_goods_contracts_v3
  add constraint goods_v3_macro_check check (
    ((moderation_mode = 'staff_intake') = (slug in ('v2-dogs', 'v2-other-pets')))
    and (
      macro_category = 'goods'
      or (macro_category = 'vehicles'
        and (posting_flow = 'generic' or slug in ('v2-cars', 'v2-motorcycles-scooters'))
        and slug in ('v2-car-accessories-parts', 'v2-bicycles', 'v2-bike-accessories-parts',
          'v2-commercial-vehicles', 'v2-electric-cycles-low-speed-evs', 'v2-cars', 'v2-motorcycles-scooters'))
      or (macro_category = 'property' and posting_flow = 'property' and slug in
        ('v2-houses-apartments', 'v2-pg-hostels-guest-houses', 'v2-flatmates-shared-rooms', 'v2-shops-offices', 'v2-land-plots', 'v2-warehouses-godowns'))
    )
  );

-- 2. Update the quad-mode moderation finalizer (preserving the Wearables wrapper when installed).
--    Removes unconditional manual review for specialist Cars/Two-wheelers/Property categories while keeping
--    Pets (v2-dogs, v2-other-pets) and unavailable/staff_intake V3 contracts routed to manual staff review.
do $$
declare
  v_is_wrapped boolean := (pg_catalog.to_regprocedure('app_security.impl_finalize_moderation_result_azure_v1(uuid,uuid,text,text,text,text[],text[],jsonb,jsonb)') is not null);
  v_target_func text := case when v_is_wrapped then 'app_security.impl_finalize_moderation_result_azure_v1' else 'app_security.impl_finalize_moderation_result' end;
begin
  execute format($body$
create or replace function %s(
  p_request_id uuid,
  p_claim_token uuid,
  p_outcome text,
  p_ruleset_version text,
  p_scope text,
  p_completed_rules text[] default array[]::text[],
  p_failed_rules text[] default array[]::text[],
  p_flags jsonb default '[]'::jsonb,
  p_errors jsonb default '{}'::jsonb
)
returns jsonb
language plpgsql
volatile
security definer
set search_path = ''
as $func$
declare
  v_req public.listing_moderation_requests%%ROWTYPE;
  v_listing public.listings%%ROWTYPE;
  v_receipt app_security.listing_moderation_scan_receipts%%ROWTYPE;
  v_az_receipt app_security.listing_moderation_scan_receipts%%ROWTYPE;
  v_g_receipt app_security.listing_moderation_scan_receipts%%ROWTYPE;
  v_target_listing_id uuid;
  v_decision public.moderation_decision_state;
  v_now timestamptz := pg_catalog.clock_timestamp();
  v_media_count integer := 0;
  v_unready_media_count integer := 0;
  v_failed_media_count integer := 0;
  v_account_status text;
  v_has_policy boolean;
  v_automation_enabled boolean := false;
  v_db_enabled boolean := false;
  v_vault_secret text;
  v_next_attempt timestamptz;
  v_has_valid_receipt boolean := false;
  v_cover_id uuid;
  v_mandatory_two_checks text[] := array[
    'check_india_fraud_rules',
    'check_openai_moderation'
  ]::text[];
  v_mandatory_azure_five_checks text[] := array[
    'check_india_fraud_rules',
    'check_openai_moderation',
    'check_vision_nsfw',
    'check_vision_category',
    'check_ocr_qr'
  ]::text[];
  v_mandatory_azure_prefixed_five_checks text[] := array[
    'check_india_fraud_rules',
    'check_openai_moderation',
    'check_azure_vision_nsfw',
    'check_azure_vision_category',
    'check_azure_ocr_qr'
  ]::text[];
  v_mandatory_google_five_checks text[] := array[
    'check_india_fraud_rules',
    'check_openai_moderation',
    'check_google_vision_nsfw',
    'check_google_vision_category',
    'check_google_ocr_qr'
  ]::text[];
  v_mandatory_dual_eight_checks text[] := array[
    'check_india_fraud_rules',
    'check_openai_moderation',
    'check_azure_vision_nsfw',
    'check_azure_vision_category',
    'check_azure_ocr_qr',
    'check_google_vision_nsfw',
    'check_google_vision_category',
    'check_google_ocr_qr'
  ]::text[];
  v_is_azure boolean := false;
  v_is_google boolean := false;
  v_is_dual_cloud boolean := false;
  v_is_two_check boolean := false;
  v_receipt_item jsonb;
  v_m_id uuid;
  v_m_path text;
  v_m_sha text;
  v_db_m_path text;
  v_recorded_sha text;
  v_category_record public.categories%%ROWTYPE;
  v_is_specialist_family boolean := false;
  v_azure_active boolean := false;
  v_google_active boolean := false;
  v_automation_active boolean := false;
  v_setting_modified_in_flight boolean := false;
  v_setting_row record;
begin
  -- Kill switch check (authoritative database switch + Vault veto)
  select coalesce(
    (select (setting_value = 'true') from public.app_system_settings where setting_key = 'moderation_automation_enabled' limit 1),
    false
  ) into v_db_enabled;

  select decrypted_secret into v_vault_secret
  from vault.decrypted_secrets
  where name = 'moderation_automation_enabled'
  limit 1;

  v_automation_enabled := v_db_enabled and (v_vault_secret is null or v_vault_secret = 'true');

  -- Enforce versioned policy contract identity
  if (p_ruleset_version in ('india_azure_v1.0.0', 'india_v1.0.0') and p_scope = 'multimodal_five_check') then
    v_is_azure := true;
  elsif (p_ruleset_version = 'india_google_v1.0.0' and p_scope = 'multimodal_five_check') then
    v_is_google := true;
  elsif (p_ruleset_version = 'india_dual_cloud_v1.0.0' and p_scope in ('multimodal_eight_check', 'multimodal_seven_check', 'dual_cloud_eight_check')) then
    v_is_dual_cloud := true;
  elsif (p_ruleset_version = 'india_baseline_v1.0.0' and p_scope = 'baseline_two_check') then
    v_is_two_check := true;
  else
    -- Unrecognized policy versions fail closed to needs_review
    p_outcome := 'needs_review';
  end if;

  -- Lock PARENT LISTING ROW FIRST
  select listing_id into v_target_listing_id
  from public.listing_moderation_requests
  where id = p_request_id;

  if v_target_listing_id is null then
    return jsonb_build_object('success', false, 'error', 'REQUEST_NOT_FOUND');
  end if;

  select * into v_listing
  from public.listings
  where id = v_target_listing_id
  for update;

  if not found then
    return jsonb_build_object('success', false, 'error', 'LISTING_NOT_FOUND');
  end if;

  -- Lock MODERATION REQUEST ROW SECOND
  select * into v_req
  from public.listing_moderation_requests
  where id = p_request_id
  for update;

  if not found then
    return jsonb_build_object('success', false, 'error', 'REQUEST_NOT_FOUND');
  end if;

  if v_req.listing_id != v_listing.id then
    return jsonb_build_object('success', false, 'error', 'LISTING_REQUEST_MISMATCH');
  end if;

  if v_req.status = 'superseded' then
    return jsonb_build_object('success', true, 'decision', 'superseded', 'reason', 'REQUEST_ALREADY_SUPERSEDED');
  end if;

  if v_req.claim_token is distinct from p_claim_token then
    return jsonb_build_object('success', false, 'error', 'LEASE_TOKEN_MISMATCH');
  end if;

  if v_req.status != 'claimed' then
    return jsonb_build_object('success', false, 'error', 'REQUEST_NOT_CLAIMED');
  end if;

  v_now := pg_catalog.clock_timestamp();
  if v_req.claim_expires_at < v_now then
    return jsonb_build_object('success', false, 'error', 'LEASE_EXPIRED');
  end if;

  -- Revision & Content Freshness Guard
  if v_listing.status != 'pending_review'::public.listing_status_enum
     or v_listing.revision != v_req.listing_revision
     or v_listing.title is distinct from v_req.evaluated_title
     or v_listing.description is distinct from v_req.evaluated_description then
    update public.listing_moderation_requests
    set status = 'superseded', updated_at = v_now
    where id = p_request_id;

    return jsonb_build_object('success', true, 'decision', 'superseded', 'reason', 'LISTING_CONTENT_OR_STATE_CHANGED');
  end if;

  -- Verify pre-registered scan receipts (dual-cloud requires both independent Azure and Google receipts)
  if v_is_dual_cloud then
    select * into v_az_receipt
    from app_security.listing_moderation_scan_receipts
    where request_id = p_request_id
      and listing_id = v_listing.id
      and listing_revision = v_listing.revision
      and generation_id = v_req.generation_id
      and ruleset_version in ('india_azure_v1.0.0', 'india_v1.0.0')
      and scope = 'multimodal_five_check'
      and consumed = false
    order by created_at desc
    limit 1
    for update;

    select * into v_g_receipt
    from app_security.listing_moderation_scan_receipts
    where request_id = p_request_id
      and listing_id = v_listing.id
      and listing_revision = v_listing.revision
      and generation_id = v_req.generation_id
      and ruleset_version = 'india_google_v1.0.0'
      and scope = 'multimodal_five_check'
      and consumed = false
    order by created_at desc
    limit 1
    for update;

    if v_az_receipt.id is not null and v_g_receipt.id is not null then
      if v_az_receipt.verdict = 'APPROVE' and v_g_receipt.verdict = 'APPROVE'
         and cardinality(v_az_receipt.failed_checks) = 0 and cardinality(v_g_receipt.failed_checks) = 0
         and jsonb_array_length(v_az_receipt.flags) = 0 and jsonb_array_length(v_g_receipt.flags) = 0
         and v_az_receipt.media_digest = v_g_receipt.media_digest
         and (v_az_receipt.completed_checks @> v_mandatory_azure_five_checks or v_az_receipt.completed_checks @> v_mandatory_azure_prefixed_five_checks)
         and (v_g_receipt.completed_checks @> v_mandatory_google_five_checks)
         and v_az_receipt.scanned_media_count > 0 and v_g_receipt.scanned_media_count > 0 then

        select
          count(*),
          count(*) filter (where processing_status != 'ready'),
          count(*) filter (where processing_status = 'failed')
        into v_media_count, v_unready_media_count, v_failed_media_count
        from public.listing_media
        where listing_id = v_listing.id;

        if v_media_count = v_az_receipt.scanned_media_count and v_media_count = v_g_receipt.scanned_media_count
           and v_unready_media_count = 0 and v_failed_media_count = 0 then
          v_has_valid_receipt := true;

          -- Re-verify each item in manifest against live listing_media and recorded verified hashes
          for v_receipt_item in select * from jsonb_array_elements(v_az_receipt.manifest)
          loop
            v_m_id := (v_receipt_item->>'id')::uuid;
            v_m_path := v_receipt_item->>'path';
            v_m_sha := v_receipt_item->>'sha256';

            select original_storage_path into v_db_m_path
            from public.listing_media
            where id = v_m_id and listing_id = v_listing.id;

            if not found or v_db_m_path is distinct from v_m_path then
              v_has_valid_receipt := false;
              exit;
            end if;

            select content_sha256 into v_recorded_sha
            from app_security.listing_media_verified_hashes
            where media_id = v_m_id
              and listing_id = v_listing.id
              and generation_id = v_req.generation_id
            order by verified_at desc
            limit 1;

            if not found or v_recorded_sha is distinct from v_m_sha then
              v_has_valid_receipt := false;
              exit;
            end if;
          end loop;
        end if;
      end if;
    end if;
  else
    select * into v_receipt
    from app_security.listing_moderation_scan_receipts
    where request_id = p_request_id
      and listing_id = v_listing.id
      and listing_revision = v_listing.revision
      and generation_id = v_req.generation_id
      and ruleset_version = p_ruleset_version
      and scope = p_scope
      and consumed = false
    order by created_at desc
    limit 1
    for update;

    if found then
      if v_receipt.verdict = 'APPROVE'
         and cardinality(v_receipt.failed_checks) = 0
         and jsonb_array_length(v_receipt.flags) = 0 then

        if (v_is_azure and (v_receipt.completed_checks @> v_mandatory_azure_five_checks or v_receipt.completed_checks @> v_mandatory_azure_prefixed_five_checks) and v_receipt.scanned_media_count > 0)
           or (v_is_google and v_receipt.completed_checks @> v_mandatory_google_five_checks and v_receipt.scanned_media_count > 0)
           or (v_is_two_check and v_receipt.completed_checks @> v_mandatory_two_checks) then

          -- Compare manifest against current DB state (detect replaced, added, or removed photos)
          select
            count(*),
            count(*) filter (where processing_status != 'ready'),
            count(*) filter (where processing_status = 'failed')
          into v_media_count, v_unready_media_count, v_failed_media_count
          from public.listing_media
          where listing_id = v_listing.id;

          if v_media_count = v_receipt.scanned_media_count and v_unready_media_count = 0 and v_failed_media_count = 0 then
            v_has_valid_receipt := true;
            -- Re-verify each item in manifest against live listing_media and recorded verified hashes
            for v_receipt_item in select * from jsonb_array_elements(v_receipt.manifest)
            loop
              v_m_id := (v_receipt_item->>'id')::uuid;
              v_m_path := v_receipt_item->>'path';
              v_m_sha := v_receipt_item->>'sha256';

              -- Check live DB row
              select original_storage_path into v_db_m_path
              from public.listing_media
              where id = v_m_id and listing_id = v_listing.id;

              if not found or v_db_m_path is distinct from v_m_path then
                v_has_valid_receipt := false;
                exit;
              end if;

              -- Check DB-owned recorded verified hash
              select content_sha256 into v_recorded_sha
              from app_security.listing_media_verified_hashes
              where media_id = v_m_id
                and listing_id = v_listing.id
                and generation_id = v_req.generation_id
              order by verified_at desc
              limit 1;

              if not found or v_recorded_sha is distinct from v_m_sha then
                v_has_valid_receipt := false;
                exit;
              end if;
            end loop;
          end if;
        end if;
      end if;
    end if;
  end if;

  -- IN-FLIGHT SWITCH & RACE GUARD:
  -- Lock individual settings rows with FOR SHARE to prevent concurrent settings mutation during finalization
  -- and verify current values & timestamps in the exact same transaction without aggregates on FOR SHARE.
  v_azure_active := false;
  v_google_active := false;
  v_automation_active := false;
  v_setting_modified_in_flight := false;

  for v_setting_row in
    select setting_key, setting_value, updated_at
    from public.app_system_settings
    where setting_key in ('moderation_azure_enabled', 'moderation_google_cloud_enabled', 'moderation_automation_enabled')
    for share
  loop
    if v_setting_row.setting_key = 'moderation_azure_enabled' and v_setting_row.setting_value = 'true' then
      v_azure_active := true;
    elsif v_setting_row.setting_key = 'moderation_google_cloud_enabled' and v_setting_row.setting_value = 'true' then
      v_google_active := true;
    elsif v_setting_row.setting_key = 'moderation_automation_enabled' and v_setting_row.setting_value = 'true' then
      v_automation_active := true;
    end if;

    if v_req.claimed_at is not null and v_setting_row.updated_at > v_req.claimed_at then
      v_setting_modified_in_flight := true;
    end if;
  end loop;

  -- Kill switch check: require both live locked setting and decrypted vault veto to permit automation
  if not v_automation_active or not v_automation_enabled then
    if p_outcome = 'no_review_flags' then
      p_outcome := 'needs_review';
    end if;
  end if;

  -- Auto-approval requires clean outcome, verified receipt, and valid media
  if p_outcome = 'no_review_flags' then
    if not v_has_valid_receipt or v_unready_media_count > 0 or v_failed_media_count > 0 then
      p_outcome := 'checks_incomplete';
    end if;
    -- Multimodal policies mandate at least 1 scanned photo
    if (v_is_azure or v_is_google or v_is_dual_cloud) and v_media_count < 1 then
      p_outcome := 'checks_incomplete';
    end if;

    -- IN-FLIGHT SWITCH & RACE GUARD:
    -- If any provider setting was updated after the request was claimed, prevent unreviewed approval
    -- (Detects flag modifications away and back during scan under FOR SHARE lock)
    if v_req.claimed_at is not null and v_setting_modified_in_flight then
      p_outcome := 'needs_review';
    end if;

    -- MODE-SWITCH GUARD:
    -- Ensure evaluated policy matches current locked database provider configuration
    if v_is_two_check and (v_azure_active or v_google_active) then
      p_outcome := 'needs_review';
    elsif v_is_azure and (not v_azure_active or v_google_active) then
      p_outcome := 'needs_review';
    elsif v_is_google and (not v_google_active or v_azure_active) then
      p_outcome := 'needs_review';
    elsif v_is_dual_cloud and (not v_azure_active or not v_google_active) then
      p_outcome := 'needs_review';
    end if;
  end if;

  -- Load category metadata once for manual-review and eligibility checks
  select * into v_category_record
  from public.categories
  where id = v_listing.category_id;

  -- Only Pets -> Dogs (v2-dogs), Pets -> Other Pets (v2-other-pets), and unavailable/staff_intake
  -- V3 contracts unconditionally require manual Admin/Moderator approval.
  if p_outcome = 'no_review_flags' and (
    (v_category_record.id is not null and v_category_record.slug in ('v2-dogs', 'v2-other-pets'))
    or exists (
      select 1 from app_security.ordinary_goods_contracts_v3 g
      where g.category_id = v_listing.category_id
        and (not app_security.ordinary_goods_available_v3(g.category_id) or g.moderation_mode = 'staff_intake')
    )
  ) then
    p_outcome := 'needs_review';
  end if;

  -- Detect specialist family listings (Cars, Two-wheelers, Property rentals) so automatic
  -- publication can issue a transaction-scoped family_review_permits token.
  if pg_catalog.to_regclass('public.car_category_contracts') is not null then
    execute 'SELECT EXISTS (SELECT 1 FROM public.car_category_contracts WHERE category_id = $1)'
      into v_is_specialist_family using v_listing.category_id;
  end if;
  if not v_is_specialist_family and pg_catalog.to_regclass('public.vehicle_category_contracts') is not null then
    execute 'SELECT EXISTS (SELECT 1 FROM public.vehicle_category_contracts WHERE category_id = $1)'
      into v_is_specialist_family using v_listing.category_id;
  end if;
  if not v_is_specialist_family and pg_catalog.to_regclass('public.property_category_contracts') is not null then
    execute 'SELECT EXISTS (SELECT 1 FROM public.property_category_contracts WHERE category_id = $1)'
      into v_is_specialist_family using v_listing.category_id;
  end if;
  if not v_is_specialist_family and pg_catalog.to_regclass('public.listing_car_contexts') is not null then
    execute 'SELECT EXISTS (SELECT 1 FROM public.listing_car_contexts WHERE listing_id = $1)'
      into v_is_specialist_family using v_listing.id;
  end if;
  if not v_is_specialist_family and pg_catalog.to_regclass('public.listing_vehicle_contexts') is not null then
    execute 'SELECT EXISTS (SELECT 1 FROM public.listing_vehicle_contexts WHERE listing_id = $1)'
      into v_is_specialist_family using v_listing.id;
  end if;
  if not v_is_specialist_family and pg_catalog.to_regclass('public.listing_property_contexts') is not null then
    execute 'SELECT EXISTS (SELECT 1 FROM public.listing_property_contexts WHERE listing_id = $1)'
      into v_is_specialist_family using v_listing.id;
  end if;

  -- Route according to validated outcome
  if p_outcome = 'no_review_flags' then
    if not v_automation_enabled then
      v_decision := 'routed_to_admin'::public.moderation_decision_state;
    elsif v_unready_media_count > 0 then
      v_next_attempt := v_now + interval '30 seconds';
      update public.listing_moderation_requests
      set status = 'retry'::public.moderation_request_status,
          claim_token = null,
          claim_expires_at = null,
          next_attempt_at = v_next_attempt,
          updated_at = v_now
      where id = p_request_id;

      return jsonb_build_object('success', true, 'decision', 'awaiting_retry', 'next_attempt_at', v_next_attempt);
    elsif v_failed_media_count > 0 or v_listing.category_id is null or v_listing.city_id is null then
      v_decision := 'routed_to_admin'::public.moderation_decision_state;
    else
      -- Category eligibility and publication security check
      -- Active categories in approved goods, vehicles, or property macro_category may be auto-approved
      if v_category_record.id is null or not v_category_record.is_active then
        v_decision := 'routed_to_admin'::public.moderation_decision_state;
      elsif v_category_record.macro_category is null or v_category_record.macro_category not in ('goods', 'vehicles', 'property') then
        v_decision := 'routed_to_admin'::public.moderation_decision_state;
      else
        -- Account eligibility check
        v_account_status := app_security.get_account_status(v_listing.seller_id);
        v_has_policy := app_security.has_current_policy_acceptance(v_listing.seller_id);

        if v_account_status != 'active' or not v_has_policy then
          v_decision := 'routed_to_admin'::public.moderation_decision_state;
        else
          v_decision := 'auto_approved'::public.moderation_decision_state;
        end if;
      end if;
    end if;
  elsif p_outcome = 'needs_review' then
    v_decision := 'routed_to_admin'::public.moderation_decision_state;
  elsif p_outcome = 'invalid_input' then
    v_decision := 'rejected_invalid'::public.moderation_decision_state;
  else
    -- checks_incomplete
    if v_req.attempt_count < v_req.max_attempts then
      v_next_attempt := v_now + (power(2, v_req.attempt_count) * interval '30 seconds');
      update public.listing_moderation_requests
      set status = 'retry'::public.moderation_request_status,
          claim_token = null,
          claim_expires_at = null,
          attempt_count = attempt_count + 1,
          next_attempt_at = v_next_attempt,
          updated_at = v_now
      where id = p_request_id;

      return jsonb_build_object('success', true, 'decision', 'awaiting_retry', 'next_attempt_at', v_next_attempt);
    else
      v_decision := 'escalated_to_admin'::public.moderation_decision_state;
    end if;
  end if;

  -- Apply final state updates
  update public.listing_moderation_requests
  set status = 'completed', updated_at = v_now
  where id = p_request_id;

  insert into public.listing_moderation_results (
    request_id, listing_id, listing_revision, generation_id, outcome,
    ruleset_version, scope, completed_rules, failed_rules, flags, errors, decision
  ) values (
    p_request_id, v_listing.id, v_listing.revision, v_req.generation_id,
    p_outcome::public.moderation_outcome_enum,
    p_ruleset_version, p_scope, p_completed_rules, p_failed_rules, p_flags, p_errors, v_decision
  );

  -- Mark receipt consumed
  if v_is_dual_cloud then
    if v_az_receipt.id is not null then
      update app_security.listing_moderation_scan_receipts
      set consumed = true
      where id = v_az_receipt.id;
    end if;
    if v_g_receipt.id is not null then
      update app_security.listing_moderation_scan_receipts
      set consumed = true
      where id = v_g_receipt.id;
    end if;
  else
    if v_receipt.id is not null then
      update app_security.listing_moderation_scan_receipts
      set consumed = true
      where id = v_receipt.id;
    end if;
  end if;

  if v_decision = 'auto_approved' then
    -- Determine cover photo if media exists
    v_cover_id := v_listing.cover_photo_id;
    if v_cover_id is null and v_media_count > 0 then
      select id into v_cover_id
      from public.listing_media
      where listing_id = v_listing.id and processing_status = 'ready'
      order by display_order asc, created_at asc
      limit 1;
    end if;

    if v_is_specialist_family and pg_catalog.to_regclass('app_security.family_review_permits') is not null then
      insert into app_security.family_review_permits (listing_id, transaction_id, requested_status)
      values (v_listing.id, txid_current(), 'active'::public.listing_status_enum)
      on conflict (listing_id, transaction_id)
      do update set requested_status = 'active'::public.listing_status_enum;
    end if;

    update public.listings
    set status = 'active'::public.listing_status_enum,
        published_at = v_now,
        expires_at = v_now + interval '365 days',
        rejection_reason = null,
        cover_photo_id = v_cover_id,
        updated_at = v_now
    where id = v_listing.id;

    if v_is_specialist_family and pg_catalog.to_regclass('app_security.family_review_permits') is not null then
      delete from app_security.family_review_permits
      where listing_id = v_listing.id and transaction_id = txid_current();
    end if;

    if pg_catalog.to_regprocedure('app_security.log_audit_event(text,text,uuid,jsonb)') is not null then
      perform app_security.log_audit_event(
        'listing.auto_approved',
        'listings',
        v_listing.id,
        jsonb_build_object(
          'revision', v_listing.revision,
          'request_id', p_request_id,
          'generation_id', v_req.generation_id,
          'ruleset_version', p_ruleset_version,
          'scope', p_scope
        )
      );
    end if;
  elsif v_decision = 'routed_to_admin' then
    if pg_catalog.to_regprocedure('app_security.log_audit_event(text,text,uuid,jsonb)') is not null then
      perform app_security.log_audit_event(
        'moderation.routed_to_admin',
        'listings',
        v_listing.id,
        jsonb_build_object('request_id', p_request_id, 'flags_count', jsonb_array_length(p_flags), 'scope', p_scope)
      );
    end if;
  end if;

  return jsonb_build_object(
    'success', true,
    'decision', v_decision,
    'status', (select status from public.listings where id = v_listing.id)
  );
end;
$func$;
$body$, v_target_func);
end $$;

-- 3. Update app_security.ordinary_goods_listing_guard_v3() so:
--    a) All non-draft V3 categories (including the 8 non-pet vehicles/property leaves) accept
--       clean quad-mode scan receipts (baseline, azure, google_cloud, dual_cloud), while
--       v2-dogs and v2-other-pets continue to require AAL2 moderator approval + clean scan.
--    b) Non-pet V3 vehicles/property leaves share the OpenAI-failure reviewed manual-approval fallback.
do $$
declare
  def text;
  quad_needle text := $old$        -- Restricted contracts keep their original predicate and intake/draft guards.
        (g.macro_category <> 'goods' and s.completed_checks @> array['check_india_fraud_rules','check_openai_moderation','check_vision_nsfw','check_vision_category','check_ocr_qr'])
        or (g.macro_category='goods'
          and s.completed_checks @> array['check_india_fraud_rules','check_openai_moderation']$old$;
  manual_needle text := $old$if tg_op = 'UPDATE' and g.macro_category = 'goods' and g.moderation_mode = 'five_check'
      and g.posting_flow in ('generic','accessory') and g.slug not in ('v2-baby-gear-car-seats','v2-other-items')$old$;
begin
  def := replace(pg_catalog.pg_get_functiondef('app_security.ordinary_goods_listing_guard_v3()'::regprocedure), E'\r\n', E'\n');
  if (length(def) - length(replace(def, quad_needle, ''))) <> length(quad_needle) then
    raise exception 'PETS_ONLY_LISTING_GUARD_QUAD_DRIFT';
  end if;
  if (length(def) - length(replace(def, manual_needle, ''))) <> length(manual_needle) then
    raise exception 'PETS_ONLY_LISTING_GUARD_MANUAL_DRIFT';
  end if;
  def := replace(def, quad_needle, $patch$        -- Non-draft V3 categories use quad-mode provider-neutral receipt checks; draft_only cannot auto-publish.
        (false)
        or (not g.draft_only
          and s.completed_checks @> array['check_india_fraud_rules','check_openai_moderation']$patch$);
  def := replace(def, manual_needle, $patch$if tg_op = 'UPDATE' and not g.draft_only and g.moderation_mode = 'five_check'
      and g.posting_flow in ('generic','accessory','property') and g.slug not in ('v2-baby-gear-car-seats','v2-other-items')$patch$);
  execute def;
end $$;

-- 4. Update app_security.impl_moderate_listing_reviewed so non-pet V3 vehicles/property
--    categories share the OpenAI-failure manual approval fallback with ordinary goods.
do $$
declare
  def text;
  needle text := $old$WHERE g.category_id = v_listing.category_id AND g.macro_category = 'goods'
      AND g.moderation_mode = 'five_check' AND g.posting_flow IN ('generic','accessory')
      AND g.slug NOT IN ('v2-baby-gear-car-seats','v2-other-items')$old$;
begin
  def := replace(
    pg_catalog.pg_get_functiondef('app_security.impl_moderate_listing_reviewed(uuid,text,text,integer,public.listing_status_enum)'::regprocedure),
    E'\r\n', E'\n'
  );
  if (length(def) - length(replace(def, needle, ''))) <> length(needle) then
    raise exception 'PETS_ONLY_REVIEWED_RPC_DRIFT';
  end if;
  execute replace(def, needle, $patch$WHERE g.category_id = v_listing.category_id AND NOT g.draft_only
      AND g.moderation_mode = 'five_check' AND g.posting_flow IN ('generic','accessory','property')
      AND g.slug NOT IN ('v2-baby-gear-car-seats','v2-other-items')$patch$);
end $$;

commit;
