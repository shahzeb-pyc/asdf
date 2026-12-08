-- Spec 294 — account-expiry propagation stamps the reason.
--
-- The trigger flips an expired account's 'active' destinations to
-- 'error'. Until now it wrote no `metadata.fb_status` marker, so every
-- page flipped this way landed in error with no reason behind it — the
-- ADU card could only print generic "Error" (owner report 2026-12-08:
-- 534 of 920 error destinations carried no marker; 94 of them sat
-- under expired accounts, verified live on newdb 2026-12-08).
--
-- The flip now stamps `invalid_token` in the SAME statement: an expired
-- account means a dead token, so the reason is known, not guessed.
-- Stamping it here (rather than in the app helper) covers every flip
-- path — the worker refresh job, the web accounts-list sync, and the
-- queue settle RPC, which flips accounts to 'expired' inside SQL where
-- no app helper can run.
--
-- `CREATE OR REPLACE FUNCTION` keeps the trigger: triggers reference
-- the function by OID, so replacing the body needs no trigger
-- re-create. Idempotent: re-applying only replaces the body.
-- Paused pages are untouched (they are stored as 'disconnected' +
-- the 'paused' marker, and the flip is active-only by construction).

CREATE OR REPLACE FUNCTION public.propagate_account_expiry()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF NEW.status = 'expired' AND OLD.status IS DISTINCT FROM 'expired' THEN
    UPDATE public.destinations
    SET status = 'error',
        metadata = COALESCE(metadata, '{}'::jsonb) || '{"fb_status": "invalid_token"}'::jsonb,
        updated_at = now()
    WHERE account_id = NEW.id
      AND status = 'active';
  END IF;
  RETURN NEW;
END;
$$;
