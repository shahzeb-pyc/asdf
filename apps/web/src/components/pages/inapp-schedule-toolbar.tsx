'use client';

/**
 * In-App Schedule scale toolbar (spec 131 PR-131-2, spec §8.4 decomposition) —
 * extracted from the former in-app-schedule route and rebuilt on the shared/ui
 * primitives. Spec 321 restyles it to the ADU hub's filter row: the search
 * is the ADU pill (rounded-full, border-line-strong, bg-panel, shadow-card,
 * h-control-lg) with the same Escape-to-clear behaviour and clear
 * affordance; the status-detail and account Selects are the same pill
 * shape; the sort is the ADU sort dropdown (Attention First default);
 * the four status tabs sit at the filter row's right end (ml-auto) and
 * wrap below on narrow screens instead of squeezing. Testids, roles,
 * and labels are preserved verbatim for parity.
 */
import * as React from 'react';
import { SearchIcon, XIcon } from 'lucide-react';

import { Input } from '@/components/shared/ui/input';
import {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectLabel,
  SelectTrigger,
  SelectValue,
} from '@/components/shared/ui/select';
import {
  FB_PAGE_STATUS_FILTER_OPTIONS,
  FB_PAGE_STATUS_FILTER_TO_WIRE,
  type FbPageStatusFilterOption,
} from '@fbuploadpro/contracts';
import { cn } from '@/lib/utils';

import {
  PAGE_SORT_OPTIONS,
  type PageSort,
  type PageStatusFilter,
} from './inapp-schedule-helpers';

/**
 * One account filter option (R16): the VALUE is the account id, so
 * two accounts sharing a display name never collapse into one
 * option; the LABEL is what the user reads. A display-name value
 * survives only as a legacy fallback for page-slice accounts the
 * accounts list does not carry (see pages-shell).
 */
export interface PageAccountFilterOption {
  value: string;
  label: string;
}

export interface InAppScheduleScaleToolbarProps {
  searchQuery: string;
  onSearchChange: (value: string) => void;
  statusFilter: PageStatusFilter;
  onStatusFilterChange: (value: PageStatusFilter) => void;
  accountFilter: string;
  onAccountFilterChange: (value: string) => void;
  accountOptions: PageAccountFilterOption[];
  attentionCount?: number | undefined;
  /**
   * Spec 155: the exact wire status from the status-detail Select
   * ('' = All Statuses). Twelve tabs would not fit, so the
   * per-status choice is a dropdown like ADU's, keeping the four
   * existing tabs untouched.
   */
  statusDetail?: string | undefined;
  onStatusDetailChange?: ((value: string) => void) | undefined;
  /**
   * Spec 321: the hub sort (the ADU sort dropdown). 'attention' is
   * the default attention-first order the hub has always used; the
   * other values are the ADU options. The shell applies the sort
   * server-side; the toolbar only reports the choice.
   */
  sort: PageSort;
  onSortChange: (value: PageSort) => void;
}

const PAGE_FILTER_TABS: Array<{
  value: PageStatusFilter;
  label: string;
  testId: string;
}> = [
  { value: 'all', label: 'All', testId: 'inapp-schedule-filter-all' },
  { value: 'active', label: 'Active', testId: 'inapp-schedule-filter-active' },
  {
    value: 'needs_attention',
    label: 'Needs Attention',
    testId: 'inapp-schedule-filter-needs-attention',
  },
  { value: 'paused', label: 'Paused', testId: 'inapp-schedule-filter-paused' },
];

// The status-detail menu groups the twelve options the way ADU's
// does: the two posting states under Posting, the nine error states
// under Errors, 'All Statuses' ungrouped first. The set is
// Schedule's own twelve — the grouping is presentation only.
const STATUS_DETAIL_POSTING_OPTIONS: FbPageStatusFilterOption[] = [
  'Active',
  'Paused',
];
const STATUS_DETAIL_ERROR_OPTIONS: FbPageStatusFilterOption[] =
  FB_PAGE_STATUS_FILTER_OPTIONS.filter(
    (option) =>
      option !== 'All Statuses' &&
      !STATUS_DETAIL_POSTING_OPTIONS.includes(option)
  );

