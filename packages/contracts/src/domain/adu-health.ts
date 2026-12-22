import type { AduConfigStatus } from './adu.js';
import type { DestinationFbStatusMarker } from './facebook-page-status.js';

/**
 * ADU publish-error mapper (spec §3.1 — the mapping table is the
 * contract). Pure: given the error facts from a failed publish
 * attempt, decide the ADU-side effects. Branch on the top-level
 * `code` first, subcodes as refinements; message text only refines
 * the 368 security / developer-app rows and the page-gone signal.
 *
 * This is the single ADU decision point: the worker tick applies
 * this decision and nothing else (it does NOT read the publisher
 * outcome's `targetDestinationStatus` / `targetAccountStatus` —
 * those belong to the Pages queue settle path). Retry disposition is
 * deliberately NOT part of this decision — the publisher and the
 * tick's retry budget own it. The decision also carries the
 * `metadata.fb_status` detail marker (`destinationFbStatus`) the
 * tick stamps on the destination, so ADU shows the same error
 * detail Schedule does (spec 204).
 *
 * `userMessage: 'generic-backend'` is for the two app-bug codes
 * (190/2069032, 3): the user sees only {@link ADU_GENERIC_BACKEND_MESSAGE}
 * and the full detail goes to the team log. Every other code shows
 * the user the real reason.
 */
export interface AduPublishErrorInput {
  /** Graph error code, as stored on the job row (`outcome.error.code`). */
  code: string | number | null | undefined;
  /** Graph error subcode, as stored on the job row. */
  subcode: string | number | null | undefined;
  /** Raw error message (Graph message, or the stored reason). */
  message?: string | null | undefined;
  /** HTTP status from the publish diagnostic (`outcome.detail.httpStatus`). */
  httpStatus?: number | null | undefined;
}

export interface AduPublishErrorDecision {
  /** Config status to set, or null when the config keeps its status. */
  aduStatus: AduConfigStatus | null;
  /** Destination status to set, or null when it keeps its status. */
  destinationStatus: 'error' | 'rate_limited' | null;
  /**
   * `metadata.fb_status` marker to stamp on the destination (spec
   * 204) — the specific error detail the ADU card and detail page
   * read. `undefined` = do not touch the marker (no destination
   * flip); `null` = clear it (rate-limited flip — rate-limited rows
   * carry the anchor, not the marker); a marker string = stamp it.
   * Only ever set together with `destinationStatus`.
   */
  destinationFbStatus: DestinationFbStatusMarker | null | undefined;
  /** Account status to set, or null when it keeps its status. */
  accountStatus: 'expired' | null;
  /** Which message the user sees for this failure. */
  userMessage: 'real' | 'generic-backend';
}

/** The only user-visible message for the two app-bug codes. */
export const ADU_GENERIC_BACKEND_MESSAGE =
  'This post could not be published because of a backend issue.';

const CHECK_DEVELOPER_APP_SUBCODES = new Set([2069030, 2069031, 2069033]);
const VOLUME_RATE_LIMIT_CODES = new Set([4, 32, 341, 613, 80001]);
const TRANSIENT_CODES = new Set([1, 2, 17, 500, 502, 503]);
const BODY_LESS_HTTP_STATUSES = new Set([400, 401, 403, 413, 429]);

function parseNumeric(value: string | number | null | undefined): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && /^\d+$/.test(value.trim())) {
    return Number.parseInt(value.trim(), 10);
  }
  return undefined;
}

/** `http_404` (the publisher's code for a body-less HTTP failure). */
function parseHttpCode(value: string | number | null | undefined): number | undefined {
  if (typeof value === 'string') {
    const match = /^http_(\d+)$/.exec(value.trim());
    if (match) return Number.parseInt(match[1]!, 10);
  }
  return undefined;
}

/**
 * The `metadata.fb_status` marker for a config status the mapper
 * sets (spec 204): the marker is the stored spelling of the same
 * reason — `fb_verification_required` stores as `checkpoint`, the
 * rest pass through. `fb_rate_limited` clears the marker
 * (rate-limited rows carry the anchor, not the marker). Any other
 * status carries no marker decision — the marker rides the
 * destination flip, so config-only flips (`statusOnly`) never
 * stamp one.
 */
