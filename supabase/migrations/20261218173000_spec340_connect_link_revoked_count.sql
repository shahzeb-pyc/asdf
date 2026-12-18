-- Spec 340: report connect-link revocations atomically.
--
-- Reference connect links do not expire, but issuing a replacement for
-- the same (workspace, platform, reference) revokes the previous active
-- code. That revocation was silent: after a misleading expiry error,
-- regenerating 150 pre-set links revoked all 150 working links with no
-- signal to the caller.
--
-- Extend issue_connect_link_codes to return revoked_count per issued
-- code, captured from the replacement UPDATE inside the same
-- advisory-locked transaction. The web layer sums these values into the
-- generation response. Counting in the route before issuance would not
-- be atomic under concurrent generation.
--
-- PostgreSQL cannot change a function's return table with CREATE OR
-- REPLACE, so drop and recreate it with identical arguments. The added
-- return column is additive for existing callers selecting only
-- id/external_reference. The function remains plain (not security
-- definer), with a pinned search path and service-role-only execute.

DROP FUNCTION IF EXISTS public.issue_connect_link_codes(
  uuid, text, uuid, public.platform, jsonb
);

CREATE FUNCTION public.issue_connect_link_codes(
  p_workspace_id uuid,
  p_tenant_subdomain text,
  p_user_id uuid,
  p_platform public.platform,
  p_codes jsonb
)
RETURNS TABLE (id uuid, external_reference text, revoked_count integer)
LANGUAGE plpgsql
SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_count integer;
  v_item jsonb;
  v_id uuid;
  v_revoked_count integer;
BEGIN
  IF p_codes IS NULL OR jsonb_typeof(p_codes) <> 'array' THEN
    RAISE EXCEPTION 'p_codes must be a jsonb array'
      USING ERRCODE = '22023';
  END IF;
  v_count := jsonb_array_length(p_codes);
  IF v_count < 1 OR v_count > 500 THEN
    RAISE EXCEPTION 'p_codes must contain between 1 and 500 codes (got %)', v_count
      USING ERRCODE = '22023';
  END IF;
  IF EXISTS (
    SELECT 1
    FROM jsonb_array_elements(p_codes) AS e
    WHERE e ->> 'external_reference' IS NOT NULL
    GROUP BY e ->> 'external_reference'
    HAVING count(*) > 1
  ) THEN
    RAISE EXCEPTION 'p_codes must not contain duplicate external references'
      USING ERRCODE = '22023';
  END IF;

  PERFORM pg_advisory_xact_lock(
    hashtextextended(
      'connect_link_codes:' || p_workspace_id::text || ':' || p_platform::text,
      0
    )
  );

  -- Bounded retention: expired/revoked rows 30+ days past their end.
  DELETE FROM public.connect_link_codes
  WHERE connect_link_codes.id IN (
    SELECT c.id
    FROM public.connect_link_codes c
    WHERE (c.expires_at IS NOT NULL AND c.expires_at < now() - interval '30 days')
       OR (c.revoked_at IS NOT NULL AND c.revoked_at < now() - interval '30 days')
    LIMIT 1000
  );

  FOR v_item IN SELECT value FROM jsonb_array_elements(p_codes)
  LOOP
    v_revoked_count := 0;
    IF (v_item ->> 'external_reference') IS NOT NULL THEN
      -- Columns qualified: the RETURNS TABLE OUT names (id,
      -- external_reference) would otherwise be ambiguous here.
      UPDATE public.connect_link_codes
      SET revoked_at = now(), updated_at = now()
      WHERE connect_link_codes.workspace_id = p_workspace_id
        AND connect_link_codes.platform = p_platform
        AND connect_link_codes.external_reference
          = v_item ->> 'external_reference'
        AND connect_link_codes.revoked_at IS NULL;
      GET DIAGNOSTICS v_revoked_count = ROW_COUNT;
    END IF;

    INSERT INTO public.connect_link_codes (
      code_hash,
      workspace_id,
      tenant_subdomain,
      user_id,
      platform,
      external_reference,
      expected_fb_account_id,
      expected_display_name,
      expires_at
    ) VALUES (
      v_item ->> 'code_hash',
      p_workspace_id,
      p_tenant_subdomain,
      p_user_id,
      p_platform,
      v_item ->> 'external_reference',
      v_item ->> 'expected_fb_account_id',
      v_item ->> 'expected_display_name',
      (v_item ->> 'expires_at')::timestamptz
    )
    RETURNING connect_link_codes.id INTO v_id;

    id := v_id;
    external_reference := v_item ->> 'external_reference';
    revoked_count := v_revoked_count;
    RETURN NEXT;
  END LOOP;
END;
$function$;

REVOKE ALL ON FUNCTION public.issue_connect_link_codes(uuid, text, uuid, public.platform, jsonb)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.issue_connect_link_codes(uuid, text, uuid, public.platform, jsonb)
  TO service_role;
