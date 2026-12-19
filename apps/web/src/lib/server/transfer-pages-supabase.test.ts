/**
 * Spec 350 — the production (Supabase/PostgREST) path of the transfer
 * service. The legacy pg path is covered in transfer-pages.test.ts;
 * production runs this one, so it gets its own behavioural tests with
 * a chainable fake client.
 */
import { beforeAll, describe, expect, it } from 'vitest';
import { encryptToken } from '@fbuploadpro/contracts';
import type { SupabaseClient } from '@supabase/supabase-js';
import {
  transferAccountPages,
  transferSinglePage,
  TransferHttpError,
  type TransferContext,
} from './transfer-pages';

const KEY = 'a'.repeat(64);
const WS = '22222222-2222-4222-8222-222222222222';
const SRC = '33333333-3333-4333-8333-333333333333';
const TGT = '44444444-4444-4444-8444-444444444444';
const USER = '11111111-1111-4111-a111-111111111111';
const DEST1 = 'a0000000-0000-4000-8000-000000000001';
const DEST2 = 'a0000000-0000-4000-8000-000000000002';

let encryptedTargetToken = '';
beforeAll(async () => {
  encryptedTargetToken = await encryptToken('target-user-token', KEY);
});

interface FakeState {
  accounts: Array<Record<string, unknown>>;
  copies: Array<Record<string, unknown>>;
  queueRows: Array<Record<string, unknown>>;
  configs: Array<Record<string, unknown>>;
  jobs: Array<Record<string, unknown>>;
  rpcCalls: Array<Record<string, unknown>>;
  rpcReason: string;
  tableErrors: Record<string, string>;
  rpcError: string | null;
}

function copyRow(overrides: Record<string, unknown> = {}) {
  return {
    id: DEST1,
    account_id: SRC,
    external_destination_id: '1001',
    section: 'schedule',
    name: 'Demo Page',
    avatar_url: null,
    status: 'error',
    metadata: { fb_status: 'checkpoint', starting_followers: 100 },
    workspace_id: WS,
    platform: 'facebook',
    ...overrides,
  };
}

function baseState(overrides: Partial<FakeState> = {}): FakeState {
  return {
    accounts: [
      {
        id: SRC,
        workspace_id: WS,
        platform: 'facebook',
        display_name: 'Source Account',
        status: 'active',
        encrypted_access_token: 'enc-src',
      },
      {
        id: TGT,
        workspace_id: WS,
        platform: 'facebook',
        display_name: 'Target Account',
        status: 'active',
        encrypted_access_token: '',
      },
    ],
    copies: [copyRow()],
    queueRows: [],
    configs: [],
    jobs: [],
    rpcCalls: [],
    rpcReason: 'transferred',
    tableErrors: {},
    rpcError: null,
    ...overrides,
  };
}

type Filter = { column: string; op: 'eq' | 'in'; value: unknown };

function applyFilters(
  rows: Array<Record<string, unknown>>,
  filters: Filter[]
): Array<Record<string, unknown>> {
  return rows.filter((row) =>
    filters.every((filter) =>
      filter.op === 'eq'
        ? row[filter.column] === filter.value
        : Array.isArray(filter.value) &&
          filter.value.includes(row[filter.column])
    )
  );
}

function fakeSupabase(state: FakeState): SupabaseClient {
  const tables: Record<string, Array<Record<string, unknown>>> = {
    social_accounts: state.accounts,
    destinations: state.copies,
    queue_items: state.queueRows,
    adu_configs: state.configs,
    adu_posting_jobs: state.jobs,
  };
  const client = {
    from(table: string) {
      const filters: Filter[] = [];
      const builder: Record<string, unknown> = {};
      const result = () => {
        const error = state.tableErrors[table];
        if (error) return { data: null, error: { message: error } };
        return {
          data: applyFilters(tables[table] ?? [], filters),
          error: null,
        };
      };
      builder['select'] = () => builder;
      builder['eq'] = (column: string, value: unknown) => {
        filters.push({ column, op: 'eq', value });
        return builder;
      };
      builder['in'] = (column: string, value: unknown) => {
        filters.push({ column, op: 'in', value });
        return builder;
      };
      builder['order'] = () => builder;
      builder['range'] = () => builder;
      builder['maybeSingle'] = async () => {
        const { data, error } = result();
        return { data: data?.[0] ?? null, error };
      };
      builder['then'] = (
        resolve: (value: unknown) => unknown,
        reject?: (reason: unknown) => unknown
      ) => Promise.resolve(result()).then(resolve, reject);
      return builder;
    },
    rpc: async (_name: string, args: Record<string, unknown>) => {
      state.rpcCalls.push(args);
      if (state.rpcError) {
        return { data: null, error: { message: state.rpcError } };
      }
      return {
        data: [
          {
            reason: state.rpcReason,
            destination_ids:
              state.rpcReason === 'transferred' ? [DEST1] : [],
            sections: ['schedule'],
          },
        ],
        error: null,
      };
    },
  };
  return client as unknown as SupabaseClient;
}

