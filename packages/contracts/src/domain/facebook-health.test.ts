/**
 * Regression tests for the five classifier branches fixed by the ADU
 * statuses build (spec §3.1): checkpoint codes misrouted to invalid
 * token / rate limited, the 400/4854002 checkpoint losing its meaning,
 * and the two app-bug codes (190/2069032, 3) misrouted to auth / the
 * retryable fallback. Each test pins the NEW behaviour — reintroducing
 * the old routing fails it. The unchanged branches are pinned too, so
 * a fix here cannot silently move another code.
 */
import { describe, expect, it } from 'vitest';
import {
  evaluateFacebookSessionProbeError,
  evaluateGraphApiError,
  evaluatePageHealth,
  isFacebookCheckpointGraphError,
  isPageGoneSignal,
} from './facebook-health.js';

describe('evaluateGraphApiError — ADU statuses fixes', () => {
  it('190/459 (user checkpointed) is a page checkpoint, not invalid token', () => {
    const result = evaluateGraphApiError(190, 459);
    expect(result).not.toBeNull();
    expect(result?.pageStatus).toBe('page_checkpoint');
    expect(result?.accountStatus).toBe('active');
    expect(result?.requiresManualVerification).toBe(true);
    expect(result?.requiresReauth).toBe(false);
    expect(result?.isTransient).toBe(false);
  });

  it('190/464 (unconfirmed user) is a page checkpoint, not invalid token', () => {
    const result = evaluateGraphApiError(190, 464);
    expect(result).not.toBeNull();
    expect(result?.pageStatus).toBe('page_checkpoint');
    expect(result?.accountStatus).toBe('active');
    expect(result?.requiresManualVerification).toBe(true);
    expect(result?.requiresReauth).toBe(false);
    expect(result?.isTransient).toBe(false);
  });

  it('368/1404078 (Publishing Authorization incomplete) is a page checkpoint, not rate limited', () => {
    const result = evaluateGraphApiError(368, 1404078);
    expect(result).not.toBeNull();
    expect(result?.pageStatus).toBe('page_checkpoint');
    expect(result?.accountStatus).toBe('active');
    expect(result?.requiresManualVerification).toBe(true);
    expect(result?.requiresReauth).toBe(false);
    expect(result?.isTransient).toBe(false);
  });

  it('400/4854002 is the same checkpoint as 368/4854002', () => {
    const result = evaluateGraphApiError(400, 4854002);
    expect(result).not.toBeNull();
    expect(result?.pageStatus).toBe('page_checkpoint');
    expect(result?.accountStatus).toBe('active');
    expect(result?.requiresManualVerification).toBe(true);
    expect(result?.requiresReauth).toBe(false);
    expect(result?.isTransient).toBe(false);
  });

  it('368/1404102 (link against Community Standards) is a permanent post failure, not rate limited', () => {
    const result = evaluateGraphApiError(368, 1404102);
    expect(result).not.toBeNull();
    expect(result?.pageStatus).toBe('active');
    expect(result?.accountStatus).toBe('active');
    expect(result?.requiresManualVerification).toBeUndefined();
    expect(result?.requiresReauth).toBe(false);
    expect(result?.isTransient).toBe(false);
    expect(result?.message).toContain('Community Standards');
  });

  it('382 and 1363040 have no classifier branch (no status flip; the publisher owns them as permanent)', () => {
    expect(evaluateGraphApiError(382)).toBeNull();
    expect(evaluateGraphApiError(1363040)).toBeNull();
  });

  it('190/2069032 (wrong token type) is active/active, non-transient, no reauth', () => {
    const result = evaluateGraphApiError(190, 2069032);
    expect(result).not.toBeNull();
    expect(result?.pageStatus).toBe('active');
    expect(result?.accountStatus).toBe('active');
    expect(result?.isTransient).toBe(false);
    expect(result?.requiresReauth).toBe(false);
  });

  it('code 3 (API Method) is active/active, non-transient, no reauth', () => {
    const result = evaluateGraphApiError(3);
    expect(result).not.toBeNull();
    expect(result?.pageStatus).toBe('active');
    expect(result?.accountStatus).toBe('active');
    expect(result?.isTransient).toBe(false);
    expect(result?.requiresReauth).toBe(false);
  });
});

