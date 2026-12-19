-- Reverse of spec 351 (20261219140000_spec351_media_folder_children):
-- drops the children/paths/impact RPCs. Only safe with the code
-- reverted in the same change — the folders routes call all three
-- and would fail closed (500) without them. Rolling back also
-- restores the whole-tree folders response with its serial paged
-- scans.

DROP FUNCTION IF EXISTS public.media_folder_subtree_impact(uuid, uuid);
DROP FUNCTION IF EXISTS public.media_folder_paths(uuid, uuid[]);
DROP FUNCTION IF EXISTS public.media_folder_children(uuid, uuid);
