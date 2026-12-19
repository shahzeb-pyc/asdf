-- Spec 351: Media Library folders — children-only listing with
-- grouped counts, ancestry paths, subtree impact.
--
-- The folders list used to return the whole tree: the web paged
-- through every media_folders row (9 serial 1,000-row pages for the
-- largest library) and then tallied item counts by paging through
-- every media_items row the user owns (178 serial pages, ~70s) —
-- to render the handful of folder cards on screen. The page
-- document blocked on that prefetch, and the client refetched it
-- on mount because the 60s freshness window had already expired.
--
-- Three RPCs replace the scans; each answers in one query:
--
--   * media_folder_children(user_id, parent_id) — one level of the
--     tree (parent_id NULL = root) with direct item/subfolder
--     counts grouped in SQL, scoped to the returned children.
--   * media_folder_paths(user_id, folder_ids) — the ancestor chain
--     for each asked folder (breadcrumbs / "in <path>" labels),
--     recursive, ownership-scoped at every step.
--   * media_folder_subtree_impact(user_id, folder_id) — exact
--     recursive subfolder + media counts for the delete-folder
--     confirmation. No row when the folder is not the caller's.
--
-- Index support already exists: media_folders (user_id, parent_id)
-- and media_items (user_id, folder_id, created_at DESC, id DESC).
--
-- Plain functions, NOT security definer (the spec 332 pattern):
-- the web calls them through the service-role admin client.
-- Grants are service_role only.

CREATE OR REPLACE FUNCTION public.media_folder_children(
  p_user_id uuid,
  p_parent_id uuid
)
RETURNS TABLE (
  id uuid,
  user_id uuid,
  parent_id uuid,
  name text,
  item_count integer,
  subfolder_count integer,
  created_at timestamptz,
  updated_at timestamptz
)
LANGUAGE sql
STABLE
SET search_path TO 'public', 'pg_temp'
AS $function$
  WITH children AS (
    SELECT f.id, f.user_id, f.parent_id, f.name, f.created_at, f.updated_at
      FROM public.media_folders f
     WHERE f.user_id = p_user_id
       AND f.parent_id IS NOT DISTINCT FROM p_parent_id
  )
  SELECT
    c.id,
    c.user_id,
    c.parent_id,
    c.name::text,
    COALESCE(ic.cnt, 0)::integer,
    COALESCE(sc.cnt, 0)::integer,
    c.created_at,
    c.updated_at
  FROM children c
  LEFT JOIN (
    SELECT m.folder_id, COUNT(*) AS cnt
      FROM public.media_items m
     WHERE m.user_id = p_user_id
       AND m.folder_id IN (SELECT id FROM children)
     GROUP BY m.folder_id
  ) ic ON ic.folder_id = c.id
  LEFT JOIN (
    SELECT sf.parent_id, COUNT(*) AS cnt
      FROM public.media_folders sf
     WHERE sf.user_id = p_user_id
       AND sf.parent_id IN (SELECT id FROM children)
     GROUP BY sf.parent_id
  ) sc ON sc.parent_id = c.id
  ORDER BY c.name ASC, c.id ASC;
$function$;

REVOKE EXECUTE ON FUNCTION public.media_folder_children(uuid, uuid)
  FROM public, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.media_folder_children(uuid, uuid)
  TO service_role;

CREATE OR REPLACE FUNCTION public.media_folder_paths(
  p_user_id uuid,
  p_folder_ids uuid[]
)
RETURNS TABLE (
  folder_id uuid,
  depth integer,
  id uuid,
  parent_id uuid,
  name text
)
LANGUAGE sql
STABLE
SET search_path TO 'public', 'pg_temp'
AS $function$
  WITH RECURSIVE chain AS (
    SELECT f.id AS folder_id, 0 AS depth, f.id, f.parent_id, f.name
      FROM public.media_folders f
     WHERE f.user_id = p_user_id
       AND f.id = ANY (p_folder_ids)
    UNION ALL
    SELECT c.folder_id, c.depth + 1, p.id, p.parent_id, p.name
      FROM chain c
      JOIN public.media_folders p
        ON p.id = c.parent_id
       AND p.user_id = p_user_id
     -- A parent cycle cannot be created through the API (reparent
     -- rejects descendants); the depth cap keeps a corrupt row
     -- from recursing forever instead of failing the request.
     WHERE c.depth < 100
  )
  SELECT folder_id, depth, id, parent_id, name::text
    FROM chain
   ORDER BY folder_id, depth DESC;
$function$;

REVOKE EXECUTE ON FUNCTION public.media_folder_paths(uuid, uuid[])
  FROM public, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.media_folder_paths(uuid, uuid[])
  TO service_role;

CREATE OR REPLACE FUNCTION public.media_folder_subtree_impact(
  p_user_id uuid,
  p_folder_id uuid
)
RETURNS TABLE (
  subfolder_count integer,
  total_media_count integer
)
LANGUAGE sql
STABLE
SET search_path TO 'public', 'pg_temp'
AS $function$
  WITH RECURSIVE subtree AS (
    SELECT f.id, 0 AS depth
      FROM public.media_folders f
     WHERE f.id = p_folder_id
       AND f.user_id = p_user_id
    UNION ALL
    SELECT sf.id, s.depth + 1
      FROM subtree s
      JOIN public.media_folders sf
        ON sf.parent_id = s.id
       AND sf.user_id = p_user_id
     WHERE s.depth < 100
  )
  SELECT
    (COUNT(*) - 1)::integer,
    COALESCE((
      SELECT COUNT(*)
        FROM public.media_items m
       WHERE m.user_id = p_user_id
         AND m.folder_id IN (SELECT id FROM subtree)
    ), 0)::integer
  FROM subtree
  HAVING COUNT(*) > 0;
$function$;

REVOKE EXECUTE ON FUNCTION public.media_folder_subtree_impact(uuid, uuid)
  FROM public, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.media_folder_subtree_impact(uuid, uuid)
  TO service_role;