function markerForAduStatus(
  aduStatus: AduConfigStatus | null,
): DestinationFbStatusMarker | null | undefined {
  switch (aduStatus) {
    case 'fb_verification_required':
      return 'checkpoint';
    case 'invalid_token':
    case 'missing_page_access':
    case 'check_developer_app':
    case 'account_suspended':
    case 'page_restricted':
    case 'page_not_accessible':
    case 'missing_permission':
      return aduStatus;
    case 'fb_rate_limited':
      return null;
    default:
      return undefined;
  }
}

function noFlip(userMessage: 'real' | 'generic-backend' = 'real'): AduPublishErrorDecision {
  return {
    aduStatus: null,
    destinationStatus: null,
    destinationFbStatus: undefined,
    accountStatus: null,
    userMessage,
  };
}

function statusOnly(aduStatus: AduConfigStatus): AduPublishErrorDecision {
  return {
    aduStatus,
    destinationStatus: null,
    // Config-only flip: the destination keeps its status, so the
    // marker is untouched — stamping a reason onto an active
    // destination would assert a cause the record does not state.
    destinationFbStatus: undefined,
    accountStatus: null,
    userMessage: 'real',
  };
}

function invalidToken(): AduPublishErrorDecision {
  return ADU_INVALID_TOKEN_DECISION;
}

/**
 * The invalid-token decision, shared with the worker tick: an
 * auth-kind failure with NO numeric Graph code carries no facts the
 * mapper can branch on (Threads/Instagram auth errors arrive as code
 * 'auth'), so the tick fails closed to this decision instead of
 * leaving a dead token active. Whenever numeric facts exist the
 * mapper's own decision stands.
 *
 * Spec 294: this decision flips ONLY the failing page (its config and
 * its destination, with the marker). It deliberately does NOT expire
 * the account: a single page's 190 proves the PAGE token dead, not
 * the account token — page tokens die independently — and expiring
 * the account would fire the expiry trigger and flip every sibling
 * destination to error, the removed cascade by another name (owner
 * rule 3: a page token never flips its siblings). The account expires
 * only when the account token itself is proven dead (the refresh job
 * or the queue settle classifier), and then the trigger stamps the
 * reason on all of its pages.
 */
export const ADU_INVALID_TOKEN_DECISION: AduPublishErrorDecision = {
  aduStatus: 'invalid_token',
  destinationStatus: 'error',
  destinationFbStatus: 'invalid_token',
  accountStatus: null,
  userMessage: 'real',
};

function verificationRequired(): AduPublishErrorDecision {
  return {
    aduStatus: 'fb_verification_required',
    destinationStatus: 'error',
    destinationFbStatus: markerForAduStatus('fb_verification_required'),
    accountStatus: null,
    userMessage: 'real',
  };
}

function rateLimited(): AduPublishErrorDecision {
  return {
    aduStatus: 'fb_rate_limited',
    destinationStatus: 'rate_limited',
    destinationFbStatus: markerForAduStatus('fb_rate_limited'),
    accountStatus: null,
    userMessage: 'real',
  };
}

/**
 * Spec 356: 368/1404112 — Facebook temporarily limited the PAGE's
 * access for a few days (page-token identity), not the account
 * suspended. Same parking shape as rateLimited (destination
 * `rate_limited`, 3-day anchor, auto-recovery), but the marker is
 * retained so read-back shows "Page restricted", not "Rate limited".
 */
function pageRestricted(): AduPublishErrorDecision {
  return {
    aduStatus: 'page_restricted',
    destinationStatus: 'rate_limited',
    destinationFbStatus: markerForAduStatus('page_restricted'),
    accountStatus: null,
    userMessage: 'real',
  };
}

/**
 * Spec 360: the page itself is deactivated/gone (Graph 190, "This
 * Page access token belongs to a Page that is not accessible", or
 * the uncoded page-gone signal). Same parking shape as
 * pageRestricted — destination `rate_limited`, 3-day anchor, timed
 * re-probe — with the existing `page_not_accessible` label/marker.
 * The account is never flipped: one dead page must not take down
 * its siblings.
 */
