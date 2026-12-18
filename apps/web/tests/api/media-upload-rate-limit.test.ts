import { describe, expect, it, beforeEach, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { handleCreateUploadUrl } from '../../src/app/api/tenant/[subdomain]/media/upload-url/route';
import { handleCreateBatchUploadUrls } from '../../src/app/api/tenant/[subdomain]/media/upload-url/batch/route';
import { _resetRateLimiter } from '../../src/lib/rate-limiter';
import { AGENT_KEY_UPLOAD_MINT_ITEMS_PER_MINUTE } from '../../src/lib/request-body';
import { MockStorageProvider } from '../helpers/mock-storage';

/**
 * Spec 334: media mint rate limiting is scoped per agent key
 * (charged per item) instead of per IP; browser sessions keep the
 * historical per-IP request limit. Auth is mocked at the
 * resolveTenantSession boundary so each test controls which key
 * (or session) a request presents; the limiter itself is the real
 * in-memory sliding window.
 */

const userId = '11111111-1111-4111-a111-111111111111';
const KEY_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const KEY_B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';

const authState: { agentKeyId: string | undefined } = { agentKeyId: undefined };

vi.mock('@/lib/agent-auth', () => ({
  resolveTenantSession: vi.fn(async () => ({
    session: {
      userId,
      email: 'alexander@gmail.com',
      name: 'Alex Acme',
      subdomain: 'acme',
      allowedSubdomains: ['acme'],
      role: 'user',
      status: 'active',
      brand: 'fbuploadpro',
      iat: 0,
      exp: 3600,
    },
    ...(authState.agentKeyId ? { agentKeyId: authState.agentKeyId } : {}),
  })),
}));

const mockStorage = new MockStorageProvider();
const noQuota = async () => null;
const IP = '203.0.113.7';

function singleMintRequest(): NextRequest {
  return new NextRequest('http://localhost:3000/api/tenant/acme/media/upload-url', {
    method: 'POST',
    headers: { 'x-forwarded-for': IP },
    body: JSON.stringify({
      fileName: 'photo.jpg',
      fileSize: 1024,
      mimeType: 'image/jpeg',
    }),
  });
}

function batchMintRequest(itemCount: number): NextRequest {
  return new NextRequest(
    'http://localhost:3000/api/tenant/acme/media/upload-url/batch',
    {
      method: 'POST',
      headers: { 'x-forwarded-for': IP },
      body: JSON.stringify({
        items: Array.from({ length: itemCount }, (_, i) => ({
          fileName: `photo-${i}.jpg`,
          fileSize: 1024,
          mimeType: 'image/jpeg',
        })),
      }),
    }
  );
}

const mintSingle = () =>
  handleCreateUploadUrl(singleMintRequest(), 'acme', mockStorage, noQuota);
const mintBatch = (itemCount: number) =>
  handleCreateBatchUploadUrls(batchMintRequest(itemCount), 'acme', mockStorage, noQuota);

beforeEach(() => {
  _resetRateLimiter();
  authState.agentKeyId = undefined;
});

describe('media mint rate limit (spec 334)', () => {
  it('charges batch mint per item against the per-key budget and trips at the stated limit', async () => {
    authState.agentKeyId = KEY_A;
    const batchesToExhaust = AGENT_KEY_UPLOAD_MINT_ITEMS_PER_MINUTE / 50;
    expect(Number.isInteger(batchesToExhaust)).toBe(true);

    for (let i = 0; i < batchesToExhaust; i += 1) {
      const res = await mintBatch(50);
      expect(res.status).toBe(200);
    }

    // Budget fully spent: the next item, however grouped, is refused.
    const single = await mintSingle();
    expect(single.status).toBe(429);
    const batch = await mintBatch(1);
    expect(batch.status).toBe(429);
  });

  it('denies a batch whole when its full item cost does not fit', async () => {
    authState.agentKeyId = KEY_A;
    // Spend all but 40 items of the budget: full batches, then a
    // partial batch to land exactly on the remainder.
    const remainder = 40;
    let spent = 0;
    while (AGENT_KEY_UPLOAD_MINT_ITEMS_PER_MINUTE - remainder - spent >= 50) {
      expect((await mintBatch(50)).status).toBe(200);
      spent += 50;
    }
    const topUp = AGENT_KEY_UPLOAD_MINT_ITEMS_PER_MINUTE - remainder - spent;
    if (topUp > 0) expect((await mintBatch(topUp)).status).toBe(200);

    // A batch larger than the remainder is refused whole…
    expect((await mintBatch(remainder + 1)).status).toBe(429);
    // …and the refused batch consumed nothing: exactly the
    // remainder still fits.
    expect((await mintBatch(remainder)).status).toBe(200);
    expect((await mintSingle()).status).toBe(429);
  });

  it('isolates keys: one exhausted key limits neither another key nor a browser session on the same IP', async () => {
    authState.agentKeyId = KEY_A;
    for (let i = 0; i < AGENT_KEY_UPLOAD_MINT_ITEMS_PER_MINUTE / 50; i += 1) {
      expect((await mintBatch(50)).status).toBe(200);
    }
    expect((await mintSingle()).status).toBe(429);

    authState.agentKeyId = KEY_B;
    expect((await mintSingle()).status).toBe(200);
    expect((await mintBatch(50)).status).toBe(200);

    authState.agentKeyId = undefined;
    expect((await mintSingle()).status).toBe(200);
  });

  it('keeps the browser-session per-IP request limit unchanged (batch counts as one request)', async () => {
    authState.agentKeyId = undefined;
    for (let i = 0; i < 30; i += 1) {
      expect((await mintSingle()).status).toBe(200);
    }
    expect((await mintSingle()).status).toBe(429);

    // An agent key from the same IP is on its own budget.
    authState.agentKeyId = KEY_A;
    expect((await mintSingle()).status).toBe(200);
  });

  it('returns the standard 429 shape with a retry hint', async () => {
    authState.agentKeyId = KEY_A;
    for (let i = 0; i < AGENT_KEY_UPLOAD_MINT_ITEMS_PER_MINUTE / 50; i += 1) {
      expect((await mintBatch(50)).status).toBe(200);
    }
    const res = await mintSingle();
    expect(res.status).toBe(429);
    const body = await res.json();
    expect(body.error).toContain('Too many requests');
    expect(body.retryAfterSeconds).toBeGreaterThanOrEqual(1);
    expect(body.retryAfterSeconds).toBeLessThanOrEqual(60);
    expect(res.headers.get('Retry-After')).toBe(String(body.retryAfterSeconds));
  });
});
