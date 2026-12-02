import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';
import { NextRequest } from 'next/server';

import { GET as streamScreenshot } from '@/app/api/admin/payments/[paymentId]/screenshot/route';
import { logServerError } from '@/lib/server-analytics';

/**
 * Admin payment screenshot stream: a database lookup failure must
 * fail loud (logged + 500), never masquerade as "not found" (404).
 * Regression coverage for the 2026-11-01 admin click that returned
 * 404 for a payment whose row, key, and R2 object all existed.
 *
 * The stream resolves the screenshot against the active write
 * backend first (B2 since the flip), falling back to R2 on 404 for
 * pre-flip screenshots (spec 278), via the signed-fetch transport.
 * The tests drive the real production path with a stubbed global
 * fetch and env-set backends — no live B2/R2 call ever leaves the
 * test — and each fallback test fails if the fallback is removed.
 */

const authRole = vi.hoisted(() => ({ role: 'admin' }));

vi.mock('@/lib/route-auth', () => ({
  authenticateAdminRoute: vi.fn(async () => ({
    session: {
      userId: 'admin-1',
      email: 'admin@example.com',
      name: 'Admin',
      subdomain: 'acme',
      role: authRole.role,
      status: 'active',
    },
  })),
}));

vi.mock('@/lib/server-analytics', () => ({
  logServerError: vi.fn(),
}));

type Row = { screenshot_storage_key: string | null };

const dbState = vi.hoisted(() => ({
  row: null as Row | null,
  selectError: null as { message: string } | null,
}));

vi.mock('@/lib/billing/route-helpers', () => ({
  getBillingAdminClient: () => ({
    from: () => ({
      select: () => ({
        eq: () => ({
          maybeSingle: async () => ({
            data: dbState.row,
            error: dbState.selectError,
          }),
        }),
      }),
    }),
  }),
}));

const paymentId = '3820c197-9549-483a-bb4b-77fcf3485db1';
const KEY = 'billing-screenshots/user/key.png';
const PNG_BYTES = new Uint8Array([0x89, 0x50, 0x4e, 0x47]);
const B2_URL = `https://s3.eu-central-003.backblazeb2.com/fbuploadpro-media-prod/${KEY}`;
const R2_URL = `https://test-account.r2.cloudflarestorage.com/r2-bucket/${KEY}`;

const savedEnv = { ...process.env };
const fetchCalls: Array<{ url: string; method: string }> = [];
let fetchScript: Array<{
  status: number;
  headers?: Record<string, string>;
  body?: Uint8Array | string;
}> = [];

function setR2Env() {
  process.env.R2_ACCOUNT_ID = 'test-account';
  process.env.R2_ACCESS_KEY_ID = 'test-key';
  process.env.R2_SECRET_ACCESS_KEY = 'test-secret';
  process.env.R2_BUCKET_NAME = 'r2-bucket';
  process.env.R2_PUBLIC_URL = 'https://media.example.com';
}

function setB2Env() {
  process.env.B2_APPLICATION_KEY_ID = 'b2-key-id';
  process.env.B2_APPLICATION_KEY = 'b2-key';
  process.env.B2_BUCKET_NAME = 'fbuploadpro-media-prod';
  process.env.B2_REGION = 'eu-central-003';
}

function clearStorageEnv() {
  for (const name of [
    'R2_ACCOUNT_ID',
    'R2_ACCESS_KEY_ID',
    'R2_SECRET_ACCESS_KEY',
    'R2_BUCKET_NAME',
    'R2_PUBLIC_URL',
    'B2_APPLICATION_KEY_ID',
    'B2_APPLICATION_KEY',
    'B2_BUCKET_NAME',
    'B2_REGION',
  ]) {
    delete process.env[name];
  }
}

function streamRequest(): NextRequest {
  return new NextRequest(
    `http://localhost:3000/api/admin/payments/${paymentId}/screenshot`,
    { method: 'GET' }
  );
}

const ctx = {
  params: Promise.resolve({ paymentId }),
};

