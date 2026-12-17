-- Reverse of spec 337 (20261217220000_spec337_txt_media_type):
-- restores the two-value media_type checks. Fails while text rows
-- exist in either table — delete text rows first, and only roll
-- back with the code reverted in the same change (the widened
-- contracts would otherwise accept uploads the database refuses).

ALTER TABLE public.media_items
  DROP CONSTRAINT IF EXISTS media_items_media_type_check;
ALTER TABLE public.media_items
  ADD CONSTRAINT media_items_media_type_check
  CHECK (media_type IN ('video', 'image'));

ALTER TABLE public.agent_activity
  DROP CONSTRAINT IF EXISTS agent_activity_media_type_check;
ALTER TABLE public.agent_activity
  ADD CONSTRAINT agent_activity_media_type_check
  CHECK (media_type IN ('video', 'image'));
