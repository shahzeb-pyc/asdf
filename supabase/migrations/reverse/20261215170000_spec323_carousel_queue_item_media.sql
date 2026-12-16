-- Reverse of 20261215170000_spec323_carousel_queue_item_media.sql
-- (spec 323).
--
-- Drops the enqueue RPC and the queue_item_media table, removes
-- 'carousel' from posting_slots.kind, and restores the slot-kind
-- default. DESTRUCTIVE for queued carousels: their ordered photo
-- lists are deleted with the table, leaving kind='carousel' queue
-- rows with only the primary (first) photo — those rows must be
-- cancelled/deleted before this rollback runs, or they will fail
-- loud at publish time (by design: never a silent single-photo
-- degradation).

DROP FUNCTION IF EXISTS public.enqueue_carousel_queue_item(
  UUID, UUID, public.platform, TEXT, TEXT, TEXT, TEXT, JSONB,
  TIMESTAMPTZ, UUID, TEXT, JSONB
);

DROP TABLE IF EXISTS public.queue_item_media;

UPDATE public.posting_slots
SET kind = array_remove(kind, 'carousel')
WHERE 'carousel' = ANY(kind);

ALTER TABLE public.posting_slots
  ALTER COLUMN kind
  SET DEFAULT ARRAY['text', 'image', 'reel', 'video', 'story'];
