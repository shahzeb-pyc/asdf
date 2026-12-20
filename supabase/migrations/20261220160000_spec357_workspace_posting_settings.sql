-- Per-workspace posting defaults (spec 357): replaces the
-- account-level user_posting_settings (spec 301) with one row per
-- workspace, and adds the first-comment image pool.
--
-- Owner decision: NO copy migration — every workspace starts blank;
-- the old account-level values do not carry over. The old table is
-- dropped in this same migration (one data model, no dual read).
--
-- first_comment_images is a jsonb array of pool snapshots
-- {media_item_id, url, thumbnail_url}; the URL snapshot is what
-- Graph fetches, so a later Media Library delete does not silently
-- break comments. Pool capped at 50 (contracts mirror).
--
-- RLS is enabled with no permissive policies, matching the other
-- server-only tables. Only the service role used by the web server
-- and the worker reaches this table.

CREATE TABLE IF NOT EXISTS public.workspace_posting_settings (
  workspace_id uuid PRIMARY KEY REFERENCES public.workspaces (id) ON DELETE CASCADE,
  caption_start_enabled boolean NOT NULL DEFAULT false,
  caption_start_text text NOT NULL DEFAULT '',
  first_comment_enabled boolean NOT NULL DEFAULT false,
  first_comment_text text NOT NULL DEFAULT '',
  first_comment_images jsonb NOT NULL DEFAULT '[]'::jsonb
    CHECK (jsonb_typeof(first_comment_images) = 'array')
    CHECK (jsonb_array_length(first_comment_images) <= 50),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE public.workspace_posting_settings ENABLE ROW LEVEL SECURITY;

DROP TABLE IF EXISTS public.user_posting_settings;
