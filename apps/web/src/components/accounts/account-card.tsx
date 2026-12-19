'use client';

/**
 * Account card (spec 300) — rebuilt in the Pages-card style
 * (`components/pages/page-card.tsx`): 56px avatar with the status ring,
 * title-size name, "Connected {date}" line, then a divider and a footer
 * row (health mark left, actions right). No minimum height and no pinned
 * footer, so the card is only as tall as its content — the old
 * `min-h-40` + `justify-between` left a big empty middle.
 *
 * The "N pages linked" affordance is gone (owner order, folded into this
 * redesign): no count, no link, no expanded linked-pages list. The
 * `totalConnectedPages` / `totalConnectedPagesCount` fields stay on the item type
 * because the disconnect dialog renders its linked-pages warning from
 * them — the card just no longer renders them.
 *
 * Token-backed Tailwind utilities only (zero inline styles), avatars on
 * `next/image` with `unoptimized` (spec 170 F4: the Vercel image
 * optimiser 402s — OPTIMIZED_IMAGE_REQUEST_PAYMENT_REQUIRED — on
 * these Facebook avatar URLs, so the optimiser is bypassed entirely
 * and the stored URL loads directly; the rendered element is still a
 * plain img element with the direct URL, never a `/_next/image` request),
 * and status as icon + text via `AccountHealthMark` below (a thin wrapper over the
 * shared `StatusMark`, no status dot:
 * connected is the tick, expired/error is the cross, expiring-soon is
 * the clock) fed by the single account-health model in `account-health.ts`
 * (logic carried over untouched). Layout, copy, testids, and the
 * hover/disconnect/reconnect behaviours are preserved from the
 * previous implementation (spec §6 parity).
 */
import * as React from 'react';
import Image from 'next/image';
import { ExternalLinkIcon, TriangleAlertIcon } from 'lucide-react';

import { Button } from '@/components/shared/ui/button';
import { StatusMark, type StatusMarkKind } from '@/components/shared/ui/status-mark';
import { getUserInitials } from '@/lib/user-initials';
import { cn } from '@/lib/utils';
import {
  getAccountHealth,
  getAccountHealthLabel,
  getAccountHealthSignal,
  isTokenExpiringSoon,
} from './account-health';

export interface FacebookAccountLinkedPageItem {
  id: string;
  pageName: string;
  profilePictureUrl?: string | null | undefined;
}

export interface FacebookAccountItem {
  id: string;
  fbAccountId: string;
  displayName: string;
  profilePictureUrl?: string | null | undefined;
  gender?: string | null | undefined;
  accountLink?: string | null | undefined;
  status: 'active' | 'disconnected' | 'expired';
  tokenExpiresAt?: string | null | undefined;
  totalConnectedPagesCount: number;
  /** Spec 342: In-App Schedule-section linked pages only. */
  scheduleConnectedPagesCount?: number | undefined;
  /** Spec 344: Auto Repost (mirror)-section linked pages only. */
  mirrorConnectedPagesCount?: number | undefined;
  totalConnectedPages?: FacebookAccountLinkedPageItem[] | undefined;
  createdAt: string;
  updatedAt?: string | undefined;
}

export interface AccountCardProps {
  account: FacebookAccountItem;
  onReconnect?: ((account: FacebookAccountItem) => void) | undefined;
  onDisconnect?: ((account: FacebookAccountItem) => void) | undefined;
  /** Opens the bulk transfer dialog (spec 350). */
  onTransferAll?: ((account: FacebookAccountItem) => void) | undefined;
  forceAvatarError?: boolean | undefined;
  /** Briefly true right after this account connects — gold highlight while its toast shows. */
  highlighted?: boolean | undefined;
}

/**
 * Initials for an account or page display name, with a caller-chosen fallback
 * when the name is blank.
 */
function initialsFor(name: string | null | undefined, fallback: string): string {
  if (!name || !name.trim()) return fallback;
  return getUserInitials(name);
}

