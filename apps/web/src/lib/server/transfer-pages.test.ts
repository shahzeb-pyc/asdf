import { beforeAll, describe, expect, it, vi } from 'vitest';
import { encryptToken, type DatabaseClient } from '@fbuploadpro/contracts';
import {
  transferAccountPages,
  transferSinglePage,
  TransferHttpError,
  type TransferContext,
} from './transfer-pages';

const KEY = 'a'.repeat(64);
const WS = '22222222-2222-4222-8222-222222222222';
const OTHER_WS = '99999999-9999-4999-8999-999999999999';
const SRC = '33333333-3333-4333-8333-333333333333';
const OTHER = '55555555-5555-4555-8555-555555555555';
const TGT = '44444444-4444-4444-8444-444444444444';
const USER = '11111111-1111-4111-a111-111111111111';
const DEST1 = 'a0000000-0000-4000-8000-000000000001';

let encryptedTargetToken = '';

beforeAll(async () => {
  encryptedTargetToken = await encryptToken('target-user-token', KEY);
});

interface FakeState {
  accounts: Array<Record<string, unknown>>;
  copies: Array<Record<string, unknown>>;
  rpcCalls: Array<Record<string, unknown>>;
  rpcReason: string;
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
    ...overrides,
  };
}

function fakeClient(state: FakeState): DatabaseClient {
  return {
    query: async (sql: string, params: unknown[] = []) => {
      if (sql.includes('FROM social_accounts')) {
        const [id, workspaceId] = params as [string, string];
        return state.accounts.filter(
          (a) => a['id'] === id && a['workspace_id'] === workspaceId
        );
      }
      if (sql.includes('transfer_destination_page')) {
        state.rpcCalls.push({
          workspaceId: params[0],
          externalPageId: params[1],
          targetAccountId: params[2],
          idempotencyKey: params[4],
          page: JSON.parse(params[5] as string),
        });
        return [
          {
            reason: state.rpcReason,
            destination_ids:
              state.rpcReason === 'transferred' ? [DEST1] : [],
            sections: ['schedule'],
          },
        ];
      }
      if (sql.includes('queue_items') || sql.includes('adu_posting_jobs')) {
        return [];
      }
      if (sql.includes('DISTINCT external_destination_id')) {
        const [workspaceId, accountId] = params as [string, string];
        const ids = [
          ...new Set(
            state.copies
              .filter(
                (c) =>
                  c['workspace_id'] === workspaceId &&
                  c['account_id'] === accountId
              )
              .map((c) => c['external_destination_id'] as string)
          ),
        ].sort();
        return ids.map((id) => ({ external_destination_id: id }));
      }
      if (sql.includes('external_destination_id = ANY')) {
        const [workspaceId, externalIds] = params as [string, string[]];
        return state.copies.filter(
          (c) =>
            c['workspace_id'] === workspaceId &&
            externalIds.includes(c['external_destination_id'] as string)
        );
      }
      if (sql.includes('SELECT external_destination_id FROM destinations')) {
        const [id, workspaceId] = params as [string, string];
        return state.copies
          .filter(
            (c) => c['id'] === id && c['workspace_id'] === workspaceId
          )
          .map((c) => ({
            external_destination_id: c['external_destination_id'],
          }));
      }
      throw new Error(`Unexpected SQL in fake: ${sql.slice(0, 80)}`);
    },
  } as unknown as DatabaseClient;
}

function baseState(overrides: Partial<FakeState> = {}): FakeState {
  return {
    accounts: [
      {
        id: SRC,
        workspace_id: WS,
        display_name: 'Source Account',
        status: 'active',
        encrypted_access_token: 'cipher-src',
      },
      {
        id: TGT,
        workspace_id: WS,
        display_name: 'Target Account',
        status: 'active',
        encrypted_access_token: encryptedTargetToken,
      },
    ],
    copies: [copyRow()],
    rpcCalls: [],
    rpcReason: 'transferred',
    ...overrides,
  };
}