describe('admin payment screenshot stream', () => {
  beforeEach(() => {
    authRole.role = 'admin';
    dbState.row = null;
    dbState.selectError = null;
    vi.mocked(logServerError).mockClear();
    clearStorageEnv();
    setR2Env();
    fetchCalls.length = 0;
    fetchScript = [
      { status: 200, headers: { 'content-type': 'image/png' }, body: PNG_BYTES },
    ];
    let index = 0;
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init?: RequestInit) => {
        fetchCalls.push({ url, method: init?.method ?? 'GET' });
        const step = fetchScript[Math.min(index, fetchScript.length - 1)];
        index += 1;
        return new Response((step.body ?? '') as BodyInit, {
          status: step.status,
          ...(step.headers ? { headers: step.headers } : {}),
        });
      })
    );
  });

  afterEach(() => {
    process.env = { ...savedEnv };
    vi.unstubAllGlobals();
  });

  it('returns 500 (not 404) and logs when the database lookup fails', async () => {
    dbState.selectError = { message: 'permission denied for table subscription_payments' };
    dbState.row = { screenshot_storage_key: 'billing-screenshots/user/key.png' };

    const res = await streamScreenshot(streamRequest(), ctx);

    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({
      error: 'Screenshot could not be loaded. Please try again.',
    });
    expect(logServerError).toHaveBeenCalledWith(
      expect.stringContaining('screenshot'),
      expect.anything(),
      expect.objectContaining({ paymentId })
    );
  });

  it('returns 404 when no payment row exists', async () => {
    dbState.row = null;

    const res = await streamScreenshot(streamRequest(), ctx);

    expect(res.status).toBe(404);
    // The split admin view distinguishes a missing payment row from
    // a missing screenshot file (its missing state depends on it).
    expect(await res.json()).toEqual({ error: 'Payment not found' });
    expect(logServerError).not.toHaveBeenCalled();
  });

  it('returns 404 when the row has an empty key', async () => {
    dbState.row = { screenshot_storage_key: '' };

    const res = await streamScreenshot(streamRequest(), ctx);

    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({
      error: 'SCREENSHOT_MISSING',
      message: 'No screenshot for this payment.',
    });
  });

  it('returns 404 when the key contains a path traversal', async () => {
    dbState.row = { screenshot_storage_key: 'billing-screenshots/../secret.png' };

    const res = await streamScreenshot(streamRequest(), ctx);

    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({
      error: 'SCREENSHOT_MISSING',
      message: 'No screenshot for this payment.',
    });
  });

  it('streams the R2 object with the extension content type for a valid key', async () => {
    dbState.row = {
      screenshot_storage_key: 'billing-screenshots/user/key.png',
    };

    const res = await streamScreenshot(streamRequest(), ctx);

    expect(res.status).toBe(200);
    expect(res.headers.get('Content-Type')).toBe('image/png');
    expect(res.headers.get('Cache-Control')).toBe('private, no-store');
    expect(new Uint8Array(await res.arrayBuffer())).toEqual(PNG_BYTES);
    expect(fetchCalls).toHaveLength(1);
    expect(fetchCalls[0]).toEqual({ url: R2_URL, method: 'GET' });
  });

  it('returns 403 for non-admins before any storage access', async () => {
    authRole.role = 'user';

    const res = await streamScreenshot(streamRequest(), ctx);

    expect(res.status).toBe(403);
  });

  it('streams a post-flip screenshot from B2 without touching R2', async () => {
    setB2Env();
    dbState.row = { screenshot_storage_key: KEY };

    const res = await streamScreenshot(streamRequest(), ctx);

    expect(res.status).toBe(200);
    expect(new Uint8Array(await res.arrayBuffer())).toEqual(PNG_BYTES);
    expect(fetchCalls).toHaveLength(1);
    expect(fetchCalls[0]).toEqual({ url: B2_URL, method: 'GET' });
  });

  it('falls back to R2 when B2 answers 404 (pre-flip screenshot)', async () => {
    setB2Env();
    fetchScript = [
      { status: 404 },
      { status: 200, headers: { 'content-type': 'image/png' }, body: PNG_BYTES },
    ];
    dbState.row = { screenshot_storage_key: KEY };

    const res = await streamScreenshot(streamRequest(), ctx);

    expect(res.status).toBe(200);
    expect(new Uint8Array(await res.arrayBuffer())).toEqual(PNG_BYTES);
    expect(fetchCalls).toHaveLength(2);
    expect(fetchCalls[0]?.url).toBe(B2_URL);
    expect(fetchCalls[1]?.url).toBe(R2_URL);
  });

  it('returns 404 SCREENSHOT_MISSING when both backends answer 404', async () => {
    setB2Env();
    fetchScript = [{ status: 404 }, { status: 404 }];
    dbState.row = { screenshot_storage_key: KEY };

    const res = await streamScreenshot(streamRequest(), ctx);

    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({
      error: 'SCREENSHOT_MISSING',
      message: 'This screenshot file is no longer available.',
    });
  });

  it('returns 500 and logs when storage fails non-404', async () => {
    setB2Env();
    fetchScript = [{ status: 503 }, { status: 503 }, { status: 503 }];
    dbState.row = { screenshot_storage_key: KEY };

    const res = await streamScreenshot(streamRequest(), ctx);

    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({
      error: 'Screenshot could not be loaded. Please try again.',
    });
    expect(logServerError).toHaveBeenCalledWith(
      expect.stringContaining('screenshot stream failed'),
      expect.anything(),
      expect.objectContaining({ paymentId })
    );
    // Three attempts against B2 (the retry loop), none against R2.
    expect(fetchCalls).toHaveLength(3);
  });

  it('returns 503 when no storage backend is configured', async () => {
    clearStorageEnv();
    dbState.row = { screenshot_storage_key: KEY };

    const res = await streamScreenshot(streamRequest(), ctx);

    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({
      error: 'Screenshots are not available right now. Please try again.',
    });
    expect(fetchCalls).toHaveLength(0);
  });
});
