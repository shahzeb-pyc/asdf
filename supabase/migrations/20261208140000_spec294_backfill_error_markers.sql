-- Spec 294 — one-time backfill: every ADU error destination gets a
-- reason, or goes back to active.
--
-- Diagnosis (verified live on newdb 2026-12-08, before this migration):
-- 534 ADU destinations sat in 'error' with no `metadata.fb_status`
-- marker; 516 of them have an ADU config row. The other 18 have no
-- config row, appear in no hub list, and are OUT OF SCOPE here — this
-- migration leaves them exactly as they are.
--
-- Steps, in order (each step only touches rows the earlier steps left
-- unmarked, so the migration is one-shot AND idempotent — re-running
-- it after it has applied changes nothing):
--
-- 1. Derive the marker from the latest failed_to_publish job, via the
--    same mapping the ADU publish-error mapper applies (spec §3.1,
--    packages/contracts/src/domain/adu-health.ts). Jobs store no
--    subcode column, but the stored message carries the diagnostic
--    suffix the publisher wrote (`[phase=... http=... subcode=NNNN
--    ...]`), so the subcode IS recoverable from the message text:
--      - code 190/102 without subcode 459/464  -> 'invalid_token'
--      - code 190 with subcode 459/464, or code 368 with subcode
--        4854002/1404078                       -> 'checkpoint'
--    Any other latest code (368 without a checkpoint subcode,
--    http_413, unknown, destination_not_active, ...) derives nothing
--    — the mapper would not have stamped a marker for it either
--    (368 without a checkpoint subcode maps to rate-limit or a
--    config-only status, never to a destination marker).
--    Verified pre-migration counts: 37 invalid_token, 15 checkpoint.
-- 2. Account is 'expired' -> 'invalid_token' (a dead account token is
--    the reason, and the trigger now stamps the same marker for new
--    flips). Verified pre-migration count: 85 additional rows.
-- 3. Config status is 'fb_verification_required' -> 'checkpoint'.
--    Verified pre-migration count: 0 additional rows (all 9 such
--    configs were already stamped by steps 1–2).
-- 4. The remainder -> status 'active' (owner rule 5, 2026-12-08): no
--    reason is recoverable for them, so they go back to active and the
--    new setup re-derives the reason if they fail again. The config
--    keeps its own status, so the card reads the config label and
--    publishing stays gated until the config is reactivated.
--    Verified pre-migration count: 379 rows.
-- 5. Restore sibling configs wrongly flipped to 'invalid_token' by
--    past cascades: restore to 'active' ONLY where there is no
--    evidence of their own failure (no failed_to_publish job of their
--    own, account not expired). A config whose own publish failed
--    with 190 is never restored — its token really died. Verified
--    pre-migration count: 0 rows (all 166 invalid_token configs
--    carry their own latest-190 failed job, so the cascade's config
--    damage has already healed via reconnects or never persisted).
--
-- After this migration: zero ADU destinations with a config row sit
-- in 'error' with a null marker (asserted by the ADU RPC-grants rig).

-- Step 1a: latest failed job is a token death -> 'invalid_token'.
UPDATE public.destinations d
SET metadata = COALESCE(d.metadata, '{}'::jsonb) || '{"fb_status": "invalid_token"}'::jsonb,
    updated_at = now()
FROM public.adu_configs c
JOIN LATERAL (
  SELECT j.last_error_code, j.last_error_message
  FROM public.adu_posting_jobs j
  WHERE j.config_id = c.id AND j.status = 'failed_to_publish'
  ORDER BY j.created_at DESC NULLS LAST, j.id DESC
  LIMIT 1
) j ON true
WHERE d.id = c.destination_id
  AND d.section = 'adu'
  AND d.status = 'error'
  AND d.metadata->>'fb_status' IS NULL
  AND j.last_error_code IN ('190', '102')
  AND (j.last_error_message IS NULL
    OR (j.last_error_message NOT LIKE '%subcode=459%'
      AND j.last_error_message NOT LIKE '%subcode=464%'));

-- Step 1b: latest failed job is a checkpoint -> 'checkpoint'.
UPDATE public.destinations d
SET metadata = COALESCE(d.metadata, '{}'::jsonb) || '{"fb_status": "checkpoint"}'::jsonb,
    updated_at = now()
FROM public.adu_configs c
JOIN LATERAL (
  SELECT j.last_error_code, j.last_error_message
  FROM public.adu_posting_jobs j
  WHERE j.config_id = c.id AND j.status = 'failed_to_publish'
  ORDER BY j.created_at DESC NULLS LAST, j.id DESC
  LIMIT 1
) j ON true
WHERE d.id = c.destination_id
  AND d.section = 'adu'
  AND d.status = 'error'
  AND d.metadata->>'fb_status' IS NULL
  AND (
    (j.last_error_code = '190'
      AND (j.last_error_message LIKE '%subcode=459%'
        OR j.last_error_message LIKE '%subcode=464%'))
    OR (j.last_error_code = '368'
      AND (j.last_error_message LIKE '%subcode=4854002%'
        OR j.last_error_message LIKE '%subcode=1404078%'))
  );

-- Step 2: account expired -> 'invalid_token'.
-- NOTE: the account join lives in the WHERE clause, not in a FROM
-- JOIN ... ON — an UPDATE's FROM clause may not reference the target
-- table's alias inside its join conditions (Postgres: "invalid
-- reference to FROM-clause entry for table d").
UPDATE public.destinations d
SET metadata = COALESCE(d.metadata, '{}'::jsonb) || '{"fb_status": "invalid_token"}'::jsonb,
    updated_at = now()
FROM public.adu_configs c, public.social_accounts sa
WHERE d.id = c.destination_id
  AND sa.id = d.account_id
  AND d.section = 'adu'
  AND d.status = 'error'
  AND d.metadata->>'fb_status' IS NULL
  AND sa.status = 'expired';

-- Step 3: config says verification required -> 'checkpoint'.
UPDATE public.destinations d
SET metadata = COALESCE(d.metadata, '{}'::jsonb) || '{"fb_status": "checkpoint"}'::jsonb,
    updated_at = now()
FROM public.adu_configs c
WHERE d.id = c.destination_id
  AND d.section = 'adu'
  AND d.status = 'error'
  AND d.metadata->>'fb_status' IS NULL
  AND c.status = 'fb_verification_required';

-- Step 4: nothing recoverable -> back to active (owner rule 5).
UPDATE public.destinations d
SET status = 'active',
    updated_at = now()
FROM public.adu_configs c
WHERE d.id = c.destination_id
  AND d.section = 'adu'
  AND d.status = 'error'
  AND d.metadata->>'fb_status' IS NULL;

-- Step 5: restore cascade-victim configs (no own failure evidence).
UPDATE public.adu_configs c
SET status = 'active',
    updated_at = now()
FROM public.destinations d
JOIN public.social_accounts sa ON sa.id = d.account_id
WHERE c.destination_id = d.id
  AND d.section = 'adu'
  AND c.status = 'invalid_token'
  AND sa.status <> 'expired'
  AND NOT EXISTS (
    SELECT 1 FROM public.adu_posting_jobs j
    WHERE j.config_id = c.id AND j.status = 'failed_to_publish'
  );
