-- Disposable DB pgTAP regression tests for Unified Auth V1 OAuth bootstrap.
-- Prerequisite: profile-onboarding forward migrations applied before unified-auth-v1.
BEGIN;
SELECT plan(14);

CREATE TEMP TABLE ua_ids (
  google_id uuid NOT NULL,
  apple_id uuid NOT NULL,
  email_id uuid NOT NULL,
  city_id uuid NOT NULL
);

INSERT INTO ua_ids VALUES (
  '11111111-1111-4111-8111-111111111111',
  '22222222-2222-4222-8222-222222222222',
  '33333333-3333-4333-8333-333333333333',
  'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
);

-- Allow authenticated role in this test transaction to read fixture IDs from ua_ids.
GRANT SELECT ON TABLE ua_ids TO authenticated;

INSERT INTO public.cities (id, name, state, slug)
SELECT city_id, 'Unified Auth Test City', 'Test State', 'ua-test-city-' || city_id::text
FROM ua_ids;

INSERT INTO auth.users (id, email, raw_app_meta_data, raw_user_meta_data, created_at, updated_at)
SELECT
  google_id,
  'google-user@example.com',
  '{"provider":"google","providers":["google"]}'::jsonb,
  '{"full_name":"Google Tester"}'::jsonb,
  now(),
  now()
FROM ua_ids;

-- Apple OAuth with forged consent metadata must STILL be created in pending state
INSERT INTO auth.users (id, email, raw_app_meta_data, raw_user_meta_data, created_at, updated_at)
SELECT
  apple_id,
  'relay123@privaterelay.appleid.com',
  '{"provider":"apple","providers":["apple"]}'::jsonb,
  '{"terms_accepted":"true","terms_version":"2026-09-18","privacy_policy_version":"2026-09-18","acceptable_use_version":"2026-09-18","age_confirmed":"true"}'::jsonb,
  now(),
  now()
FROM ua_ids;

-- Email signup with valid consent
INSERT INTO auth.users (id, email, raw_app_meta_data, raw_user_meta_data, created_at, updated_at)
SELECT
  email_id,
  'email-user@example.com',
  '{"provider":"email","providers":["email"]}'::jsonb,
  '{"display_name":"Email Tester","terms_accepted":"true","terms_version":"2026-09-18","privacy_policy_version":"2026-09-18","acceptable_use_version":"2026-09-18","age_confirmed":"true"}'::jsonb,
  now(),
  now()
FROM ua_ids;

SELECT ok(
  (SELECT terms_accepted_at IS NULL AND terms_version IS NULL AND privacy_policy_version IS NULL
   FROM public.user_accounts WHERE user_id = (SELECT google_id FROM ua_ids)),
  'Google OAuth signup creates pending user_accounts with NULL consent fields'
);

SELECT ok(
  (SELECT terms_accepted_at IS NULL AND terms_version IS NULL AND privacy_policy_version IS NULL
   FROM public.user_accounts WHERE user_id = (SELECT apple_id FROM ua_ids)),
  'Apple OAuth signup ignores forged consent metadata and stays pending'
);

SELECT is(
  (SELECT onboarding_completed_at IS NULL FROM public.user_private_details WHERE user_id = (SELECT google_id FROM ua_ids)),
  true,
  'Google OAuth signup initializes user_private_details with onboarding_completed_at IS NULL'
);

SELECT is(
  app_security.has_current_policy_acceptance((SELECT google_id FROM ua_ids)),
  false,
  'Pending OAuth user fails has_current_policy_acceptance()'
);

SELECT is(
  app_security.has_current_policy_acceptance((SELECT email_id FROM ua_ids)),
  true,
  'Valid email signup passes has_current_policy_acceptance()'
);

SELECT throws_ok(
  $$
    INSERT INTO auth.users (id, email, raw_app_meta_data, raw_user_meta_data, created_at, updated_at)
    VALUES ('44444444-4444-4444-8444-444444444444', 'no-consent@example.com', '{"provider":"email"}'::jsonb, '{}'::jsonb, now(), now())
  $$,
  'P0001',
  'Registration rejected: mandatory Terms acceptance, Privacy acknowledgement, Acceptable Use acceptance, and 18+ age confirmation are required with current policy versions.',
  'Email signup without explicit consent is rejected with expected message'
);

SELECT throws_ok(
  $$
    INSERT INTO auth.users (id, email, raw_app_meta_data, raw_user_meta_data, created_at, updated_at)
    VALUES ('55555555-5555-4555-8555-555555555555', 'fb@example.com', '{"provider":"facebook"}'::jsonb, '{}'::jsonb, now(), now())
  $$,
  'P0001',
  'Registration rejected: unsupported authentication provider.',
  'Unsupported OAuth provider is rejected with expected message'
);

-- Verify anon cannot invoke self-scoped policy status RPC
SET LOCAL ROLE anon;
SELECT throws_ok(
  $$ SELECT public.get_my_policy_acceptance_status() $$,
  '42501',
  NULL,
  'anon is denied EXECUTE on get_my_policy_acceptance_status()'
);

-- Switch to authenticated Google OAuth user
SET LOCAL ROLE authenticated;
SELECT set_config('request.jwt.claim.sub', google_id::text, true) FROM ua_ids;
SELECT set_config(
  'request.jwt.claims',
  jsonb_build_object('sub', google_id, 'role', 'authenticated', 'aal', 'aal1')::text,
  true
) FROM ua_ids;

SELECT is(
  (public.get_my_policy_acceptance_status()->>'is_current')::boolean,
  false,
  'get_my_policy_acceptance_status() reports is_current = false before acceptance'
);

-- Direct RLS check: pending OAuth user cannot insert valid listing (exact RLS message)
SELECT throws_ok(
  $$
    INSERT INTO public.listings (category_id, city_id, title)
    SELECT c.id, u.city_id, 'Pending OAuth denied listing'
    FROM public.categories AS c CROSS JOIN ua_ids AS u
    WHERE c.slug = 'electronics'
  $$,
  '42501',
  'new row violates row-level security policy for table "listings"',
  'Pending OAuth user is denied direct RLS listing insert on listings'
);

-- Explicit policy acceptance via canonical RPC unlocks account
SELECT is(
  (public.record_policy_reacceptance(true, true)->>'success')::boolean,
  true,
  'record_policy_reacceptance(true, true) returns success = true'
);

SELECT is(
  (public.get_my_policy_acceptance_status()->>'is_current')::boolean,
  true,
  'get_my_policy_acceptance_status() reports is_current = true after acceptance'
);

SELECT is(
  public.get_my_policy_acceptance_status()->>'terms_version',
  '2026-09-18',
  'get_my_policy_acceptance_status() returns authoritative accepted terms_version'
);

-- Positive control: valid listing insert succeeds and inserts 1 row once policy is accepted
WITH inserted AS (
  INSERT INTO public.listings (category_id, city_id, title)
  SELECT c.id, u.city_id, 'Accepted OAuth allowed listing'
  FROM public.categories AS c CROSS JOIN ua_ids AS u
  WHERE c.slug = 'electronics'
  RETURNING id
)
SELECT is((SELECT count(*)::int FROM inserted), 1, 'OAuth user inserts 1 listing row after policy acceptance');

SELECT * FROM finish();
ROLLBACK;