function pageNotAccessible(): AduPublishErrorDecision {
  return {
    aduStatus: 'page_not_accessible',
    destinationStatus: 'rate_limited',
    destinationFbStatus: markerForAduStatus('page_not_accessible'),
    accountStatus: null,
    userMessage: 'real',
  };
}

export function evaluateAduPublishError(
  input: AduPublishErrorInput,
): AduPublishErrorDecision {
  const code = parseNumeric(input.code);
  const subcode = parseNumeric(input.subcode);
  const message = (input.message ?? '').toLowerCase();
  const httpStatus =
    parseHttpCode(input.code) ?? (typeof input.httpStatus === 'number' ? input.httpStatus : undefined);

  if (code !== undefined) {
    // 190 — token family. Subcodes refine; 483 has no documented
    // meaning and falls to the generic 190 branch (invalid_token).
    if (code === 190) {
      if (subcode === 459 || subcode === 464) return verificationRequired();
      if (subcode === 492) return statusOnly('missing_page_access');
      if (subcode === 2069031) return statusOnly('check_developer_app');
      if (subcode === 2069032) return noFlip('generic-backend');
      // Spec 360: deactivated page, healthy account — park this page
      // only. Recognised account-death subcodes above still win.
      if (
        subcode !== 458 &&
        subcode !== 460 &&
        subcode !== 463 &&
        message.includes(
          'page access token belongs to a page that is not accessible',
        )
      ) {
        return pageNotAccessible();
      }
      return invalidToken();
    }

    if (code === 102) return invalidToken();

    // 368 — policy / checkpoint family; the subcode decides everything.
    if (code === 368) {
      if (subcode === 4854002 || subcode === 1404078) return verificationRequired();
      if (subcode === 1390008) return rateLimited();
      if (subcode === 1404102 || subcode === 1404082) return noFlip();
      if (subcode === 1404112) return pageRestricted();
      if (message.includes('suspended') || message.includes('disabled')) {
        return pageRestricted();
      }
      if (message.includes('developer app') || message.includes('app is restricted')) {
        return statusOnly('check_developer_app');
      }
      return rateLimited();
    }

    // 400 — the checkpoint arrives here too (400/4854002); anything
    // else with a numeric 400 is a body-less-style failure: no status.
    if (code === 400) {
      if (subcode === 4854002) return verificationRequired();
      return noFlip();
    }

    // 10 / 200–299 — permission family, not a dead token. The
    // 206903x subcodes and the "API access blocked" text are the
    // developer-app signal instead.
    if (code === 10 || (code >= 200 && code <= 299)) {
      if (subcode !== undefined && CHECK_DEVELOPER_APP_SUBCODES.has(subcode)) {
        return statusOnly('check_developer_app');
      }
      if (code === 200 && message.includes('api access blocked')) {
        return statusOnly('check_developer_app');
      }
      return statusOnly('missing_permission');
    }

    // Content codes: the post is at fault, the page stays active.
    if (code === 506 || code === 382 || code === 1363040) return noFlip();
    // Content codes with retry ×2 (publisher-owned): no status.
    if (code === 100 || code === 1609005) return noFlip();
    // Transient codes (retry ×5, tick budget): no status.
    if (TRANSIENT_CODES.has(code)) return noFlip();
    // Volume rate limits (retry with backoff): no status.
    if (
      VOLUME_RATE_LIMIT_CODES.has(code) ||
      (code >= 80000 && code <= 80014)
    ) {
      return noFlip();
    }
    // App bug: no status, no retry, generic backend message only.
    if (code === 3) return noFlip('generic-backend');

    return noFlip();
  }

  // No numeric Graph code: HTTP-level signals only.
  if (
    httpStatus === 404 ||
    message.includes('page not found') ||
    message.includes('does not exist') ||
    message.includes('page access token belongs to a page that is not accessible')
  ) {
    return pageNotAccessible();
  }
  if (httpStatus !== undefined && BODY_LESS_HTTP_STATUSES.has(httpStatus)) {
    return noFlip();
  }
  return noFlip();
}
