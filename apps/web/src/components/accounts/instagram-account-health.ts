/**
 * Instagram account health — the single model for the Instagram Accounts
 * surface. It mirrors `account-health.ts` (Facebook) but speaks the
 * UNIFIED stored vocabulary, not Facebook's wire vocabulary: the
 * Instagram list route already folds stored `revoked`/`error` into the
 * wire `disconnected`, but this helper also accepts the raw unified
 * values directly, so a caller holding a social-accounts row is never
 * misread (in the Facebook helper, `revoked`/`error` would fall through
 * to `connected` — wrong for Instagram).
 *
 * The three states:
 * - 'connected' — the session is usable for publishing.
 * - 'expired' — the token/session expired; the user must reconnect.
 * - 'error' — the account is in a broken state that reconnecting may fix.
 */

export type InstagramAccountHealth = 'connected' | 'expired' | 'error';

export interface InstagramAccountHealthInput {
  status?: string | null | undefined;
  tokenExpiresAt?: string | Date | null | undefined;
}

export function getInstagramAccountHealth(
  account: InstagramAccountHealthInput,
  now: Date = new Date()
): InstagramAccountHealth {
  if (account.status === 'expired') {
    return 'expired';
  }
  if (account.tokenExpiresAt) {
    const expiresAt = new Date(account.tokenExpiresAt).getTime();
    if (!Number.isNaN(expiresAt) && expiresAt <= now.getTime()) {
      return 'expired';
    }
  }
  if (
    account.status === 'disconnected' ||
    account.status === 'revoked' ||
    account.status === 'error'
  ) {
    return 'error';
  }
  return 'connected';
}

/**
 * True when the account is connected and its token expires within
 * `withinDays` days. Not a health state — only the "renew soon"
 * warning affordance (queued ring + Refresh action), as on Facebook.
 */
export function isInstagramTokenExpiringSoon(
  account: InstagramAccountHealthInput,
  now: Date = new Date(),
  withinDays = 7
): boolean {
  if (getInstagramAccountHealth(account, now) !== 'connected') {
    return false;
  }
  if (!account.tokenExpiresAt) {
    return false;
  }
  const expiresAt = new Date(account.tokenExpiresAt).getTime();
  if (Number.isNaN(expiresAt)) {
    return false;
  }
  const daysRemaining = Math.ceil(
    (expiresAt - now.getTime()) / (1000 * 60 * 60 * 24)
  );
  return daysRemaining > 0 && daysRemaining <= withinDays;
}

/**
 * Theme signal for the health state, mirroring Facebook's
 * `getAccountHealthSignal` (connected → operational, expired/error →
 * critical). The expiring-soon queued signal is applied by the card, as
 * on Facebook — it is not a health state.
 */
export function getInstagramAccountHealthSignal(
  health: InstagramAccountHealth
): 'operational' | 'critical' {
  switch (health) {
    case 'expired':
    case 'error':
      return 'critical';
    case 'connected':
    default:
      return 'operational';
  }
}

export function getInstagramAccountHealthLabel(
  health: InstagramAccountHealth
): string {
  switch (health) {
    case 'expired':
      return 'Session expired';
    case 'error':
      return 'Connection error';
    case 'connected':
    default:
      return 'Connected';
  }
}

/** Subtitle from full-set health counts — same shape as Facebook's, Instagram copy. */
export function computeInstagramSubtitleFromCounts(
  totalCount: number,
  healthCounts: { connected: number; expired: number; error: number }
): string {
  if (totalCount === 0) {
    return 'Connect your first Instagram account.';
  }
  const parts: string[] = [`${healthCounts.connected} connected`];
  if (healthCounts.expired > 0) {
    parts.push(
      `${healthCounts.expired} ${
        healthCounts.expired === 1 ? 'session expired' : 'sessions expired'
      }`
    );
  }
  if (healthCounts.error > 0) {
    parts.push(
      `${healthCounts.error} ${
        healthCounts.error === 1 ? 'connection error' : 'connection errors'
      }`
    );
  }
  return parts.join(' · ');
}

/**
 * Same filter vocabulary as Facebook (`AccountStatusFilter`):
 * `expiring_soon` is a programmatic filter value the list route already
 * implements server-side (IG tokens are 60-day long-lived, so a token
 * within 7 days of expiry is real) — it is passed through to the API,
 * never silently mapped to `all`. The filter bar itself shows only
 * All / Active / Expired tabs, exactly as Facebook's does.
 */
export type InstagramAccountStatusFilter =
  | 'all'
  | 'active'
  | 'expiring_soon'
  | 'expired';

/** Expired-first, then newest — the Facebook list order.
 * `now` is injectable so tests can pin the clock; production callers
 * omit it and get the real current time. Without it, a test fixture
 * built against a fixed "now" is evaluated against the real clock and
 * time-bombs the moment the fixture's expiry passes. */
export function sortInstagramAccountsExpiredFirst<T extends InstagramAccountHealthInput & { createdAt: string | Date }>(
  items: T[],
  now: Date = new Date()
): T[] {
  return [...items].sort((a, b) => {
    const aExpired = getInstagramAccountHealth(a, now) === 'expired' ? 1 : 0;
    const bExpired = getInstagramAccountHealth(b, now) === 'expired' ? 1 : 0;
    if (aExpired !== bExpired) return bExpired - aExpired;
    const aTime = Date.parse(String(a.createdAt)) || 0;
    const bTime = Date.parse(String(b.createdAt)) || 0;
    return bTime - aTime;
  });
}