describe('evaluateGraphApiError — unchanged branches stay put', () => {
  it('generic 190 is still invalid token + expired + reauth', () => {
    const result = evaluateGraphApiError(190);
    expect(result?.pageStatus).toBe('invalid_token');
    expect(result?.accountStatus).toBe('expired');
    expect(result?.requiresReauth).toBe(true);
  });

  it('190/458, 190/460, 190/463 are still invalid token + expired', () => {
    for (const subcode of [458, 460, 463]) {
      const result = evaluateGraphApiError(190, subcode);
      expect(result?.pageStatus).toBe('invalid_token');
      expect(result?.accountStatus).toBe('expired');
      expect(result?.requiresReauth).toBe(true);
    }
  });

  it('190/492 is missing page access (spec 155, ADU table) — account active, no reauth', () => {
    const result = evaluateGraphApiError(190, 492);
    expect(result?.pageStatus).toBe('missing_page_access');
    expect(result?.accountStatus).toBe('active');
    expect(result?.requiresReauth).toBe(false);
  });

  it('default 368 and 368/1390008 are still rate limited and transient', () => {
    for (const subcode of [undefined, 1390008]) {
      const result = evaluateGraphApiError(368, subcode);
      expect(result?.pageStatus).toBe('fb_rate_limited');
      expect(result?.isTransient).toBe(true);
    }
  });

  it('368/4854002 is still a page checkpoint', () => {
    const result = evaluateGraphApiError(368, 4854002);
    expect(result?.pageStatus).toBe('page_checkpoint');
    expect(result?.requiresManualVerification).toBe(true);
  });

  it('10 and 200 are missing permission (spec 155, ADU table) — account active, no reauth', () => {
    for (const code of [10, 200]) {
      const result = evaluateGraphApiError(code);
      expect(result?.pageStatus).toBe('missing_permission');
      expect(result?.accountStatus).toBe('active');
      expect(result?.requiresReauth).toBe(false);
    }
  });

  it('506 stays active/active and non-transient', () => {
    const result = evaluateGraphApiError(506);
    expect(result?.pageStatus).toBe('active');
    expect(result?.accountStatus).toBe('active');
    expect(result?.isTransient).toBe(false);
  });
});

describe('evaluateGraphApiError — spec 155 Facebook error statuses', () => {
  it('190/2069031 is a developer-app problem, not invalid token', () => {
    const result = evaluateGraphApiError(190, 2069031);
    expect(result?.pageStatus).toBe('check_developer_app');
    expect(result?.accountStatus).toBe('active');
    expect(result?.requiresReauth).toBe(false);
  });

  it('368/1404112 with the real recorded message is page restricted, not account suspended (spec 356)', () => {
    // The message Facebook actually sends (67 recorded failures):
    // publishing acts as the page, so "your account" is the page.
    const result = evaluateGraphApiError(368, 1404112, 'For security reasons, your account has limited access to the site for a few days. If you have any questions, please contact our Help Centre.');
    expect(result?.pageStatus).toBe('page_restricted');
    expect(result?.accountStatus).toBe('active');
    expect(result?.isTransient).toBe(true);
    expect(result?.requiresReauth).toBe(false);
  });

  it('368 with a suspension message is page restricted (spec 356)', () => {
    const result = evaluateGraphApiError(368, undefined, 'Your account has been suspended.');
    expect(result?.pageStatus).toBe('page_restricted');
  });

  it('368 with a developer-app message is check developer app', () => {
    const result = evaluateGraphApiError(368, undefined, 'This developer app is restricted.');
    expect(result?.pageStatus).toBe('check_developer_app');
  });

  it('10/2069031 and 200/2069030 are check developer app', () => {
    expect(evaluateGraphApiError(10, 2069031)?.pageStatus).toBe('check_developer_app');
    expect(evaluateGraphApiError(200, 2069030)?.pageStatus).toBe('check_developer_app');
    expect(evaluateGraphApiError(200, 2069033)?.pageStatus).toBe('check_developer_app');
  });

  it('200 with "api access blocked" is check developer app', () => {
    const result = evaluateGraphApiError(200, undefined, 'API access blocked for this app.');
    expect(result?.pageStatus).toBe('check_developer_app');
  });

  it('200/299 without a developer-app subcode is missing permission', () => {
    expect(evaluateGraphApiError(200)?.pageStatus).toBe('missing_permission');
    expect(evaluateGraphApiError(299)?.pageStatus).toBe('missing_permission');
  });

  it('a message-only call keeps the old behaviour (no message, no mapping change)', () => {
    // (code, subcode) callers pass no message: 368 without a
    // suspension/developer-app message still falls to rate limited.
    const result = evaluateGraphApiError(368);
    expect(result?.pageStatus).toBe('fb_rate_limited');
  });

  it('190 deactivated-page message is page_not_accessible, account active (spec 360)', () => {
    const result = evaluateGraphApiError(190, undefined, 'This Page access token belongs to a Page that is not accessible.');
    expect(result?.pageStatus).toBe('page_not_accessible');
    expect(result?.accountStatus).toBe('active');
    expect(result?.requiresReauth).toBe(false);
    expect(result?.isTransient).toBe(false);
  });

  it('genuine account-death 190s still expire the account (spec 360)', () => {
    for (const subcode of [458, 460, 463]) {
      const result = evaluateGraphApiError(190, subcode, 'This Page access token belongs to a Page that is not accessible.');
      expect(result?.pageStatus).toBe('invalid_token');
      expect(result?.accountStatus).toBe('expired');
      expect(result?.requiresReauth).toBe(true);
    }
    const generic = evaluateGraphApiError(190, undefined, 'Access token is invalid or revoked.');
    expect(generic?.pageStatus).toBe('invalid_token');
    expect(generic?.accountStatus).toBe('expired');
  });

  it('isPageGoneSignal: HTTP 404 or a page-gone message, nothing else', () => {
    expect(isPageGoneSignal('This Page access token belongs to a Page that is not accessible.')).toBe(true);
    expect(isPageGoneSignal('Page not found')).toBe(true);
    expect(isPageGoneSignal('This page does not exist')).toBe(true);
    expect(isPageGoneSignal(null, 404)).toBe(true);
    expect(isPageGoneSignal('Access token is invalid or revoked.')).toBe(false);
    expect(isPageGoneSignal(null, 400)).toBe(false);
    expect(isPageGoneSignal(null, null)).toBe(false);
  });
});


