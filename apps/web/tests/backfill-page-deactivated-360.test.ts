import { describe, expect, it } from 'vitest';

import * as backfill from '../scripts/backfill-page-deactivated-360.mjs';

const { planAccountRestore, clearedMetadata, parkedMetadata, DEACTIVATED_MESSAGE } =
  backfill as unknown as {
    planAccountRestore: (input: Record<string, unknown>) => Record<string, unknown>;
    clearedMetadata: (m: Record<string, unknown>) => Record<string, unknown>;
    parkedMetadata: (
      m: Record<string, unknown>,
      flipAt: string | null
    ) => Record<string, unknown>;
    DEACTIVATED_MESSAGE: string;
  };

const dest = (over: Record<string, unknown>) => ({
  id: 'd1',
  external_destination_id: '111',
  status: 'error',
  metadata: { fb_status: 'invalid_token' },
  ...over,
});

describe('backfill-page-deactivated-360 planner (spec 360)', () => {
  it('restores account + healthy siblings, parks the dead page, leaves unproven alone', () => {
    const plan = planAccountRestore({
      account: { id: 'a1', status: 'expired' },
      destinations: [
        dest({ id: 'dead', external_destination_id: '849' }),
        dest({ id: 'sib1', external_destination_id: '201' }),
        dest({ id: 'sib2', external_destination_id: '202' }),
        dest({ id: 'gone', external_destination_id: '203' }),
        dest({ id: 'paused', external_destination_id: '204', status: 'disconnected' }),
        dest({ id: 'fine', external_destination_id: '205', status: 'active', metadata: {} }),
      ],
      aduConfigs: [
        { id: 'c-dead', destination_id: 'dead', status: 'invalid_token' },
        { id: 'c-sib', destination_id: 'sib1', status: 'invalid_token' },
        { id: 'c-gone', destination_id: 'gone', status: 'invalid_token' },
      ],
      deadExternalIds: new Set(['849']),
      healthyExternalIds: new Set(['201', '202', '204', '205']),
      flipAtByExternalId: new Map([['849', '2026-12-20T10:13:00.000Z']]),
    });
    expect(plan.restoreAccount).toBe(true);
    expect(plan.restoreDestinations).toEqual(['sib1', 'sib2']);
    expect(plan.parkDestinations).toEqual([
      { id: 'dead', flipAt: '2026-12-20T10:13:00.000Z' },
    ]);
    expect(plan.unprovenDestinations).toEqual(['gone']);
    expect(plan.restoreConfigs).toEqual(['c-sib']);
    expect(plan.parkConfigs).toEqual([
      { id: 'c-dead', flipAt: '2026-12-20T10:13:00.000Z' },
    ]);
  });

  it('already-restored rows are skipped (idempotent re-run)', () => {
    const plan = planAccountRestore({
      account: { id: 'a1', status: 'active' },
      destinations: [
        dest({
          id: 'dead',
          external_destination_id: '849',
          status: 'rate_limited',
          metadata: { fb_status: 'page_not_accessible' },
        }),
        dest({ id: 'sib', external_destination_id: '201', status: 'active', metadata: {} }),
      ],
      aduConfigs: [{ id: 'c', destination_id: 'dead', status: 'page_not_accessible' }],
      deadExternalIds: new Set(['849']),
      healthyExternalIds: new Set(['201']),
      flipAtByExternalId: new Map(),
    });
    expect(plan.restoreAccount).toBe(false);
    expect(plan.restoreDestinations).toEqual([]);
    expect(plan.parkDestinations).toEqual([]);
    expect(plan.restoreConfigs).toEqual([]);
    expect(plan.parkConfigs).toEqual([]);
  });

  it('metadata helpers strip/park exactly the marker + anchor', () => {
    expect(
      clearedMetadata({ fb_status: 'invalid_token', rate_limited_at: 'x', category: 'News' })
    ).toEqual({ category: 'News' });
    expect(parkedMetadata({ category: 'News' }, '2026-12-20T10:13:00.000Z')).toEqual({
      category: 'News',
      fb_status: 'page_not_accessible',
      rate_limited_at: '2026-12-20T10:13:00.000Z',
    });
    expect(DEACTIVATED_MESSAGE).toBe(
      'This Page access token belongs to a Page that is not accessible'
    );
  });
});
