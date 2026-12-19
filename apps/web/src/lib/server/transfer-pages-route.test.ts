/**
 * Spec 350 — guard chain shared by the transfer routes: session,
 * tenant isolation, workspace resolution, body validation, and error
 * mapping. Behavioural: each refusal must produce its status and
 * never fall through to the service.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { NextRequest } from 'next/server';

const mocks = vi.hoisted(() => ({
  verifySessionToken: vi.fn(),
  canAccessTenant: vi.fn(),
  validateSessionActive: vi.fn(),
  resolveWorkspaceIdFromSession: vi.fn(),
  readJsonBody: vi.fn(),
}));

vi.mock('@fbuploadpro/contracts', async (importOriginal) => {
  const original =
    await importOriginal<typeof import('@fbuploadpro/contracts')>();
  return {
    ...original,
    verifySessionToken: mocks.verifySessionToken,
    getSessionSecret: () => 'test-secret',
    canAccessTenant: mocks.canAccessTenant,
  };
});
vi.mock('@/lib/auth/session', () => ({
  validateSessionActive: mocks.validateSessionActive,
}));
vi.mock('@/lib/server/workspace-resolver', () => ({
  resolveWorkspaceIdFromSession: mocks.resolveWorkspaceIdFromSession,
}));
vi.mock('@/lib/request-body', () => ({
  readJsonBody: mocks.readJsonBody,
  bodyTooLargeResponse: () =>
    new Response(JSON.stringify({ error: 'BODY_TOO_LARGE' }), {
      status: 413,
    }),
}));
vi.mock('@/lib/server-analytics', () => ({
  logServerError: vi.fn(),
}));

import {
  authorizeTransferRoute,
  readTransferBody,
  transferErrorResponse,
} from './transfer-pages-route';
import { TransferHttpError } from './transfer-pages';

const SESSION = { userId: 'user-1', role: 'user', subdomain: 'demo' };

function request(cookie?: string): NextRequest {
  return {
    cookies: {
      get: (name: string) =>
        name === 'fbup_session' && cookie ? { value: cookie } : undefined,
    },
  } as unknown as NextRequest;
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.verifySessionToken.mockResolvedValue(SESSION);
  mocks.validateSessionActive.mockResolvedValue(true);
  mocks.canAccessTenant.mockReturnValue({ allowed: true });
  mocks.resolveWorkspaceIdFromSession.mockResolvedValue('ws-1');
});

describe('authorizeTransferRoute (spec 350)', () => {
  it('401s without a session cookie', async () => {
    const auth = await authorizeTransferRoute(request(), 'demo');
    expect(auth.ok).toBe(false);
    if (!auth.ok) expect(auth.errorResponse.status).toBe(401);
  });

  it('401s on an invalid session token', async () => {
    mocks.verifySessionToken.mockRejectedValue(new Error('bad token'));
    const auth = await authorizeTransferRoute(request('tok'), 'demo');
    expect(auth.ok).toBe(false);
    if (!auth.ok) expect(auth.errorResponse.status).toBe(401);
  });

  it('401s when the session is no longer active', async () => {
    mocks.validateSessionActive.mockResolvedValue(false);
    const auth = await authorizeTransferRoute(request('tok'), 'demo');
    expect(auth.ok).toBe(false);
    if (!auth.ok) expect(auth.errorResponse.status).toBe(401);
  });

  it('403s when the session cannot access the tenant', async () => {
    mocks.canAccessTenant.mockReturnValue({ allowed: false });
    const auth = await authorizeTransferRoute(request('tok'), 'other');
    expect(auth.ok).toBe(false);
    if (!auth.ok) expect(auth.errorResponse.status).toBe(403);
  });

  it('404s when the workspace cannot be resolved', async () => {
    mocks.resolveWorkspaceIdFromSession.mockResolvedValue(null);
    const auth = await authorizeTransferRoute(request('tok'), 'demo');
    expect(auth.ok).toBe(false);
    if (!auth.ok) expect(auth.errorResponse.status).toBe(404);
  });

  it('returns the transfer context for a valid session', async () => {
    const auth = await authorizeTransferRoute(request('tok'), 'demo');
    expect(auth.ok).toBe(true);
    if (auth.ok) {
      expect(auth.ctx.workspaceId).toBe('ws-1');
      expect(auth.ctx.actorUserId).toBe('user-1');
      expect(auth.ctx.actorRole).toBe('user');
    }
  });
});

describe('readTransferBody (spec 350)', () => {
  const parse = (value: unknown) =>
    value !== null &&
    typeof value === 'object' &&
    'targetAccountId' in value
      ? { success: true as const, data: value as { targetAccountId: string } }
      : { success: false as const };

  it('returns parsed data for a valid body', async () => {
    mocks.readJsonBody.mockResolvedValue({
      ok: true,
      value: { targetAccountId: 'acc-1' },
    });
    const body = await readTransferBody(request('tok'), parse);
    expect(body.ok).toBe(true);
    if (body.ok) expect(body.data.targetAccountId).toBe('acc-1');
  });

  it('400s on invalid JSON', async () => {
    mocks.readJsonBody.mockResolvedValue({ ok: false, reason: 'invalid' });
    const body = await readTransferBody(request('tok'), parse);
    expect(body.ok).toBe(false);
    if (!body.ok) expect(body.errorResponse.status).toBe(400);
  });

  it('413s on an oversized body', async () => {
    mocks.readJsonBody.mockResolvedValue({ ok: false, reason: 'too-large' });
    const body = await readTransferBody(request('tok'), parse);
    expect(body.ok).toBe(false);
    if (!body.ok) expect(body.errorResponse.status).toBe(413);
  });

  it('400s with a plain message when validation fails', async () => {
    mocks.readJsonBody.mockResolvedValue({ ok: true, value: {} });
    const body = await readTransferBody(request('tok'), parse);
    expect(body.ok).toBe(false);
    if (!body.ok) {
      expect(body.errorResponse.status).toBe(400);
      const payload = (await body.errorResponse.json()) as {
        error: string;
      };
      expect(payload.error).toBe('INVALID_TRANSFER_REQUEST');
    }
  });
});

describe('transferErrorResponse (spec 350)', () => {
  it('passes through known transfer errors with their status', async () => {
    const response = transferErrorResponse(
      new TransferHttpError(409, 'TARGET_ACCOUNT_NOT_CONNECTED', 'Reconnect.'),
      'single',
      'ws-1'
    );
    expect(response.status).toBe(409);
    const payload = (await response.json()) as { error: string };
    expect(payload.error).toBe('TARGET_ACCOUNT_NOT_CONNECTED');
  });

  it('maps unexpected errors to a loud 500, never a fake success', async () => {
    const response = transferErrorResponse(new Error('boom'), 'bulk');
    expect(response.status).toBe(500);
    const payload = (await response.json()) as { error: string };
    expect(payload.error).toBe('TRANSFER_FAILED');
  });
});
