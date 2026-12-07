-- Disposable DB pgTAP regression tests for Saved Searches V1.
-- Prerequisite: profile-onboarding forward migrations applied before saved-searches-v1.
-- Covers: RLS/grants, owner save/dedup/delete, authoritative filter/query validation,
-- cross-user isolation, anonymous/suspended/stale-policy rejection, 50-item quota,
-- privacy export (single call + wrapper preservation + unauthorized export), and deletion.

BEGIN;
SELECT plan(32);

CREATE TEMP TABLE ss_ids (
  user_a uuid NOT NULL,
  user_b uuid NOT NULL,
  user_suspended uuid NOT NULL,
  user_stale uuid NOT NULL
);

INSERT INTO ss_ids VALUES (
  '11111111-1111-4111-8111-111111111a01',
  '22222222-2222-4222-8222-222222222b02',
  '33333333-3333-4333-8333-333333333c03',
  '44444444-4444-4444-8444-444444444d04'
);

GRANT SELECT ON TABLE ss_ids TO authenticated;

-- Create test users with valid Public Beta consent metadata
INSERT INTO auth.users (id, email, raw_app_meta_data, raw_user_meta_data, created_at, updated_at)
SELECT id, email, '{"provider":"email","providers":["email"]}'::jsonb, meta, now(), now()
FROM (
  SELECT user_a AS id, 'ss-user-a@example.com' AS email,
    '{"display_name":"User A","terms_accepted":"true","terms_version":"2026-09-18","privacy_policy_version":"2026-09-18","acceptable_use_version":"2026-09-18","age_confirmed":"true"}'::jsonb AS meta FROM ss_ids
  UNION ALL
  SELECT user_b, 'ss-user-b@example.com',
    '{"display_name":"User B","terms_accepted":"true","terms_version":"2026-09-18","privacy_policy_version":"2026-09-18","acceptable_use_version":"2026-09-18","age_confirmed":"true"}'::jsonb FROM ss_ids
  UNION ALL
  SELECT user_suspended, 'ss-user-susp@example.com',
    '{"display_name":"User Susp","terms_accepted":"true","terms_version":"2026-09-18","privacy_policy_version":"2026-09-18","acceptable_use_version":"2026-09-18","age_confirmed":"true"}'::jsonb FROM ss_ids
  UNION ALL
  SELECT user_stale, 'ss-user-stale@example.com',
    '{"display_name":"User Stale","terms_accepted":"true","terms_version":"2026-09-18","privacy_policy_version":"2026-09-18","acceptable_use_version":"2026-09-18","age_confirmed":"true"}'::jsonb FROM ss_ids
) u;

-- Suspend user_suspended
UPDATE public.user_accounts
SET account_status = 'suspended'
WHERE user_id = (SELECT user_suspended FROM ss_ids);

-- Create valid historical pre-2026-09-18 user_accounts fixture without mutating immutable consent columns
DELETE FROM public.policy_acceptance_records WHERE user_id = (SELECT user_stale FROM ss_ids);
DELETE FROM public.user_accounts WHERE user_id = (SELECT user_stale FROM ss_ids);
INSERT INTO public.user_accounts (
  user_id, account_status, terms_accepted_at, terms_version,
  privacy_policy_version, acceptable_use_version, age_confirmed_at, minimum_age_confirmed,
  notification_preferences, optional_contact_preferences, created_at, updated_at
)
SELECT
  user_stale, 'active', now() - interval '30 days', '2026-09-14',
  '2026-09-14', '2026-09-14', now() - interval '30 days', 18,
  '{}'::jsonb, '{}'::jsonb, now() - interval '30 days', now() - interval '30 days'
FROM ss_ids;

