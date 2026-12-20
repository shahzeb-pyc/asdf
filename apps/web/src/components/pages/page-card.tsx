'use client';

/**
 * Page card (spec 131 PR-131-2) — rebuilt on the design system:
 * token-backed Tailwind utilities only (zero inline styles), the
 * avatar on `next/image` (the file's raw img element is deleted),
 * and status as icon + text via the Accounts-style `PageStatusMark`
 * (no status dot). Layout, copy, testids, and the click / Enter /
 * Space activation behaviours are preserved (spec §6 parity).
 *
 * The exported `FacebookPageItem` type is a cross-PR contract
 * (consumed by the dedicated section route, PR-131-3) — its shape
 * is frozen in this PR.
 */
import * as React from 'react';
import Image from 'next/image';
import {
  ClockIcon,
  MoveUpRightIcon,
} from 'lucide-react';

import { getUserInitials } from '@/lib/user-initials';
import { formatFollowersUpdatedAt } from '@/lib/format-followers-updated-at';
import { cn } from '@/lib/utils';
import { StatusMark } from '@/components/shared/ui/status-mark';

export type FacebookPageStatus =
  | 'active'
  | 'paused'
  | 'fb_rate_limited'
  | 'page_checkpoint'
  | 'invalid_token'
  | 'disconnected'
  // Spec 155: Facebook publish error statuses from the ADU mapping.
  | 'page_not_accessible'
  | 'missing_page_access'
  | 'missing_permission'
  | 'check_developer_app'
  | 'page_restricted'
  | 'account_suspended'
  | '2fa_required_on_BM';

export interface FacebookPageItem {
  id: string;
  facebookAccountId: string;
  accountDisplayName?: string | null | undefined;
  accountPictureUrl?: string | null | undefined;
  fbPageId: string;
  pageName: string;
  profilePictureUrl?: string | null | undefined;
  category?: string | null | undefined;
  timezone?: string | undefined;
  startingFollowers: number;
  currentFollowers: number;
  followersGained: number;
  /**
   * The list view's duplicate of `currentFollowers` (the server
   * `FacebookPageViewSchema` requires it). The card reads
   * `currentFollowers`; this field exists so fixtures and server
   * payloads typed as this view stay schema-valid.
   */
  followersCount?: number | undefined;
  status: FacebookPageStatus;
  tasks?: string[] | undefined;
  /**
   * Queued post formats no active posting time allows (from
   * destinations.metadata.unmatched_post_types). The card keeps
   * showing 'Active' and adds a needs-attention mark from this flag
   * — shown only while status is active, never when paused or
   * otherwise non-active (the status itself explains those).
   */
  unmatchedPostTypes?: string[] | undefined;
  /**
   * Pages list card queue counts, populated by the Pages list API.
   * `posted` is the all-time `published` total; `publishing`,
   * `skipped` and `cancelled` are never included. Optional so other
   * FacebookPageItem consumers (dedicated section, posting-times)
   * keep working without counts — the card renders zeros then.
   */
  queueCounts?:
    | {
        queued: number;
        posted: number;
        failed: number;
      }
    | undefined;
  /**
   * True when the Pages list counts query failed for this card's
   * slice (R6): the card shows dashes, not zeros, for the counts.
   */
  queueCountsError?: boolean | undefined;
  /**
   * Spec 162: last successful follower check (ISO string), from
   * destinations.metadata.followers_updated_at. Absent when no
   * check has ever stamped it — the dashboard shows a dash then,
   * never a faked time. The list card renders "Updated …" from it
   * (round-2 fix: the prop is live, the dashboard metric card
   * already reads it — dropping it broke the build).
   */
  followersUpdatedAt?: string | null | undefined;
  createdAt: string;
  updatedAt?: string | undefined;
}

export interface PageCardProps {
  page: FacebookPageItem;
  subdomain?: string | undefined;
  onSelectPage?: ((page: FacebookPageItem) => void) | undefined;
  forceAvatarError?: boolean | undefined;
  /** Gold highlight for just-imported cards, shown while the import toast is up. */
  highlighted?: boolean | undefined;
}

