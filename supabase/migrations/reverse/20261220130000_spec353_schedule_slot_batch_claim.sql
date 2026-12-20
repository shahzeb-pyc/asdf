-- Reverse of spec 353 (20261220130000_spec353_schedule_slot_batch_claim):
-- drops the batch claim function. Rolling back also requires the
-- worker rollback to the list + per-slot tick (the old
-- list_active_facebook_posting_slots and claim_posting_slot_item
-- functions were kept for exactly that); dropping this function
-- while the batch worker is deployed makes every slot tick fail
-- loud until the worker rolls back.

DROP FUNCTION IF EXISTS public.claim_due_posting_slot_items(TIMESTAMPTZ, INT, TEXT, INT);