function ctx(
  state: FakeState,
  deps: TransferContext['deps'] = {},
  workspaceId = WS
): TransferContext {
  return {
    client: fakeClient(state),
    workspaceId,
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

describe('transfer-pages service (spec 350)', () => {
  it('transfers a page after Graph verification, encrypting the page token', async () => {
    const state = baseState();
    const { result, target } = await transferSinglePage(ctx(state), {
      destinationId: DEST1,
      targetAccountId: TGT,
      idempotencyKey: 'key-single-1',
    });
    expect(result.reason).toBe('transferred');
    expect(target.displayName).toBe('Target Account');
    expect(state.rpcCalls).toHaveLength(1);
    const page = state.rpcCalls[0]?.['page'] as Record<string, unknown>;
    expect(page['encryptedPageToken']).not.toContain('page-token');
    expect(page['currentFollowers']).toBe(900);
    expect(page['tasks']).toEqual(['CREATE_CONTENT']);
  });

  it('refuses a page that is not on the target account', async () => {
    const state = baseState();
    const { result } = await transferSinglePage(
      ctx(state, {
        fetchGraphPages: async () => ({
          pages: [],
          truncated: false,
          partial: false,
        }),
      }),
      { destinationId: DEST1, targetAccountId: TGT, idempotencyKey: 'key-x1' }
    );
    expect(result.reason).toBe('not_on_target_account');
    expect(state.rpcCalls).toHaveLength(0);
  });

  it('never calls a truncated Graph list "not on target"', async () => {
    const state = baseState();
    const { result } = await transferSinglePage(
      ctx(state, {
        fetchGraphPages: async () => ({
          pages: [],
          truncated: true,
          truncationReason: 'page_limit' as const,
          partial: false,
        }),
      }),
      { destinationId: DEST1, targetAccountId: TGT, idempotencyKey: 'key-x2' }
    );
    expect(result.reason).toBe('verification_incomplete');
  });

  it('refuses tokenless and insufficient-task pages', async () => {
    const state = baseState();
    const tokenless = await transferSinglePage(
      ctx(state, {
        fetchGraphPages: async () => ({
          pages: [{ id: '1001', name: 'Demo Page', tasks: ['MANAGE'] }],
          truncated: false,
          partial: false,
        }),
      }),
      { destinationId: DEST1, targetAccountId: TGT, idempotencyKey: 'key-x3' }
    );
    expect(tokenless.result.reason).toBe('no_page_token');

    const weak = await transferSinglePage(
      ctx(state, {
        fetchGraphPages: async () => ({
          pages: [
            {
              id: '1001',
              name: 'Demo Page',
              tasks: ['ANALYZE'],
              access_token: 'page-token',
            },
          ],
          truncated: false,
          partial: false,
        }),
      }),
      { destinationId: DEST1, targetAccountId: TGT, idempotencyKey: 'key-x4' }
    );
    expect(weak.result.reason).toBe('insufficient_tasks');
    expect(state.rpcCalls).toHaveLength(0);
  });

  it('surfaces RPC conflict and publishing refusals as reasons', async () => {
    for (const reason of ['conflict_existing_copy', 'publishing_in_flight']) {
      const state = baseState({ rpcReason: reason });
      const { result } = await transferSinglePage(ctx(state), {
        destinationId: DEST1,
        targetAccountId: TGT,
        idempotencyKey: `key-${reason}`,
      });
      expect(result.reason).toBe(reason);
    }
  });

  it('blocks duplicate same-section copies under two non-target accounts', async () => {
    // Page re-added under a second account: two schedule copies, neither
    // on the target. Moving both would collide — block, move nothing,
    // and never reach the RPC.
    const state = baseState({
      copies: [
        copyRow(),
        copyRow({
          id: 'a0000000-0000-4000-8000-000000000009',
          account_id: OTHER,
        }),
        copyRow({
          id: 'a0000000-0000-4000-8000-000000000010',
          section: 'adu',
        }),
      ],
    });
    const { result } = await transferSinglePage(ctx(state), {
      destinationId: DEST1,
      targetAccountId: TGT,
      idempotencyKey: 'key-dup1',
    });
    expect(result.reason).toBe('conflict_existing_copy');
    expect(state.rpcCalls).toHaveLength(0);
  });

  it('bulk moves other pages around a duplicate-copy page', async () => {
    const state = baseState({
      copies: [
        copyRow(),
        copyRow({
          id: 'a0000000-0000-4000-8000-000000000002',
          external_destination_id: '1002',
          name: 'Dup Page',
        }),
        copyRow({
          id: 'a0000000-0000-4000-8000-000000000003',
          external_destination_id: '1002',
          name: 'Dup Page',
          account_id: OTHER,
        }),
        copyRow({
          id: 'a0000000-0000-4000-8000-000000000004',
          external_destination_id: '1003',
          name: 'Third Page',
        }),
      ],
    });
    const graphPage = (id: string, name: string) => ({
      id,
      name,
      tasks: ['MANAGE'],
      access_token: `page-token-${id}`,
    });
    const { results } = await transferAccountPages(
      ctx(state, {
        fetchGraphPages: async () => ({
          pages: [
            graphPage('1001', 'Demo Page'),
            graphPage('1002', 'Dup Page'),
            graphPage('1003', 'Third Page'),
          ],
          truncated: false,
          partial: false,
        }),
      }),
      {
        sourceAccountId: SRC,
        targetAccountId: TGT,
        idempotencyKey: 'key-bulk-dup',
      }
    );
    expect(results.map((r) => [r.externalPageId, r.reason])).toEqual([
      ['1001', 'transferred'],
      ['1002', 'conflict_existing_copy'],
      ['1003', 'transferred'],
    ]);
    expect(state.rpcCalls).toHaveLength(2);
  });

  it('blocks reactivation over the page cap and registers usage under it', async () => {
    const disconnected = copyRow({
      status: 'disconnected',
      metadata: { starting_followers: 100 },
    });
    const register = vi.fn(async () => ({
      alreadyUsed: false,
      usedCount: 1,
      entitlement: null as never,
    }));
    const entitlement = (usage: number, counts: number) =>
      ({
        plan: 'paid',
        active: true,
        counts: { facebook: counts },
        usage: { facebook: usage },
        period: { id: 'p1' },
        canPost: true,
        readOnly: false,
        reason: null,
        hasPriorPeriod: true,
      }) as never;

    const overCap = baseState({ copies: [disconnected] });
    const blocked = await transferSinglePage(
      ctx(overCap, {
        getBillingClient: () => ({}) as never,
        readEntitlement: async () => entitlement(5, 5),
        registerReactivatedUsage: register as never,
      }),
      { destinationId: DEST1, targetAccountId: TGT, idempotencyKey: 'key-cap1' }
    );
    expect(blocked.result.reason).toBe('cap_reached');
    expect(overCap.rpcCalls).toHaveLength(0);
    expect(register).not.toHaveBeenCalled();

    const underCap = baseState({ copies: [disconnected] });
    const moved = await transferSinglePage(
      ctx(underCap, {
        getBillingClient: () => ({}) as never,
        readEntitlement: async () => entitlement(4, 5),
        registerReactivatedUsage: register as never,
      }),
      { destinationId: DEST1, targetAccountId: TGT, idempotencyKey: 'key-cap2' }
    );
    expect(moved.result.reason).toBe('transferred');
    expect(register).toHaveBeenCalledTimes(1);
    expect(register.mock.calls[0]?.slice(1)).toEqual([
      USER,
      'facebook',
      '1001',
      'destination-queue',
      DEST1,
    ]);
  });

  it('does not cap-gate active copies (usage count unchanged by a move)', async () => {
    const state = baseState({
      copies: [copyRow({ status: 'active', metadata: {} })],
    });
    const readEntitlement = vi.fn(async () => {
      throw new Error('must not be read');
    });
    const { result } = await transferSinglePage(
      ctx(state, {
        getBillingClient: () => ({}) as never,
        readEntitlement: readEntitlement as never,
      }),
      { destinationId: DEST1, targetAccountId: TGT, idempotencyKey: 'key-act1' }
    );
    expect(result.reason).toBe('transferred');
    expect(readEntitlement).not.toHaveBeenCalled();
  });

  it('tenant isolation: a page in another workspace is not found', async () => {
    const state = baseState();
    await expect(
      transferSinglePage(ctx(state, {}, OTHER_WS), {
        destinationId: DEST1,
        targetAccountId: TGT,
        idempotencyKey: 'key-iso1',
      })
    ).rejects.toMatchObject({ status: 404, code: 'PAGE_NOT_FOUND' });
    expect(state.rpcCalls).toHaveLength(0);
  });

  it('refuses an expired target account before any Graph call', async () => {
    const state = baseState();
    const target = state.accounts[1] as Record<string, unknown>;
    target['status'] = 'expired';
    const fetchGraphPages = vi.fn(async () => {
      throw new Error('must not be called');
    });
    await expect(
      transferSinglePage(ctx(state, { fetchGraphPages: fetchGraphPages as never }), {
        destinationId: DEST1,
        targetAccountId: TGT,
        idempotencyKey: 'key-exp1',
      })
    ).rejects.toBeInstanceOf(TransferHttpError);
    expect(fetchGraphPages).not.toHaveBeenCalled();
  });

  it('bulk reports partial success per page with one Graph fetch', async () => {
    const state = baseState({
      copies: [
        copyRow(),
        copyRow({
          id: 'a0000000-0000-4000-8000-000000000002',
          external_destination_id: '1002',
          name: 'Missing Page',
        }),
        copyRow({
          id: 'a0000000-0000-4000-8000-000000000003',
          external_destination_id: '1003',
          name: 'Weak Page',
        }),
      ],
    });
    const fetchGraphPages = vi.fn(async () => ({
      pages: [
        {
          id: '1001',
          name: 'Demo Page',
          tasks: ['MANAGE'],
          access_token: 'page-token',
        },
        {
          id: '1003',
          name: 'Weak Page',
          tasks: ['ANALYZE'],
          access_token: 'page-token',
        },
      ],
      truncated: false,
      partial: false,
    }));
    const { results } = await transferAccountPages(
      ctx(state, { fetchGraphPages: fetchGraphPages as never }),
      {
        sourceAccountId: SRC,
        targetAccountId: TGT,
        idempotencyKey: 'key-bulk-1',
      }
    );
    expect(fetchGraphPages).toHaveBeenCalledTimes(1);
    expect(results.map((r) => [r.externalPageId, r.reason])).toEqual([
      ['1001', 'transferred'],
      ['1002', 'not_on_target_account'],
      ['1003', 'insufficient_tasks'],
    ]);
  });

  it('bulk refuses source = target', async () => {
    const state = baseState();
    await expect(
      transferAccountPages(ctx(state), {
        sourceAccountId: SRC,
        targetAccountId: SRC,
        idempotencyKey: 'key-same1',
      })
    ).rejects.toMatchObject({ status: 400, code: 'SAME_ACCOUNT' });
  });
});