export function isPageNeedsAttention(status: FacebookPageStatus): boolean {
  return (
    status === 'invalid_token' ||
    status === 'page_checkpoint' ||
    status === 'fb_rate_limited' ||
    status === 'page_not_accessible' ||
    status === 'missing_page_access' ||
    status === 'missing_permission' ||
    status === 'check_developer_app' ||
    status === 'page_restricted' ||
    status === 'account_suspended' ||
    status === '2fa_required_on_BM'
  );
}

/**
 * Badge labels (spec 155): the shared contracts labels, re-expressed
 * here so the card keeps its local switch — the two must agree (the
 * page-card tests pin both). `active` stays "Active" (owner default
 * 3), `page_checkpoint` stays "Identity Checkpoint" (default 1),
 * and the new error statuses use the ADU wording.
 */
export function getPageStatusLabel(status: FacebookPageStatus): string {
  switch (status) {
    case 'active':
      return 'Active';
    case 'paused':
      return 'Paused';
    case 'invalid_token':
      return 'Invalid token';
    case 'page_checkpoint':
      return 'Identity Checkpoint';
    case 'fb_rate_limited':
      return 'Rate limited';
    case 'page_not_accessible':
      return 'Page not accessible';
    case 'missing_page_access':
      return 'Missing page access';
    case 'missing_permission':
      return 'Missing permission';
    case 'check_developer_app':
      return 'Check developer app';
    case 'page_restricted':
    case 'account_suspended':
      return 'Page restricted';
    case '2fa_required_on_BM':
      return 'BM 2FA required';
    case 'disconnected':
      return 'Disconnected';
    default:
      // Unknown statuses must never read as healthy: an unexpected
      // wire value is a needs-attention state, not 'Active'.
      return 'Needs Attention';
  }
}

/**
 * Added date for the card, from the page's import date (`createdAt`),
 * formatted like "12 Oct 2026". Returns '' for an unparseable date so
 * the card simply omits the line instead of rendering garbage.
 */
export function formatAddedDate(createdAt: string): string {
  const date = new Date(createdAt);
  if (Number.isNaN(date.getTime())) return '';
  return new Intl.DateTimeFormat('en-GB', {
    day: 'numeric',
    month: 'short',
    year: 'numeric',
  }).format(date);
}

/**
 * Page status mark — the shared `StatusMark` (icon + text, NO dot)
 * with this card's testid and type tweaks, so the rendered output is
 * identical to the old local mark. Do not reintroduce StatusDot here.
 */
export type PageStatusMarkKind = 'operational' | 'queued' | 'critical';

export function getPageStatusMarkKind(
  status: FacebookPageStatus
): PageStatusMarkKind {
  if (status === 'active') return 'operational';
  if (status === 'paused') return 'queued';
  return 'critical';
}

export function PageStatusMark({
  status,
  label,
}: Readonly<{ status: FacebookPageStatus; label: string }>) {
  return (
    <StatusMark
      kind={getPageStatusMarkKind(status)}
      label={label}
      testId="page-status"
      className="min-w-0 font-semibold tracking-wide"
      labelClassName="truncate"
    />
  );
}

const RING_CLASSES: Record<PageStatusMarkKind, string> = {
  operational: 'border-2 border-signal-operational',
  queued: 'border-2 border-signal-queued',
  critical: 'border-2 border-signal-critical',
};

/**
 * Short, human-comparable form of a page's Facebook Page ID.
 * Pages can share a display name (and even followers and category), so the
 * ID suffix is the distinguishing line that tells two same-named pages apart.
 */
export function formatPageIdSuffix(fbPageId: string): string {
  const trimmed = fbPageId.trim();
  if (!trimmed) return '';
  return trimmed.length <= 6 ? trimmed : `…${trimmed.slice(-6)}`;
}

