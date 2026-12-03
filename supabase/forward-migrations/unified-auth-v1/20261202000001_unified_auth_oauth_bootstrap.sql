-- Unified Auth V1: allow Google and Apple OAuth signups to bootstrap an active
-- account with NULL (pending) policy acceptance and uncompleted profile onboarding,
-- while continuing to reject email/password (and unapproved provider) signups
-- without explicit consent. Never accepts social/user metadata as FairSwap consent.
begin;
set local lock_timeout = '5s';
set local statement_timeout = '30s';

ALTER TABLE public.user_accounts
  ALTER COLUMN terms_accepted_at DROP NOT NULL,
  ALTER COLUMN terms_version DROP NOT NULL,
  ALTER COLUMN privacy_policy_version DROP NOT NULL;

ALTER TABLE public.user_accounts
  DROP CONSTRAINT IF EXISTS chk_user_accounts_consent_completeness;

ALTER TABLE public.user_accounts
  ADD CONSTRAINT chk_user_accounts_consent_completeness CHECK (
    (
      terms_accepted_at IS NULL
      AND terms_version IS NULL
      AND privacy_policy_version IS NULL
      AND acceptable_use_version IS NULL
      AND age_confirmed_at IS NULL
      AND minimum_age_confirmed IS NULL
    )
    OR (
      terms_accepted_at IS NOT NULL
      AND terms_version IS NOT NULL
      AND privacy_policy_version IS NOT NULL
    )
  );

CREATE OR REPLACE FUNCTION public.handle_new_user()
RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_display_name text;
  v_provider text;
  v_is_allowed_oauth boolean;
  v_terms_accepted text;
  v_terms_version text;
  v_privacy_version text;
  v_acceptable_use_version text;
  v_age_confirmed text;
  v_min_age smallint;
  v_is_valid_consent boolean;
BEGIN
  -- Authoritative provider from GoTrue raw_app_meta_data (never user_metadata).
  v_provider := pg_catalog.lower(
    COALESCE(NULLIF(pg_catalog.btrim(NEW.raw_app_meta_data->>'provider'), ''), 'email')
  );
  v_is_allowed_oauth := v_provider IN ('google', 'apple');

  v_display_name := pg_catalog.btrim(COALESCE(
    NULLIF(pg_catalog.btrim(NEW.raw_user_meta_data->>'display_name'), ''),
    NULLIF(pg_catalog.btrim(NEW.raw_user_meta_data->>'full_name'), ''),
    NULLIF(pg_catalog.btrim(NEW.raw_user_meta_data->>'name'), ''),
    ''
  ));
  -- Metadata is untrusted: validate; never fall back to the email address.
  IF app_security.validate_public_text(v_display_name, 'display_name') IS NOT NULL THEN
    v_display_name := 'Member-' || pg_catalog.translate(
      pg_catalog.substr(pg_catalog.replace(gen_random_uuid()::text, '-', ''), 1, 8),
      '0123456789', 'ghjkmnpqrs');
  END IF;

  IF NOT v_is_allowed_oauth THEN
    -- Non-OAuth (email) or unapproved provider: require explicit consent metadata.
    IF v_provider <> 'email' THEN
      RAISE EXCEPTION 'Registration rejected: unsupported authentication provider.';
    END IF;

    v_terms_accepted := NEW.raw_user_meta_data->>'terms_accepted';
    v_terms_version := NULLIF(TRIM(NEW.raw_user_meta_data->>'terms_version'), '');
    v_privacy_version := NULLIF(TRIM(NEW.raw_user_meta_data->>'privacy_policy_version'), '');
    v_acceptable_use_version := NULLIF(TRIM(NEW.raw_user_meta_data->>'acceptable_use_version'), '');
    v_age_confirmed := NEW.raw_user_meta_data->>'age_confirmed';

    IF COALESCE(v_age_confirmed, 'false') = 'true' THEN
      v_min_age := 18;
    ELSE
      v_min_age := NULL;
    END IF;

    v_is_valid_consent := (
      COALESCE(v_terms_accepted, 'false') = 'true' AND
      v_terms_version = '2026-09-18' AND
      v_privacy_version = '2026-09-18' AND
      v_acceptable_use_version = '2026-09-18' AND
      COALESCE(v_age_confirmed, 'false') = 'true' AND
      v_min_age = 18
    );

    IF v_is_valid_consent IS NOT TRUE THEN
      RAISE EXCEPTION 'Registration rejected: mandatory Terms acceptance, Privacy acknowledgement, Acceptable Use acceptance, and 18+ age confirmation are required with current policy versions.';
    END IF;
  END IF;

  INSERT INTO public.profiles (
    id, display_name, avatar_url, bio, city, state, created_at, updated_at
  ) VALUES (
    NEW.id, v_display_name, NULL, NULL, NULL, NULL, NEW.created_at, NEW.created_at
  );

  IF v_is_allowed_oauth THEN
    -- Social signups ALWAYS start with NULL/pending consent; never infer or accept
    -- consent from provider/user metadata. User must complete /account/policy-review
    -- (inserting into policy_acceptance_records) before has_current_policy_acceptance() = true.
    INSERT INTO public.user_accounts (
      user_id,
      account_status,
      terms_accepted_at,
      terms_version,
      privacy_policy_version,
      acceptable_use_version,
      age_confirmed_at,
      minimum_age_confirmed,
      notification_preferences,
      optional_contact_preferences,
      created_at,
      updated_at
    ) VALUES (
      NEW.id,
      'active',
      NULL,
      NULL,
      NULL,
      NULL,
      NULL,
      NULL,
      '{"email_notifications": true}'::jsonb,
      '{}'::jsonb,
      NEW.created_at,
      NEW.created_at
    );
  ELSE
    INSERT INTO public.user_accounts (
      user_id,
      account_status,
      terms_accepted_at,
      terms_version,
      privacy_policy_version,
      acceptable_use_version,
      age_confirmed_at,
      minimum_age_confirmed,
      notification_preferences,
      optional_contact_preferences,
      created_at,
      updated_at
    ) VALUES (
      NEW.id,
      'active',
      NEW.created_at,
      '2026-09-18',
      '2026-09-18',
      '2026-09-18',
      NEW.created_at,
      18,
      '{"email_notifications": true}'::jsonb,
      '{}'::jsonb,
      NEW.created_at,
      NEW.created_at
    );
  END IF;

  INSERT INTO public.user_private_details (user_id) VALUES (NEW.id)
  ON CONFLICT (user_id) DO NOTHING;

  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.handle_new_user() FROM PUBLIC, anon, authenticated;

