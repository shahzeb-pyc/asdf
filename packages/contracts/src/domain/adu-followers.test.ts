/**
 * Spec 347 — ADU unknown followers stay unknown at the contract
 * boundary: null starting/current (Facebook gave no count) parses,
 * a real 0 stays 0, and negative garbage is rejected loud instead
 * of rendering as a follower number.
 */
import { describe, expect, it } from 'vitest';
import { AduConfigRowSchema, AduHubListRowSchema } from './adu.js';

const base = {
  id: '11111111-1111-4111-8111-111111111111',
  workspace_id: '22222222-2222-4222-8222-222222222222',
  destination_id: '33333333-3333-4333-8333-333333333333',
  source_platform: 'tiktok',
  source_username: 'someone',
  timezone: 'Asia/Karachi',
  posts_per_day: 2,
  schedule_type: 'dailyrandom',
  posting_times: [],
  status: 'active',
  sync_status: 'synced',
  followers_updated_at: null,
  display_name: null,
  created_at: '2026-12-18T00:00:00.000Z',
  updated_at: '2026-12-18T00:00:00.000Z',
};

describe('ADU follower contracts (spec 347)', () => {
  it('AduConfigRowSchema parses null starting/current as unknown', () => {
    const parsed = AduConfigRowSchema.parse({
      ...base,
      starting_followers: null,
      current_followers: null,
    });
    expect(parsed.starting_followers).toBeNull();
    expect(parsed.current_followers).toBeNull();
  });

  it('AduConfigRowSchema keeps a real 0 as 0 and rejects negatives', () => {
    const parsed = AduConfigRowSchema.parse({
      ...base,
      starting_followers: 0,
      current_followers: 0,
    });
    expect(parsed.starting_followers).toBe(0);
    expect(parsed.current_followers).toBe(0);
    expect(
      AduConfigRowSchema.safeParse({
        ...base,
        starting_followers: -1,
        current_followers: 10,
      }).success,
    ).toBe(false);
    expect(
      AduConfigRowSchema.safeParse({
        ...base,
        starting_followers: 10,
        current_followers: -1,
      }).success,
    ).toBe(false);
  });

  it('AduHubListRowSchema parses nulls and rejects negatives', () => {
    const parsed = AduHubListRowSchema.parse({
      ...base,
      starting_followers: null,
      current_followers: 500,
      total_count: 1,
    });
    expect(parsed.starting_followers).toBeNull();
    expect(parsed.current_followers).toBe(500);
    expect(
      AduHubListRowSchema.safeParse({
        ...base,
        starting_followers: null,
        current_followers: -5,
        total_count: 1,
      }).success,
    ).toBe(false);
  });
});