function ctx(
  state: FakeState,
  deps: TransferContext['deps'] = {}
): TransferContext {
  state.accounts[1]!['encrypted_access_token'] = encryptedTargetToken;
  return {
    client: fakeSupabase(state),
    workspaceId: WS,
    actorUserId: USER,
    actorRole: 'user',
    deps: {
      encryptionKey: () => KEY,
      fetchGraphPages: async () => ({
        pages: [
          {
            id: '1001',
            name: 'Demo Page',
            category: 'News',
            tasks: ['CREATE_CONTENT'],
            access_token: 'page-token',
            followers_count: 900,
            picture: { data: { url: 'https://example.com/p.jpg' } },
          },
        ],
        truncated: false,
        partial: false,
      }),
      getBillingClient: () => null,
      ...deps,
    },
  };
}

describe('transfer-pages service, Supabase path (spec 350)', () => {
  it('transfers a single page through PostgREST + RPC', async () => {
    const state = baseState();
    const { result } = await transferSinglePage(ctx(state), {
      destinationId: DEST1,
      targetAccountId: TGT,
      idempotencyKey: 'sb-1',
    });
    expect(result.reason).toBe('transferred');
    expect(state.rpcCalls).toHaveLength(1);
    expect(state.rpcCalls[0]?.['p_target_account_id']).toBe(TGT);
  });

  it('bulk-transfers every page on the source account, per-page results', async () => {
    const state = baseState({
      copies: [
        copyRow(),
        copyRow({
          id: DEST2,
          external_destination_id: '2002',
          name: 'Second Page',
          section: 'adu',
        }),
      ],
    });
    const { results } = await transferAccountPages(ctx(state), {
      sourceAccountId: SRC,
      targetAccountId: TGT,
      idempotencyKey: 'sb-2',
    });
    expect(results.map((r) => r.reason)).toEqual([
      'transferred',
      'not_on_target_account',
    ]);
  });

  it('refuses while a queue publish is in flight (Supabase check)', async () => {
    const state = baseState({
      queueRows: [{ destination_id: DEST1, status: 'publishing' }],
    });
    const { result } = await transferSinglePage(ctx(state), {
      destinationId: DEST1,
      targetAccountId: TGT,
      idempotencyKey: 'sb-3',
    });
    expect(result.reason).toBe('publishing_in_flight');
    expect(state.rpcCalls).toHaveLength(0);
  });

  it('refuses while an ADU job is in flight (Supabase check)', async () => {
    const state = baseState({
      copies: [copyRow({ section: 'adu' })],
      configs: [{ id: 'cfg-1', destination_id: DEST1 }],
      jobs: [{ config_id: 'cfg-1', status: 'publishing' }],
    });
    const { result } = await transferSinglePage(ctx(state), {
      destinationId: DEST1,
      targetAccountId: TGT,
      idempotencyKey: 'sb-4',
    });
    expect(result.reason).toBe('publishing_in_flight');
    expect(state.rpcCalls).toHaveLength(0);
  });

  it('fails loud when the account lookup errors', async () => {
    const state = baseState({
      tableErrors: { social_accounts: 'connection reset' },
    });
    await expect(
      transferSinglePage(ctx(state), {
        destinationId: DEST1,
        targetAccountId: TGT,
        idempotencyKey: 'sb-5',
      })
    ).rejects.toThrow('Failed to load account');
  });

  it('fails loud when the RPC errors', async () => {
    const state = baseState({ rpcError: 'deadlock detected' });
    await expect(
      transferSinglePage(ctx(state), {
        destinationId: DEST1,
        targetAccountId: TGT,
        idempotencyKey: 'sb-6',
      })
    ).rejects.toThrow('Failed to transfer page');
  });

  it('404s an unknown destination and an unknown target', async () => {
    const state = baseState();
    await expect(
      transferSinglePage(ctx(state), {
        destinationId: 'a0000000-0000-4000-8000-000000000099',
        targetAccountId: TGT,
        idempotencyKey: 'sb-7',
      })
    ).rejects.toBeInstanceOf(TransferHttpError);
    await expect(
      transferSinglePage(ctx(state), {
        destinationId: DEST1,
        targetAccountId: '44444444-4444-4444-8444-444444444499',
        idempotencyKey: 'sb-8',
      })
    ).rejects.toBeInstanceOf(TransferHttpError);
  });

  it('bulk with no pages returns an empty result list', async () => {
    const state = baseState({ copies: [] });
    const { results } = await transferAccountPages(ctx(state), {
      sourceAccountId: SRC,
      targetAccountId: TGT,
      idempotencyKey: 'sb-9',
    });
    expect(results).toEqual([]);
  });
});
