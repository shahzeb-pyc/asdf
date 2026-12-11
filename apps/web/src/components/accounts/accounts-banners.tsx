'use client';

/**
 * Accounts banners (spec 131 PR-131-1, spec §8.4 decomposition) —
 * extracted from the former accounts route and rebuilt on the
 * shared/ui `Banner` primitive (UI Rule 2/22: account-level states
 * are persistent banners with their own fix action, presented as
 * colour + icon + text). Copy is preserved verbatim (spec §6.3);
 * testids are preserved for the parity suites.
 */
import { Banner } from '@/components/shared/ui/banner';
import { Button } from '@/components/shared/ui/button';

interface FeedbackBannerProps {
  notice: { type: 'success' | 'error'; message: string };
  onDismiss: () => void;
  /** BL1 fix: optional fix action, e.g. Connect again after a failed save. */
  onConnectAgain?: (() => void) | undefined;
  /** BL2 fix: optional fix action, e.g. Reconnect the expected account after a mismatch. */
  onReconnectExpected?: (() => void) | undefined;
  /** BL2 fix: display name used in the Reconnect action label, when known. */
  expectedAccountName?: string | undefined;
}

export function FeedbackBanner({
  notice,
  onDismiss,
  onConnectAgain,
  onReconnectExpected,
  expectedAccountName,
}: Readonly<FeedbackBannerProps>) {
  const actions = (
    <>
      {onReconnectExpected ? (
        <Button
          type="button"
          variant="link"
          data-testid="oauth-reconnect-expected-btn"
          onClick={onReconnectExpected}
          className="font-semibold"
        >
          {expectedAccountName ? `Reconnect ${expectedAccountName}` : 'Reconnect account'}
        </Button>
      ) : null}
      {onConnectAgain ? (
        <Button
          type="button"
          variant="link"
          data-testid="oauth-connect-again-btn"
          onClick={onConnectAgain}
          className="font-semibold"
        >
          Connect again
        </Button>
      ) : null}
    </>
  );
  return (
    <Banner
      data-testid="oauth-feedback-banner"
      variant={notice.type === 'success' ? 'success' : 'critical'}
      title={notice.message}
      onDismiss={onDismiss}
      action={onReconnectExpected || onConnectAgain ? actions : undefined}
      className="mb-6 border border-line"
    />
  );
}
