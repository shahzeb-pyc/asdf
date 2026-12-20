-- Reverse of spec 357: restore the account-level table shape
-- (empty — the forward migration dropped its rows by owner
-- decision, so there is nothing to restore) and drop the
-- per-workspace table. Pair with a worker/web rollback: code
-- expecting workspace_posting_settings must not run against this
-- schema.

CREATE TABLE IF NOT EXISTS public.user_posting_settings (
  user_id uuid PRIMARY KEY REFERENCES public.users (id) ON DELETE CASCADE,
  caption_start_enabled boolean NOT NULL DEFAULT false,
  caption_start_text text NOT NULL DEFAULT '',
  global_first_comment_enabled boolean NOT NULL DEFAULT false,
  global_first_comment_text text NOT NULL DEFAULT '',
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE public.user_posting_settings ENABLE ROW LEVEL SECURITY;

DROP TABLE IF EXISTS public.workspace_posting_settings;
