/**
 * Spec 286 slice 1 — the shared session helpers the data functions
 * and route wrappers stand on.
 */
import { describe, expect, it, vi, beforeEach } from 'vitest';
import { NextResponse } from 'next/server';
import {
  signSessionToken,
  verifySessionToken,
  type SessionPayload,
} from '@fbuploadpro/contracts';
import { httpError } from '@/lib/api/errors';
import {
  parseSessionCookieValue,
  tenantErrorResponse,
  verifySessionCookie,
} from '../../src/lib/server/tenant-session';

// No request scope in this unit file: `cookies()` throws, so the no-arg
// path must surface that instead of answering null (401).
vi.mock('next/headers', () => ({
  cookies: () => Promise.reject(new Error('no request scope')),
}));

const TEST_SECRET = 'test-session-secret-0123456789abcdef';

describe('parseSessionCookieValue', () => {
  it('extracts fbup_session from a Cookie header', () => {
    expect(
      parseSessionCookieValue('other=1; fbup_session=abc.def.ghi; x=2')
    ).toBe('abc.def.ghi');
  });

  it('returns null when the cookie is absent', () => {
    expect(parseSessionCookieValue('other=1')).toBeNull();
    expect(parseSessionCookieValue('')).toBeNull();
  });
});

describe('verifySessionCookie', () => {
  let token: string;
  let session: SessionPayload;

  beforeEach(async () => {
    process.env.SESSION_SECRET = TEST_SECRET;
    token = await signSessionToken(
      {
        userId: '11111111-1111-4111-a111-111111111111',
        email: 'alex@gmail.com',
        name: 'Alex Acme',
        subdomain: 'acme',
        role: 'user',
        status: 'active',
      },
      TEST_SECRET
    );
    session = await verifySessionToken(token, TEST_SECRET);
  });

  it('verifies a session from an explicit cookie header', async () => {
    const verified = await verifySessionCookie(`fbup_session=${token}`);
    expect(verified).toEqual(session);
  });

  it('returns null for a missing, invalid, or tampered token', async () => {
    expect(await verifySessionCookie('')).toBeNull();
    expect(await verifySessionCookie('fbup_session=not-a-token')).toBeNull();
    expect(await verifySessionCookie(`fbup_session=${token}tampered`)).toBeNull();
  });

  it('throws when the cookie header cannot be read (no request scope)', async () => {
    await expect(verifySessionCookie()).rejects.toThrow('no request scope');
  });

  it('throws on a verification failure that is not an invalid token', async () => {
    // A misconfigured secret must fail loud: answering null here would
    // 401 every visitor instead of surfacing the broken config.
    const restore = process.env.SESSION_SECRET;
    process.env.SESSION_SECRET = 'too-short';
    try {
      await expect(
        verifySessionCookie(`fbup_session=${token}`)
      ).rejects.toThrow('SESSION_SECRET must be at least 32 characters long');
    } finally {
      if (restore === undefined) delete process.env.SESSION_SECRET;
      else process.env.SESSION_SECRET = restore;
    }
  });
});

describe('tenantErrorResponse', () => {
  it('maps 401 to { error: Unauthorized }', async () => {
    const res = tenantErrorResponse(httpError(401, 'expired'));
    expect(res.status).toBe(401);
    expect(res).toBeInstanceOf(NextResponse);
    expect(await res.json()).toEqual({ error: 'Unauthorized' });
  });

  it('keeps the ApiError message and status for other statuses', async () => {
    const res = tenantErrorResponse(httpError(404, 'Page not found'));
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: 'Page not found' });
  });

  it('rethrows non-ApiError failures so they fail loud', () => {
    expect(() => tenantErrorResponse(new Error('boom'))).toThrow('boom');
    expect(() => tenantErrorResponse(new TypeError('bad'))).toThrow('bad');
  });
});
