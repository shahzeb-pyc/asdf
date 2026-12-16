-- Spec 323: carousel (multi-photo) posts for Facebook In-App Schedule.
--
-- `queue_items.kind` already includes 'carousel'; what was missing
-- is somewhere ordered to keep the photos. This migration adds:
--
--   1. `queue_item_media` — the ordered photo list of a carousel
--      queue item (position = publish order). Rows are POST-OWNED
--      copies (library bytes copied at enqueue, staged uploads
--      adopted), exactly like a single-media post's primary media,
--      with deliberately NO `media_items` FK: a library delete can
--      never break a queued carousel. The queue row's primary
--      media fields mirror position 0 (denormalised primary for
--      existing consumers — queue thumbnail, claim eligibility);
--      this table is authoritative for what publishes, and the
--      worker fails loud if the list is missing/short rather than
--      degrading to the primary photo. Single-media kinds keep
--      using the primary fields only and get no rows here.
--
--   2. `enqueue_carousel_queue_item(...)` — ONE transaction
--      inserting the queue item (queue_seq next for the
--      destination, status 'queued', primary = first photo) and
--      every media row, returning the item row. A claim can
--      therefore never observe a carousel without its photos.
--      SECURITY DEFINER with service-role-only execute, the
--      claim-RPC pattern; the destination/workspace/platform
--      match is re-checked inside so a caller bug cannot enqueue
--      into another tenant.
--
--   3. Posting-slot backfill: slots that allow 'image' gain
--      'carousel' (carousel is photo-family — a page whose times
--      allow Photos publishes carousels at those times without
--      reconfiguration). Slots that exclude Photos are untouched.
--      The column default gains 'carousel' for new slots.

CREATE TABLE IF NOT EXISTS public.queue_item_media (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  queue_item_id UUID NOT NULL REFERENCES public.queue_items(id) ON DELETE CASCADE,
  position INT NOT NULL CHECK (position >= 0),
  media_url TEXT NOT NULL CHECK (char_length(media_url) > 0),
  media_storage_key VARCHAR(500) NULL,
  thumbnail_url TEXT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT queue_item_media_item_position_unique UNIQUE (queue_item_id, position)
);

CREATE INDEX IF NOT EXISTS idx_queue_item_media_item_position
  ON public.queue_item_media (queue_item_id, position);

ALTER TABLE public.queue_item_media ENABLE ROW LEVEL SECURITY;

-- Workspace-owner policy via the parent queue item (the
-- publish_logs pattern, one hop closer: the parent carries the
-- workspace directly).
DROP POLICY IF EXISTS "queue_item_media_workspace_owner_access"
  ON public.queue_item_media;
CREATE POLICY "queue_item_media_workspace_owner_access"
  ON public.queue_item_media
  FOR ALL TO authenticated
  USING (EXISTS (
    SELECT 1
    FROM public.queue_items qi
    JOIN public.workspaces w ON w.id = qi.workspace_id
    WHERE qi.id = queue_item_id AND w.owner_id = auth.uid()
  ))
  WITH CHECK (EXISTS (
    SELECT 1
    FROM public.queue_items qi
    JOIN public.workspaces w ON w.id = qi.workspace_id
    WHERE qi.id = queue_item_id AND w.owner_id = auth.uid()
  ));

REVOKE ALL ON TABLE public.queue_item_media FROM PUBLIC, anon;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.queue_item_media
  TO authenticated;
GRANT ALL ON TABLE public.queue_item_media TO service_role;

CREATE OR REPLACE FUNCTION public.enqueue_carousel_queue_item(
  p_workspace_id UUID,
  p_destination_id UUID,
  p_platform public.platform,
  p_caption TEXT,
  p_title TEXT,
  p_first_comment TEXT,
  p_link_url TEXT,
  p_platform_options JSONB,
  p_scheduled_time TIMESTAMPTZ,
  p_slot_id UUID,
  p_idempotency_key TEXT,
  p_media JSONB
)
RETURNS public.queue_items
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
AS $function$
DECLARE
  v_item public.queue_items;
  v_media_count INT;
