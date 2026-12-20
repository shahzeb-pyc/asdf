/**
 * Slot-claim tick (publisher-driven posting times), spec 353 batch
 * shape.
 *
 * The bug these tests pin: the old tick listed every active slot
 * globally (silently truncated by PostgREST's row cap) and awaited
 * one claim RPC per due slot sequentially inside a 5-minute window,
 * claiming 1–2/min against ~10/min due while unreached slots
 * expired silently. The tick must now claim through ONE batch RPC
 * per round (no slot list, no per-slot calls), drain a live-scale
 * backlog in a handful of rounds, pass the widened 30-minute
 * window, and raise a loud error when a backlog exceeds one tick.
 * Due-window, format-fitting, entitlement, and one-per-slot-per-day
 * semantics live in the RPCs and are proven by the migration rig
 * (supabase/migrations/tests/spec353-schedule-slot-batch-claim-migration.test.sh).
 */
import { describe, expect, it, vi } from 'vitest';
import {
  runSlotClaimTick,
  SLOT_CLAIM_BATCH_LIMIT,
  SLOT_CLAIM_MAX_ROUNDS,
  SLOT_CLAIM_WINDOW_MINUTES,
} from './slot-claim.js';

interface FakeQueue {
  sent: unknown[][];
  sendBatch: (messages: Iterable<{ body: unknown }>) => Promise<unknown>;
}

function fakeQueue(): FakeQueue {
  const sent: unknown[][] = [];
  return {
    sent,
    sendBatch: async (messages) => {
      sent.push([...messages].map((m) => m.body));
      return undefined;
    },
  };
}

const NOW = new Date('2026-12-20T05:03:00.000Z');

function claimedRow(n: number, dueTotal: number) {
  return {
    // UUID-shaped: the queue message schema rejects anything else,
    // exactly like production rows.
    id: `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`,
    kind: 'image',
    platform_format: 'image',
    destination_id: `dest-${n}`,
    due_slot_count: dueTotal,
  };
}

