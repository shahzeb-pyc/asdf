-- Global posting defaults (spec 301): one row per user, account-level
-- caption start + global first comment. The settings apply to every
-- workspace of the account — they are NOT per workspace and NOT global
-- for every app user.
--
-- RLS is enabled with no permissive policies, matching the other
-- server-only tables (e.g. seller_settings, subscription_payments).
-- Only the service role used by the web server and the worker reaches
-- this table; reads/writes go through server code, never directly
-- from the browser.
--
-- No backfill: no row = all off (both call sites treat a missing row
-- as defaults).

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
