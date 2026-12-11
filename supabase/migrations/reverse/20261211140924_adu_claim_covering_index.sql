-- Reverse of 20261211140924_adu_claim_covering_index.sql (spec 315).
--
-- Drops the covering index. The claim falls back to the old probe
-- index idx_adu_reels_config_status_created_at (config_id, status,
-- created_at) and still works — it returns to the ~12 s live cost it
-- had before this migration (heap fetches per probe), which is why
-- this rollback is only for a failed index (e.g. the planner ignoring
-- it), not for a slow claim the index did not cure. The claim
-- functions are untouched by both directions of this migration.
drop index if exists public.idx_adu_reels_config_status_created_rank_id;
