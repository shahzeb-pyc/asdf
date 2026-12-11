/**
 * Accounts list — pure helpers (spec 131 PR-131-1, spec §8.4 decomposition).
 *
 * Extracted verbatim from the former 1,208-line accounts route: the
 * sorting/filtering/subtitle computations, the BYOC gating predicate
 * (still used by the Instagram/Threads Accounts shells, whose
 * connects remain BYOC-gated), and the OAuth-return notice resolver.
 * Names and behaviour are preserved exactly — the parity suites
 * (tests/ui/accounts.test.tsx) import them from here, and the
 * Accounts shell consumes the same functions, so list ordering,
 * subtitle copy, gating semantics, and notice copy can never drift
 * between the route and its tests.
 *
 * Spec 313: Facebook connect is no longer gated on BYOC — the
 * workspace falls back to the global Vinsmoke Media Meta app, so
 * the Facebook Accounts shell never reads the BYOC check and the
 * old `resolveConnectClick` routing (connect / prompt / retry) is
 * deleted. The server remains the enforcement point: when neither
 * a BYOC row nor the global app exists, the initiator/callback fail
 * loud with `credentials_required`, which `resolveOAuthRedirectNotice`
 * still resolves below.
 */
import {
  getAccountHealth,
  type AccountHealth,
} from '@/components/accounts/account-health';
import type { FacebookAccountItem } from '@/components/accounts/account-card';
import {
  buildScopeRejectionMessage,
  parseMissingScopesParam,
} from '@/lib/facebook-permissions';

export type AccountStatusFilter = 'all' | 'active' | 'expiring_soon' | 'expired' | 'error';

export function sortAccountsExpiredFirst(items: FacebookAccountItem[]): FacebookAccountItem[] {
  return [...items].sort((a, b) => {
    const aExpired = a.status === 'expired' ? 1 : 0;
    const bExpired = b.status === 'expired' ? 1 : 0;
    if (aExpired !== bExpired) {
      return bExpired - aExpired;
    }
    const aTime = Date.parse(a.createdAt) || 0;
    const bTime = Date.parse(b.createdAt) || 0;
    return bTime - aTime;
  });
}

export function filterAccountsList(
  items: FacebookAccountItem[],
  searchQuery: string,
  statusFilter: AccountStatusFilter
): FacebookAccountItem[] {
  const normalizedQuery = searchQuery.trim().toLowerCase();
  return items.filter((account) => {
    const matchesSearch =
      normalizedQuery.length === 0 ||
      account.displayName.toLowerCase().includes(normalizedQuery);

    let matchesStatus = true;
    if (statusFilter === 'active') {
      matchesStatus = account.status === 'active';
    } else if (statusFilter === 'expired') {
      matchesStatus = account.status === 'expired';
    } else if (statusFilter === 'expiring_soon') {
      if (account.status === 'expired' || !account.tokenExpiresAt) {
        matchesStatus = false;
      } else {
        const days = Math.ceil(
          (new Date(account.tokenExpiresAt).getTime() - Date.now()) / (1000 * 60 * 60 * 24)
        );
        matchesStatus = days > 0 && days <= 7;
      }
    }

    return matchesSearch && matchesStatus;
  });
}

/**
 * Accounts tab subtitle derived from the single account-health model
 * (Spec 102: `getAccountHealth`). Never a blanket "All operational" —
 * the subtitle reflects the real per-account state.
 */
/**
 * Unfiltered accounts subtitle from full-set health counts (the
 * paginated API's `healthCounts`), without needing the full account
 * list in memory. This is the single copy source; see
 * computeAccountsSubtitle below, which derives the same counts from
 * an array and delegates here.
 */
