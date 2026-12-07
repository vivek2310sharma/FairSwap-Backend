-- Saved Searches V1: private owner-scoped saved_searches storage, authoritative
-- normalized filter validation, atomic 50-item quota, duplicate prevention,
-- lock-time active-account/current-policy mutation guards, and privacy export/deletion.

begin;
set local lock_timeout = '5s';
set local statement_timeout = '30s';

-- =============================================================================
-- 1. Table: public.saved_searches
-- =============================================================================
CREATE TABLE IF NOT EXISTS public.saved_searches (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  canonical_query text NOT NULL,
  filters jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT pg_catalog.clock_timestamp(),
  CONSTRAINT uq_saved_searches_user_query UNIQUE (user_id, canonical_query),
  CONSTRAINT chk_saved_searches_canonical_query_nonempty CHECK (
    length(pg_catalog.btrim(canonical_query)) >= 1
    AND length(canonical_query) < 2000
    AND canonical_query = pg_catalog.btrim(canonical_query)
  ),
  CONSTRAINT chk_saved_searches_filters_object CHECK (
    pg_catalog.jsonb_typeof(filters) = 'object'
    AND pg_catalog.pg_column_size(filters) <= 4096
    AND NOT (filters ? 'page')
  )
);

CREATE INDEX IF NOT EXISTS idx_saved_searches_user_created
  ON public.saved_searches (user_id, created_at DESC, id DESC);

ALTER TABLE public.saved_searches ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.saved_searches FORCE ROW LEVEL SECURITY;

REVOKE ALL ON public.saved_searches FROM PUBLIC, anon, authenticated;
GRANT SELECT, DELETE ON public.saved_searches TO authenticated;
GRANT ALL ON public.saved_searches TO service_role;

DROP POLICY IF EXISTS saved_searches_select_policy ON public.saved_searches;
CREATE POLICY saved_searches_select_policy ON public.saved_searches
FOR SELECT USING (
  user_id = auth.uid()
);

DROP POLICY IF EXISTS saved_searches_delete_policy ON public.saved_searches;
CREATE POLICY saved_searches_delete_policy ON public.saved_searches
FOR DELETE USING (
  user_id = auth.uid()
  AND app_security.get_account_status(auth.uid()) = 'active'
  AND COALESCE(app_security.has_current_policy_acceptance(auth.uid()), false)
);

-- =============================================================================
-- 2. Authoritative URL-encoding and filter normalization helpers
-- =============================================================================
CREATE OR REPLACE FUNCTION app_security.urlencode_search_param(p_val text)
RETURNS text
LANGUAGE plpgsql
IMMUTABLE
STRICT
SET search_path = ''
AS $$
DECLARE
  v_bytes bytea := pg_catalog.convert_to(p_val, 'UTF8');
  v_len integer := pg_catalog.octet_length(v_bytes);
  v_i integer;
  v_b integer;
  v_out text := '';
BEGIN
  FOR v_i IN 0..(v_len - 1) LOOP
    v_b := pg_catalog.get_byte(v_bytes, v_i);
    IF v_b = 32 THEN
      v_out := v_out || '+';
    ELSIF (v_b BETWEEN 48 AND 57)     -- 0-9
       OR (v_b BETWEEN 65 AND 90)     -- A-Z
       OR (v_b BETWEEN 97 AND 122)    -- a-z
       OR v_b IN (42, 45, 46, 95) THEN -- * - . _
      v_out := v_out || pg_catalog.chr(v_b);
    ELSE
      v_out := v_out || '%' || pg_catalog.upper(pg_catalog.lpad(pg_catalog.to_hex(v_b), 2, '0'));
    END IF;
  END LOOP;
  RETURN v_out;
END;
$$;

REVOKE ALL ON FUNCTION app_security.urlencode_search_param(text)
  FROM PUBLIC, anon, authenticated;

CREATE OR REPLACE FUNCTION app_security.normalize_saved_search_filters(
  p_filters jsonb,
  OUT out_filters jsonb,
  OUT out_canonical_query text
)
LANGUAGE plpgsql
IMMUTABLE
SET search_path = ''
AS $$
DECLARE
  v_key text;
  v_val jsonb;
  v_str text;
  v_num numeric;
  v_q text;
  v_category text;
  v_city text;
  v_locality text;
  v_price_min numeric;
  v_price_max numeric;
  v_has_wearable boolean := false;
  v_has_accessory boolean := false;
  v_norm jsonb := '{}'::jsonb;
  v_parts text[] := ARRAY[]::text[];
  v_ordered_keys text[] := ARRAY[
    'wearable_type', 'wearable_brand', 'wearable_model',
    'wearable_transfer_ready', 'wearable_connectivity',
    'accessory_type', 'accessory_brand', 'device_brand', 'device_model', 'accessory_condition',
    'q', 'category', 'city', 'locality', 'condition', 'price_min', 'price_max', 'sort'
  ];
