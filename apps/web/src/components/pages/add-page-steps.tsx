'use client';

/**
 * Add Page flow steps (spec 131 PR-131-2, spec §8.4 decomposition) —
 * the two step bodies of the Add Page dialog, extracted from the
 * former 1,233-line modal and rebuilt on the shared/ui primitives
 * (token-backed utilities only, avatars on `next/image`, the page
 * picker on the shared `Checkbox`). All copy, testids, and per-row
 * states are preserved verbatim, including the spec 109 duplicate-
 * name disambiguation (same-named pages are told apart by the
 * Page ID suffix line — never silently merged).
 */
import * as React from 'react';
import Image from 'next/image';
import Link from 'next/link';
import { ChevronRightIcon, SearchIcon } from 'lucide-react';

import { Button } from '@/components/shared/ui/button';
import { Checkbox } from '@/components/shared/ui/checkbox';
import { Input } from '@/components/shared/ui/input';
import { Progress } from '@/components/shared/ui/progress';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/shared/ui/select';
import { getUserInitials } from '@/lib/user-initials';
import { cn } from '@/lib/utils';
import type { FacebookAccountItem } from '@/components/accounts/account-card';
import { formatPageIdSuffix } from '@/components/pages/page-card';

import {
  ADD_PAGE_PAGE_SORT_OPTIONS,
  buildAccountsHref,
  filterBulkRows,
  getSelectableBulkKeys,
  sortBulkRows,
  type AddPagePageSort,
  type BulkDiscoveredPageRow,
} from './add-page-helpers';

/* ------------------------------------------------------------------ */
/* Avatars                                                             */
/* ------------------------------------------------------------------ */

function AccountAvatar({
  account,
}: Readonly<{ account: FacebookAccountItem }>) {
  const [failedUrl, setFailedUrl] = React.useState<string | null>(null);
  const showImg =
    Boolean(account.profilePictureUrl) && failedUrl !== account.profilePictureUrl;
  const trimmedName = account.displayName.trim();
  const initials = trimmedName ? getUserInitials(trimmedName) : 'FB';

  if (showImg) {
    return (
      <Image
        src={account.profilePictureUrl!}
        alt={account.displayName}
        width={36}
        height={36}
        onError={() => setFailedUrl(account.profilePictureUrl ?? '__error__')}
        className="size-9 shrink-0 rounded-full border border-line object-cover"
      />
    );
  }
  return (
    <div className="flex size-9 shrink-0 items-center justify-center rounded-full border border-line bg-subtle text-body font-bold text-ink">
      {initials}
    </div>
  );
}

export function DiscoveredPageAvatar({
  pageName,
  profilePictureUrl,
}: Readonly<{
  pageName: string;
  profilePictureUrl?: string | null | undefined;
}>) {
  const [failedUrl, setFailedUrl] = React.useState<string | null>(null);
  const showImg = Boolean(profilePictureUrl) && failedUrl !== profilePictureUrl;
  const trimmedName = pageName.trim();
  const initials = trimmedName ? getUserInitials(trimmedName) : 'PG';

  if (showImg) {
    return (
      <Image
        src={profilePictureUrl!}
        alt={pageName}
        width={36}
        height={36}
        onError={() => setFailedUrl(profilePictureUrl ?? '__error__')}
        className="size-9 shrink-0 rounded-full border border-line object-cover"
      />
    );
  }

  return (
    <div className="flex size-9 shrink-0 items-center justify-center rounded-full border border-line bg-subtle text-metadata font-bold text-ink">
      {initials}
    </div>
  );
}

function pagesLinkedLabel(count: number): string {
  return `${count} ${count === 1 ? 'page linked' : 'pages linked'}`;
}

/* ------------------------------------------------------------------ */
/* Step 1 — select account                                             */
/* ------------------------------------------------------------------ */