BEGIN
  -- Shape first, fail loud: a carousel is 2–10 photos, Facebook
  -- only (Instagram/Threads carousels keep their own path), and
  -- every photo needs a URL to publish from.
  IF p_platform <> 'facebook' THEN
    RAISE EXCEPTION 'enqueue_carousel_queue_item is Facebook-only (got %)', p_platform
      USING ERRCODE = '22023';
  END IF;
  IF p_media IS NULL OR jsonb_typeof(p_media) <> 'array' THEN
    RAISE EXCEPTION 'carousel media must be a JSON array'
      USING ERRCODE = '22023';
  END IF;
  v_media_count := jsonb_array_length(p_media);
  IF v_media_count < 2 OR v_media_count > 10 THEN
    RAISE EXCEPTION 'a carousel needs 2-10 photos (got %)', v_media_count
      USING ERRCODE = '22023';
  END IF;
  IF EXISTS (
    SELECT 1
    FROM jsonb_array_elements(p_media) AS entry
    WHERE COALESCE(entry->>'media_url', '') = ''
  ) THEN
    RAISE EXCEPTION 'every carousel photo needs a media_url'
      USING ERRCODE = '22023';
  END IF;

  -- Tenant isolation re-checked inside the definer boundary: the
  -- destination must belong to the workspace and be Facebook.
  IF NOT EXISTS (
    SELECT 1
    FROM public.destinations d
    WHERE d.id = p_destination_id
      AND d.workspace_id = p_workspace_id
      AND d.platform = 'facebook'
  ) THEN
    RAISE EXCEPTION 'destination % is not a Facebook destination in workspace %',
      p_destination_id, p_workspace_id
      USING ERRCODE = '22023';
  END IF;

  -- Serialise queue_seq allocation per destination for the
  -- transaction, so concurrent carousel enqueues cannot tie.
  PERFORM pg_advisory_xact_lock(hashtext(p_destination_id::text));

  INSERT INTO public.queue_items (
    workspace_id, destination_id, platform, kind, platform_format,
    caption, title, first_comment, media_item_id, media_url,
    media_storage_key, link_url, platform_options, scheduled_time,
    slot_id, queue_seq, status, retry_count, max_retries, idempotency_key
  ) VALUES (
    p_workspace_id,
    p_destination_id,
    p_platform,
    'carousel',
    NULL,
    COALESCE(p_caption, ''),
    p_title,
    p_first_comment,
    NULL,
    p_media->0->>'media_url',
    NULLIF(p_media->0->>'media_storage_key', ''),
    p_link_url,
    COALESCE(p_platform_options, '{}'::jsonb),
    p_scheduled_time,
    p_slot_id,
    (SELECT COALESCE(MAX(queue_seq), 0) + 1
     FROM public.queue_items
     WHERE destination_id = p_destination_id),
    'queued',
    0,
    3,
    p_idempotency_key
  )
  RETURNING * INTO v_item;

  INSERT INTO public.queue_item_media (
    queue_item_id, position, media_url, media_storage_key, thumbnail_url
  )
  SELECT
    v_item.id,
    (entry.ordinality - 1)::int,
    entry.value->>'media_url',
    NULLIF(entry.value->>'media_storage_key', ''),
    NULLIF(entry.value->>'thumbnail_url', '')
  FROM jsonb_array_elements(p_media) WITH ORDINALITY AS entry(value, ordinality);

  RETURN v_item;
END;
$function$;

REVOKE EXECUTE ON FUNCTION public.enqueue_carousel_queue_item(
  UUID, UUID, public.platform, TEXT, TEXT, TEXT, TEXT, JSONB,
  TIMESTAMPTZ, UUID, TEXT, JSONB
) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.enqueue_carousel_queue_item(
  UUID, UUID, public.platform, TEXT, TEXT, TEXT, TEXT, JSONB,
  TIMESTAMPTZ, UUID, TEXT, JSONB
) TO service_role;

-- Posting-slot backfill: photo-family slots gain carousel.
UPDATE public.posting_slots
SET kind = kind || ARRAY['carousel']
WHERE 'image' = ANY(kind)
  AND NOT ('carousel' = ANY(kind));

ALTER TABLE public.posting_slots
  ALTER COLUMN kind
  SET DEFAULT ARRAY['text', 'image', 'reel', 'video', 'story', 'carousel'];
