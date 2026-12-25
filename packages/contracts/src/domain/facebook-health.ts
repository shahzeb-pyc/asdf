import type { FacebookAccountStatus, FacebookPageStatus } from './facebook.js';

export const FB_RATE_LIMITED_COOLDOWN_DAYS = 3;
export const FB_RATE_LIMITED_COOLDOWN_MS =
  FB_RATE_LIMITED_COOLDOWN_DAYS * 24 * 60 * 60 * 1000;

export interface GraphApiErrorEvaluation {
  accountStatus: FacebookAccountStatus;
  pageStatus: FacebookPageStatus;
  isTransient: boolean;
  requiresReauth: boolean;
  requiresManualVerification?: boolean;
  message: string;
}

/**
 * Page-gone signal, shared with the worker publisher and the mirror
 * tick (spec 155): a body-less HTTP 404, or a message saying the
 * page is gone, means `page_not_accessible` — the page was removed
 * or the account lost access to it. Spec 360 adds the evidenced
 * deactivated-page message (Graph 190, "This Page access token
 * belongs to a Page that is not accessible") so an uncoded arrival
 * of the same fact classifies the same way; the coded 190 branch
 * below handles it at the source.
 */
export function isPageGoneSignal(
  message?: string | null | undefined,
  httpStatus?: number | null | undefined
): boolean {
  if (httpStatus === 404) return true;
  const text = (message ?? '').toLowerCase();
  return (
    text.includes('page not found') ||
    text.includes('does not exist') ||
    text.includes('page access token belongs to a page that is not accessible')
  );
}

const CHECK_DEVELOPER_APP_SUBCODES = new Set([2069030, 2069031, 2069033]);

/**
 * Maps Facebook Graph API error codes and subcodes to internal domain health states.
 * - Error 190 / 102 (with subcodes 458, 460, 463, 467, 483 or general): maps to expired / invalid_token, requiring re-auth.
 *   EXCEPTIONS inside 190: subcodes 459 and 464 are identity checkpoints, not dead
 *   tokens — they map to page_checkpoint + manual verification with the account kept
 *   active; subcode 492 is a missing page role, not a dead token — it maps to
 *   missing_page_access with the account kept active (spec 155, ADU table);
 *   subcode 2069031 is a developer-app problem — check_developer_app (spec 155);
 *   subcode 2069032 is an app bug (wrong token type) — active/active,
 *   non-transient, no re-auth, and the ADU mapper turns it into a generic
 *   backend message. Spec 360: a 190 whose message is the evidenced
 *   deactivated-page text ("This Page access token belongs to a Page
 *   that is not accessible") is the PAGE gone, not the account dead —
 *   page_not_accessible with the account kept active, parked on the
 *   timed re-probe shape (coarse rate_limited + marker + 3-day anchor,
 *   spec 356 pattern). Recognised account-death subcodes still win.
 * - Error 10 / 200-299: permission family, not a dead token (spec 155,
 *   ADU table): subcodes 2069030/2069031/2069033, or 200 + "api access
 *   blocked", map to check_developer_app; everything else maps to
 *   missing_permission. The account stays active and no re-auth is
 *   required — previously this whole family mapped to invalid_token +
 *   expired + reauth, which expired accounts for permission errors.
 * - Error 3: app bug (API Method the app lacks the capability for) — active/active,
 *   non-transient, no re-auth; the ADU mapper turns it into a generic backend message.
 * - Error 368:
 *   - Subcode 1390008 (or default 368): "We limit how often you can post, comment or do other things..." -> maps pageStatus to 'fb_rate_limited' with 3-day auto-recovery to 'active'.
 *   - Subcode 4854002: "Confirm your identity before you can publish as this Page." -> maps pageStatus to 'page_checkpoint' (requires user mobile login & verification, then manual reactivation).
 *   - Subcode 1404078: Page Publishing Authorization incomplete -> page_checkpoint + manual verification (was misrouted to fb_rate_limited with a wrong 3-day auto-recovery).
 *   - Subcode 1404082: "You've already posted this. Posting the same content repeatedly..." -> keeps pageStatus 'active', marks post as failed (isTransient: false) with reason.
 *   - Subcode 1404102: link against Community Standards -> keeps pageStatus 'active', marks post as failed (isTransient: false) with reason. It used to fall to the default-368 branch (fb_rate_limited with a wrong 3-day auto-recovery).
 *   - Subcode 1404112, or a message naming suspension / disablement -> page_restricted (spec 356: the page-token identity is temporarily restricted for a few days, not the account suspended; 3-day auto-recovery like fb_rate_limited).
 *   - A message naming the developer app / a restricted app -> check_developer_app (spec 155, ADU table).
 * - Error 400 with subcode 4854002: the same identity checkpoint arriving with
 *   top-level code 400, not 368 — page_checkpoint + manual verification (branch on
 *   the subcode, not only on code 368; it used to fall into the generic 4xx bucket).
 * - Error 506: Duplicate post -> keeps pageStatus 'active', marks post as failed (isTransient: false) with duplicate reason.
 * - Error 1609005: Bad/unreachable link -> keeps pageStatus 'active', marks post as failed (isTransient: false) with bad link reason.
 * - Error 4, 17, 32, 341, 613, 80000-80014 (API call volume rate limits): keeps accountStatus and pageStatus 'active' with isTransient: true.
 *
 * The optional `message` argument refines the 190 deactivated-page
 * row (spec 360) and the 368 and 10/200-299 rows above. Existing
 * `(code, subcode)` callers are unaffected.
 */