describe('runSlotClaimTick (batch)', () => {
  it('claims through one batch RPC: no slot list, no per-slot calls, 30-minute window, schedule section', async () => {
    const fast = fakeQueue();
    const heavy = fakeQueue();
    const calls: Array<{ fn: string; args: Record<string, unknown> | undefined }> = [];
    const db = {
      rpc: vi.fn(async (fn: string, args?: Record<string, unknown>) => {
        calls.push({ fn, args });
        if (fn !== 'claim_due_posting_slot_items') {
          return { data: null, error: new Error(`unexpected rpc ${fn}`) };
        }
        if (calls.length > 1) return { data: [], error: null };
        return {
          data: [
            {
              id: '11111111-1111-4111-a111-111111111111',
              kind: 'video',
              platform_format: 'reel',
              destination_id: 'dest-1',
              due_slot_count: 7,
            },
          ],
          error: null,
        };
      }),
    };

    const result = await runSlotClaimTick({
      db: db as never,
      queues: { fast: fast as never, heavy: heavy as never },
      now: NOW,
    });

    // Round 1 claims, round 2 confirms nothing else can claim
    // (further due slots of the same page claim on later rounds).
    expect(calls).toHaveLength(2);
    expect(calls[0]!.fn).toBe('claim_due_posting_slot_items');
    expect(calls[0]!.args).toEqual({
      p_now: NOW.toISOString(),
      p_window_minutes: 30,
      p_section: 'schedule',
      p_limit: SLOT_CLAIM_BATCH_LIMIT,
    });
    expect(SLOT_CLAIM_WINDOW_MINUTES).toBe(30);
    expect(result.claimed).toBe(1);
    expect(result.dueSlots).toBe(7);
    expect(result.rounds).toBe(2);
    // A reel routes heavy (byte-streaming platform format).
    expect(heavy.sent.flat()).toHaveLength(1);
    expect(fast.sent.flat()).toHaveLength(0);
  });

  it('drains a live-scale backlog in batch rounds and enqueues every claim', async () => {
    const fast = fakeQueue();
    const heavy = fakeQueue();
    // 1,250 due-and-claimable slots — over 100x the ~10/min due rate
    // at slot hour, and more than the old tick's truncated slot
    // list could even see. The fake RPC honours p_limit exactly
    // like the real one: full rounds until the remainder.
    let remaining = 1250;
    let nextId = 0;
    let rpcCalls = 0;
    const db = {
      rpc: vi.fn(async (fn: string, args?: Record<string, unknown>) => {
        expect(fn).toBe('claim_due_posting_slot_items');
        rpcCalls += 1;
        const limit = Number(args?.p_limit);
        const take = Math.min(limit, remaining);
        remaining -= take;
        const rows = Array.from({ length: take }, () =>
          claimedRow(nextId++, 1250)
        );
        return { data: rows, error: null };
      }),
    };

    const result = await runSlotClaimTick({
      db: db as never,
      queues: { fast: fast as never, heavy: heavy as never },
      now: NOW,
    });

    expect(result.claimed).toBe(1250);
    expect(result.dueSlots).toBe(1250);
    // 1,000 + 250 + a confirming empty round = 3 batch calls,
    // not 1,250 sequential per-slot calls.
    expect(rpcCalls).toBe(3);
    expect(result.rounds).toBe(3);
    expect(fast.sent.flat()).toHaveLength(1250);
    // No duplicate enqueue: every claimed id enqueued exactly once.
    const enqueuedIds = (fast.sent.flat() as Array<{ itemId: string }>).map(
      (m) => m.itemId
    );
    expect(new Set(enqueuedIds).size).toBe(1250);
  });

  it('raises a loud backlog error when rounds exhaust on a full round, without dropping the claims it made', async () => {
    const fast = fakeQueue();
    const heavy = fakeQueue();
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    let nextId = 0;
    const db = {
      rpc: vi.fn(async (_fn: string, args?: Record<string, unknown>) => {
        const limit = Number(args?.p_limit);
        // Endless due backlog: every round returns a full limit.
        return {
          data: Array.from({ length: limit }, () =>
            claimedRow(nextId++, 99999)
          ),
          error: null,
        };
      }),
    };

    try {
      const result = await runSlotClaimTick({
        db: db as never,
        queues: { fast: fast as never, heavy: heavy as never },
        now: NOW,
      });

      expect(result.rounds).toBe(SLOT_CLAIM_MAX_ROUNDS);
      expect(result.claimed).toBe(
        SLOT_CLAIM_MAX_ROUNDS * SLOT_CLAIM_BATCH_LIMIT
      );
      expect(fast.sent.flat()).toHaveLength(result.claimed);
      expect(errSpy).toHaveBeenCalledWith(
        expect.stringContaining('slot claim backlog')
      );
    } finally {
      errSpy.mockRestore();
    }
  });

  it('claims nothing and stops after one round when nothing is due', async () => {
    const fast = fakeQueue();
    const heavy = fakeQueue();
    const db = {
      rpc: vi.fn(async () => ({ data: [], error: null })),
    };

    const result = await runSlotClaimTick({
      db: db as never,
      queues: { fast: fast as never, heavy: heavy as never },
      now: NOW,
    });

    expect(result.claimed).toBe(0);
    expect(result.rounds).toBe(1);
    expect(db.rpc).toHaveBeenCalledTimes(1);
    expect(fast.sent.flat()).toHaveLength(0);
    expect(heavy.sent.flat()).toHaveLength(0);
  });

  it('throws when the batch RPC errors (tick fails loud, heartbeat reports it)', async () => {
    const db = {
      rpc: vi.fn(async () => ({ data: null, error: new Error('batch boom') })),
    };

    await expect(
      runSlotClaimTick({
        db: db as never,
        queues: { fast: fakeQueue() as never, heavy: fakeQueue() as never },
        now: NOW,
      })
    ).rejects.toThrow('batch boom');
  });

  it('throws on a non-array batch payload instead of silently claiming nothing', async () => {
    const db = {
      rpc: vi.fn(async () => ({ data: { not: 'an array' }, error: null })),
    };

    await expect(
      runSlotClaimTick({
        db: db as never,
        queues: { fast: fakeQueue() as never, heavy: fakeQueue() as never },
        now: NOW,
      })
    ).rejects.toThrow('non-array');
  });

  it('throws when the claimed lane has no queue binding', async () => {
    let calls = 0;
    const db = {
      rpc: vi.fn(async () => {
        calls += 1;
        if (calls > 1) return { data: [], error: null };
        return {
        data: [
          {
            id: '44444444-4444-4444-a444-444444444444',
            kind: 'text',
            platform_format: 'text',
            destination_id: 'dest-1',
            due_slot_count: 1,
          },
        ],
        error: null,
        };
      }),
    };

    // Text routes to the fast lane, which is deliberately unbound.
    await expect(
      runSlotClaimTick({
        db: db as never,
        queues: { fast: undefined as never, heavy: fakeQueue() as never },
        now: NOW,
      })
    ).rejects.toThrow('not configured');
  });
});