export interface SelectAccountStepProps {
  subdomain: string;
  isLoadingAccounts: boolean;
  activeAccounts: FacebookAccountItem[];
  expiredAccounts: FacebookAccountItem[];
  /**
   * K9: error-health (wire disconnected) accounts. They used to
   * vanish here entirely; they render below with the same
   * reconnect recovery as expired accounts, plus a link to the
   * Accounts surface via the existing Go-to-Accounts action.
   */
  errorAccounts?: FacebookAccountItem[] | undefined;
  onSelectAccount: (account: FacebookAccountItem) => void;
  onReconnectAccount: (account: FacebookAccountItem) => void;
  onGoToAccounts: () => void;
  /**
   * Spec 344: "N pages linked" must count the CALLER's section only
   * (ADU/Schedule precedent) — required, no total-count default that
   * could silently lie in a section surface.
   */
  pagesLinkedCountFor: (account: FacebookAccountItem) => number;
}

export function SelectAccountStep({
  subdomain,
  isLoadingAccounts,
  activeAccounts,
  expiredAccounts,
  errorAccounts = [],
  onSelectAccount,
  onReconnectAccount,
  onGoToAccounts,
  pagesLinkedCountFor,
}: Readonly<SelectAccountStepProps>) {
  const hasAnyAccounts =
    activeAccounts.length > 0 ||
    expiredAccounts.length > 0 ||
    errorAccounts.length > 0;
  const accountsHref = buildAccountsHref(subdomain);

  return (
    <div>
      {isLoadingAccounts && (
        <div
          data-testid="loading-accounts-state"
          className="p-6 text-center text-body text-ink-sub"
        >
          Loading connected Facebook accounts...
        </div>
      )}

      {!isLoadingAccounts && !hasAnyAccounts && (
        <div
          data-testid="no-active-accounts-notice"
          className="flex flex-col items-center p-6 text-center"
        >
          <div className="mb-1 text-body font-semibold text-ink">
            No active Facebook accounts connected
          </div>
          <p className="mb-4 max-w-80 text-body leading-body text-ink-sub">
            Connect a Facebook account first so you can discover and add its
            pages to your workspace.
          </p>
          <Button asChild>
            <Link
              href={accountsHref}
              data-testid="go-to-accounts-btn"
              onClick={onGoToAccounts}
            >
              Go to Facebook Accounts
            </Link>
          </Button>
        </div>
      )}

      {!isLoadingAccounts && activeAccounts.length > 0 && (
        <div
          data-testid="select-account-list"
          className="flex max-h-85 flex-col gap-1 overflow-y-auto"
        >
          {activeAccounts.map((account) => (
            <button
              key={account.id}
              type="button"
              data-testid={`select-account-${account.id}`}
              onClick={() => {
                onSelectAccount(account);
              }}
              className="flex min-h-11 w-full items-center justify-between gap-4 rounded-sm px-row py-row text-left outline-none transition-colors hover:bg-hover focus-visible:outline-2 focus-visible:outline-link"
            >
              <div className="flex min-w-0 items-center gap-4">
                <AccountAvatar account={account} />
                <div className="min-w-0">
                  <div className="truncate text-body font-semibold text-ink">
                    {account.displayName}
                  </div>
                  <div className="mt-0.5 text-metadata text-ink-sub">
                    {pagesLinkedLabel(pagesLinkedCountFor(account))}
                  </div>
                </div>
              </div>
              <ChevronRightIcon
                aria-hidden
                className="size-3.5 shrink-0 text-ink-dim"
              />
            </button>
          ))}
        </div>
      )}

      {!isLoadingAccounts && errorAccounts.length > 0 && (
        <div
          data-testid="error-accounts-list"
          className={cn(
            'flex flex-col gap-1',
            (activeAccounts.length > 0 || expiredAccounts.length > 0) &&
              'mt-4'
          )}
        >
          {errorAccounts.map((account) => (
            <div
              key={account.id}
              data-testid={`error-account-${account.id}`}
              className="flex items-center justify-between gap-4 rounded-sm px-row py-row opacity-55"
            >
              <div className="flex min-w-0 items-center gap-4">
                <AccountAvatar account={account} />
                <div className="min-w-0">
                  <div className="truncate text-body font-semibold text-ink">
                    {account.displayName}
                  </div>
                  <div className="mt-0.5 text-metadata text-ink-sub">
                    {pagesLinkedLabel(pagesLinkedCountFor(account))} · Connection issue
                  </div>
                </div>
              </div>

              <Button
                type="button"
                variant="outline"
                size="sm"
                data-testid={`reconnect-account-${account.id}`}
                onClick={() => onReconnectAccount(account)}
                className="shrink-0 border-signal-critical/35 font-semibold text-signal-critical hover:bg-signal-critical/10 hover:text-signal-critical-on-tint"
              >
                Reconnect
              </Button>
            </div>
          ))}
        </div>
      )}

      {!isLoadingAccounts && expiredAccounts.length > 0 && (
        <div
          data-testid="expired-accounts-list"
          className={cn(
            'flex flex-col gap-1',
            (activeAccounts.length > 0 || errorAccounts.length > 0) &&
              'mt-4'
          )}
        >
          {expiredAccounts.map((account) => (
            <div
              key={account.id}
              data-testid={`expired-account-${account.id}`}
              className="flex items-center justify-between gap-4 rounded-sm px-row py-row opacity-55"
            >
              <div className="flex min-w-0 items-center gap-4">
                <AccountAvatar account={account} />
                <div className="min-w-0">
                  <div className="truncate text-body font-semibold text-ink">
                    {account.displayName}
                  </div>
                  <div className="mt-0.5 text-metadata text-ink-sub">
                    {pagesLinkedLabel(pagesLinkedCountFor(account))} · Session expired
                  </div>
                </div>
              </div>

              <Button
                type="button"
                variant="outline"
                size="sm"
                data-testid={`reconnect-account-${account.id}`}
                onClick={() => onReconnectAccount(account)}
                className="shrink-0 border-signal-critical/35 font-semibold text-signal-critical hover:bg-signal-critical/10 hover:text-signal-critical-on-tint"
              >
                Reconnect
              </Button>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

/* ------------------------------------------------------------------ */
/* Bulk steps (spec 342) — Schedule-owned copy of the ADU pattern     */
/* ------------------------------------------------------------------ */

function schedulePagesLinkedLabel(account: FacebookAccountItem): string {
  const count = account.scheduleConnectedPagesCount ?? 0;
  return `${count} ${count === 1 ? 'page linked' : 'pages linked'}`;
}

export interface BulkSelectAccountsStepProps {
  isLoadingAccounts: boolean;
  activeAccounts: FacebookAccountItem[];
  selectedAccountIds: string[];
  accountSearchQuery: string;
  onAccountSearchChange: (value: string) => void;
  onToggleAccount: (accountId: string) => void;
  onToggleAllAccounts: () => void;
}

export function BulkSelectAccountsStep({
  isLoadingAccounts,
  activeAccounts,
  selectedAccountIds,
  accountSearchQuery,
  onAccountSearchChange,
  onToggleAccount,
  onToggleAllAccounts,
}: Readonly<BulkSelectAccountsStepProps>) {
  const filteredAccounts = activeAccounts.filter((account) =>
    account.displayName
      .toLowerCase()
      .includes(accountSearchQuery.trim().toLowerCase())
  );
  const allChecked =
    activeAccounts.length > 0 &&
    activeAccounts.every((account) => selectedAccountIds.includes(account.id));

  if (isLoadingAccounts) {
    return (
      <p
        data-testid="loading-accounts-state"
        className="p-6 text-center text-body text-ink-sub"
      >
        Loading accounts and pages…
      </p>
    );
  }

  return (
    <div>
      <div className="mb-1 flex flex-wrap items-center justify-between gap-4 px-0.5">
        <div className="relative flex max-w-60 flex-1 items-center">
          <SearchIcon
            className="pointer-events-none absolute left-2.5 size-3.5 text-ink-dim"
            aria-hidden
          />
          <Input
            type="text"
            data-testid="accounts-search-input"
            value={accountSearchQuery}
            onChange={(e) => onAccountSearchChange(e.target.value)}
            placeholder="Filter accounts..."
            aria-label="Filter accounts"
            className="border-line bg-canvas pl-8 shadow-none"
          />
        </div>
        <div className="flex items-center gap-2">
          <span className="text-metadata text-ink-sub">
            {activeAccounts.length}{' '}
            {activeAccounts.length === 1 ? 'account found' : 'accounts found'}
          </span>
          {activeAccounts.length > 0 && (
            <button
              type="button"
              data-testid="select-all-accounts-btn"
              aria-pressed={allChecked}
              onClick={onToggleAllAccounts}
              className="inline-flex min-h-11 items-center px-2 text-metadata font-semibold text-link outline-none focus-visible:outline-2 focus-visible:outline-link"
            >
              {allChecked ? 'Deselect All' : 'Select All'}
            </button>
          )}
        </div>
      </div>
      <div
        data-testid="select-account-list"
        className="flex max-h-85 flex-col overflow-y-auto border-t border-line"
      >
        {filteredAccounts.map((account) => {
          const checked = selectedAccountIds.includes(account.id);
          return (
            <label
              key={account.id}
              data-testid={`select-account-${account.id}`}
              className={cn(
                'flex cursor-pointer items-center gap-4 rounded-xs border-b border-line px-3 py-2.5 transition-colors hover:bg-hover',
                checked ? 'bg-subtle' : 'bg-transparent'
              )}
            >
              <Checkbox
                data-testid={`account-checkbox-${account.id}`}
                checked={checked}
                onCheckedChange={() => onToggleAccount(account.id)}
              />
              <AccountAvatar account={account} />
              <span className="min-w-0 flex-1">
                <span className="block truncate text-body font-semibold text-ink">
                  {account.displayName}
                </span>
                <span className="mt-0.5 block text-metadata text-ink-sub">
                  {schedulePagesLinkedLabel(account)}
                </span>
              </span>
            </label>
          );
        })}
      </div>
      {filteredAccounts.length === 0 && (
        <p
          data-testid="no-active-accounts-notice"
          className="p-6 text-center text-body text-ink-sub"
        >
          {activeAccounts.length === 0
            ? 'No active Facebook accounts connected.'
            : 'No accounts match your search.'}
        </p>
      )}
    </div>
  );
}

export function DiscoverProgressStep({
  done,
  total,
}: Readonly<{ done: number; total: number }>) {
  const value = total === 0 ? 0 : Math.round((done / total) * 100);
  return (
    <div data-testid="discover-progress" className="px-2 py-8 text-center">
      <p className="text-body font-bold text-ink">
        Loading pages from {done} of {total} accounts…
      </p>
      <p className="mt-1 text-metadata text-ink-sub">
        Pages from every selected account are loaded together.
      </p>
      <Progress
        className="mx-auto mt-4 max-w-80"
        value={value}
        aria-label={`Loading pages from ${done} of ${total} accounts`}
      />
    </div>
  );
}

export interface BulkDiscoverEntry {
  status: 'loading' | 'ready' | 'error';
  rows: BulkDiscoveredPageRow[];
  error: string | null;
  truncated: boolean;
  partial: boolean;
  droppedCount: number;
}

export interface BulkSelectPagesStepProps {
  selectedAccounts: FacebookAccountItem[];
  discoverByAccount: Record<string, BulkDiscoverEntry | undefined>;
  rows: BulkDiscoveredPageRow[];
  selectedPageKeys: string[];
  pageSearchQuery: string;
  onPageSearchChange: (value: string) => void;
  pageSort: AddPagePageSort;
  onPageSortChange: (sort: AddPagePageSort) => void;
  onTogglePage: (key: string) => void;
  onToggleAllPages: () => void;
  onRetryDiscover: (accountId: string) => void;
}

export function BulkSelectPagesStep({
  selectedAccounts,
  discoverByAccount,
  rows,
  selectedPageKeys,
  pageSearchQuery,
  onPageSearchChange,
  pageSort,
  onPageSortChange,
  onTogglePage,
  onToggleAllPages,
  onRetryDiscover,
}: Readonly<BulkSelectPagesStepProps>) {
  const selectableKeys = getSelectableBulkKeys(rows);
  const allChecked =
    selectableKeys.length > 0 &&
    selectableKeys.every((key) => selectedPageKeys.includes(key));
  const visibleRows = sortBulkRows(
    filterBulkRows(rows, pageSearchQuery),
    pageSort
  );
  const anyLoadingOrError = selectedAccounts.some((account) => {
    const entry = discoverByAccount[account.id];
    return !entry || entry.status === 'loading' || entry.status === 'error';
  });

  return (
    <div className="flex flex-col gap-2">
      {selectedAccounts.map((account) => {
        const entry = discoverByAccount[account.id];
        if (!entry || entry.status === 'loading') {
          return (
            <p
              key={account.id}
              data-testid={`discovering-${account.id}`}
              className="text-body text-ink-sub"
            >
              Finding Facebook Pages on {account.displayName}…
            </p>
          );
        }
        if (entry.status === 'error') {
          return (
            <div
              key={account.id}
              data-testid={`discover-error-${account.id}`}
              role="alert"
              className="flex flex-wrap items-center justify-between gap-4 rounded-sm border border-signal-critical/25 bg-signal-critical/10 px-3 py-2"
            >
              <span className="text-body text-signal-critical">
                {account.displayName}: {entry.error}
              </span>
              <Button
                type="button"
                variant="outline"
                size="sm"
                data-testid={`discover-retry-${account.id}`}
                onClick={() => onRetryDiscover(account.id)}
              >
                Retry
              </Button>
            </div>
          );
        }
        if (!entry.truncated && !entry.partial && entry.droppedCount === 0) {
          return null;
        }
        return (
          <div key={account.id} className="flex flex-col gap-2">
            <p className="text-metadata font-semibold text-ink-sub">
              {account.displayName}
            </p>
            {entry.truncated && (
              <div
                data-testid={`discover-truncated-${account.id}`}
                role="status"
                className="rounded-sm border border-link/25 bg-link/10 px-3 py-2 text-body leading-body text-ink"
              >
                Only the first 500 pages from this account are shown — this
                account has more pages on Facebook, so the list below may not
                include every page.
              </div>
            )}
            {entry.partial && (
              <div
                data-testid={`discover-partial-${account.id}`}
                role="status"
                className="flex flex-wrap items-center justify-between gap-4 rounded-sm border border-link/25 bg-link/10 px-3 py-2 text-body leading-body text-ink"
              >
                <span>
                  Some pages couldn&apos;t be loaded from Facebook, so this
                  list may be incomplete.
                </span>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  data-testid={`discover-retry-${account.id}`}
                  onClick={() => onRetryDiscover(account.id)}
                >
                  Retry
                </Button>
              </div>
            )}
            {entry.droppedCount > 0 && (
              <div
                data-testid={`discover-dropped-${account.id}`}
                role="status"
                className="rounded-sm border border-link/25 bg-link/10 px-3 py-2 text-body leading-body text-ink"
              >
                {entry.droppedCount}{' '}
                {entry.droppedCount === 1 ? 'item' : 'items'} from Facebook{' '}
                {entry.droppedCount === 1 ? 'was' : 'were'} left out —{' '}
                {entry.droppedCount === 1 ? 'it had' : 'they had'} no category
                or page tasks, so {entry.droppedCount === 1 ? 'it may' : 'they may'}{' '}
                not be a page.
              </div>
            )}
          </div>
        );
      })}

      {rows.length > 0 && (
        <>
          <div className="mb-1 flex flex-wrap items-center justify-between gap-4 px-0.5">
            <div className="relative flex max-w-60 flex-1 items-center">
              <SearchIcon
                className="pointer-events-none absolute left-2.5 size-3.5 text-ink-dim"
                aria-hidden
              />
              <Input
                type="text"
                data-testid="modal-page-search-input"
                value={pageSearchQuery}
                onChange={(e) => onPageSearchChange(e.target.value)}
                placeholder="Filter pages..."
                aria-label="Filter pages"
                className="border-line bg-canvas pl-8 shadow-none"
              />
            </div>
            <div className="flex items-center gap-2">
              <span className="text-metadata text-ink-sub">
                {rows.length} {rows.length === 1 ? 'page found' : 'pages found'}
              </span>
              <Select
                value={pageSort}
                onValueChange={(value) =>
                  onPageSortChange(value as AddPagePageSort)
                }
              >
                <SelectTrigger
                  aria-label="Sort pages by followers"
                  size="sm"
                  data-testid="pages-sort-select"
                >
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {ADD_PAGE_PAGE_SORT_OPTIONS.map((option) => (
                    <SelectItem key={option} value={option}>
                      {option}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
              {selectableKeys.length > 0 && (
                <button
                  type="button"
                  data-testid="select-all-pages-btn"
                  aria-pressed={allChecked}
                  onClick={onToggleAllPages}
                  className="inline-flex min-h-11 items-center px-2 text-metadata font-semibold text-link outline-none focus-visible:outline-2 focus-visible:outline-link"
                >
                  {allChecked ? 'Deselect All' : 'Select All'}
                </button>
              )}
            </div>
          </div>
          <div
            data-testid="discovered-pages-list"
            className="flex max-h-85 flex-col overflow-y-auto border-t border-line"
          >
            {visibleRows.map((row) => {
              const checked = row.isImported || selectedPageKeys.includes(row.key);
              const isSelected = !row.isImported && checked;
              const suffix = formatPageIdSuffix(row.fbPageId);
              return (
                <label
                  key={row.key}
                  data-testid={`discovered-page-row-${row.accountId}-${row.fbPageId}`}
                  className={cn(
                    'flex items-center gap-4 rounded-xs border-b border-line px-3 py-2.5 transition-colors',
                    isSelected ? 'bg-subtle' : 'bg-transparent',
                    row.isImported
                      ? 'cursor-default opacity-60'
                      : 'cursor-pointer hover:bg-hover'
                  )}
                >
                  <Checkbox
                    data-testid={`discovered-page-checkbox-${row.accountId}-${row.fbPageId}`}
                    checked={checked}
                    disabled={row.isImported}
                    onCheckedChange={() => {
                      if (!row.isImported) onTogglePage(row.key);
                    }}
                  />
                  <DiscoveredPageAvatar
                    pageName={row.pageName}
                    profilePictureUrl={row.profilePictureUrl}
                  />
                  <span className="min-w-0 flex-1">
                    <span className="block truncate text-body font-semibold text-ink">
                      {row.pageName}
                    </span>
                    <span className="mt-0.5 block truncate text-metadata text-ink-sub">
                      {row.category || 'Facebook Page'}
                      {row.followers !== null && (
                        <>
                          {' • '}
                          {row.followers.toLocaleString('en-US')} followers
                        </>
                      )}
                      {suffix ? ` · Page ID ${suffix}` : ''}
                    </span>
                    <span className="mt-0.5 block truncate text-metadata text-ink-sub">
                      via {row.accountName}
                    </span>
                  </span>
                  {row.isImported && (
                    <span
                      data-testid={`already-added-${row.accountId}-${row.fbPageId}`}
                      className="shrink-0 text-metadata font-medium text-ink-dim"
                    >
                      Already added
                    </span>
                  )}
                </label>
              );
            })}
          </div>
        </>
      )}
      {rows.length === 0 && !anyLoadingOrError && (
        <p className="p-6 text-center text-body text-ink-sub">
          No pages on the selected accounts.
        </p>
      )}
      {rows.length > 0 && visibleRows.length === 0 && (
        <p className="p-6 text-center text-body text-ink-sub">
          No pages match your search.
        </p>
      )}
    </div>
  );
}
