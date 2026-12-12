-- Spec 326: Facebook connect short codes + external reference.
--
-- The Facebook magic connect link was a ~324-char signed token;
-- ixBrowser truncates a profile's platform link at 255 chars, killing
-- stored links. Every Facebook magic link is now a short code stored
-- server-side in `connect_link_codes` (only the SHA-256 hash of the
-- code is stored — a database read never yields a usable bearer link).
--
-- A link may carry an optional generic external reference (an opaque
-- caller-owned id, e.g. an ixBrowser Profile ID). Reference links do
-- not expire; they stay valid until replaced — issuing a new code for
-- the same (workspace, platform, reference) revokes the previous one
-- (owner-approved trade-off: the link lives inside the external
-- profile, so controlling the profile controls the link). Normal
-- links keep the 15-minute expiry and carry no reference. The table
-- CHECK enforces the pairing: reference present <=> no expiry.
--
-- On connect through a reference link the reference is stamped onto
-- `social_accounts.external_reference` (new nullable column, the only
-- new stored account field). One reference per workspace+platform is
-- enforced by a partial unique index; the stamp RPC clears the old
-- holder before stamping the new one under an advisory lock, so the
-- index never trips and the latest connect wins.
--
-- Both RPCs are plain functions, NOT security definer (ADU pattern):
-- the web calls them through the service-role admin client. Execute
-- is revoked from public/anon/authenticated, granted to service_role
-- only. The table is service-role only: RLS enabled, no permissive
-- policies, table privileges revoked from public/anon/authenticated.
--
-- Retention: expired/revoked code rows are deleted (bounded, 1,000
-- per issuance) once they are 30 days past expiry/revocation, so the
-- table cannot grow without bound. A cleaned-up code reads as
-- unknown, which lands on the same error page as an expired one.

CREATE TABLE IF NOT EXISTS public.connect_link_codes (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  code_hash text NOT NULL UNIQUE
    CHECK (code_hash ~ '^[0-9a-f]{64}$'),
  workspace_id uuid NOT NULL REFERENCES public.workspaces (id) ON DELETE CASCADE,
  tenant_subdomain text NOT NULL
    CHECK (char_length(tenant_subdomain) BETWEEN 1 AND 50),
  user_id uuid NOT NULL REFERENCES public.users (id) ON DELETE CASCADE,
  platform public.platform NOT NULL,
  external_reference text NULL
    CHECK (external_reference ~ '^[A-Za-z0-9_-]{1,64}$'),
  expected_fb_account_id text NULL
    CHECK (char_length(expected_fb_account_id) BETWEEN 1 AND 255),
  expected_display_name text NULL
    CHECK (char_length(expected_display_name) BETWEEN 1 AND 255),
  expires_at timestamptz NULL,
  revoked_at timestamptz NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT connect_link_codes_reference_expiry_pairing CHECK (
    (external_reference IS NULL AND expires_at IS NOT NULL)
    OR (external_reference IS NOT NULL AND expires_at IS NULL)
  )
);

-- At most one ACTIVE code per (workspace, platform, reference):
-- issuing a replacement revokes the previous code in the same
-- transaction (see issue_connect_link_codes below).
CREATE UNIQUE INDEX IF NOT EXISTS uq_connect_link_codes_active_reference
  ON public.connect_link_codes (workspace_id, platform, external_reference)
  WHERE external_reference IS NOT NULL AND revoked_at IS NULL;

-- Retention cleanup scans (bounded deletes in the issue RPC).
CREATE INDEX IF NOT EXISTS idx_connect_link_codes_expires_at
  ON public.connect_link_codes (expires_at)
  WHERE expires_at IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_connect_link_codes_revoked_at
  ON public.connect_link_codes (revoked_at)
  WHERE revoked_at IS NOT NULL;