const RING_CLASSES = {
  operational: 'border-signal-operational',
  queued: 'border-signal-queued',
  critical: 'border-signal-critical',
  idle: 'border-signal-idle',
} as const;

/**
 * Account-card status mark — icon + text only, deliberately NOT the
 * shared `StatusDot` (which renders a coloured dot before its icon).
 * The card's tick already says "connected" and its cross says
 * "expired/error", so the dot is redundant here. Other `StatusDot`
 * consumers are untouched by this local mark.
 * `idle` is unreachable from the card's health model (connected maps to
 * operational, expired/error to critical, expiring-soon to queued) and
 * keeps the shared component's circle icon only for exhaustiveness.
 */
function AccountHealthMark({
  status,
  label,
}: Readonly<{
  status: StatusMarkKind;
  label: string;
}>) {
  return (
    <StatusMark
      kind={status}
      label={label}
      testId="account-health-mark"
      className="font-medium"
    />
  );
}

function AccountAvatar({
  profilePictureUrl,
  displayName,
  showAvatarImg,
  initials,
  ringClass,
  onAvatarError,
}: Readonly<{
  profilePictureUrl?: string | null | undefined;
  displayName: string;
  showAvatarImg: boolean;
  initials: string;
  ringClass: string;
  onAvatarError: () => void;
}>) {
  if (showAvatarImg && profilePictureUrl) {
    return (
      // Spec 170 F4: unoptimized — the Vercel image optimiser 402s on
      // Facebook avatar URLs (HAR: all 14 account avatars failed with
      // OPTIMIZED_IMAGE_REQUEST_PAYMENT_REQUIRED, 1–2.6 s queued each),
      // so the stored URL loads directly as a plain img element, never via
      // /_next/image. Size follows the Pages card (56px); ring and
      // initials fallback are unchanged.
      <Image
        src={profilePictureUrl}
        alt={displayName}
        width={56}
        height={56}
        unoptimized
        data-testid="account-avatar-img"
        onError={onAvatarError}
        className={cn('size-14 shrink-0 rounded-full border-2 object-cover', ringClass)}
      />
    );
  }
  return (
    <div
      data-testid="account-avatar-initials"
      className={cn(
        'flex size-14 shrink-0 items-center justify-center rounded-full border-2 bg-subtle text-xl font-bold text-ink',
        ringClass
      )}
    >
      {initials}
    </div>
  );
}

