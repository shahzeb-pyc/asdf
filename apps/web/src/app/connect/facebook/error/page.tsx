'use client';

import React, { Suspense } from 'react';
import Link from 'next/link';
import { useSearchParams } from 'next/navigation';

import { ConnectStatusLayout } from '@/components/accounts/connect-status-layout';
import { useBrandConfig } from '@/components/brand';
import { Button } from '@/components/shared/ui/button';
import {
  buildScopeRejectionMessage,
  parseMissingScopesParam,
} from '@/lib/facebook-permissions';

/**
 * Reason → copy mapping (spec 136 §3.4, OD-136-4 default: keep the
 * existing map for the reasons it covers).
 *
 * Audit UX1: distinct failures must not all read as "link
 * expired" — a no-app failure sent users into a
 * generate → fail → "expired" loop. `app_not_configured` and
 * `credentials_required` get their own copy: this fires only when
 * neither the workspace's own app nor the shared app is available,
 * so it must not present adding BYOC details as a prerequisite —
 * it is one way the workspace owner can fix it.
 */
export function getConnectErrorCopy(
  reason?: string | null,
  missing?: string | null,
  brandName = 'FBUploadPro'
): {
  title: string;
  description: string;
} {
  if (reason === 'scope_rejected') {
    // Same hard rejection as the direct flow's Accounts banner:
    // nothing was saved, and the missing scopes are named in plain
    // language instead of a generic permissions line.
    return {
      title: 'Facebook Account Not Connected',
      description: buildScopeRejectionMessage(
        parseMissingScopesParam(missing)
      ),
    };
  }
  if (reason === 'cancelled') {
    return {
      title: 'Connection Canceled',
      description: 'Connection canceled. No changes were made. You can close this tab.',
    };
  }
  if (reason === 'oauth_failed' || reason === 'internal_oauth_error') {
    return {
      title: "Couldn't Connect to Facebook",
      description: "Couldn't connect to Facebook. Check your permissions and try again.",
    };
  }
  if (reason === 'account_save_failed') {
    // BL1 fix: a failed account save is not a permissions problem and
    // not an expired link, so it gets its own copy — never the
    // fallthrough below, which would send the user into a
    // generate-a-fresh-link loop for a failure a fresh link cannot fix.
    return {
      title: "Couldn't Save Your Facebook Account",
      description:
        `Facebook approved the connection, but we couldn\u2019t save the account. Nothing was connected. Please try connecting again from your ${brandName} dashboard.`,
    };
  }
  if (reason === 'app_not_configured' || reason === 'credentials_required') {
    // Spec 313: no Facebook app is available for this workspace —
    // neither its own app nor the shared one. A fresh link cannot
    // fix this; the workspace owner can add their own App ID and
    // Secret in Workspace Settings → Facebook, then generate a
    // fresh link.
    return {
      title: 'Facebook Connect Unavailable',
      description:
        'No Facebook app is available for this workspace right now, so the connection can\u2019t be completed. The workspace owner can add their own Facebook App ID and Secret in Workspace Settings → Facebook, then generate a fresh link.',
    };
  }
  if (reason === 'state_expired') {
    // Spec 340: only the post-open connection window ran out. The
    // reference link itself still works, and generating a replacement
    // would revoke it, so the next step is to open the same link again.
    return {
      title: 'Connection Timed Out',
      description:
        'This took too long, so the connection was not completed. Open your connect link again. It still works.',
    };
  }
  if (reason === 'missing_token') {
    // Audit UX1: a link with no token is invalid, not expired —
    // saying "expired" sends the user to regenerate a link that
    // was never valid in the first place.
    return {
      title: 'Connection Link Invalid',
      description:
        `This link is missing its authorization token and can’t be used. Please generate a fresh link from your ${brandName} dashboard.`,
    };
  }
  if (reason === 'expired_or_invalid') {
    return {
      title: 'Connection Link Expired or Invalid',
      description:
        `This connect link has expired or is no longer valid. Normal connect links are valid for 15 minutes. Generate a fresh link from your ${brandName} dashboard.`,
    };
  }
  return {
    title: 'Connection Link Invalid',
    description:
      `This connect link could not be used. Open the link again, or generate a fresh link from your ${brandName} dashboard.`,
  };
}

export function ConnectErrorView({
  reason,
  missing,
}: Readonly<{
  reason?: string | null | undefined;
  missing?: string | null | undefined;
}>) {
  // Spec 191: the dashboard name follows the request's brand.
  const brandConfig = useBrandConfig();
  const { title, description } = getConnectErrorCopy(reason, missing, brandConfig.shortName);

  return (
    <ConnectStatusLayout
      testId="magic-connect-error"
      variant="error"
      title={title}
      description={description}
    >
      {reason === 'cancelled' ? null : (
        // Audit UX1: every failure except an explicit cancel gets a
        // way forward. This device holds no session, so it cannot
        // restart the connect itself — the back action returns the
        // user to the app host, where they can connect again from
        // Accounts (BL1 established this pattern for save failures).
        // Spec 208: the link is relative — this page is served from
        // the brand's app host, so `/` is the brand gateway host
        // (on the white label `app.sajidaliai.online`). An absolute
        // `NEXT_PUBLIC_APP_URL` here would send a NextRise student
        // to the wrong brand's dashboard.
        <Button asChild data-testid="magic-connect-error-back">
          <Link href="/">
            Back to {brandConfig.shortName}
          </Link>
        </Button>
      )}
    </ConnectStatusLayout>
  );
}

function ConnectErrorQueryReader() {
  const searchParams = useSearchParams();
  const reason = searchParams.get('reason');
  const missing = searchParams.get('missing');
  return <ConnectErrorView reason={reason} missing={missing} />;
}

export default function FacebookConnectErrorPage() {
  return (
    <Suspense fallback={<ConnectErrorView />}>
      <ConnectErrorQueryReader />
    </Suspense>
  );
}