export function evaluateGraphApiError(
  code: number,
  errorSubcode?: number,
  message?: string | null | undefined
): GraphApiErrorEvaluation | null {
  const lowerMessage = (message ?? '').toLowerCase();
  if (code === 190 || code === 102) {
    if (errorSubcode === 458) {
      return {
        accountStatus: 'expired',
        pageStatus: 'invalid_token',
        isTransient: false,
        requiresReauth: true,
        message: 'Application authorization was revoked by the user.',
      };
    }
    // Subcodes 459 (user checkpointed) and 464 (unconfirmed user) are
    // identity checkpoints, not dead tokens: the account stays active
    // and the user verifies in the Meta app instead of reconnecting.
    if (errorSubcode === 459 || errorSubcode === 464) {
      return {
        accountStatus: 'active',
        pageStatus: 'page_checkpoint',
        isTransient: false,
        requiresReauth: false,
        requiresManualVerification: true,
        message:
          'Confirm your identity before you can publish as this Page. Log in to Facebook on a mobile device, switch to this Page, confirm verification, and then turn automation back on.',
      };
    }
    if (errorSubcode === 460) {
      return {
        accountStatus: 'expired',
        pageStatus: 'invalid_token',
        isTransient: false,
        requiresReauth: true,
        message: 'User password changed or session was invalidated.',
      };
    }
    if (errorSubcode === 463) {
      return {
        accountStatus: 'expired',
        pageStatus: 'invalid_token',
        isTransient: false,
        requiresReauth: true,
        message: 'Access token has expired.',
      };
    }
    if (errorSubcode === 492) {
      return {
        accountStatus: 'active',
        pageStatus: 'missing_page_access',
        isTransient: false,
        requiresReauth: false,
        message:
          'User associated with the Page access token does not have an appropriate role on the Page.',
      };
    }
    // Subcode 2069031 is a developer-app problem, not a dead token:
    // the app's access is blocked, so the page waits on a developer
    // app fix instead of a reconnect (spec 155, ADU table).
    if (errorSubcode === 2069031) {
      return {
        accountStatus: 'active',
        pageStatus: 'check_developer_app',
        isTransient: false,
        requiresReauth: false,
        message:
          'Access is blocked for this page. Fix the problem in your developer app, then turn posting back on.',
      };
    }
    // Subcode 2069032 is an app bug (wrong token type — the call needs
    // a Page token and got a user token), not a dead token: nothing
    // flips and nothing retries. The ADU mapper turns it into a
    // generic backend message with the full detail in the team log.
    if (errorSubcode === 2069032) {
      return {
        accountStatus: 'active',
        pageStatus: 'active',
        isTransient: false,
        requiresReauth: false,
        message:
          'The app called Facebook with the wrong token type. This is an app issue, not an account issue.',
      };
    }
    // Spec 360: the page itself is deactivated/gone — Facebook says
    // the PAGE access token belongs to a Page that is not accessible.
    // The account token is not proven dead (siblings kept posting in
    // the evidenced case), so the account stays active and only this
    // page parks as page_not_accessible on the timed re-probe shape.
    // Non-transient: a definitive page state, not a throttle — the
    // failed item fails and the next due attempt after the 3-day
    // window is the re-probe.
    if (
      lowerMessage.includes(
        'page access token belongs to a page that is not accessible'
      )
    ) {
      return {
        accountStatus: 'active',
        pageStatus: 'page_not_accessible',
        isTransient: false,
        requiresReauth: false,
        message:
          'This Page access token belongs to a Page that is not accessible.',
      };
    }
    return {
      accountStatus: 'expired',
      pageStatus: 'invalid_token',
      isTransient: false,
      requiresReauth: true,
      message: 'Access token is invalid or revoked.',
    };
  }

  // Error 10 or 200-299: Facebook Permission / Authorization Denied.
  // A permission error, not a dead token (spec 155, ADU table): the
  // 206903x subcodes and the "API access blocked" text are the
  // developer-app signal; everything else is a missing permission.
  // The account stays active and no re-auth is required.
  if (code === 10 || (code >= 200 && code <= 299)) {
    if (
      (errorSubcode !== undefined &&
        CHECK_DEVELOPER_APP_SUBCODES.has(errorSubcode)) ||
      (code === 200 && lowerMessage.includes('api access blocked'))
    ) {
      return {
        accountStatus: 'active',
        pageStatus: 'check_developer_app',
        isTransient: false,
        requiresReauth: false,
        message:
          'Access is blocked for this page. Fix the problem in your developer app, then turn posting back on.',
      };
    }
    return {
      accountStatus: 'active',
      pageStatus: 'missing_permission',
      isTransient: false,
      requiresReauth: false,
      message:
        'A permission this page needs is missing, so posting is paused. Ask an admin to grant the permission, then turn posting back on.',
    };
  }

  // Error 3: API Method — the app called an endpoint or HTTP method it
  // lacks the capability for. An app bug, not a dead token and not
  // retryable: nothing flips. The ADU mapper turns it into a generic
  // backend message with the full detail in the team log.
  if (code === 3) {
    return {
      accountStatus: 'active',
      pageStatus: 'active',
      isTransient: false,
      requiresReauth: false,
      message:
        'The app called a Facebook API method it does not have the capability for. This is an app issue, not an account issue.',
    };
  }

  // Error 506: Duplicate Post
  if (code === 506) {
    return {
      accountStatus: 'active',
      pageStatus: 'active',
      isTransient: false,
      requiresReauth: false,
      message: 'This post is identical to the one previously shared and was rejected as duplicate.',
    };
  }

  // Error 1609005: Bad Link URL
  if (code === 1609005) {
    return {
      accountStatus: 'active',
      pageStatus: 'active',
      isTransient: false,
      requiresReauth: false,
      message: 'The provided link URL cannot be loaded or is unreachable by Facebook.',
    };
  }

  // Error 400 with subcode 4854002: the same identity checkpoint as
  // 368/4854002, arriving with top-level code 400 instead of 368.
  // Branch on the subcode, not only on code 368 — it used to fall
  // into the generic 4xx bucket and lose the checkpoint meaning.
  if (code === 400 && errorSubcode === 4854002) {
    return {
      accountStatus: 'active',
      pageStatus: 'page_checkpoint',
      isTransient: false,
      requiresReauth: false,
      requiresManualVerification: true,
      message:
        'Confirm your identity before you can publish as this Page. Log in to Facebook on a mobile device, switch to this Page, confirm verification, and then turn automation back on.',
    };
  }

  // Error 368: Facebook Page Policy / Action Restriction Subcodes
  if (code === 368) {
    // Subcode 4854002: "Confirm your identity before you can publish as this Page."
    if (errorSubcode === 4854002) {
      return {
        accountStatus: 'active',
        pageStatus: 'page_checkpoint',
        isTransient: false,
        requiresReauth: false,
        requiresManualVerification: true,
        message:
          'Confirm your identity before you can publish as this Page. Log in to Facebook on a mobile device, switch to this Page, confirm verification, and then turn automation back on.',
      };
    }

    // Subcode 1404078: Page Publishing Authorization incomplete — a
    // verification hold, not a rate limit. It used to fall to the
    // default 368 branch (fb_rate_limited with a wrong 3-day
    // auto-recovery that would wrongly re-activate it).
    if (errorSubcode === 1404078) {
      return {
        accountStatus: 'active',
        pageStatus: 'page_checkpoint',
        isTransient: false,
        requiresReauth: false,
        requiresManualVerification: true,
        message:
          'Page Publishing Authorization is incomplete. Complete verification in the Meta app, then turn automation back on.',
      };
    }

    // Subcode 1404082: "You've already posted this. Posting the same content repeatedly..."
    if (errorSubcode === 1404082) {
      return {
        accountStatus: 'active',
        pageStatus: 'active',
        isTransient: false,
        requiresReauth: false,
        message:
          "You've already posted this. Posting the same content repeatedly is not allowed by Facebook.",
      };
    }

    // Subcode 1404102: the link goes against Community Standards — a
    // per-post permanent failure, not a page rate limit. Mirrors the
    // 1404082 branch: page stays active, no reauth, no transient retry.
    if (errorSubcode === 1404102) {
      return {
        accountStatus: 'active',
        pageStatus: 'active',
        isTransient: false,
        requiresReauth: false,
        message:
          'This link goes against Facebook Community Standards. Remove the link or use a different one.',
      };
    }

    // Subcode 1404112, or a message naming suspension / disablement:
    // spec 356 — publishing acts as the page, so Facebook's "your
    // account has limited access to the site for a few days" is the
    // PAGE temporarily restricted, not the connected account
    // suspended (sibling pages on the same accounts kept posting).
    // Temporary like fb_rate_limited: same 3-day auto-recovery, no
    // reauth; a still-live restriction re-parks on the next attempt.
    if (
      errorSubcode === 1404112 ||
      lowerMessage.includes('suspended') ||
      lowerMessage.includes('disabled')
    ) {
      return {
        accountStatus: 'active',
        pageStatus: 'page_restricted',
        isTransient: true,
        requiresReauth: false,
        message:
          "Facebook has temporarily limited this page's access for security reasons. Posting resumes on its own once the restriction lifts, usually within a few days.",
      };
    }

    // A message naming the developer app / a restricted app: the
    // app's access is blocked (spec 155, ADU table).
    if (
      lowerMessage.includes('developer app') ||
      lowerMessage.includes('app is restricted')
    ) {
      return {
        accountStatus: 'active',
        pageStatus: 'check_developer_app',
        isTransient: false,
        requiresReauth: false,
        message:
          'Access is blocked for this page. Fix the problem in your developer app, then turn posting back on.',
      };
    }

    // Subcode 1390008 (or default 368): "We limit how often you can post, comment or do other things..."
    return {
      accountStatus: 'active',
      pageStatus: 'fb_rate_limited',
      isTransient: true,
      requiresReauth: false,
      message:
        'We limit how often you can post, comment or do other things. Page is marked fb_rate_limited and will automatically turn active after 3 days.',
    };
  }

  // API request volume rate limit codes: 4 (app), 17 (user), 32 (page), 341 (app limit), 613 (custom), 80000-80014 (BUC)
  if (
    code === 4 ||
    code === 17 ||
    code === 32 ||
    code === 341 ||
    code === 613 ||
    (code >= 80000 && code <= 80014)
  ) {
    return {
      accountStatus: 'active',
      pageStatus: 'active',
      isTransient: true,
      requiresReauth: false,
      message:
        'Facebook Graph API rate limit reached. Please back off temporarily.',
    };
  }

  return null;
}