describe('evaluatePageHealth — page restricted auto-recovery (spec 356)', () => {
  it('parked page_not_accessible re-probes after 3 days; legacy row without anchor never flips (spec 360)', () => {
    const now2 = new Date('2026-12-20T12:00:00Z');
    expect(
      evaluatePageHealth(
        { status: 'page_not_accessible', rateLimitedAt: '2026-12-19T12:00:00Z' },
        now2
      )
    ).toBe('page_not_accessible');
    expect(
      evaluatePageHealth(
        { status: 'page_not_accessible', rateLimitedAt: '2026-12-16T12:00:00Z' },
        now2
      )
    ).toBe('active');
    // Legacy error row: no park anchor, old updated_at — stays put.
    expect(
      evaluatePageHealth(
        { status: 'page_not_accessible', updatedAt: '2026-12-01T12:00:00Z' },
        now2
      )
    ).toBe('page_not_accessible');
  });

  const now = new Date('2026-12-20T12:00:00Z');
  it('fresh restriction stays page_restricted; stale flips back to active', () => {
    expect(
      evaluatePageHealth(
        { status: 'page_restricted', rateLimitedAt: '2026-12-19T12:00:00Z' },
        now
      )
    ).toBe('page_restricted');
    expect(
      evaluatePageHealth(
        { status: 'page_restricted', rateLimitedAt: '2026-12-16T12:00:00Z' },
        now
      )
    ).toBe('active');
  });
});

// Spec 361 — session probe classification: only auth/checkpoint
// classes flip an account to Session expired.
describe('evaluateFacebookSessionProbeError (spec 361)', () => {
  it.each([
    [190, 459],
    [190, 464],
    [190, 458],
    [190, 460],
    [190, 463],
    [190, undefined],
    [102, undefined],
    [368, 4854002],
    [368, 1404078],
    [400, 4854002],
  ])('code %s subcode %s is session_dead', (code, subcode) => {
    expect(
      evaluateFacebookSessionProbeError({ httpStatus: 400, code, subcode })
    ).toBe('session_dead');
  });

  it.each([
    [190, 492],
    [190, 2069031],
    [190, 2069032],
    [368, 1404112],
    [368, 1390008],
    [368, undefined],
    [10, undefined],
    [200, undefined],
    [3, undefined],
    [4, undefined],
    [17, undefined],
    [613, undefined],
    [80001, undefined],
    [506, undefined],
  ])('code %s subcode %s never flips', (code, subcode) => {
    expect(
      evaluateFacebookSessionProbeError({ httpStatus: 400, code, subcode })
    ).toBe('inconclusive');
  });

  it('deactivated-page 190 message never flips', () => {
    expect(
      evaluateFacebookSessionProbeError({
        httpStatus: 400,
        code: 190,
        message:
          'This Page access token belongs to a Page that is not accessible.',
      })
    ).toBe('inconclusive');
  });

  it('HTTP 401 without a Graph code is session_dead; 5xx/429/400 are not', () => {
    expect(evaluateFacebookSessionProbeError({ httpStatus: 401 })).toBe(
      'session_dead'
    );
    expect(evaluateFacebookSessionProbeError({ httpStatus: 500 })).toBe(
      'inconclusive'
    );
    expect(evaluateFacebookSessionProbeError({ httpStatus: 429 })).toBe(
      'inconclusive'
    );
    expect(evaluateFacebookSessionProbeError({ httpStatus: 400 })).toBe(
      'inconclusive'
    );
    expect(evaluateFacebookSessionProbeError({})).toBe('inconclusive');
  });
});

describe('isFacebookCheckpointGraphError (spec 361)', () => {
  it.each([
    [190, 459],
    [190, 464],
    [368, 4854002],
    [368, 1404078],
    [400, 4854002],
  ])('code %s subcode %s triggers a probe', (code, subcode) => {
    expect(isFacebookCheckpointGraphError(code, subcode)).toBe(true);
  });

  it.each([
    [190, 463],
    [190, 492],
    [368, 1404112],
    [368, 1390008],
    [4, undefined],
  ])('code %s subcode %s does not trigger a probe', (code, subcode) => {
    expect(isFacebookCheckpointGraphError(code, subcode)).toBe(false);
  });
});
