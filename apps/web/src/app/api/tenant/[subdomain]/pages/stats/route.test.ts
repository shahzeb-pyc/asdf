/**
 * Schedule hub stats endpoint (spec 321).
 *
 * GET …/pages/stats returns the four workspace-global hub numbers
 * from `getScheduleHubStats`: the SQL path runs the aggregate
 * inline, the Supabase path calls the `schedule_hub_stats` RPC.
 * A missing RPC (the migration not applied yet) answers zeros with
 * `migrationMissing: true` — the ADU migration-missing path — while
 * a non-missing RPC failure fails loud with a 500. These tests drive the
 * exported `handleScheduleHubStats` seam with fake clients.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { NextRequest } from 'next/server';

const mocks = vi.hoisted(() => ({
  resolveWorkspaceIdFromSession: vi.fn(),
}));

vi.mock('@fbuploadpro/contracts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@fbuploadpro/contracts')>();
  return {
    ...actual,
    getSessionSecret: () => 'test-secret',
    verifySessionToken: vi.fn(async () => ({
      userId: 'user-1',
      role: 'admin',
      subdomain: 'acme',
      status: 'active',
    })),
    canAccessTenant: () => ({ allowed: true }),
  };
});
vi.mock('@/lib/auth/clients', () => ({
  getSupabaseAdminClient: vi.fn(() => null),
}));
vi.mock('@/lib/server-analytics', () => ({
  logServerError: vi.fn(),
}));
vi.mock('@/lib/server/workspace-resolver', () => ({
  resolveWorkspaceIdFromSession: mocks.resolveWorkspaceIdFromSession,
}));

import { handleScheduleHubStats } from './route';

const WORKSPACE_ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';

function request(): NextRequest {
  return new NextRequest('http://localhost/api/tenant/acme/pages/stats', {
    headers: { cookie: 'fbup_session=test-session' },
  });
}

function fakeStatsSqlDb() {
  const calls: Array<{ sql: string; params: unknown[] }> = [];
  const query = vi.fn(async (sql: string, params: unknown[] = []) => {
    calls.push({ sql, params });
    if (sql.includes('total_pages'))
      return [
        {
          total_pages: 7,
          active_pages: 4,
          followers_gained: 500,
          total_followers: 3000,
        },
      ];
    return [];
  });
  return { query, calls };
}

function fakeStatsSupabaseDb(result: { data: unknown; error: unknown }) {
  const rpc = vi.fn(async () => result);
  const from = vi.fn(() => {
    throw new Error('from must not be called on the stats path');
  });
  return { from, rpc };
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.resolveWorkspaceIdFromSession.mockResolvedValue(WORKSPACE_ID);
});

describe('handleScheduleHubStats (spec 321)', () => {
  it('SQL path: returns the four stats from the aggregate, migration present', async () => {
    const db = fakeStatsSqlDb();
    const res = await handleScheduleHubStats(request(), 'acme', db as never);
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      stats: {
        totalPages: number;
        activePages: number;
        followersGained: number;
        totalFollowers: number;
      };
      migrationMissing?: boolean;
    };
    expect(body.stats).toEqual({
      totalPages: 7,
      activePages: 4,
      followersGained: 500,
      totalFollowers: 3000,
    });
    expect(body.migrationMissing).toBe(false);
    const aggregate = db.calls.find((c) => c.sql.includes('total_pages'));
    expect(aggregate).toBeDefined();
    expect(aggregate?.params).toEqual([WORKSPACE_ID]);
    expect(aggregate?.sql).toContain("d.platform = 'facebook'");
    expect(aggregate?.sql).toContain("d.section = 'schedule'");
    // Spec 321 (SEND BACK fix): the Active stat counts a STALE
    // rate-limited page as active and excludes a FRESH one — the
    // same rule as the list's Active tab and the RPC. The pin
    // fails on the inverted filter (fresh counted as active):
    // the old SQL had `AND (…fresh predicate…)` with no NOT.
    // Spec 360: parked page_not_accessible joins the same stale rule.
    expect(aggregate?.sql).toContain(
      "IN ('fb_rate_limited', 'page_restricted', 'page_not_accessible') AND d.status = 'rate_limited' AND NOT ("
    );
    expect(aggregate?.sql).toContain('rate_limited_at');
    expect(aggregate?.sql).toContain("interval '3 days'");
  });

  it('Supabase path: calls the schedule_hub_stats RPC with the workspace id', async () => {
    const db = fakeStatsSupabaseDb({
      data: [
        {
          total_pages: 7,
          active_pages: 4,
          followers_gained: 500,
          total_followers: 3000,
        },
      ],
      error: null,
    });
    const res = await handleScheduleHubStats(request(), 'acme', db as never);
    expect(res.status).toBe(200);
    expect(db.rpc).toHaveBeenCalledWith('schedule_hub_stats', {
      p_workspace_id: WORKSPACE_ID,
    });
    const body = (await res.json()) as {
      stats: { totalPages: number };
      migrationMissing?: boolean;
    };
    expect(body.stats.totalPages).toBe(7);
    expect(body.migrationMissing).toBe(false);
  });

  it('Supabase path: a missing RPC answers zeros with migrationMissing: true', async () => {
    const db = fakeStatsSupabaseDb({
      data: null,
      error: { code: 'PGRST202', message: 'Could not find the function' },
    });
    const res = await handleScheduleHubStats(request(), 'acme', db as never);
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      stats: {
        totalPages: number;
        activePages: number;
        followersGained: number;
        totalFollowers: number;
      };
      migrationMissing?: boolean;
    };
    expect(body.stats).toEqual({
      totalPages: 0,
      activePages: 0,
      followersGained: 0,
      totalFollowers: 0,
    });
    expect(body.migrationMissing).toBe(true);
  });

  it('Supabase path: a non-missing RPC failure fails loud with a 500', async () => {
    const db = fakeStatsSupabaseDb({
      data: null,
      error: { code: '500', message: 'boom' },
    });
    const res = await handleScheduleHubStats(request(), 'acme', db as never);
    expect(res.status).toBe(500);
  });
});
