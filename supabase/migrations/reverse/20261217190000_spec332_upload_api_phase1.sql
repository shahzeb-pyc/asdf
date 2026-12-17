-- Reverse of spec 332 (20261217190000_spec332_upload_api_phase1):
-- drops the usage/auth RPCs and the covering index. Only safe with
-- the code reverted in the same change — the routes call both RPCs
-- and would fail closed (503/500) without them. Rolling back also
-- restores the old paging quota read and per-table auth selects,
-- with their linear round-trip growth.

DROP FUNCTION IF EXISTS public.resolve_agent_key(text, text);
DROP FUNCTION IF EXISTS public.media_storage_usage(uuid);
DROP INDEX IF EXISTS public.idx_media_items_user_file_size;