export interface TokenExpiryEvaluation {
  isExpired: boolean;
  daysRemaining: number | null;
  status: FacebookAccountStatus;
}

/**
 * Evaluates token expiration horizons relative to current time.
 */
export function evaluateTokenExpiry(
  tokenExpiresAt: Date | string | null | undefined,
  now: Date = new Date()
): TokenExpiryEvaluation {
  if (!tokenExpiresAt) {
    return {
      isExpired: false,
      daysRemaining: null,
      status: 'active',
    };
  }

  const expiresDate = new Date(tokenExpiresAt);
  const diffMs = expiresDate.getTime() - now.getTime();

  if (diffMs <= 0) {
    return {
      isExpired: true,
      daysRemaining: 0,
      status: 'expired',
    };
  }

  const daysRemaining = Math.ceil(diffMs / (1000 * 60 * 60 * 24));
  return {
    isExpired: false,
    daysRemaining,
    status: 'active',
  };
}

/**
 * Dynamically computes account health status taking token expiration into account.
 */
export function evaluateAccountHealth(
  account: {
    status: FacebookAccountStatus;
    tokenExpiresAt?: Date | string | null;
  },
  now: Date = new Date()
): FacebookAccountStatus {
  if (account.status === 'disconnected') {
    return 'disconnected';
  }

  if (account.tokenExpiresAt) {
    const expiry = evaluateTokenExpiry(account.tokenExpiresAt, now);
    if (expiry.isExpired) {
      return 'expired';
    }
  }

  return account.status;
}