BEGIN
  IF p_filters IS NULL
     OR pg_catalog.jsonb_typeof(p_filters) <> 'object'
     OR pg_catalog.pg_column_size(p_filters) > 4096 THEN
    RAISE EXCEPTION 'INVALID_SAVED_SEARCH_FILTERS' USING ERRCODE = '22023';
  END IF;

  -- Reject any unknown keys (including pagination 'page').
  FOR v_key IN SELECT pg_catalog.jsonb_object_keys(p_filters) LOOP
    IF NOT (v_key = ANY(v_ordered_keys)) THEN
      RAISE EXCEPTION 'INVALID_SAVED_SEARCH_FILTERS' USING ERRCODE = '22023';
    END IF;
  END LOOP;

  -- Validate each key in canonical order.
  FOREACH v_key IN ARRAY v_ordered_keys LOOP
    IF NOT (p_filters ? v_key) THEN
      CONTINUE;
    END IF;

    v_val := p_filters->v_key;
    IF pg_catalog.jsonb_typeof(v_val) = 'null' THEN
      CONTINUE;
    END IF;

    IF v_key IN ('price_min', 'price_max') THEN
      IF pg_catalog.jsonb_typeof(v_val) <> 'number' THEN
        RAISE EXCEPTION 'INVALID_SAVED_SEARCH_FILTERS' USING ERRCODE = '22023';
      END IF;
      v_num := pg_catalog.trim_scale((v_val #>> '{}')::numeric);
      IF v_num < 0 OR v_num > 100000000 THEN
        RAISE EXCEPTION 'INVALID_SAVED_SEARCH_FILTERS' USING ERRCODE = '22023';
      END IF;
      -- Normalize numeric representation consistently with JS Number.toString()
      IF v_num = 0 THEN
        v_str := '0';
        v_norm := v_norm || pg_catalog.jsonb_build_object(v_key, 0);
      ELSIF v_num = pg_catalog.trunc(v_num) THEN
        v_str := pg_catalog.trunc(v_num)::bigint::text;
        v_norm := v_norm || pg_catalog.jsonb_build_object(v_key, pg_catalog.trunc(v_num)::bigint);
      ELSIF v_num < 0.000001 THEN
        v_str := pg_catalog.regexp_replace((v_num::double precision)::text, 'e([+-])0+', 'e\1');
        v_norm := v_norm || pg_catalog.jsonb_build_object(v_key, v_num);
      ELSE
        v_str := v_num::text;
        v_norm := v_norm || pg_catalog.jsonb_build_object(v_key, v_num);
      END IF;
      IF v_key = 'price_min' THEN v_price_min := v_num; ELSE v_price_max := v_num; END IF;
      v_parts := pg_catalog.array_append(v_parts, v_key || '=' || app_security.urlencode_search_param(v_str));
      CONTINUE;
    END IF;

    -- All remaining keys must be strings.
    IF pg_catalog.jsonb_typeof(v_val) <> 'string' THEN
      RAISE EXCEPTION 'INVALID_SAVED_SEARCH_FILTERS' USING ERRCODE = '22023';
    END IF;

    v_str := v_val #>> '{}';
    IF v_str = '' THEN
      CONTINUE;
    END IF;

    IF v_key = 'q' THEN
      v_str := pg_catalog.btrim(v_str);
      IF v_str = '' THEN
        CONTINUE;
      END IF;
      IF length(v_str) > 100 THEN
        RAISE EXCEPTION 'INVALID_SAVED_SEARCH_FILTERS' USING ERRCODE = '22023';
      END IF;
      v_q := v_str;
    ELSIF v_key = 'wearable_type' THEN
      IF v_str NOT IN ('smartwatch', 'fitness_band', 'sports_gps_watch', 'smart_ring') THEN
        RAISE EXCEPTION 'INVALID_SAVED_SEARCH_FILTERS' USING ERRCODE = '22023';
      END IF;
      v_has_wearable := true;
    ELSIF v_key = 'wearable_brand' THEN
      IF v_str !~ '^wb_[a-z0-9-]+$' THEN
        RAISE EXCEPTION 'INVALID_SAVED_SEARCH_FILTERS' USING ERRCODE = '22023';
      END IF;
      v_has_wearable := true;
    ELSIF v_key = 'wearable_model' THEN
      IF v_str !~ '^wm_[0-9a-f]{12}$' THEN
        RAISE EXCEPTION 'INVALID_SAVED_SEARCH_FILTERS' USING ERRCODE = '22023';
      END IF;
      v_has_wearable := true;
    ELSIF v_key = 'wearable_transfer_ready' THEN
      IF v_str <> 'true' THEN
        RAISE EXCEPTION 'INVALID_SAVED_SEARCH_FILTERS' USING ERRCODE = '22023';
      END IF;
      v_has_wearable := true;
    ELSIF v_key = 'wearable_connectivity' THEN
      IF v_str NOT IN ('bluetooth', 'lte') THEN
        RAISE EXCEPTION 'INVALID_SAVED_SEARCH_FILTERS' USING ERRCODE = '22023';
      END IF;
      v_has_wearable := true;
    ELSIF v_key = 'accessory_type' THEN
      v_str := pg_catalog.btrim(v_str);
      IF v_str = '' OR length(v_str) > 60 THEN
        RAISE EXCEPTION 'INVALID_SAVED_SEARCH_FILTERS' USING ERRCODE = '22023';
      END IF;
      v_has_accessory := true;
    ELSIF v_key IN ('accessory_brand', 'device_brand') THEN
      v_str := pg_catalog.btrim(v_str);
      IF v_str = '' OR length(v_str) > 80 THEN
        RAISE EXCEPTION 'INVALID_SAVED_SEARCH_FILTERS' USING ERRCODE = '22023';
      END IF;
      v_has_accessory := true;
    ELSIF v_key = 'device_model' THEN
      v_str := pg_catalog.btrim(v_str);
      IF v_str = '' OR length(v_str) > 100 THEN
        RAISE EXCEPTION 'INVALID_SAVED_SEARCH_FILTERS' USING ERRCODE = '22023';
      END IF;
      v_has_accessory := true;
    ELSIF v_key = 'accessory_condition' THEN
      IF v_str NOT IN ('sealed', 'open_box', 'like_new', 'good', 'fair', 'parts') THEN
        RAISE EXCEPTION 'INVALID_SAVED_SEARCH_FILTERS' USING ERRCODE = '22023';
      END IF;
      v_has_accessory := true;
    ELSIF v_key = 'category' THEN
      IF length(v_str) > 100 THEN
        RAISE EXCEPTION 'INVALID_SAVED_SEARCH_FILTERS' USING ERRCODE = '22023';
      END IF;
      v_category := v_str;
    ELSIF v_key = 'city' THEN
      IF length(v_str) > 100 THEN
        RAISE EXCEPTION 'INVALID_SAVED_SEARCH_FILTERS' USING ERRCODE = '22023';
      END IF;
      v_city := v_str;
    ELSIF v_key = 'locality' THEN
      IF length(v_str) > 100 THEN
        RAISE EXCEPTION 'INVALID_SAVED_SEARCH_FILTERS' USING ERRCODE = '22023';
      END IF;
      v_locality := v_str;
    ELSIF v_key = 'condition' THEN
      IF v_str NOT IN ('new', 'like_new', 'good', 'fair', 'poor') THEN
        RAISE EXCEPTION 'INVALID_SAVED_SEARCH_FILTERS' USING ERRCODE = '22023';
      END IF;
    ELSIF v_key = 'sort' THEN
      IF v_str NOT IN ('relevance', 'newest', 'price_asc', 'price_desc') THEN
        RAISE EXCEPTION 'INVALID_SAVED_SEARCH_FILTERS' USING ERRCODE = '22023';
      END IF;
      -- Omit sort=relevance when keyword q is empty (matches serializeSearchFilters).
      IF v_str = 'relevance' AND v_q IS NULL THEN
        CONTINUE;
      END IF;
    END IF;

    v_norm := v_norm || pg_catalog.jsonb_build_object(v_key, v_str);
    v_parts := pg_catalog.array_append(v_parts, v_key || '=' || app_security.urlencode_search_param(v_str));
  END LOOP;

  -- Cross-field invariants.
  IF v_price_min IS NOT NULL AND v_price_max IS NOT NULL AND v_price_min > v_price_max THEN
    RAISE EXCEPTION 'INVALID_SAVED_SEARCH_FILTERS' USING ERRCODE = '22023';
  END IF;
  IF v_locality IS NOT NULL AND v_city IS NULL THEN
    RAISE EXCEPTION 'INVALID_SAVED_SEARCH_FILTERS' USING ERRCODE = '22023';
  END IF;
  IF v_has_wearable AND COALESCE(v_category, '') <> 'wearables' THEN
    RAISE EXCEPTION 'INVALID_SAVED_SEARCH_FILTERS' USING ERRCODE = '22023';
  END IF;
  IF v_has_accessory AND COALESCE(v_category, '') <> 'mobile-accessories' THEN
    RAISE EXCEPTION 'INVALID_SAVED_SEARCH_FILTERS' USING ERRCODE = '22023';
  END IF;

  out_canonical_query := pg_catalog.array_to_string(v_parts, '&');
  IF out_canonical_query IS NULL OR length(out_canonical_query) < 1 OR length(out_canonical_query) >= 2000 THEN
    RAISE EXCEPTION 'INVALID_SAVED_SEARCH_FILTERS' USING ERRCODE = '22023';
  END IF;
  out_filters := v_norm;
END;
$$;

REVOKE ALL ON FUNCTION app_security.normalize_saved_search_filters(jsonb)
  FROM PUBLIC, anon, authenticated;

-- =============================================================================
-- 3. Defense-in-depth quota trigger (max 50 saved searches per account)
-- =============================================================================
CREATE OR REPLACE FUNCTION app_security.enforce_saved_searches_quota()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_count integer;
BEGIN
  PERFORM 1 FROM public.user_accounts WHERE user_id = NEW.user_id FOR UPDATE;
  SELECT pg_catalog.count(*)::integer INTO v_count
  FROM public.saved_searches
  WHERE user_id = NEW.user_id;

  IF v_count >= 50 THEN
    RAISE EXCEPTION 'SAVED_SEARCH_LIMIT_REACHED' USING ERRCODE = 'P0001';
  END IF;

  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION app_security.enforce_saved_searches_quota()
  FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS trg_saved_searches_quota ON public.saved_searches;
CREATE TRIGGER trg_saved_searches_quota
BEFORE INSERT ON public.saved_searches
FOR EACH ROW
EXECUTE FUNCTION app_security.enforce_saved_searches_quota();

-- =============================================================================
-- 4. Atomic RPC: app_security.impl_save_search / public.save_search
-- =============================================================================
CREATE OR REPLACE FUNCTION app_security.impl_save_search(
  p_canonical_query text,
  p_filters jsonb
) RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_user_id uuid;
  v_account_status text;
  v_norm_filters jsonb;
  v_norm_query text;
  v_existing_id uuid;
  v_count integer;
  v_new_id uuid;
BEGIN
  v_user_id := auth.uid();
  IF v_user_id IS NULL THEN
    RAISE EXCEPTION 'AUTHENTICATION_REQUIRED' USING ERRCODE = '42501';
  END IF;

  -- Enforce authoritative normalized bounded allowlisted filter contract.
  SELECT out_filters, out_canonical_query
  INTO v_norm_filters, v_norm_query
  FROM app_security.normalize_saved_search_filters(p_filters);

  IF p_canonical_query IS NULL OR p_canonical_query <> v_norm_query THEN
    RAISE EXCEPTION 'INVALID_SAVED_SEARCH_QUERY' USING ERRCODE = '22023';
  END IF;

  -- Serialize concurrent saves/deletions on the user_accounts row and recheck
  -- ownership, account status, and policy acceptance under the lock.
  SELECT ua.account_status::text INTO v_account_status
  FROM public.user_accounts ua
  WHERE ua.user_id = v_user_id
  FOR UPDATE;

  IF NOT FOUND OR v_account_status IS DISTINCT FROM 'active' THEN
    RAISE EXCEPTION 'ACCOUNT_NOT_ACTIVE' USING ERRCODE = '42501';
  END IF;

  IF NOT COALESCE(app_security.has_current_policy_acceptance(v_user_id), false) THEN
    RAISE EXCEPTION 'POLICY_ACCEPTANCE_REQUIRED' USING ERRCODE = '42501';
  END IF;

  PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(v_user_id::text, 438));

  SELECT id INTO v_existing_id
  FROM public.saved_searches
  WHERE user_id = v_user_id AND canonical_query = v_norm_query;

  IF v_existing_id IS NOT NULL THEN
    RETURN pg_catalog.jsonb_build_object(
      'status', 'duplicate',
      'id', v_existing_id
    );
  END IF;

  SELECT pg_catalog.count(*)::integer INTO v_count
  FROM public.saved_searches
  WHERE user_id = v_user_id;

  IF v_count >= 50 THEN
    RAISE EXCEPTION 'SAVED_SEARCH_LIMIT_REACHED' USING ERRCODE = 'P0001';
  END IF;

  INSERT INTO public.saved_searches (user_id, canonical_query, filters)
  VALUES (v_user_id, v_norm_query, v_norm_filters)
  RETURNING id INTO v_new_id;

  RETURN pg_catalog.jsonb_build_object(
    'status', 'saved',
    'id', v_new_id
  );
END;
$$;

REVOKE ALL ON FUNCTION app_security.impl_save_search(text, jsonb)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION app_security.impl_save_search(text, jsonb)
  TO authenticated, service_role;

CREATE OR REPLACE FUNCTION public.save_search(
  canonical_query text,
  filters jsonb
) RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY INVOKER
SET search_path = ''
AS $$
BEGIN
  RETURN app_security.impl_save_search(canonical_query, filters);
END;
$$;

REVOKE ALL ON FUNCTION public.save_search(text, jsonb)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.save_search(text, jsonb)
  TO authenticated, service_role;

-- =============================================================================
-- 5. Privacy Data Export Integration (preserves prior definitions & wrappers)
-- =============================================================================
DO $$
BEGIN
  IF pg_catalog.to_regprocedure('app_security.impl_fulfill_data_export_before_saved_searches(uuid)') IS NULL THEN
    ALTER FUNCTION app_security.impl_fulfill_data_export(uuid)
      RENAME TO impl_fulfill_data_export_before_saved_searches;
  END IF;
END
$$;

REVOKE ALL ON FUNCTION app_security.impl_fulfill_data_export_before_saved_searches(uuid)
  FROM PUBLIC, anon, authenticated, service_role;

CREATE OR REPLACE FUNCTION app_security.impl_fulfill_data_export(
  p_request_id uuid
) RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_export jsonb;
  v_target_user_id uuid;
  v_saved_searches jsonb;
BEGIN
  -- Authentication, owner/admin-AAL2 authorization, request resolution, and audit logging
  -- happen inside the base function and raise on failure.
  v_export := app_security.impl_fulfill_data_export_before_saved_searches(p_request_id);

  SELECT user_id INTO v_target_user_id
  FROM public.privacy_requests
  WHERE id = p_request_id AND request_type = 'export_data';

  SELECT COALESCE(pg_catalog.jsonb_agg(s), '[]'::jsonb) INTO v_saved_searches
  FROM (
    SELECT id, canonical_query, filters, created_at
    FROM public.saved_searches
    WHERE user_id = v_target_user_id
    ORDER BY created_at DESC, id DESC
  ) s;

  RETURN v_export || pg_catalog.jsonb_build_object('saved_searches', v_saved_searches);
END;
$$;

REVOKE ALL ON FUNCTION app_security.impl_fulfill_data_export(uuid)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION app_security.impl_fulfill_data_export(uuid)
  TO authenticated, service_role;

-- =============================================================================
-- 6. Account Deletion Cleanup Trigger (alongside auth.users ON DELETE CASCADE)
-- =============================================================================
CREATE OR REPLACE FUNCTION app_security.cleanup_saved_searches_on_deletion()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  DELETE FROM public.saved_searches WHERE user_id = NEW.user_id;
  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION app_security.cleanup_saved_searches_on_deletion()
  FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS trg_user_accounts_saved_searches_cleanup ON public.user_accounts;
CREATE TRIGGER trg_user_accounts_saved_searches_cleanup
AFTER UPDATE OF account_status ON public.user_accounts
FOR EACH ROW
WHEN (NEW.account_status IN ('deletion_pending', 'deleted')
      AND OLD.account_status IS DISTINCT FROM NEW.account_status)
EXECUTE FUNCTION app_security.cleanup_saved_searches_on_deletion();

commit;