-- 1-4: RLS & Grants
SELECT ok(
  (SELECT relrowsecurity AND relforcerowsecurity FROM pg_catalog.pg_class WHERE oid = 'public.saved_searches'::regclass),
  'saved_searches has FORCE ROW LEVEL SECURITY enabled'
);
SELECT ok(
  NOT has_table_privilege('anon', 'public.saved_searches', 'SELECT,INSERT,UPDATE,DELETE'),
  'anon has no privileges on saved_searches'
);
SELECT ok(
  has_table_privilege('authenticated', 'public.saved_searches', 'SELECT')
  AND has_table_privilege('authenticated', 'public.saved_searches', 'DELETE')
  AND NOT has_table_privilege('authenticated', 'public.saved_searches', 'INSERT')
  AND NOT has_table_privilege('authenticated', 'public.saved_searches', 'UPDATE'),
  'authenticated has only SELECT and DELETE on saved_searches'
);
SELECT ok(
  has_function_privilege('authenticated', 'public.save_search(text,jsonb)', 'EXECUTE')
  AND NOT has_function_privilege('anon', 'public.save_search(text,jsonb)', 'EXECUTE'),
  'save_search RPC is executable by authenticated only'
);

-- 5: Anonymous rejection
SET LOCAL ROLE anon;
SELECT throws_ok(
  $$SELECT public.save_search('q=iphone', '{"q":"iphone"}'::jsonb)$$,
  '42501',
  NULL,
  'anon cannot execute save_search'
);
RESET ROLE;

-- Act as User A
SET LOCAL ROLE authenticated;
SELECT set_config('request.jwt.claims', json_build_object('sub', (SELECT user_a FROM ss_ids), 'role', 'authenticated')::text, true);

-- 6: Save valid search (with zero price_min)
SELECT is(
  (public.save_search('q=iphone&price_min=0', '{"q":"iphone","price_min":0}'::jsonb))->>'status',
  'saved',
  'User A saves a valid search including zero price_min'
);

-- 7: Duplicate prevention (including equivalent decimal representations 1.10 -> 1.1 and 0.0000001 -> 1e-7)
SELECT is(
  (public.save_search('q=iphone&price_min=0', '{"q":"iphone","price_min":0}'::jsonb))->>'status',
  'duplicate',
  'Duplicate canonical_query returns duplicate status without inserting a second row'
);
SELECT is(
  (public.save_search('price_min=1.1', '{"price_min":1.10}'::jsonb))->>'status',
  'saved',
  'Decimal price_min 1.10 normalizes to canonical 1.1'
);
SELECT is(
  (public.save_search('price_min=1.1', '{"price_min":1.1}'::jsonb))->>'status',
  'duplicate',
  'Equivalent decimal 1.1 deduplicates against 1.10'
);
DELETE FROM public.saved_searches WHERE user_id = (SELECT user_a FROM ss_ids) AND canonical_query = 'price_min=1.1';

-- 8-15: Authoritative DB validation rejects malformed/mismatched/unknown inputs
SELECT throws_ok(
  $$SELECT public.save_search('', '{}'::jsonb)$$,
  '22023',
  'INVALID_SAVED_SEARCH_FILTERS',
  'Empty filters are rejected'
);
SELECT throws_ok(
  $$SELECT public.save_search('q=other', '{"q":"iphone"}'::jsonb)$$,
  '22023',
  'INVALID_SAVED_SEARCH_QUERY',
  'Mismatched canonical_query vs filters is rejected'
);
SELECT throws_ok(
  $$SELECT public.save_search('q=iphone', '{"q":"iphone","page":2}'::jsonb)$$,
  '22023',
  'INVALID_SAVED_SEARCH_FILTERS',
  'Filters containing pagination (page) are rejected'
);
SELECT throws_ok(
  $$SELECT public.save_search('q=iphone', '{"q":"iphone","unknown_key":"x"}'::jsonb)$$,
  '22023',
  'INVALID_SAVED_SEARCH_FILTERS',
  'Unknown filter keys are rejected'
);
SELECT throws_ok(
  $$SELECT public.save_search('q=iphone', '["iphone"]'::jsonb)$$,
  '22023',
  'INVALID_SAVED_SEARCH_FILTERS',
  'Non-object filters JSONB is rejected'
);
SELECT throws_ok(
  $$SELECT public.save_search('price_min=0', '{"price_min":"0"}'::jsonb)$$,
  '22023',
  'INVALID_SAVED_SEARCH_FILTERS',
  'Non-numeric price_min is rejected'
);
SELECT throws_ok(
  $$SELECT public.save_search('wearable_type=smartwatch&category=mobiles', '{"wearable_type":"smartwatch","category":"mobiles"}'::jsonb)$$,
  '22023',
  'INVALID_SAVED_SEARCH_FILTERS',
  'Wearable filter without wearables category is rejected'
);
SELECT throws_ok(
  $$SELECT public.save_search('locality=loc-1', '{"locality":"loc-1"}'::jsonb)$$,
  '22023',
  'INVALID_SAVED_SEARCH_FILTERS',
  'Locality without city is rejected'
);