/**
 * Dynamically computes Page health status:
 * - 'paused': user explicitly paused publishing on this Page; remains 'paused' until manually resumed.
 * - 'fb_rate_limited' (Error 368 / Subcode 1390008) automatically turns back to 'active' after 3 days.
 * - 'page_restricted' (Error 368 / Subcode 1404112, spec 356) likewise turns back to 'active' after 3 days.
 * - 'page_not_accessible' parked on the timed re-probe shape (spec 360)
 *   likewise turns back to 'active' after 3 days — the next attempt
 *   re-probes the page; a still-gone page re-parks with a fresh anchor.
 * - 'page_checkpoint' (Error 368 / Subcode 4854002) remains 'page_checkpoint' until manually turned to 'active'.
 */
export function evaluatePageHealth(
  page: {
    status: FacebookPageStatus;
    updatedAt?: Date | string | null;
    rateLimitedAt?: Date | string | null;
  },
  now: Date = new Date()
): FacebookPageStatus {
  if (page.status === 'paused') {
    return 'paused';
  }

  // Spec 360: page_not_accessible flips only on its explicit park
  // anchor — a legacy error row carrying the marker (pre-360 shape)
  // has no anchor and must never read active on updated_at age.
  const effectiveTimestamp =
    page.status === 'page_not_accessible'
      ? page.rateLimitedAt
      : (page.rateLimitedAt ?? page.updatedAt);
  if (
    (page.status === 'fb_rate_limited' ||
      page.status === 'page_restricted' ||
      page.status === 'page_not_accessible') &&
    effectiveTimestamp
  ) {
    const rateLimitedDate = new Date(effectiveTimestamp);
    const elapsedMs = now.getTime() - rateLimitedDate.getTime();
    if (elapsedMs >= FB_RATE_LIMITED_COOLDOWN_MS) {
      return 'active';
    }
  }

  return page.status;
}

