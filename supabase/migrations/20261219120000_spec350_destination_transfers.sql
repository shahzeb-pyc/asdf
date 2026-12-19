-- Spec 350: transfer pages to another connected account.
--
-- A page moves between accounts by updating its existing destinations
-- rows in place (every section copy together), so queues, posting
-- times, ADU automation, mirrors and follower history survive. This
-- migration adds the audit table and the single-transaction RPC that
-- performs one page's move. Graph verification of the target account
-- happens in the web layer before the RPC is called; the page token
-- arrives already encrypted, so the RPC never sees plaintext.
--
-- Deploy order: migration-first is safe (new table/function unused by
-- old code); web-first makes only the new transfer routes fail loud.
-- Plain function (not security definer), pinned search path,
-- service-role-only execute, bounded inputs. RLS on the audit table
-- with no policies: only the service role reaches it.

CREATE TABLE IF NOT EXISTS public.destination_transfers (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES public.workspaces(id) ON DELETE CASCADE,
  destination_id uuid NULL REFERENCES public.destinations(id) ON DELETE SET NULL,
  external_destination_id text NOT NULL
    CHECK (char_length(external_destination_id) BETWEEN 1 AND 255),
  section text NOT NULL CHECK (section IN ('schedule', 'adu', 'mirror')),
  from_account_id uuid NOT NULL REFERENCES public.social_accounts(id) ON DELETE CASCADE,
  to_account_id uuid NOT NULL REFERENCES public.social_accounts(id) ON DELETE CASCADE,
  actor_user_id uuid NOT NULL,
  result text NOT NULL DEFAULT 'transferred' CHECK (result IN ('transferred')),
  idempotency_key text NOT NULL
    CHECK (idempotency_key ~ '^[A-Za-z0-9_-]{8,128}$'),
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_destination_transfers_workspace_created
  ON public.destination_transfers (workspace_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_destination_transfers_idempotency
  ON public.destination_transfers (workspace_id, idempotency_key, external_destination_id);
CREATE INDEX IF NOT EXISTS idx_destination_transfers_destination
  ON public.destination_transfers (destination_id);

ALTER TABLE public.destination_transfers ENABLE ROW LEVEL SECURITY;

CREATE OR REPLACE FUNCTION public.transfer_destination_page(
  p_workspace_id uuid,
  p_external_page_id text,
  p_target_account_id uuid,
  p_actor_user_id uuid,
  p_idempotency_key text,
  p_page jsonb
)
RETURNS TABLE (reason text, destination_ids uuid[], sections text[])
LANGUAGE plpgsql
SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_copy record;
  v_sections text[];
  v_moved_ids uuid[] := '{}';
  v_all_on_target boolean;
  v_conflict boolean;
  v_publishing boolean;
  v_target_status text;
  v_replay_ids uuid[];
  v_replay_target uuid;
BEGIN
  -- Bounded inputs, validated again at the database boundary.
  IF p_workspace_id IS NULL OR p_target_account_id IS NULL
     OR p_actor_user_id IS NULL THEN
    RAISE EXCEPTION 'transfer_destination_page: ids are required'
      USING ERRCODE = '22023';
  END IF;
  IF p_external_page_id IS NULL
     OR char_length(p_external_page_id) NOT BETWEEN 1 AND 255 THEN
    RAISE EXCEPTION 'transfer_destination_page: external page id out of bounds'
      USING ERRCODE = '22023';
  END IF;
  IF p_idempotency_key IS NULL
     OR p_idempotency_key !~ '^[A-Za-z0-9_-]{8,128}$' THEN
    RAISE EXCEPTION 'transfer_destination_page: idempotency key malformed'
      USING ERRCODE = '22023';
  END IF;
  IF p_page IS NULL OR jsonb_typeof(p_page) <> 'object'
     OR coalesce(p_page ->> 'encryptedPageToken', '') = ''
     OR coalesce(p_page ->> 'pageName', '') = ''
     OR char_length(p_page ->> 'pageName') > 255 THEN
    RAISE EXCEPTION 'transfer_destination_page: page payload malformed'
      USING ERRCODE = '22023';
  END IF;

  -- One transfer at a time per page, across all callers.
  PERFORM pg_advisory_xact_lock(
    hashtextextended(p_workspace_id::text || ':' || p_external_page_id, 350)
  );

  -- Idempotent replay: this key already moved this page. Return the
  -- recorded outcome instead of moving anything again. The same key
  -- aimed at a different target is a caller bug — fail loud.
  SELECT array_agg(destination_id ORDER BY section), max(to_account_id::text)::uuid
    INTO v_replay_ids, v_replay_target
    FROM public.destination_transfers
   WHERE workspace_id = p_workspace_id
     AND idempotency_key = p_idempotency_key
     AND external_destination_id = p_external_page_id;
  IF v_replay_ids IS NOT NULL THEN
    IF v_replay_target <> p_target_account_id THEN
      RAISE EXCEPTION 'transfer_destination_page: idempotency key reused for a different target'
        USING ERRCODE = '22023';
    END IF;
    SELECT array_agg(DISTINCT section ORDER BY section) INTO v_sections
      FROM public.destinations
     WHERE workspace_id = p_workspace_id
       AND platform = 'facebook'
       AND external_destination_id = p_external_page_id
       AND section IN ('schedule', 'adu', 'mirror');
    reason := 'transferred';
    destination_ids := v_replay_ids;
    sections := coalesce(v_sections, '{}');
    RETURN NEXT;
    RETURN;
  END IF;

  -- Target must be a connected Facebook account in this workspace.
  SELECT status INTO v_target_status
    FROM public.social_accounts
   WHERE id = p_target_account_id
     AND workspace_id = p_workspace_id
     AND platform = 'facebook';
  IF NOT FOUND THEN
    reason := 'not_found';
    destination_ids := '{}';
    sections := '{}';
    RETURN NEXT;
    RETURN;
  END IF;
  IF v_target_status <> 'active' THEN
    reason := 'target_not_active';
    destination_ids := '{}';
    sections := '{}';
    RETURN NEXT;
    RETURN;
  END IF;

  -- Lock every section copy of the page in this workspace.
  PERFORM 1
    FROM public.destinations
   WHERE workspace_id = p_workspace_id
     AND platform = 'facebook'
     AND external_destination_id = p_external_page_id
     AND section IN ('schedule', 'adu', 'mirror')
   FOR UPDATE;

  SELECT array_agg(DISTINCT section ORDER BY section) INTO v_sections
    FROM public.destinations
   WHERE workspace_id = p_workspace_id
     AND platform = 'facebook'
     AND external_destination_id = p_external_page_id
     AND section IN ('schedule', 'adu', 'mirror');
  IF v_sections IS NULL THEN
    reason := 'not_found';
    destination_ids := '{}';
    sections := '{}';
    RETURN NEXT;
    RETURN;
  END IF;

  -- Conflict: a section has more than one copy of the page, under any
  -- accounts — one already on the target plus another elsewhere, or
  -- duplicates under two non-target accounts (page re-added under a
  -- second account). Moving would collide on the unique index and
  -- merging two queues is out of scope — block, move nothing. A
  -- section with a single copy is fine wherever it sits, including
  -- already on the target.
  SELECT EXISTS (
    SELECT 1
      FROM public.destinations d
     WHERE d.workspace_id = p_workspace_id
       AND d.platform = 'facebook'
       AND d.external_destination_id = p_external_page_id
       AND d.section IN ('schedule', 'adu', 'mirror')
     GROUP BY d.section
    HAVING count(*) > 1
  ) INTO v_conflict;
  IF v_conflict THEN
    reason := 'conflict_existing_copy';
    destination_ids := '{}';
    sections := v_sections;
    RETURN NEXT;
    RETURN;
  END IF;

  -- Already-on-target only when nothing would change: a disconnected
  -- (non-paused) copy already on the target still reactivates, and an
  -- error copy already on the target still clears its marks below.
  SELECT bool_and(
           account_id = p_target_account_id
           AND status <> 'error'
           AND NOT (status = 'disconnected'
                    AND coalesce(metadata ->> 'fb_status', '') <> 'paused')
         ) INTO v_all_on_target
    FROM public.destinations
   WHERE workspace_id = p_workspace_id
     AND platform = 'facebook'
     AND external_destination_id = p_external_page_id
     AND section IN ('schedule', 'adu', 'mirror');
  IF v_all_on_target THEN
    reason := 'already_on_target';
    destination_ids := '{}';
    sections := v_sections;
    RETURN NEXT;
    RETURN;
  END IF;

  -- Never swap the token under a publish already in flight.
  SELECT EXISTS (
    SELECT 1
      FROM public.queue_items q
      JOIN public.destinations d ON d.id = q.destination_id
     WHERE d.workspace_id = p_workspace_id
       AND d.platform = 'facebook'
       AND d.external_destination_id = p_external_page_id
       AND d.section IN ('schedule', 'adu', 'mirror')
       AND q.status = 'publishing'
  ) OR EXISTS (
    SELECT 1
      FROM public.adu_posting_jobs j
      JOIN public.adu_configs c ON c.id = j.config_id
      JOIN public.destinations d ON d.id = c.destination_id
     WHERE d.workspace_id = p_workspace_id
       AND d.platform = 'facebook'
       AND d.external_destination_id = p_external_page_id
       AND d.section IN ('schedule', 'adu', 'mirror')
       AND j.status = 'publishing'
  ) INTO v_publishing;
  IF v_publishing THEN
    reason := 'publishing_in_flight';
    destination_ids := '{}';
    sections := v_sections;
    RETURN NEXT;
    RETURN;
  END IF;

  -- The move: account + token + Graph refresh on the existing rows.
  -- Error/checkpoint marks clear; paused stays paused (disconnected +
  -- fb_status='paused'); rate_limited is page-level and kept; a plain
  -- disconnected copy reactivates. starting_followers is never in the
  -- merge payload, so the baseline cannot move.
  -- The move runs in a subtransaction: page import does not take the
  -- transfer advisory lock, so a copy imported under the target (or
  -- any account) between the conflict check above and the updates
  -- below surfaces as a unique_violation on the destinations index.
  -- Roll the partial move and its audit rows back and report the
  -- same conflict reason the pre-check returns, so bulk callers keep
  -- their per-page results instead of dying on a generic error.
  BEGIN
  FOR v_copy IN
    SELECT id, account_id, section, status,
           metadata ->> 'fb_status' AS fb_status
      FROM public.destinations
     WHERE workspace_id = p_workspace_id
       AND platform = 'facebook'
       AND external_destination_id = p_external_page_id
       AND section IN ('schedule', 'adu', 'mirror')
     ORDER BY section
  LOOP
    UPDATE public.destinations
       SET account_id = p_target_account_id,
           encrypted_destination_token = p_page ->> 'encryptedPageToken',
           name = p_page ->> 'pageName',
           avatar_url = CASE
             WHEN coalesce((p_page ->> 'refreshAvatar')::boolean, false)
               THEN p_page ->> 'avatarUrl'
             ELSE avatar_url
           END,
           status = CASE
             WHEN v_copy.status = 'rate_limited' THEN 'rate_limited'
             WHEN v_copy.status = 'disconnected'
                  AND v_copy.fb_status = 'paused' THEN 'disconnected'
             ELSE 'active'
           END,
           metadata =
             (coalesce(metadata, '{}'::jsonb)
               || jsonb_build_object(
                    'tasks', coalesce(p_page -> 'tasks', '[]'::jsonb)
                  )
               || CASE
                    WHEN p_page ->> 'category' IS NOT NULL
                      THEN jsonb_build_object('category', p_page ->> 'category')
                    ELSE '{}'::jsonb
                  END
               || CASE
                    WHEN p_page -> 'currentFollowers' IS NOT NULL
                         AND jsonb_typeof(p_page -> 'currentFollowers') = 'number'
                      THEN jsonb_build_object(
                             'current_followers',
                             (p_page ->> 'currentFollowers')::bigint,
                             'followers_updated_at',
                             to_char(now() AT TIME ZONE 'utc',
                                     'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
                           )
                    ELSE '{}'::jsonb
                  END)
             - CASE WHEN v_copy.fb_status = 'paused'
                    THEN '' ELSE 'fb_status' END,
           updated_at = now()
     WHERE id = v_copy.id;

    -- Audit only copies that changed account or reactivated in place;
    -- an on-target copy that merely refreshed token/marks is not a
    -- transfer.
    IF v_copy.account_id <> p_target_account_id
       OR (v_copy.status = 'disconnected'
           AND coalesce(v_copy.fb_status, '') <> 'paused') THEN
      INSERT INTO public.destination_transfers (
        workspace_id, destination_id, external_destination_id, section,
        from_account_id, to_account_id, actor_user_id, result, idempotency_key
      ) VALUES (
        p_workspace_id, v_copy.id, p_external_page_id, v_copy.section,
        v_copy.account_id, p_target_account_id, p_actor_user_id,
        'transferred', p_idempotency_key
      );
      v_moved_ids := v_moved_ids || v_copy.id;
    END IF;
  END LOOP;

  -- ADU account-error states clear so automation resumes on the new
  -- account. Paused/completed, page-level fb_rate_limited and
  -- source-side states (invalid_username, creator_suspended) stay.
  UPDATE public.adu_configs c
     SET status = 'active', updated_at = now()
    FROM public.destinations d
   WHERE c.destination_id = d.id
     AND d.workspace_id = p_workspace_id
     AND d.platform = 'facebook'
     AND d.external_destination_id = p_external_page_id
     AND d.section = 'adu'
     AND c.status IN (
       'fb_verification_required', 'invalid_token',
       'page_not_accessible', 'missing_page_access',
       'missing_permission', '2fa_required_on_BM',
       'check_developer_app', 'account_suspended'
     );

  -- Mirror error state clears; a paused mirror stays paused. Mirrors
  -- resolve their target by external id at publish time, so the
  -- in-place swap is all they need.
  UPDATE public.mirrors
     SET status = 'active', last_error = NULL, updated_at = now()
   WHERE workspace_id = p_workspace_id
     AND target_platform = 'facebook'
     AND target_external_id = p_external_page_id
     AND status = 'error';
  EXCEPTION WHEN unique_violation THEN
    SELECT array_agg(DISTINCT section ORDER BY section) INTO v_sections
      FROM public.destinations
     WHERE workspace_id = p_workspace_id
       AND platform = 'facebook'
       AND external_destination_id = p_external_page_id
       AND section IN ('schedule', 'adu', 'mirror');
    reason := 'conflict_existing_copy';
    destination_ids := '{}';
    sections := coalesce(v_sections, '{}');
    RETURN NEXT;
    RETURN;
  END;

  reason := 'transferred';
  destination_ids := v_moved_ids;
  sections := v_sections;
  RETURN NEXT;
END;
$function$;

REVOKE ALL ON FUNCTION public.transfer_destination_page(uuid, text, uuid, uuid, text, jsonb)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.transfer_destination_page(uuid, text, uuid, uuid, text, jsonb)
  TO service_role;
