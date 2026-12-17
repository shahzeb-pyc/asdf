-- Spec 337: .txt file support in the Media Library.
--
-- Widens the media_type check on media_items and agent_activity to
-- admit 'text'. Both constraints were declared inline, so their
-- names are Postgres-generated; drop whatever check constraint
-- currently guards media_type on each table (looked up, not
-- assumed) and add a named one. Idempotent: re-applying drops the
-- named constraint this migration added and re-adds it.
--
-- Safe to apply before the code deploys: existing rows are all
-- video/image and stay valid. The reverse migration restores the
-- two-value check and therefore fails while text rows exist —
-- delete text rows first if rolling back.

DO $$
DECLARE
  constraint_name text;
BEGIN
  FOR constraint_name IN
    SELECT con.conname
    FROM pg_constraint con
    JOIN pg_class rel ON rel.oid = con.conrelid
    JOIN pg_namespace nsp ON nsp.oid = rel.relnamespace
    WHERE nsp.nspname = 'public'
      AND rel.relname = 'media_items'
      AND con.contype = 'c'
      AND pg_get_constraintdef(con.oid) LIKE '%media_type%'
  LOOP
    EXECUTE format('ALTER TABLE public.media_items DROP CONSTRAINT %I', constraint_name);
  END LOOP;

  FOR constraint_name IN
    SELECT con.conname
    FROM pg_constraint con
    JOIN pg_class rel ON rel.oid = con.conrelid
    JOIN pg_namespace nsp ON nsp.oid = rel.relnamespace
    WHERE nsp.nspname = 'public'
      AND rel.relname = 'agent_activity'
      AND con.contype = 'c'
      AND pg_get_constraintdef(con.oid) LIKE '%media_type%'
  LOOP
    EXECUTE format('ALTER TABLE public.agent_activity DROP CONSTRAINT %I', constraint_name);
  END LOOP;
END $$;

ALTER TABLE public.media_items
  ADD CONSTRAINT media_items_media_type_check
  CHECK (media_type IN ('video', 'image', 'text'));

ALTER TABLE public.agent_activity
  ADD CONSTRAINT agent_activity_media_type_check
  CHECK (media_type IN ('video', 'image', 'text'));