export function computeFollowersGained(
  page: Pick<FacebookPageItem, 'currentFollowers' | 'startingFollowers'> & {
    followersGained?: number | undefined;
  }
): number {
  if (typeof page.followersGained === 'number') {
    return page.followersGained;
  }
  const current = page.currentFollowers ?? 0;
  const starting = page.startingFollowers ?? current;
  return current - starting;
}

export function formatFollowersGained(gained: number): string {
  if (gained > 0) {
    return `+${gained.toLocaleString('en-US')}`;
  }
  if (gained < 0) {
    return gained.toLocaleString('en-US');
  }
  return '0';
}

export function PageCard({
  page,
  subdomain,
  onSelectPage,
  forceAvatarError = false,
  highlighted = false,
}: Readonly<PageCardProps>) {
  const [failedAvatarUrl, setFailedAvatarUrl] = React.useState<string | null>(
    forceAvatarError ? (page.profilePictureUrl ?? '__forced__') : null
  );

  const needsAttention = isPageNeedsAttention(page.status);
  // The unmatched-posts mark shows ONLY on active pages: pausing or
  // any other state change never clears the stored flag, but the
  // mark itself is an active-state notice (waiting posts are only
  // actionable while automation runs).
  const showUnmatchedMark =
    page.status === 'active' &&
    Array.isArray(page.unmatchedPostTypes) &&
    page.unmatchedPostTypes.length > 0;
  const statusLabel = getPageStatusLabel(page.status);
  const addedDate = formatAddedDate(page.createdAt);
  const facebookUrl = `https://facebook.com/${page.fbPageId}`;
  const ringClass = RING_CLASSES[getPageStatusMarkKind(page.status)];

  const currentFollowers = page.currentFollowers ?? 0;
  const gained = computeFollowersGained(page);
  const formattedGained = formatFollowersGained(gained);

  // Spec 321: the card shows the gained figure only when it is
  // positive (gated at the render site), so it is always green.
  // formatFollowersGained keeps its negative branch for the detail
  // page, which still uses it.
  const gainedClass = 'text-brand-emerald';

  const rawPageName = page.pageName.trim();
  const initials = rawPageName ? getUserInitials(rawPageName) : 'PG';
  const showAvatarImg =
    Boolean(page.profilePictureUrl) &&
    !forceAvatarError &&
    failedAvatarUrl !== page.profilePictureUrl;

  const targetHref = subdomain
    ? `/tenant/${subdomain}/inapp-schedule/${page.id}`
    : `/inapp-schedule/${page.id}`;

  // The Facebook link inside the card must never trigger the card's own
  // navigation: clicks stopPropagation on the link itself, and keyboard
  // activation is ignored here when the event target is (or is inside) a
  // link, so the link stays independently tab-focusable and activatable.
  const isLinkEventTarget = (e: React.SyntheticEvent): boolean => {
    const target = e.target as HTMLElement | null;
    return Boolean(target && typeof target.closest === 'function' && target.closest('a'));
  };

  const handleActivate = (e?: React.SyntheticEvent) => {
    if (e && isLinkEventTarget(e)) return;
    if (onSelectPage) {
      onSelectPage(page);
    } else if (typeof window !== 'undefined') {
      window.location.href = targetHref;
    }
  };

  const handleKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    if (isLinkEventTarget(e)) return;
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      handleActivate();
    }
  };

  return (
    <div
      role="link"
      tabIndex={0}
      data-testid={`page-card-${page.id}`}
      data-href={targetHref}
      data-highlighted={highlighted ? 'true' : undefined}
      aria-label={`Open ${page.pageName} page details`}
      onClick={handleActivate}
      onKeyDown={handleKeyDown}
      className={cn(
        'group flex min-w-0 cursor-pointer flex-col rounded-md border bg-panel p-card shadow-card animate-page-enter transition-all duration-fast ease-enter outline-none hover:-translate-y-0.5 hover:shadow-elevated focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-link',
        highlighted
          ? 'border-link ring-2 ring-link/40'
          : needsAttention
            ? 'border-signal-critical hover:border-signal-critical'
            : 'border-line hover:border-brand-emerald/40'
      )}
    >
      {/* Top Section: Avatar with Dynamic Status Ring + Identity + Affordance.
          Identity lines, in order: name, Added date, followers + category.
          The name is title size (text-lg) and bold; the followers NUMBER
          stays page-body size (text-body) and bold; the rest of the
          followers line stays muted at metadata size. */}
      <div className="flex items-center gap-4">
        {showAvatarImg ? (
          <Image
            src={page.profilePictureUrl!}
            alt={page.pageName}
            width={56}
            height={56}
            data-testid="page-avatar-img"
            onError={() =>
              setFailedAvatarUrl(page.profilePictureUrl ?? '__error__')
            }
            className={cn('size-14 shrink-0 rounded-full object-cover', ringClass)}
          />
        ) : (
          <div
            data-testid="page-avatar-initials"
            className={cn(
              'flex size-14 shrink-0 items-center justify-center rounded-full bg-subtle text-xl font-bold text-ink',
              ringClass
            )}
          >
            {initials}
          </div>
        )}

        <div className="min-w-0 flex-1">
          <h3
            data-testid="page-name"
            className="m-0 truncate text-lg font-bold leading-heading text-ink"
          >
            {page.pageName}
          </h3>
          {addedDate && (
            <span
              data-testid="page-added-line"
              className="mt-0.5 block truncate text-metadata text-ink-dim"
            >
              Added {addedDate}
            </span>
          )}
          <span
            data-testid="page-followers-line"
            className="mt-0.5 block truncate text-metadata text-ink-sub"
          >
            <span
              data-testid="page-current-followers"
              className="text-body font-bold text-ink tabular-nums"
            >
              {currentFollowers.toLocaleString('en-US')}
            </span>{' '}
            followers
            <span data-testid="page-category">
              {' '}
              · {page.category || 'Facebook Page'}
            </span>
          </span>
          {(() => {
            // Spec 162 (round 2): when the stored total was last
            // updated (daily worker or page import), in the page
            // timezone. Nothing renders when no check has ever
            // stamped it — never a faked time. Same shared
            // formatter as the dashboard metric card and the ADU
            // hub card.
            const updated = formatFollowersUpdatedAt(
              page.followersUpdatedAt,
              page.timezone ?? 'UTC'
            );
            return updated ? (
              <span
                data-testid="page-followers-updated"
                className="mt-0.5 block truncate text-metadata text-ink-dim"
              >
                Updated {updated}
              </span>
            ) : null;
          })()}
        </div>

        {/* Professional circled arrow affordance (muted, gold on hover) */}
        <span
          data-testid="page-card-arrow"
          aria-hidden
          className="flex size-7 shrink-0 items-center justify-center rounded-full border border-line text-ink-sub transition-all duration-fast ease-enter group-hover:border-link group-hover:text-link"
        >
          <MoveUpRightIcon className="size-4" />
        </span>
      </div>

      {/* Facebook link row, full card width (not inside the identity
          column, where the avatar/arrow columns indented it): link flush
          left, gained flush right against the card edge, lined up with
          the Account text in the footer. No forced card height and no
          pinned footer, so the divider follows the content directly. */}
      <div
        data-testid="page-facebook-link-row"
        className="mt-3 flex items-center justify-between gap-4"
      >
        <a
          data-testid="page-facebook-link"
          href={facebookUrl}
          target="_blank"
          rel="noopener noreferrer"
          onClick={(e) => e.stopPropagation()}
          className="min-w-0 shrink-0 truncate text-metadata text-brand-facebook hover:underline"
        >
          Facebook{' '}
          <MoveUpRightIcon aria-hidden className="inline size-3 shrink-0" />
        </a>
        {/* Spec 321: like the ADU card, the gained figure shows only
            when the page actually gained followers — a negative (or
            zero) net is hidden, never shown in red. */}
        {gained > 0 && (
          <span
            data-testid="page-followers-gained"
            className={cn('shrink-0 text-metadata tabular-nums', gainedClass)}
          >
            {formattedGained} gained
          </span>
        )}
      </div>

      {/* Divider + footer, directly under the content (no min height,
          no mt-auto pinning) so no dead space opens up on short cards. */}
      <div aria-hidden className="pt-3">
        <div className="border-t border-line" />
      </div>
      <div className="mt-3 flex items-center justify-between gap-4">
        <PageStatusMark status={page.status} label={statusLabel} />

        <div
          data-testid="page-parent-account"
          className="min-w-0 max-w-45 shrink-0 truncate text-right text-metadata text-ink-sub"
        >
          Account: {page.accountDisplayName || 'Connected Account'}
        </div>
      </div>

      {/* Bottom queue-counts row: display only (plain spans, so a
          click here is the card's own navigation, like anywhere else
          on the card). Each stat is a centred column: a big number
          on top (the dashboard metric token, text-xxxl) with its
          label below it, divided like the ADU card's counts row.
          Order is Posted / Queued / Failed (spec 321, like ADU).
          Numbers use the design-system signal colours — posted
          green, queued gold, failed red — labels stay muted. Zeros
          are always shown; a missing queueCounts (other consumers)
          renders zeros, never a hidden row. On a counts failure
          (queueCountsError, R6) the numbers are dashes with an
          "unavailable" note — never fake zeros. */}
      <div aria-hidden className="pt-3">
        <div className="border-t border-line" />
      </div>
      <div
        data-testid="page-queue-counts"
        className="mt-3 grid grid-cols-3 divide-x divide-line"
      >
        <span
          data-testid="page-posted-stat"
          className="flex flex-col items-center text-center"
        >
          <span
            data-testid="page-posted-count"
            className="text-xxxl font-bold tabular-nums text-signal-operational"
          >
            {page.queueCountsError
              ? '—'
              : (page.queueCounts?.posted ?? 0).toLocaleString('en-US')}
          </span>
          <span className="mt-1 text-metadata text-ink-sub">Posted</span>
        </span>
        <span
          data-testid="page-queued-stat"
          className="flex flex-col items-center text-center"
        >
          <span
            data-testid="page-queued-count"
            className="text-xxxl font-bold tabular-nums text-signal-queued"
          >
            {page.queueCountsError
              ? '—'
              : (page.queueCounts?.queued ?? 0).toLocaleString('en-US')}
          </span>
          <span className="mt-1 text-metadata text-ink-sub">Queued</span>
        </span>
        <span
          data-testid="page-failed-stat"
          className="flex flex-col items-center text-center"
        >
          <span
            data-testid="page-failed-count"
            className="text-xxxl font-bold tabular-nums text-signal-critical"
          >
            {page.queueCountsError
              ? '—'
              : (page.queueCounts?.failed ?? 0).toLocaleString('en-US')}
          </span>
          <span className="mt-1 text-metadata text-ink-sub">Failed</span>
        </span>
      </div>
      {page.queueCountsError ? (
        <p
          data-testid="page-queue-counts-error"
          className="m-0 mt-2 text-center text-metadata text-ink-sub"
        >
          Queue counts unavailable
        </p>
      ) : null}

      {/* Needs-attention mark (no dot — clock icon + text, like the
          status marks): queued posts wait for a posting time that
          allows their type. The page stays Active; this is the
          notice that keeps waiting posts from going unnoticed. */}
      {showUnmatchedMark && (
        <div
          data-testid="page-needs-attention-unmatched"
          role="status"
          className="mt-3 flex items-center gap-1.5 text-metadata font-semibold text-signal-queued"
        >
          <ClockIcon aria-hidden className="size-3.5 shrink-0" />
          <span>
            Needs attention — some queued posts have no matching posting time
          </span>
        </div>
      )}
    </div>
  );
}
