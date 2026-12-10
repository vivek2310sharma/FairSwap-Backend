-- Existing backend pgTAP runner. Requires its normal disposable database setup.
-- Live Test has no pgTAP extension; this file has NOT RUN there.
BEGIN;
SELECT plan(17);
SELECT has_function('public','moderate_listing_reviewed',ARRAY['uuid','text','text','integer','listing_status_enum'],'reviewed public contract exists');
SELECT has_function('app_security','impl_moderate_listing_reviewed',ARRAY['uuid','text','text','integer','listing_status_enum'],'reviewed private contract exists');
SELECT function_privs_are('public','moderate_listing_reviewed',ARRAY['uuid','text','text','integer','listing_status_enum'],'authenticated',ARRAY['EXECUTE'],'authenticated can call reviewed wrapper');
SELECT function_privs_are('public','moderate_listing_reviewed',ARRAY['uuid','text','text','integer','listing_status_enum'],'anon',ARRAY[]::text[],'anon cannot call reviewed wrapper');
SELECT function_privs_are('app_security','impl_moderate_listing_reviewed',ARRAY['uuid','text','text','integer','listing_status_enum'],'anon',ARRAY[]::text[],'anon cannot call private entry');
SELECT is((SELECT bool_or(public) FROM storage.buckets WHERE id IN ('listing-originals','listing-derivatives')),false,'listing buckets stay private');
SELECT ok(EXISTS (SELECT 1 FROM pg_policies WHERE schemaname='storage' AND tablename='objects' AND policyname='admin_pending_medium_download' AND cmd='SELECT' AND roles=ARRAY['authenticated']::name[]),'download policy has only authenticated SELECT scope');
-- Assert under actual database roles, then emit TAP after resetting the role.
-- pgTAP's transaction-local result state belongs to the runner, not these roles.
SET LOCAL ROLE anon;
DO $test$
BEGIN
  BEGIN
    PERFORM public.moderate_listing_reviewed('11111111-1111-4111-8111-111111111111','approve',NULL,1,'pending_review');
    RAISE EXCEPTION 'ANON_RPC_UNEXPECTED_SUCCESS';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
END;
$test$;
RESET ROLE;
SELECT pass('anon decision denied with insufficient_privilege');
SET LOCAL ROLE authenticated;
DO $test$
BEGIN
  PERFORM set_config('request.jwt.claims','{}',true);
  BEGIN
    PERFORM public.moderate_listing_reviewed('11111111-1111-4111-8111-111111111111','approve',NULL,1,'pending_review');
    RAISE EXCEPTION 'MISSING_IDENTITY_RPC_UNEXPECTED_SUCCESS';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
END;
$test$;
RESET ROLE;
SELECT pass('missing-identity decision denied with insufficient_privilege');
SET LOCAL ROLE authenticated;
DO $test$
BEGIN
  IF EXISTS (SELECT 1 FROM storage.objects WHERE bucket_id IN ('listing-originals','listing-derivatives')) THEN
    RAISE EXCEPTION 'MISSING_IDENTITY_STORAGE_UNEXPECTED_ACCESS';
  END IF;
END;
$test$;
RESET ROLE;
SELECT pass('missing identity cannot read listing objects');
-- Seed the legacy listing before installing the identity gate. The fixture
-- predates enforcement and has no verification record or DigiLocker binding.
INSERT INTO auth.users (id, email, raw_user_meta_data, created_at, updated_at)
SELECT id, email, jsonb_build_object(
  'display_name', display_name, 'terms_accepted', 'true', 'terms_version', '2026-09-18',
  'privacy_policy_version', '2026-09-18', 'acceptable_use_version', '2026-09-18', 'age_confirmed', 'true'
), now(), now()
FROM (VALUES
  ('61000000-0000-4000-8000-000000000001'::uuid, 'seller61@example.invalid', 'Legacy Seller'),
  ('61000000-0000-4000-8000-000000000002'::uuid, 'moderator61@example.invalid', 'Test Moderator')
) AS fixture(id, email, display_name);

INSERT INTO public.policy_acceptance_records (
  user_id, terms_version, privacy_policy_version, acceptable_use_version, minimum_age_confirmed
)
SELECT id, '2026-09-18', '2026-09-18', '2026-09-18', 18
FROM auth.users
WHERE id IN ('61000000-0000-4000-8000-000000000001', '61000000-0000-4000-8000-000000000002')
ON CONFLICT DO NOTHING;

INSERT INTO public.staff_roles (user_id, role)
VALUES ('61000000-0000-4000-8000-000000000002', 'moderator');
INSERT INTO public.categories (id, slug, name, macro_category, is_active, new_listing_enabled)
VALUES ('61000000-0000-4000-8000-000000000003', 'legacy-goods-fixture', 'Legacy Goods Fixture', 'goods', true, true);
INSERT INTO public.cities (id, name, state, slug, is_active)
VALUES ('61000000-0000-4000-8000-000000000004', 'Fixture City', 'Fixture State', 'legacy-fixture-city', true);
INSERT INTO public.listings (id, seller_id, title, category_id, city_id, condition, price_type, price_paise)
VALUES (
  '61000000-0000-4000-8000-000000000005', '61000000-0000-4000-8000-000000000001',
  'Legacy Goods Advertisement', '61000000-0000-4000-8000-000000000003',
  '61000000-0000-4000-8000-000000000004', 'good', 'fixed', 15000
);
UPDATE public.listings SET status = 'active', published_at = now(), expires_at = now() + interval '1 day'
WHERE id = '61000000-0000-4000-8000-000000000005';

