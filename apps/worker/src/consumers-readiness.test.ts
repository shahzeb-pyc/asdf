/**
 * Audit BG4 remainder: evaluatePublishReadiness must defer a Facebook
 * account whose token_expires_at has passed even when its status is
 * still 'active' (refresh job missed a cycle) — never let it be
 * claimed and then fail terminally on a Graph 190.
 */
import { describe, expect, it } from 'vitest';
import {
  applyCheckpointSessionProbe,
  evaluatePublishReadiness,
} from './consumers.js';
import { resetSessionCheckThrottleForTests } from './account-session-check.js';

const DEST = {
  id: '22222222-2222-4222-a222-222222222222',
  status: 'active',
  metadata: {},
  updated_at: '2026-10-30T00:00:00.000Z',
};

const BASE_ACCOUNT = {
  id: '11111111-1111-4111-a111-111111111111',
  platform: 'facebook',
  status: 'active',
  token_expires_at: null,
};

describe('evaluatePublishReadiness (BG4)', () => {
  it('defers a facebook account with a past token_expires_at despite status active', () => {
    const account = { ...BASE_ACCOUNT, token_expires_at: '2026-01-01T00:00:00.000Z' } as never;
    const result = evaluatePublishReadiness(DEST as never, account, new Date('2026-10-30T00:00:00.000Z'));
    expect(result).not.toBeNull();
    expect(result?.code).toBe('account_not_active');
  });

  it('does not defer a facebook account with a future token_expires_at', () => {
    const account = { ...BASE_ACCOUNT, token_expires_at: '2027-01-01T00:00:00.000Z' } as never;
    expect(evaluatePublishReadiness(DEST as never, account, new Date('2026-10-30T00:00:00.000Z'))).toBeNull();
  });

  it('does not apply the date rule to non-facebook platforms', () => {
    const account = {
      ...BASE_ACCOUNT,
      platform: 'instagram',
      token_expires_at: '2026-01-01T00:00:00.000Z',
    } as never;
    expect(evaluatePublishReadiness(DEST as never, account, new Date('2026-10-30T00:00:00.000Z'))).toBeNull();
  });
});

describe('evaluatePublishReadiness (disconnected account, spec 248)', () => {
  it('defers a disconnected account with a NULL access token', () => {
    const account = {
      ...BASE_ACCOUNT,
      status: 'disconnected',
      encrypted_access_token: null,
      encrypted_refresh_token: null,
      token_expires_at: null,
    } as never;
    const result = evaluatePublishReadiness(
      DEST as never,
      account,
      new Date('2026-10-30T00:00:00.000Z')
    );
    expect(result).not.toBeNull();
    expect(result?.code).toBe('account_not_active');
  });
});

describe('evaluatePublishReadiness (3-day rate_limited anchor, 20261102160000)', () => {
  const NOW = new Date('2026-10-30T00:00:00.000Z');
  const account = { ...BASE_ACCOUNT } as never;

  it('defers a rate_limited destination whose anchor is fresh', () => {
    const dest = {
      ...DEST,
      status: 'rate_limited',
      metadata: { rate_limited_at: '2026-10-29T00:00:00.000Z' },
    } as never;
    const result = evaluatePublishReadiness(dest, account, NOW);
    expect(result).not.toBeNull();
    expect(result?.code).toBe('destination_not_active');
  });

  it('proceeds for a rate_limited destination whose anchor is 3+ days old', () => {
    const dest = {
      ...DEST,
      status: 'rate_limited',
      metadata: { rate_limited_at: '2026-10-26T00:00:00.000Z' },
    } as never;
    expect(evaluatePublishReadiness(dest, account, NOW)).toBeNull();
  });

  it('falls back to updated_at for a rate_limited destination with no anchor', () => {
    const fresh = {
      ...DEST,
      status: 'rate_limited',
      metadata: {},
      updated_at: '2026-10-29T00:00:00.000Z',
    } as never;
    expect(evaluatePublishReadiness(fresh, account, NOW)).not.toBeNull();
    const stale = {
      ...DEST,
      status: 'rate_limited',
      metadata: {},
      updated_at: '2026-10-26T00:00:00.000Z',
    } as never;
    expect(evaluatePublishReadiness(stale, account, NOW)).toBeNull();
  });

  it('fails closed on a present-but-unparseable anchor', () => {
    const dest = {
      ...DEST,
      status: 'rate_limited',
      metadata: { rate_limited_at: 'not-a-date' },
      updated_at: '2026-10-26T00:00:00.000Z',
    } as never;
    expect(evaluatePublishReadiness(dest, account, NOW)).not.toBeNull();
  });
});