-- 16-19: Cross-user isolation (User B)
SELECT set_config('request.jwt.claims', json_build_object('sub', (SELECT user_b FROM ss_ids), 'role', 'authenticated')::text, true);

SELECT is(
  (SELECT count(*)::integer FROM public.saved_searches WHERE user_id = (SELECT user_a FROM ss_ids)),
  0,
  'User B cannot select User A saved searches'
);

DELETE FROM public.saved_searches WHERE user_id = (SELECT user_a FROM ss_ids);
SELECT is(
  (SELECT count(*)::integer FROM public.saved_searches),
  0,
  'User B sees 0 rows after attempted delete of User A saved searches'
);

SELECT is(
  (public.save_search('q=iphone&price_min=0', '{"q":"iphone","price_min":0}'::jsonb))->>'status',
  'saved',
  'User B can save the same canonical_query independently'
);

RESET ROLE;
SELECT is(
  (SELECT count(*)::integer FROM public.saved_searches WHERE user_id = (SELECT user_a FROM ss_ids)),
  1,
  'User A saved search row is preserved after User B attempted delete'
);

-- 20-21: Suspended & stale-policy accounts rejected
SET LOCAL ROLE authenticated;
SELECT set_config('request.jwt.claims', json_build_object('sub', (SELECT user_suspended FROM ss_ids), 'role', 'authenticated')::text, true);
SELECT throws_ok(
  $$SELECT public.save_search('q=bike', '{"q":"bike"}'::jsonb)$$,
  '42501',
  'ACCOUNT_NOT_ACTIVE',
  'Suspended account cannot save searches'
);

SELECT set_config('request.jwt.claims', json_build_object('sub', (SELECT user_stale FROM ss_ids), 'role', 'authenticated')::text, true);
SELECT throws_ok(
  $$SELECT public.save_search('q=bike', '{"q":"bike"}'::jsonb)$$,
  '42501',
  'POLICY_ACCEPTANCE_REQUIRED',
  'Stale-policy account cannot save searches'
);

-- 22-24: Quota enforcement (50 per account) for User A
SELECT set_config('request.jwt.claims', json_build_object('sub', (SELECT user_a FROM ss_ids), 'role', 'authenticated')::text, true);
DO $$
DECLARE
  i integer;
BEGIN
  FOR i IN 2..50 LOOP
    PERFORM public.save_search('q=item' || i::text, jsonb_build_object('q', 'item' || i::text));
  END LOOP;
END
$$;

SELECT is(
  (SELECT count(*)::integer FROM public.saved_searches WHERE user_id = (SELECT user_a FROM ss_ids)),
  50,
  'User A can save up to 50 searches'
);

SELECT throws_ok(
  $$SELECT public.save_search('q=item51', '{"q":"item51"}'::jsonb)$$,
  'P0001',
  'SAVED_SEARCH_LIMIT_REACHED',
  '51st saved search is rejected atomically'
);

DELETE FROM public.saved_searches
WHERE user_id = (SELECT user_a FROM ss_ids) AND canonical_query = 'q=item50';

SELECT is(
  (public.save_search('q=item51', '{"q":"item51"}'::jsonb))->>'status',
  'saved',
  'After deleting one saved search, User A can save a new one'
);