export function InAppScheduleScaleToolbar({
  searchQuery,
  onSearchChange,
  statusFilter,
  onStatusFilterChange,
  accountFilter,
  onAccountFilterChange,
  accountOptions,
  attentionCount = 0,
  statusDetail = '',
  onStatusDetailChange,
  sort,
  onSortChange,
}: Readonly<InAppScheduleScaleToolbarProps>) {
  // The Select speaks filter labels; the shell speaks wire statuses.
  // The label for the current wire status is the reverse lookup.
  const statusDetailLabel: FbPageStatusFilterOption =
    ((
      Object.entries(FB_PAGE_STATUS_FILTER_TO_WIRE) as Array<
        [FbPageStatusFilterOption, string | null]
      >
    ).find(([, wire]) => wire === (statusDetail || null))?.[0] ??
      'All Statuses') as FbPageStatusFilterOption;
  return (
    <div
      data-testid="inapp-schedule-scale-toolbar"
      className="flex flex-wrap items-center gap-3"
    >
      {/* ADU pill search with inset icon & clear affordance */}
      <div className="relative flex min-w-55 flex-1 items-center sm:max-w-80">
        <SearchIcon
          className="pointer-events-none absolute top-1/2 left-3.5 size-4 -translate-y-1/2 text-ink-dim"
          aria-hidden
        />
        <Input
          type="search"
          data-testid="inapp-schedule-search-input"
          placeholder="Search pages…"
          aria-label="Search pages"
          value={searchQuery}
          onChange={(e) => onSearchChange(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Escape') {
              onSearchChange('');
            }
          }}
          className="h-control-lg rounded-full border-line-strong bg-panel pr-10 pl-10 shadow-card"
        />
        {searchQuery && (
          <button
            type="button"
            aria-label="Clear search query"
            onClick={() => onSearchChange('')}
            className="absolute top-1/2 right-1.5 inline-flex size-7 -translate-y-1/2 items-center justify-center rounded-full text-ink-dim outline-none hover:bg-hover hover:text-ink focus-visible:outline-2 focus-visible:outline-link"
          >
            <XIcon className="size-4" aria-hidden />
          </button>
        )}
      </div>

      {/* Status-detail Select (spec 155): the per-status choice
          the four tabs cannot express. */}
      {onStatusDetailChange ? (
        <Select
          value={statusDetailLabel}
          onValueChange={(label) =>
            onStatusDetailChange(
              FB_PAGE_STATUS_FILTER_TO_WIRE[
                label as FbPageStatusFilterOption
              ] ?? ''
            )
          }
        >
          <SelectTrigger
            data-testid="inapp-schedule-status-detail-filter"
            aria-label="Filter pages by exact status"
            className="rounded-full border-line-strong bg-panel shadow-card data-[size=default]:h-control-lg"
          >
            <SelectValue />
          </SelectTrigger>
          <SelectContent className="max-h-72">
            <SelectItem value="All Statuses">All Statuses</SelectItem>
            <SelectGroup>
              <SelectLabel>Posting</SelectLabel>
              {STATUS_DETAIL_POSTING_OPTIONS.map((option) => (
                <SelectItem key={option} value={option}>
                  {option}
                </SelectItem>
              ))}
            </SelectGroup>
            <SelectGroup>
              <SelectLabel>Errors</SelectLabel>
              {STATUS_DETAIL_ERROR_OPTIONS.map((option) => (
                <SelectItem key={option} value={option}>
                  {option}
                </SelectItem>
              ))}
            </SelectGroup>
          </SelectContent>
        </Select>
      ) : null}

      {/* Sort Select (spec 321): the ADU sort dropdown. */}
      <Select
        value={sort}
        onValueChange={(value) => onSortChange(value as PageSort)}
      >
        <SelectTrigger
          data-testid="inapp-schedule-sort-filter"
          aria-label="Sort pages"
          className="rounded-full border-line-strong bg-panel shadow-card data-[size=default]:h-control-lg"
        >
          <SelectValue />
        </SelectTrigger>
        <SelectContent className="max-h-72">
          {PAGE_SORT_OPTIONS.map((option) => (
            <SelectItem key={option.value} value={option.value}>
              {option.label}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>

      {/* Pure typographic flat filter tabs — at the filter row's
          right end (ml-auto), wrapping below on narrow screens
          instead of squeezing. */}
      <div
        role="tablist"
        aria-label="Filter pages by status"
        className="ml-auto flex items-center gap-4"
      >
        {PAGE_FILTER_TABS.map((tab) => {
          const isActive = statusFilter === tab.value;
          const isAttention = tab.value === 'needs_attention';
          return (
            <button
              key={tab.value}
              type="button"
              role="tab"
              data-testid={tab.testId}
              aria-selected={isActive}
              onClick={() => onStatusFilterChange(tab.value)}
              className={cn(
                '-mb-px inline-flex min-h-11 items-center gap-1 border-b-2 px-0 py-1 text-body outline-none transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-link',
                isActive
                  ? 'border-link font-semibold text-ink'
                  : 'border-transparent font-medium text-ink-sub hover:text-ink'
              )}
            >
              <span>{tab.label}</span>
              {isAttention && attentionCount > 0 && (
                <span className="text-metadata font-semibold text-signal-critical">
                  ({attentionCount})
                </span>
              )}
            </button>
          );
        })}
      </div>

      {/* Account Selector */}
      <Select value={accountFilter} onValueChange={onAccountFilterChange}>
        <SelectTrigger
          data-testid="inapp-schedule-account-filter"
          aria-label="Filter pages by Facebook account"
          className="rounded-full border-line-strong bg-panel shadow-card data-[size=default]:h-control-lg"
        >
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          <SelectItem value="all">All accounts</SelectItem>
          {accountOptions.map((option) => (
            <SelectItem key={option.value} value={option.value}>
              {option.label}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
    </div>
  );
}