describe('evaluatePublishReadiness (spec 360 parked page_not_accessible)', () => {
  const NOW2 = new Date('2026-10-30T00:00:00.000Z');
  const account = { ...BASE_ACCOUNT } as never;

  it('defers a fresh parked deactivated page (cannot be claimed/published)', () => {
    const dest = {
      ...DEST,
      status: 'rate_limited',
      metadata: {
        fb_status: 'page_not_accessible',
        rate_limited_at: '2026-10-29T00:00:00.000Z',
      },
    } as never;
    const result = evaluatePublishReadiness(dest, account, NOW2);
    expect(result).not.toBeNull();
    expect(result?.code).toBe('destination_not_active');
  });

  it('proceeds once the park is 3+ days old (the re-probe)', () => {
    const dest = {
      ...DEST,
      status: 'rate_limited',
      metadata: {
        fb_status: 'page_not_accessible',
        rate_limited_at: '2026-10-26T00:00:00.000Z',
      },
    } as never;
    expect(evaluatePublishReadiness(dest, account, NOW2)).toBeNull();
  });
});

// Spec 361 — Session expired accounts hold their queue, and a
// checkpoint publish failure probes the session immediately.
describe('spec 361 session check', () => {
  it('expired account defers even when the rate-limit window elapsed', () => {
    const dest = {
      ...DEST,
      status: 'rate_limited',
      metadata: { rate_limited_at: '2026-10-20T00:00:00.000Z' },
    } as never;
    const account = { ...BASE_ACCOUNT, status: 'expired' } as never;
    const result = evaluatePublishReadiness(
      dest,
      account,
      new Date('2026-10-30T00:00:00.000Z')
    );
    expect(result?.code).toBe('account_not_active');
  });

  const checkpointOutcome = {
    status: 'failed',
    error: {
      kind: 'permanent',
      code: '190',
      subcode: '459',
      message: 'checkpoint',
    },
    targetDestinationStatus: 'error',
    targetDestinationFbStatus: 'checkpoint',
  } as never;

  function probeFetch(status: number, body: unknown) {
    let calls = 0;
    const fetchImpl = (async () => {
      calls += 1;
      return {
        ok: status >= 200 && status < 300,
        status,
        json: async () => body,
      } as Response;
    }) as never;
    return { fetchImpl, calls: () => calls };
  }

  it('checkpoint + dead session settles account expired', async () => {
    resetSessionCheckThrottleForTests();
    const { fetchImpl, calls } = probeFetch(400, {
      error: { code: 190, error_subcode: 459, message: 'checkpoint' },
    });
    const out = await applyCheckpointSessionProbe(
      checkpointOutcome,
      'acct-361-a',
      'fb-a',
      'tok',
      { fetchImpl }
    );
    expect(calls()).toBe(1);
    expect(out.targetAccountStatus).toBe('expired');
    expect(out.targetDestinationFbStatus).toBe('checkpoint');
  });

  it('checkpoint + alive session leaves outcome page-only', async () => {
    resetSessionCheckThrottleForTests();
    const { fetchImpl } = probeFetch(200, { data: [] });
    const out = await applyCheckpointSessionProbe(
      checkpointOutcome,
      'acct-361-b',
      'fb-b',
      'tok',
      { fetchImpl }
    );
    expect(out.targetAccountStatus).toBeUndefined();
  });

  it('page-restricted failure never probes the account', async () => {
    resetSessionCheckThrottleForTests();
    const { fetchImpl, calls } = probeFetch(400, {
      error: { code: 190, error_subcode: 459, message: 'checkpoint' },
    });
    const restricted = {
      status: 'failed',
      error: {
        kind: 'retryable',
        code: '368',
        subcode: '1404112',
        message: 'restricted',
      },
    } as never;
    const out = await applyCheckpointSessionProbe(
      restricted,
      'acct-361-c',
      'fb-c',
      'tok',
      { fetchImpl }
    );
    expect(calls()).toBe(0);
    expect(out.targetAccountStatus).toBeUndefined();
  });
});