-- Self-scoped read-only policy acceptance status for authenticated Settings/Security UI.
-- Never grants SELECT on public.policy_acceptance_records to authenticated clients.
CREATE OR REPLACE FUNCTION app_security.impl_get_my_policy_acceptance_status()
RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_uid uuid;
  v_ua record;
  v_rec record;
BEGIN
  v_uid := auth.uid();
  IF v_uid IS NULL THEN
    RAISE EXCEPTION 'Not authenticated';
  END IF;

  SELECT terms_version, privacy_policy_version, terms_accepted_at
  INTO v_ua
  FROM public.user_accounts
  WHERE user_id = v_uid;

  SELECT terms_version, privacy_policy_version, accepted_at
  INTO v_rec
  FROM public.policy_acceptance_records
  WHERE user_id = v_uid
  ORDER BY accepted_at DESC
  LIMIT 1;

  RETURN pg_catalog.jsonb_build_object(
    'is_current', app_security.has_current_policy_acceptance(v_uid),
    'terms_version', COALESCE(v_ua.terms_version, v_rec.terms_version),
    'privacy_policy_version', COALESCE(v_ua.privacy_policy_version, v_rec.privacy_policy_version),
    'accepted_at', COALESCE(v_ua.terms_accepted_at, v_rec.accepted_at)
  );
END;
$$;

REVOKE ALL ON FUNCTION app_security.impl_get_my_policy_acceptance_status() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION app_security.impl_get_my_policy_acceptance_status() TO authenticated, service_role;

CREATE OR REPLACE FUNCTION public.get_my_policy_acceptance_status()
RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY INVOKER
SET search_path = ''
AS $$
BEGIN
  RETURN app_security.impl_get_my_policy_acceptance_status();
END;
$$;

REVOKE ALL ON FUNCTION public.get_my_policy_acceptance_status() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.get_my_policy_acceptance_status() TO authenticated, service_role;

commit;