export function AccountCard({
  account,
  onReconnect,
  onDisconnect,
  onTransferAll,
  forceAvatarError = false,
  highlighted = false,
}: Readonly<AccountCardProps>) {
  const health = getAccountHealth(account);
  const isExpired = health === 'expired';
  const isError = health === 'error';
  const isExpiringSoon = isTokenExpiringSoon(account);
  const statusSignal =
    health === 'connected' && isExpiringSoon
      ? 'queued'
      : getAccountHealthSignal(health);
  // Audit UX2: a connected account whose token expires soon
  // must say so, not just show a clock next to "Connected".
  const statusLabel =
    health === 'connected' && isExpiringSoon
      ? 'Expires soon'
      : getAccountHealthLabel(health);
  const ringClass = RING_CLASSES[statusSignal];
  const showReconnect = isExpired || isExpiringSoon || isError;

  const [failedAvatarUrl, setFailedAvatarUrl] = React.useState<string | null>(
    forceAvatarError ? (account.profilePictureUrl ?? '__forced__') : null
  );

  const formattedDate = React.useMemo(() => {
    try {
      const d = new Date(account.createdAt);
      return d.toLocaleDateString('en-US', {
        month: 'short',
        day: 'numeric',
        year: 'numeric',
      });
    } catch {
      return 'recently';
    }
  }, [account.createdAt]);

  const initials = initialsFor(account.displayName, 'FB');
  const showAvatarImg =
    Boolean(account.profilePictureUrl) &&
    !forceAvatarError &&
    failedAvatarUrl !== account.profilePictureUrl;

  return (
    <div
      data-testid={`account-card-${account.id}`}
      data-highlighted={highlighted ? 'true' : undefined}
      className={cn(
        'flex flex-col rounded-md border bg-panel p-6 shadow-card animate-page-enter transition-all duration-fast ease-enter hover:-translate-y-0.5 hover:shadow-elevated',
        highlighted
          ? 'border-link ring-2 ring-link/40'
          : isExpired
            ? 'border-signal-critical'
            : 'border-line'
      )}
    >
      {/* Profile Header — Pages-card style: 56px avatar, title-size name. */}
      <div className="flex items-center gap-4">
        <AccountAvatar
          profilePictureUrl={account.profilePictureUrl}
          displayName={account.displayName}
          showAvatarImg={showAvatarImg}
          initials={initials}
          ringClass={ringClass}
          onAvatarError={() => setFailedAvatarUrl(account.profilePictureUrl ?? '__error__')}
        />

        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-1 overflow-hidden">
            <h3 data-testid="account-name" className="m-0 truncate text-lg font-bold leading-heading text-ink">
              {account.displayName}
            </h3>

            {account.accountLink && (
              <a
                href={account.accountLink}
                target="_blank"
                rel="noopener noreferrer"
                title="View Facebook Profile"
                aria-label={`View ${account.displayName}'s Facebook Profile`}
                data-testid="account-profile-link"
                className="inline-flex shrink-0 items-center text-ink-dim outline-none hover:text-ink focus-visible:outline-2 focus-visible:outline-link"
              >
                <ExternalLinkIcon className="size-3.5" aria-hidden />
              </a>
            )}
          </div>

          <span data-testid="account-connected-date" className="mt-0.5 block truncate text-metadata text-ink-dim">
            Connected {formattedDate}
          </span>
        </div>
      </div>

      {/* Session Expired Alert (Only rendered when expired, zero token validity days) */}
      {isExpired && (
        <div
          data-testid="account-expired-alert"
          className="mt-4 flex items-center gap-1.5 rounded-sm border border-signal-critical/25 bg-signal-critical/10 px-2.5 py-1.5 text-metadata font-medium text-signal-critical-on-tint"
        >
          <TriangleAlertIcon className="size-3.5 shrink-0" aria-hidden />
          <span>Session expired — reconnect to resume publishing</span>
        </div>
      )}

      {/* Divider + footer, directly under the content (no min height,
          no mt-auto pinning) so no dead space opens up on short cards —
          the Pages-card pattern. Spacing matches approved mockup v2:
          20px above the divider, 16px below it. */}
      <div aria-hidden className="pt-5">
        <div className="border-t border-line" />
      </div>
      <div className="mt-4 flex flex-wrap items-center justify-between gap-2">
        <span data-testid="account-health-label" className="inline-flex">
          <AccountHealthMark status={statusSignal} label={statusLabel} />
        </span>

        <div className="flex flex-wrap items-center gap-2">
          {showReconnect && (
            <Button
              type="button"
              data-testid="account-reconnect-button"
              variant={isExpired || isError ? 'default' : 'outline'}
              onClick={() => onReconnect?.(account)}
            >
              <span>
                {isExpired || isError ? 'Reconnect account' : 'Refresh connection'}
              </span>
            </Button>
          )}

          {onTransferAll && (
            <Button
              type="button"
              variant="outline"
              data-testid="account-transfer-all-button"
              onClick={() => onTransferAll(account)}
            >
              <span>Transfer all pages</span>
            </Button>
          )}

          <Button
            type="button"
            variant="ghost"
            data-testid="account-disconnect-button"
            onClick={() => onDisconnect?.(account)}
            className="text-ink-dim hover:bg-signal-critical/10 hover:text-signal-critical-on-tint"
          >
            Disconnect
          </Button>
        </div>
      </div>
    </div>
  );
}