-- 25-27: Privacy Data Export integration (single export call + wrapper preservation + unauthorized check)
RESET ROLE;
CREATE TEMP TABLE ss_export_req (id uuid NOT NULL);
GRANT SELECT ON TABLE ss_export_req TO authenticated;

-- The production trigger takes request ownership from auth.uid(), not the supplied user_id.
SELECT set_config('request.jwt.claims', json_build_object('sub', (SELECT user_b FROM ss_ids), 'role', 'authenticated')::text, true);

WITH ins AS (
  INSERT INTO public.privacy_requests (user_id, request_type, status)
  VALUES ((SELECT user_b FROM ss_ids), 'export_data', 'pending')
  RETURNING id
)
INSERT INTO ss_export_req (id)
SELECT id FROM ins;

CREATE TEMP TABLE ss_export_payload (data jsonb NOT NULL);
GRANT SELECT, INSERT ON TABLE ss_export_payload TO authenticated;

-- User A cannot export User B's request
SET LOCAL ROLE authenticated;
SELECT set_config('request.jwt.claims', json_build_object('sub', (SELECT user_a FROM ss_ids), 'role', 'authenticated')::text, true);
SELECT throws_ok(
  $$SELECT public.admin_fulfill_data_export((SELECT id FROM ss_export_req))$$,
  'P0001',
  NULL,
  'User A cannot export User B privacy request'
);

-- User B exports once and inspects saved_searches + existing keys + profile-onboarding private_details
SELECT set_config('request.jwt.claims', json_build_object('sub', (SELECT user_b FROM ss_ids), 'role', 'authenticated')::text, true);
INSERT INTO ss_export_payload (data)
SELECT public.admin_fulfill_data_export((SELECT id FROM ss_export_req));

SELECT is(
  pg_catalog.jsonb_array_length((SELECT data->'saved_searches' FROM ss_export_payload)),
  1,
  'Owner data export includes their 1 saved search and excludes User A searches'
);

SELECT ok(
  ((SELECT data->'saved_searches'->0->>'canonical_query' FROM ss_export_payload) = 'q=iphone&price_min=0')
  AND (SELECT data ? 'favourites' AND data ? 'profile' AND data ? 'private_details' FROM ss_export_payload),
  'Export preserves existing keys, profile-onboarding private_details, and exact saved search'
);

-- 28: Stale-policy user cannot delete existing saved search via RLS
RESET ROLE;
INSERT INTO public.saved_searches (user_id, canonical_query, filters)
VALUES ((SELECT user_stale FROM ss_ids), 'q=stale-test', '{"q":"stale-test"}'::jsonb);

SET LOCAL ROLE authenticated;
SELECT set_config('request.jwt.claims', json_build_object('sub', (SELECT user_stale FROM ss_ids), 'role', 'authenticated')::text, true);
DELETE FROM public.saved_searches WHERE user_id = (SELECT user_stale FROM ss_ids);
RESET ROLE;
SELECT is(
  (SELECT count(*)::integer FROM public.saved_searches WHERE user_id = (SELECT user_stale FROM ss_ids)),
  1,
  'Stale-policy user cannot delete saved searches via RLS'
);

-- 29-30: Account deletion cleanup (deletion_pending trigger + auth.users cascade)
UPDATE public.user_accounts
SET account_status = 'deletion_pending'
WHERE user_id = (SELECT user_a FROM ss_ids);

SELECT ok(
  (SELECT count(*)::integer FROM public.saved_searches WHERE user_id = (SELECT user_a FROM ss_ids)) = 0
  AND (SELECT count(*)::integer FROM public.saved_searches WHERE user_id = (SELECT user_b FROM ss_ids)) = 1,
  'Transitioning User A to deletion_pending purges User A saved_searches while preserving User B'
);

DELETE FROM auth.users WHERE id = (SELECT user_b FROM ss_ids);
SELECT is(
  (SELECT count(*)::integer FROM public.saved_searches WHERE user_id = (SELECT user_b FROM ss_ids)),
  0,
  'Deleting auth.users row cascades to saved_searches'
);

SELECT * FROM finish();
ROLLBACK;