export function computeAccountsSubtitleFromCounts(
  totalCount: number,
  healthCounts: { connected: number; expired: number; error: number }
): string {
  if (totalCount === 0) {
    return 'Connect your first Facebook account to manage pages and publish reels.';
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

export function computeAccountsSubtitle(
  accounts: FacebookAccountItem[],
  filteredCount: number,
  isFiltered: boolean
): string {
  const totalCount = accounts.length;
  if (totalCount === 0) {
    return 'Connect your first Facebook account to manage pages and publish reels.';
  }
  if (isFiltered) {
    return `Showing ${filteredCount} of ${totalCount} ${
      totalCount === 1 ? 'account' : 'accounts'
    }`;
  }
  const healthCounts: Record<AccountHealth, number> = {
    connected: 0,
    expired: 0,
    error: 0,
  };
  for (const account of accounts) {
    healthCounts[getAccountHealth(account)] += 1;
  }
  return computeAccountsSubtitleFromCounts(totalCount, healthCounts);
}

/**
 * Audit BG11 — the single "expired for list purposes" predicate
 * both list paths must share (it mirrors the shell's
 * getAccountHealth: an expired wire status OR a past token is
 * expired, regardless of the other field). The old code let the
 * SQL path and the Supabase path disagree: SQL counted
 * active+past-token as expired but not disconnected+past-token,
 * while the Supabase filter counted only the wire status — so
 * the same filter returned different accounts per path, and a
 * disconnected account with a past token was counted as expired
 * but excluded from the expired filter. `status` here is the
 * WIRE status (active/expired/disconnected).
 */
export function isAccountExpiredForList(
  status: string,
  tokenExpiresAt: string | Date | null | undefined,
  now: Date = new Date()
): boolean {
  if (status === 'expired') return true;
  if (!tokenExpiresAt) return false;
  const expiresAt =
    tokenExpiresAt instanceof Date
      ? tokenExpiresAt.getTime()
      : new Date(tokenExpiresAt).getTime();
  return !Number.isNaN(expiresAt) && expiresAt <= now.getTime();
}

/**
 * Connect is gated only when the Facebook App ID and Secret are known to be
 * missing — not while the check is running, and not when the check failed
 * (the retry banner covers that case instead).
 *
 * Spec 313: no longer used by the Facebook Accounts shell (Facebook
 * connect falls back to the global app instead of gating on BYOC),
 * but kept for the Instagram/Threads Accounts shells, whose
 * connects remain BYOC-gated.
 */
export function isConnectGatedByMissingCredentials(status: {
  isLoading: boolean;
  isConfigured: boolean;
  error: string | null;
}): boolean {
  return !status.isLoading && !status.isConfigured && !status.error;
}

export function resolveOAuthRedirectNotice(searchParams: {
  get: (key: string) => string | null;
}): {
  notice: {
    type: 'success' | 'error';
    message: string;
    /** BL1 fix: when true, the banner offers a Connect-again action. */
    connectAgain?: boolean;
    /** BL2 fix: when true, the banner offers a Reconnect action for the expected account. */
    reconnectExpected?: boolean;
    /** BL2 fix: display name of the account that still needs reconnecting. */
    expectedAccountName?: string | undefined;
  };
  /** Account name carried by the redirect, when present — used to highlight its card. */
  accountName?: string | undefined;
  keysToRemove: string[];
} | null {
  const reconnectedMismatch = searchParams.get('reconnected_mismatch');
  if (reconnectedMismatch === '1') {
    const newAccountName = searchParams.get('newAccountName') || 'another account';
    const expectedAccountName = searchParams.get('expectedAccountName') || 'the expired account';
    return {
      notice: {
        // BL2 fix: the mismatched account IS connected (auto-saved as a
        // separate account by the callback) — the copy must say so
        // plainly instead of reading like the connect failed, and the
        // banner offers a Reconnect action for the expected account.
        type: 'error',
        message: `${newAccountName} is now connected as a separate account. ${expectedAccountName} still needs to be reconnected.`,
        reconnectExpected: true,
        expectedAccountName:
          searchParams.get('expectedAccountName') || undefined,
      },
      keysToRemove: ['reconnected_mismatch', 'newAccountName', 'expectedAccountName'],
    };
  }

  const connected = searchParams.get('connected');
  if (connected === 'already') {
    const accountName = searchParams.get('accountName') || 'Account';
    return {
      notice: {
        type: 'success',
        message: `${accountName} already connected — session refreshed`,
      },
      accountName,
      keysToRemove: ['connected', 'accountName'],
    };
  }

  if (connected === '1') {
    // Option B dialogue: name + connected only, never pages, never the
    // old "successfully" banner wording. The callback sets accountName
    // on fresh directs; the fallback covers only legacy URLs without it.
    const accountName = searchParams.get('accountName') || undefined;
    return {
      notice: {
        type: 'success',
        message: accountName ? `${accountName} connected` : 'Facebook account connected',
      },
      accountName,
      keysToRemove: ['connected', 'accountName'],
    };
  }

  const error = searchParams.get('error');
  if (error) {
    if (error === 'scope_rejected') {
      // Hard scope rejection: nothing was saved, so the banner
      // offers a fresh connect (connectAgain) and names the
      // actually missing scopes in plain language.
      return {
        notice: {
          type: 'error',
          message: buildScopeRejectionMessage(
            parseMissingScopesParam(searchParams.get('missing'))
          ),
          connectAgain: true,
        },
        keysToRemove: ['error', 'missing'],
      };
    }
    if (error === 'account_save_failed') {
      // BL1 fix: a failed save is not a permissions problem, so it must
      // not fall through to the generic permissions copy below. The
      // banner carries a Connect-again action (see accounts-shell).
      return {
        notice: {
          type: 'error',
          message:
            'We couldn\u2019t save your Facebook account after Facebook approved the connection. Nothing was connected. Please try connecting again.',
          connectAgain: true,
        },
        keysToRemove: ['error'],
      };
    }
    if (error === 'credentials_required') {
      // Spec 313: the server fails loud with this code only when
      // NEITHER a BYOC row NOR the global app exists — a platform
      // misconfiguration, not a missing workspace step. The copy
      // must not present BYOC as required: adding their own app
      // details is one way the workspace owner can fix it, not a
      // prerequisite for connecting.
      return {
        notice: {
          type: 'error',
          message:
            'Facebook accounts can\u2019t be connected right now — no Facebook app is available for this workspace. The workspace owner can add their own Facebook App ID and Secret in Workspace Settings → Facebook.',
        },
        keysToRemove: ['error', 'tab'],
      };
    }
    // Audit UX9: session failures are not permission problems —
    // they must not flatten into the permissions copy.
    if (error === 'unauthorized') {
      return {
        notice: {
          type: 'error',
          message:
            'Your session expired while connecting to Facebook. Please sign in again, then connect the account.',
        },
        keysToRemove: ['error'],
      };
    }
    if (error === 'session_mismatch') {
      return {
        notice: {
          type: 'error',
          message:
            'You switched accounts during the Facebook connection. Please try connecting again.',
        },
        keysToRemove: ['error'],
      };
    }
    const isCancelled = error === 'access_denied' || error === 'user_cancelled';
    const message = isCancelled
      ? 'Connection canceled. No changes were made.'
      : "Couldn't connect to Facebook. Check your permissions and try again.";
    return {
      notice: {
        type: 'error',
        message,
      },
      keysToRemove: ['error'],
    };
  }

  return null;
}