ALTER TABLE public.connect_link_codes ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.connect_link_codes FROM PUBLIC, anon, authenticated;
GRANT ALL ON TABLE public.connect_link_codes TO service_role;

-- The stamp target: the only new stored account field.
ALTER TABLE public.social_accounts
  ADD COLUMN IF NOT EXISTS external_reference text;

DO $$
BEGIN
  ALTER TABLE public.social_accounts
    ADD CONSTRAINT social_accounts_external_reference_format
    CHECK (external_reference ~ '^[A-Za-z0-9_-]{1,64}$');
EXCEPTION
  WHEN duplicate_object THEN NULL;
END $$;

-- One reference per workspace+platform, enforced in the database.
CREATE UNIQUE INDEX IF NOT EXISTS uq_social_accounts_workspace_platform_external_reference
  ON public.social_accounts (workspace_id, platform, external_reference)
  WHERE external_reference IS NOT NULL;

-- Atomic issuance: 1..500 codes in one transaction under an advisory
-- lock per (workspace, platform). For each reference code the previous
-- active code for that reference is revoked before the new one is
-- inserted, so two active codes for one reference can never coexist —
-- including under concurrent issuance. All-or-nothing: any failure
-- (bad input, duplicate reference in the batch, hash collision)
-- rolls the whole batch back; a bulk caller never gets partial links.
CREATE OR REPLACE FUNCTION public.issue_connect_link_codes(
  p_workspace_id uuid,
  p_tenant_subdomain text,
  p_user_id uuid,
  p_platform public.platform,
  p_codes jsonb
)
RETURNS TABLE (id uuid, external_reference text)
LANGUAGE plpgsql
SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_count integer;
  v_item jsonb;
  v_id uuid;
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
    RETURN NEXT;
  END LOOP;
END;
$function$;

REVOKE ALL ON FUNCTION public.issue_connect_link_codes(uuid, text, uuid, public.platform, jsonb)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.issue_connect_link_codes(uuid, text, uuid, public.platform, jsonb)
  TO service_role;

-- Atomic stamp: latest connect wins. Under an advisory lock per
-- (workspace, platform, reference), clear the reference from any other
-- holder in the workspace, then stamp the connected account — the
-- partial unique index never trips. A missing target account raises
-- (rolling the clear back with it) instead of silently losing the
-- stamp.
CREATE OR REPLACE FUNCTION public.stamp_social_account_external_reference(
  p_workspace_id uuid,
  p_platform public.platform,
  p_account_id uuid,
  p_external_reference text
)
RETURNS boolean
LANGUAGE plpgsql
SET search_path TO 'public', 'pg_temp'
AS $function$
BEGIN
  IF p_external_reference IS NULL
     OR p_external_reference !~ '^[A-Za-z0-9_-]{1,64}$' THEN
    RAISE EXCEPTION 'invalid external reference'
      USING ERRCODE = '22023';
  END IF;

  PERFORM pg_advisory_xact_lock(
    hashtextextended(
      'social_accounts_external_reference:'
        || p_workspace_id::text || ':' || p_platform::text || ':' || p_external_reference,
      0
    )
  );

  UPDATE public.social_accounts
  SET external_reference = NULL, updated_at = now()
  WHERE workspace_id = p_workspace_id
    AND platform = p_platform
    AND external_reference = p_external_reference
    AND social_accounts.id <> p_account_id;

  UPDATE public.social_accounts
  SET external_reference = p_external_reference, updated_at = now()
  WHERE social_accounts.id = p_account_id
    AND workspace_id = p_workspace_id
    AND platform = p_platform;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'social account % not found in workspace %', p_account_id, p_workspace_id
      USING ERRCODE = 'P0002';
  END IF;

  RETURN true;
END;
$function$;

REVOKE ALL ON FUNCTION public.stamp_social_account_external_reference(uuid, public.platform, uuid, text)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.stamp_social_account_external_reference(uuid, public.platform, uuid, text)
  TO service_role;