-- run-local-db.sh inserts the canonical IDV migrations here inside this transaction.
UPDATE public.app_system_settings SET setting_value = 'true'
WHERE setting_key = 'identity_verification_required';

SET LOCAL ROLE authenticated;
DO $test$
DECLARE
  paused boolean := false;
BEGIN
  PERFORM set_config('request.jwt.claims',
    '{"sub":"61000000-0000-4000-8000-000000000001","role":"authenticated","aal":"aal1"}', true);
  BEGIN
    -- The identity trigger runs before the listing edit trigger. A title
    -- update still presents active -> active to IDV. Resume presents a real
    -- paused -> active transition and must require the owner's signed badge.
    paused := public.seller_transition_listing(
      '61000000-0000-4000-8000-000000000005', 'pause'
    ) @> '{"success":true,"new_status":"paused"}'::jsonb;
    IF paused IS DISTINCT FROM true THEN RAISE EXCEPTION 'OWNER_PAUSE_UNEXPECTED_RESULT'; END IF;
    PERFORM public.seller_transition_listing('61000000-0000-4000-8000-000000000005', 'resume');
    RAISE EXCEPTION 'UNVERIFIED_OWNER_RESUME_UNEXPECTED_SUCCESS';
  EXCEPTION WHEN insufficient_privilege THEN
    -- The failed subtransaction also rolls back the pause, leaving the
    -- original active listing and review revision for the moderator.
    IF paused IS DISTINCT FROM true OR SQLERRM <> 'IDENTITY_VERIFICATION_REQUIRED' THEN RAISE; END IF;
  END;
END;
$test$;
RESET ROLE;
SELECT pass('real identity gate denies the unverified legacy owner from resuming');

SET LOCAL ROLE anon;
DO $test$
BEGIN
  PERFORM set_config('request.jwt.claims', '{}', true);
  IF public.is_listing_publicly_visible('61000000-0000-4000-8000-000000000005') IS DISTINCT FROM true
    OR (public.search_public_listings(category_id => '61000000-0000-4000-8000-000000000003')->>'total_count')
      IS DISTINCT FROM '1'
  THEN RAISE EXCEPTION 'ACTIVE_LEGACY_LISTING_NOT_PUBLIC'; END IF;
END;
$test$;
RESET ROLE;
SELECT pass('legacy listing is publicly discoverable before removal');

SET LOCAL ROLE authenticated;
DO $test$
DECLARE
  result jsonb;
BEGIN
  PERFORM set_config('request.jwt.claims', jsonb_build_object(
    'sub', '61000000-0000-4000-8000-000000000002', 'role', 'authenticated', 'aal', 'aal2',
    'amr', jsonb_build_array(jsonb_build_object('method', 'totp', 'timestamp', extract(epoch from now())::bigint))
  )::text, true);
  result := public.moderate_listing_reviewed(
    '61000000-0000-4000-8000-000000000005', 'remove', 'Legacy listing removal test', 1, 'active'
  );
  IF result IS DISTINCT FROM '{"success":true,"status":"removed"}'::jsonb THEN
    RAISE EXCEPTION 'REVIEWED_REMOVAL_UNEXPECTED_RESULT';
  END IF;
END;
$test$;
RESET ROLE;
SELECT pass('MFA moderator removes an unverified seller listing through the reviewed RPC');

SELECT ok(EXISTS (
  SELECT 1 FROM public.listings
  WHERE id = '61000000-0000-4000-8000-000000000005'
    AND seller_id = '61000000-0000-4000-8000-000000000001' AND status = 'removed' AND revision = 1
    AND removed_by = '61000000-0000-4000-8000-000000000002' AND removal_reason = 'Legacy listing removal test'
), 'preserved listing records removed status, reason and staff actor');

SELECT ok(EXISTS (
  SELECT 1 FROM public.audit_logs
  WHERE target_id = '61000000-0000-4000-8000-000000000005' AND target_entity = 'listings'
    AND actor_id = '61000000-0000-4000-8000-000000000002' AND action = 'listing.removed'
    AND details @> '{"reason":"Legacy listing removal test","revision":1}'::jsonb
), 'removal audit records reason, revision and staff actor');

SELECT ok(EXISTS (
  SELECT 1 FROM public.listing_status_transitions
  WHERE listing_id = '61000000-0000-4000-8000-000000000005' AND from_status = 'active' AND to_status = 'removed'
    AND actor_id = '61000000-0000-4000-8000-000000000002' AND actor_kind = 'moderator'
    AND reason = 'Legacy listing removal test' AND revision_at_transition = 1
), 'status transition history records the reviewed removal');

SET LOCAL ROLE anon;
DO $test$
BEGIN
  PERFORM set_config('request.jwt.claims', '{}', true);
  IF public.is_listing_publicly_visible('61000000-0000-4000-8000-000000000005') IS DISTINCT FROM false
    OR (public.search_public_listings(category_id => '61000000-0000-4000-8000-000000000003')->>'total_count')
      IS DISTINCT FROM '0'
  THEN RAISE EXCEPTION 'REMOVED_LISTING_STILL_PUBLIC'; END IF;
END;
$test$;
RESET ROLE;
SELECT pass('removed listing is excluded from anonymous public visibility and search');
SELECT * FROM finish();
ROLLBACK;