/**
 * Spec 361 — account session check. The Accounts section has only
 * two statuses (Connected / Session expired); Session expired means
 * the account session cannot publish anymore, for any reason. The
 * session probe (`GET /me/accounts` with the user token) flips an
 * account to expired ONLY on an auth/checkpoint-class Graph error,
 * classified here so the daily refresh, the publish-checkpoint
 * trigger, and the backfill all share one rule.
 */
export type FacebookSessionProbeVerdict =
  | 'session_dead'
  | 'session_alive'
  | 'inconclusive';

export interface FacebookSessionProbeError {
  httpStatus?: number | null | undefined;
  code?: number | null | undefined;
  subcode?: number | null | undefined;
  message?: string | null | undefined;
}

/**
 * True when a publish error is checkpoint-class (the trigger for an
 * immediate session probe, spec 361): the classifier's
 * `page_checkpoint` bucket — 190/459, 190/464, 368/4854002,
 * 368/1404078, 400/4854002. Page-gone, page-restricted, rate-limit
 * and every other class return false: page errors alone never probe
 * or flip the account.
 */
export function isFacebookCheckpointGraphError(
  code: number,
  errorSubcode?: number,
  message?: string | null | undefined
): boolean {
  return (
    evaluateGraphApiError(code, errorSubcode, message)?.pageStatus ===
    'page_checkpoint'
  );
}

/**
 * Classifies a session-probe Graph error. `session_dead` only when
 * the shared classifier says the account is expired (dead-token
 * family) or checkpointed (on a user-token probe the identity
 * checkpoint is the account's), or an HTTP 401 arrives with no
 * parseable Graph code. Everything else — transient/5xx,
 * rate limits, permission/app/page classes, malformed bodies — is
 * `inconclusive` and must never flip the account. A successful
 * probe is `session_alive` by definition and never reaches here.
 */
export function evaluateFacebookSessionProbeError(
  error: FacebookSessionProbeError
): Exclude<FacebookSessionProbeVerdict, 'session_alive'> {
  const code = typeof error.code === 'number' ? error.code : undefined;
  if (code !== undefined) {
    const evaluation = evaluateGraphApiError(
      code,
      typeof error.subcode === 'number' ? error.subcode : undefined,
      error.message
    );
    if (
      evaluation &&
      (evaluation.accountStatus === 'expired' ||
        evaluation.pageStatus === 'page_checkpoint')
    ) {
      return 'session_dead';
    }
    return 'inconclusive';
  }
  if (error.httpStatus === 401) return 'session_dead';
  return 'inconclusive';
}
