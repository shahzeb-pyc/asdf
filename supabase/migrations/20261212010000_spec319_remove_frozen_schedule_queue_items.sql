-- Spec 319 §2 — one-time removal of the frozen queued posts on the
-- error Schedule destinations (owner decision 2, 2026-12-11: remove
-- them).
--
-- Live re-count (newdb, 2026-12-12 ~00:35 PKT, read-only — the set is
-- UNCHANGED since the 2026-12-11 diagnosis): 743 `queue_items` with
-- status 'queued', retry_count 0, never attempted, on the 4 Facebook
-- Schedule destinations in 'error':
--
--   d831f05a-fe95-4bdd-8110-0f2171f4f694  Muhammad Muavia (hafiz786bahi)      553
--   338bdc20-6e49-433e-8447-98882fd0aacd  True American Facts (hr985060)     123
--   a4d546e4-b74e-4b0d-8ac2-bc698d3fc9b6  Alma Arita (hr985060)               65
--   119b1309-97ab-42dc-b3fb-0cf12fb7d58e  Inflight Pilot Training (beekainternational) 2
--
-- They are unclaimable while the destination is 'error' and enqueue
-- refuses new items on error destinations, so the pile is frozen,
-- not growing. Deleting them removes user-scheduled posts that can
-- never publish unless the page recovers — the owner chose removal
-- over leaving them.
--
-- GUARD: a row is deleted only if its destination is one of the 4
-- ids above AND that destination is still 'error' at migration time.
-- If a page recovered (status no longer 'error') between the
-- re-count and this migration, its items survive — they are
-- claimable again and must publish. The delete is also scoped to
-- status 'queued' on a Facebook Schedule destination, so the 6
-- failed + 38 published items on the same 4 destinations (and their
-- publish_logs rows) are untouched.
--
-- CASCADE: publish_logs and posting_slot_claims both FK-reference
-- queue_items(id) ON DELETE CASCADE, but live verification
-- (2026-12-12) found ZERO rows in either table referencing the 743
-- queued items — the delete cascades to nothing. The 45 publish_logs
-- rows on the same destinations reference the non-queued items only,
-- and survive.
--
-- One-shot AND idempotent: a second run deletes zero rows (the
-- items are gone; a recovered destination fails the status guard).
-- Verified on scratch PostgreSQL before merge (see
-- supabase/migrations/tests/spec319-migration.test.sh): run twice,
-- second run 0; a recovered page's items survive; no other table
-- changes row counts.

DELETE FROM public.queue_items qi
USING public.destinations d
WHERE qi.destination_id = d.id
  AND qi.destination_id IN (
    'd831f05a-fe95-4bdd-8110-0f2171f4f694', -- Muhammad Muavia
    '338bdc20-6e49-433e-8447-98882fd0aacd', -- True American Facts
    'a4d546e4-b74e-4b0d-8ac2-bc698d3fc9b6', -- Alma Arita
    '119b1309-97ab-42dc-b3fb-0cf12fb7d58e'  -- Inflight Pilot Training
  )
  AND qi.status = 'queued'
  AND d.platform = 'facebook'
  AND d.section = 'schedule'
  AND d.status = 'error';
