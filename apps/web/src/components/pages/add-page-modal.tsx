'use client';

/**
 * Add Page modal (spec 342) — In-App Schedule bulk Add Page, rebuilt
 * like ADU: select accounts (select/deselect all) → combined page
 * list from every selected account (select/deselect all) → timezone
 * → posting times (shared or per page). Schedule-owned copy of the
 * ADU pattern; no ADU-local code is imported.
 *
 * Discover reuses the Schedule retry policy (spec 226) per account,
 * settle-all with a progress line. Import loops the existing
 * single-account route with bounded concurrency, grouped by
 * (account, identical schedule); partial failures are named per
 * account and the dialog stays open with the result banner.
 */
import * as React from 'react';
import dynamic from 'next/dynamic';

import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/shared/ui/dialog';
import { Banner } from '@/components/shared/ui/banner';
import { Button } from '@/components/shared/ui/button';
import { api, buildTenantApiPath, buildUrl, isApiError } from '@/lib/api';
import {
  DiscoverPagesResponseSchema,
  ImportPagesResponseSchema,
} from '@/lib/api/schemas/pages';
import { ListFacebookAccountsResponseSchema } from '@/lib/api/schemas/accounts';
import { reportError } from '@/lib/report-error';
import type { FacebookAccountItem } from '@/components/accounts/account-card';
import { cn } from '@/lib/utils';

import {
  addPageCapState,
  bulkPageKey,
  canAddAnotherPostingTime,
  createAddPagePostingTime,
  findFreeAddPagePostingTime,
  getActiveAccounts,
  groupAddPageImports,
  isAddPageScheduleValid,
  runBounded,
  sortAddPageFormats,
  toBulkRows,
  toggleSelectAllBulkKeys,
  type AddPagePageSort,
  type AddPagePostingTime,
  type AddPageStep,
  type DiscoveredPageItem,
} from './add-page-helpers';
import {
  BulkSelectAccountsStep,
  BulkSelectPagesStep,
  DiscoverProgressStep,
  type BulkDiscoverEntry,
} from './add-page-steps';
import type { AddPageTimingScope } from './add-page-schedule-steps';

const SelectTimezoneStep = dynamic(() =>
  import('./add-page-schedule-steps').then((m) => m.SelectTimezoneStep)
);
const SelectPostingTimesStep = dynamic(() =>
  import('./add-page-schedule-steps').then((m) => m.SelectPostingTimesStep)
);

export type { DiscoveredPageItem, BulkDiscoveredPageRow } from './add-page-helpers';
export {
  addPageCapState,
  buildAccountsHref,
  buildSettingsFacebookHref,
  bulkPageKey,
  canAddAnotherPostingTime,
  createAddPagePostingTime,
  filterBulkRows,
  filterDiscoveredPages,
  findFreeAddPagePostingTime,
  getActiveAccounts,
  getExpiredAccounts,
  getSelectableBulkKeys,
  groupAddPageImports,
  isAddPageScheduleValid,
  nextAddPagePostingTime,
  runBounded,
  sortAddPageFormats,
  sortBulkRows,
  toBulkRows,
  toggleSelectAllBulkKeys,
} from './add-page-helpers';
export type { AddPagePostingTime } from './add-page-helpers';

export interface AddPageModalProps {
  subdomain: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  accounts?: FacebookAccountItem[] | undefined;
  accountsPending?: boolean | undefined;
  /** Remaining plan slots from the shell's useFeatureCap (same source as the cap pill); null = no proven cap. */
  capRemaining?: number | null | undefined;
  onSuccess?:
    | ((result: {
        importedCount: number;
        importedPageIds: string[];
        accountId?: string | undefined;
      }) => void)
    | undefined;
  initialStep?: AddPageStep | undefined;
  initialSelectedAccount?: FacebookAccountItem | null | undefined;
  initialSelectedAccountIds?: string[] | undefined;
  initialDiscoveredPages?: DiscoveredPageItem[] | undefined;
  initialSelectedPageIds?: string[] | undefined;
  initialSelectedTimezone?: string | null | undefined;
  initialPostingTimes?: AddPagePostingTime[] | undefined;
}

const DISCOVER_MAX_ATTEMPTS = 3;
const DISCOVER_RETRY_BASE_DELAY_MS = 500;
const DISCOVER_MAX_RETRY_AFTER_SECONDS = 60;
const IMPORT_CONCURRENCY = 3;

function isRetryableDiscoverError(error: unknown): boolean {
  if (!isApiError(error)) return false;
  if (error.kind === 'network') return true;
  if (error.kind === 'http') {
    const status = error.status;
    return status === 429 || (typeof status === 'number' && status >= 500);
  }
  return false;
}

function discoverRetryAfterMs(error: unknown): number | null {
  if (!isApiError(error) || error.status !== 429) return null;
  const cause = (error as { cause?: unknown }).cause;
  if (cause !== null && typeof cause === 'object' && 'retryAfterSeconds' in cause) {
    const seconds = (cause as { retryAfterSeconds: unknown }).retryAfterSeconds;
    if (typeof seconds === 'number' && Number.isFinite(seconds) && seconds > 0) {
      return Math.min(seconds, DISCOVER_MAX_RETRY_AFTER_SECONDS) * 1000;
    }
  }
  return null;
}

function discoverRetryDelayMs(error: unknown, attempt: number): number {
  const retryAfter = discoverRetryAfterMs(error);
  if (retryAfter !== null) return retryAfter;
  return DISCOVER_RETRY_BASE_DELAY_MS * 2 ** attempt;
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function executeDiscoverPages(subdomain: string, accountId: string) {
  let lastError: unknown = null;
  for (let attempt = 0; attempt < DISCOVER_MAX_ATTEMPTS; attempt++) {
    try {
      const data = await api.get(
        buildTenantApiPath(
          subdomain,
          `/accounts/${accountId}/pages/discover?section=schedule`
        ),
        { schema: DiscoverPagesResponseSchema }
      );
      return {
        success: true as const,
        pages: data.pages as DiscoveredPageItem[],
        truncated: data.truncated,
        partial: data.partial,
        droppedCount: data.droppedCount,
        error: null,
      };
    } catch (error) {
      lastError = error;
      if (attempt + 1 < DISCOVER_MAX_ATTEMPTS && isRetryableDiscoverError(error)) {
        await sleep(discoverRetryDelayMs(error, attempt));
        continue;
      }
      break;
    }
  }
  reportError(lastError, { source: 'add-page-discover' });
  return {
    success: false as const,
    pages: [] as DiscoveredPageItem[],
    truncated: false,
    partial: false,
    droppedCount: 0,
    error: isRetryableDiscoverError(lastError)
      ? "Facebook was busy and couldn't load this account's pages. Please try again."
      : isApiError(lastError) && lastError.kind === 'http'
        ? "Couldn't load pages from this Facebook account. Please check the account connection and try again."
        : 'An error occurred while loading pages from Facebook. Please try again.',
  };
}

interface ImportGroupResult {
  createdCount: number;
  importedPageIds: string[];
  error: string | null;
}

async function executeImportPages(
  subdomain: string,
  accountId: string,
  selectedPageIds: string[],
  timezone: string,
  postingTimes: AddPagePostingTime[]
): Promise<ImportGroupResult> {
  try {
    const data = await api.post(
      buildTenantApiPath(subdomain, '/pages/import'),
      {
        accountId,
        selectedPageIds,
        timezone,
        postingTimes: postingTimes.map((postingTime) => ({
          slotTime: postingTime.slotTime,
          allowedFormats: postingTime.allowedFormats,
        })),
      },
      { schema: ImportPagesResponseSchema }
    );
    return {
      createdCount: data.importedCount,
      importedPageIds: data.pages.map((p) => p.id),
      error: null,
    };
  } catch (error) {
    reportError(error, { source: 'add-page-import' });
    if (isApiError(error) && error.kind === 'http') {
      const serverMessage = error.message.trim();
      const usable =
        serverMessage.length > 0 &&
        !/^Request failed with status \d+$/.test(serverMessage) &&
        !/^[A-Z][A-Z0-9_]*$/.test(serverMessage);
      const message = usable
        ? serverMessage
        : "Couldn't add the selected pages. Please try again.";
      // Partial upsert failure: the route names the skipped pages and
      // confirms the rest were added, but returns no imported list.
      // Created count is selected minus skipped; highlight ids are
      // unknown for this group and simply not flashed.
      const cause = (error as { cause?: unknown }).cause;
      const skipped =
        cause !== null &&
        typeof cause === 'object' &&
        Array.isArray((cause as { skipped?: unknown }).skipped)
          ? ((cause as { skipped: unknown[] }).skipped.length)
          : null;
      const createdCount =
        skipped !== null &&
        message.includes('other selected pages were added')
          ? Math.max(0, selectedPageIds.length - skipped)
          : 0;
      return { createdCount, importedPageIds: [], error: message };
    }
    return {
      createdCount: 0,
      importedPageIds: [],
      error: 'An error occurred while adding your pages. Please try again.',
    };
  }
}

const EMPTY_ENTRY: BulkDiscoverEntry = {
  status: 'loading',
  rows: [],
  error: null,
  truncated: false,
  partial: false,
  droppedCount: 0,
};

function cloneTimes(times: AddPagePostingTime[]): AddPagePostingTime[] {
  return times.map((time) => ({
    slotTime: time.slotTime,
    allowedFormats: [...time.allowedFormats],
  }));
}

export function AddPageModal({
  subdomain,
  open,
  onOpenChange,
  accounts,
  accountsPending = false,
  capRemaining = null,
  onSuccess,
  initialStep = 'select-account',
  initialSelectedAccount = null,
  initialSelectedAccountIds,
  initialDiscoveredPages = [],
  initialSelectedPageIds = [],
  initialSelectedTimezone = null,
  initialPostingTimes,
}: Readonly<AddPageModalProps>) {
  const [step, setStep] = React.useState<AddPageStep>(initialStep);
  const [fetchedAccounts, setFetchedAccounts] = React.useState<
    FacebookAccountItem[] | null
  >(null);
  const [isLoadingAccounts, setIsLoadingAccounts] = React.useState(false);
  const [selectedAccountIds, setSelectedAccountIds] = React.useState<string[]>(
    initialSelectedAccountIds ??
      (initialSelectedAccount ? [initialSelectedAccount.id] : [])
  );
  const [accountSearchQuery, setAccountSearchQuery] = React.useState('');
  const [discoverByAccount, setDiscoverByAccount] = React.useState<
    Record<string, BulkDiscoverEntry | undefined>
  >(() =>
    initialSelectedAccount &&
    (initialDiscoveredPages.length > 0 || initialSelectedPageIds.length > 0)
      ? {
          [initialSelectedAccount.id]: {
            status: 'ready',
            rows: toBulkRows(
              initialSelectedAccount,
              initialDiscoveredPages.length > 0
                ? initialDiscoveredPages
                : initialSelectedPageIds.map((fbPageId) => ({
                    fbPageId,
                    pageName: fbPageId,
                    isImported: false,
                  }))
            ),
            error: null,
            truncated: false,
            partial: false,
            droppedCount: 0,
          },
        }
      : {}
  );
  const [discovering, setDiscovering] = React.useState<{
    done: number;
    total: number;
  } | null>(null);
  const [selectedPageKeys, setSelectedPageKeys] = React.useState<string[]>(
    () =>
      initialSelectedPageIds.map((id) =>
        id.includes(':') || !initialSelectedAccount
          ? id
          : bulkPageKey(initialSelectedAccount.id, id)
      )
  );
  const [pageSearchQuery, setPageSearchQuery] = React.useState('');
  const [pageSort, setPageSort] = React.useState<AddPagePageSort>('Default order');
  const [selectedTimezone, setSelectedTimezone] = React.useState<string | null>(
    initialSelectedTimezone
  );
  const [timezoneSearchQuery, setTimezoneSearchQuery] = React.useState('');
  const [postingTimes, setPostingTimes] = React.useState<AddPagePostingTime[]>(
    initialPostingTimes ?? [createAddPagePostingTime()]
  );
  const [timingScope, setTimingScope] = React.useState<AddPageTimingScope>('all');
  const [perPageTimes, setPerPageTimes] = React.useState<
    Record<string, AddPagePostingTime[] | undefined>
  >({});
  const [isSubmitting, setIsSubmitting] = React.useState(false);
  const [errorMessage, setErrorMessage] = React.useState<string | null>(null);
  const [result, setResult] = React.useState<string | null>(null);

  const effectiveAccounts = fetchedAccounts ?? accounts ?? [];
  const activeAccounts = getActiveAccounts(effectiveAccounts);
  const accountsLoading = isLoadingAccounts || accountsPending;
  const selectedAccounts = activeAccounts.filter((account) =>
    selectedAccountIds.includes(account.id)
  );
  const rows = selectedAccountIds.flatMap(
    (accountId) => discoverByAccount[accountId]?.rows ?? []
  );
  const selectedRows = rows.filter((row) => selectedPageKeys.includes(row.key));
  const cap = addPageCapState(selectedRows.length, capRemaining);

  const fetchAccountsIfNeeded = React.useCallback(async () => {
    if (!subdomain || accounts !== undefined) return;
    setIsLoadingAccounts(true);
    try {
      const all: FacebookAccountItem[] = [];
      const seen = new Set<string>();
      let page = 1;
      let total = Number.POSITIVE_INFINITY;
      while (all.length < total) {
        const data = await api.get(
          buildUrl(buildTenantApiPath(subdomain, '/accounts'), {
            page,
            limit: 50,
          }),
          { schema: ListFacebookAccountsResponseSchema }
        );
        const batch = data.accounts as FacebookAccountItem[];
        if (batch.length === 0) break;
        let added = false;
        for (const account of batch) {
          if (account.id && !seen.has(account.id)) {
            seen.add(account.id);
            all.push(account);
            added = true;
          }
        }
        if (!added) break;
        total = data.total;
        page += 1;
      }
      setFetchedAccounts(all);
    } catch (error) {
      reportError(error, { source: 'add-page-accounts-load' });
    } finally {
      setIsLoadingAccounts(false);
    }
  }, [subdomain, accounts]);

  React.useEffect(() => {
    if (open && accounts === undefined) {
      void fetchAccountsIfNeeded();
    }
  }, [open, accounts, fetchAccountsIfNeeded]);

  const resetFlow = React.useCallback(() => {
    setStep('select-account');
    setSelectedAccountIds([]);
    setAccountSearchQuery('');
    setDiscoverByAccount({});
    setDiscovering(null);
    setSelectedPageKeys([]);
    setPageSearchQuery('');
    setPageSort('Default order');
    setSelectedTimezone(null);
    setTimezoneSearchQuery('');
    setPostingTimes([createAddPagePostingTime()]);
    setTimingScope('all');
    setPerPageTimes({});
    setIsSubmitting(false);
    setErrorMessage(null);
    setResult(null);
  }, []);

  const handleDialogOpenChange = (nextOpen: boolean) => {
    if (!nextOpen) resetFlow();
    onOpenChange(nextOpen);
  };

  const toggleAccount = (accountId: string) => {
    const next = selectedAccountIds.includes(accountId)
      ? selectedAccountIds.filter((id) => id !== accountId)
      : [...selectedAccountIds, accountId];
    setSelectedAccountIds(next);
    if (!next.includes(accountId)) {
      setSelectedPageKeys((prev) =>
        prev.filter((key) => !key.startsWith(`${accountId}:`))
      );
    }
  };

  const toggleAllAccounts = () => {
    const allChecked =
      activeAccounts.length > 0 &&
      activeAccounts.every((account) => selectedAccountIds.includes(account.id));
    if (allChecked) {
      setSelectedAccountIds([]);
      setSelectedPageKeys([]);
    } else {
      setSelectedAccountIds(activeAccounts.map((account) => account.id));
    }
  };

  const discoverOne = async (account: FacebookAccountItem) => {
    const discoverResult = await executeDiscoverPages(subdomain, account.id);
    setDiscoverByAccount((prev) => ({
      ...prev,
      [account.id]: discoverResult.success
        ? {
            status: 'ready',
            rows: toBulkRows(account, discoverResult.pages),
            error: null,
            truncated: discoverResult.truncated,
            partial: discoverResult.partial,
            droppedCount: discoverResult.droppedCount,
          }
        : {
            status: 'error',
            rows: [],
            error: discoverResult.error,
            truncated: false,
            partial: false,
            droppedCount: 0,
          },
    }));
  };

  const goToPagesStep = async () => {
    const targets = selectedAccounts;
    if (targets.length === 0 || discovering) return;
    setErrorMessage(null);
    setDiscoverByAccount((prev) => {
      const next = { ...prev };
      for (const account of targets) next[account.id] = { ...EMPTY_ENTRY };
      return next;
    });
    setDiscovering({ done: 0, total: targets.length });
    let done = 0;
    await Promise.allSettled(
      targets.map(async (account) => {
        await discoverOne(account);
        done += 1;
        setDiscovering({ done, total: targets.length });
      })
    );
    setDiscovering(null);
    setStep('select-pages');
  };

  const retryDiscover = async (accountId: string) => {
    const account = activeAccounts.find((item) => item.id === accountId);
    if (!account) return;
    setDiscoverByAccount((prev) => ({
      ...prev,
      [accountId]: { ...EMPTY_ENTRY },
    }));
    await discoverOne(account);
  };

  const togglePage = (key: string) => {
    setSelectedPageKeys((prev) =>
      prev.includes(key) ? prev.filter((item) => item !== key) : [...prev, key]
    );
  };

  const scheduleForKey = (key: string): AddPagePostingTime[] =>
    timingScope === 'all' ? postingTimes : (perPageTimes[key] ?? postingTimes);

  const isScheduleValid =
    selectedTimezone !== null &&
    selectedRows.length > 0 &&
    (timingScope === 'all'
      ? isAddPageScheduleValid(selectedTimezone, postingTimes)
      : selectedRows.every((row) =>
          isAddPageScheduleValid(selectedTimezone, scheduleForKey(row.key))
        ));

  const updateTimes = (
    setter: React.Dispatch<React.SetStateAction<AddPagePostingTime[]>>,
    update: (times: AddPagePostingTime[]) => AddPagePostingTime[]
  ) => setter((prev) => update(prev));

  const toggleFormatIn = (
    times: AddPagePostingTime[],
    index: number,
    formatId: string
  ): AddPagePostingTime[] =>
    times.map((postingTime, i) => {
      if (i !== index) return postingTime;
      const toggled = postingTime.allowedFormats.includes(formatId)
        ? postingTime.allowedFormats.filter((format) => format !== formatId)
        : [...postingTime.allowedFormats, formatId];
      return { ...postingTime, allowedFormats: sortAddPageFormats(toggled) };
    });

  const updatePerPageTimes = (
    key: string,
    update: (times: AddPagePostingTime[]) => AddPagePostingTime[]
  ) => {
    setPerPageTimes((prev) => ({
      ...prev,
      [key]: update(cloneTimes(prev[key] ?? postingTimes)),
    }));
  };

  const handleTimingScopeChange = (scope: AddPageTimingScope) => {
    if (scope === 'separate') {
      setPerPageTimes((prev) => {
        const next = { ...prev };
        for (const row of selectedRows) {
          if (!next[row.key]) next[row.key] = cloneTimes(postingTimes);
        }
        return next;
      });
    }
    setTimingScope(scope);
  };

  const handleConfirmImport = async () => {
    if (
      !selectedTimezone ||
      selectedRows.length === 0 ||
      !isScheduleValid ||
      cap.overCap ||
      isSubmitting
    ) {
      return;
    }
    setIsSubmitting(true);
    setErrorMessage(null);
    setResult(null);

    const groups = groupAddPageImports(selectedRows, scheduleForKey);
    const groupResults = await runBounded(groups, IMPORT_CONCURRENCY, (group) =>
      executeImportPages(
        subdomain,
        group.accountId,
        group.fbPageIds,
        selectedTimezone,
        group.postingTimes
      )
    );

    let createdCount = 0;
    const importedPageIds: string[] = [];
    const failures: string[] = [];
    groups.forEach((group, index) => {
      const groupResult = groupResults[index]!;
      createdCount += groupResult.createdCount;
      importedPageIds.push(...groupResult.importedPageIds);
      if (groupResult.error) {
        failures.push(`${group.accountName}: ${groupResult.error}`);
      }
    });

    const singleAccountId =
      new Set(selectedRows.map((row) => row.accountId)).size === 1
        ? selectedRows[0]?.accountId
        : undefined;

    if (failures.length === 0) {
      onSuccess?.({ importedCount: createdCount, importedPageIds, accountId: singleAccountId });
      setIsSubmitting(false);
      handleDialogOpenChange(false);
      return;
    }

    if (createdCount > 0) {
      onSuccess?.({ importedCount: createdCount, importedPageIds, accountId: singleAccountId });
      setResult(
        `Created ${createdCount} ${createdCount === 1 ? 'page' : 'pages'}. Failed: ${failures.join(' ')}`
      );
      setStep('result');
    } else {
      setErrorMessage(failures.join(' '));
    }
    setIsSubmitting(false);
  };

  const stepNumber =
    step === 'select-account'
      ? 1
      : step === 'select-pages'
        ? 2
        : step === 'select-timezone'
          ? 3
          : 4;
  const stepSubtitle =
    step === 'select-account'
      ? 'Select Accounts'
      : step === 'select-pages'
        ? 'Select Pages'
        : step === 'select-timezone'
          ? 'Select Timezone'
          : 'Set Posting Times';

  const capNote =
    cap.remaining !== null && selectedRows.length > 0 ? (
      <span
        data-testid="add-page-cap-note"
        className={cn(
          'text-metadata',
          cap.overCap ? 'font-semibold text-signal-critical' : 'text-ink-sub'
        )}
      >
        {selectedRows.length} {selectedRows.length === 1 ? 'page' : 'pages'}{' '}
        selected · {cap.remaining} slots left
      </span>
    ) : null;

  return (
    <Dialog open={open} onOpenChange={handleDialogOpenChange}>
      <DialogContent
        className="max-h-dvh overflow-y-auto sm:max-w-135"
        data-testid="add-page-modal"
      >
        <DialogHeader>
          <DialogTitle>Add New Page</DialogTitle>
          <DialogDescription>
            {step === 'result'
              ? 'Add New Page'
              : `Step ${stepNumber} of 4: ${stepSubtitle}`}
          </DialogDescription>
        </DialogHeader>

        <div>
          {errorMessage && (
            <div
              data-testid="add-page-error"
              role="alert"
              className="mb-4 rounded-sm border border-signal-critical/25 bg-signal-critical/10 px-3 py-2 text-body text-signal-critical-on-tint"
            >
              {errorMessage}
            </div>
          )}

          {step === 'result' && result && (
            <Banner
              variant="success"
              title="Done"
              description={result}
              data-testid="add-page-result"
            />
          )}

          {step === 'select-account' &&
            (discovering ? (
              <DiscoverProgressStep
                done={discovering.done}
                total={discovering.total}
              />
            ) : (
              <BulkSelectAccountsStep
                isLoadingAccounts={accountsLoading}
                activeAccounts={activeAccounts}
                selectedAccountIds={selectedAccountIds}
                accountSearchQuery={accountSearchQuery}
                onAccountSearchChange={setAccountSearchQuery}
                onToggleAccount={toggleAccount}
                onToggleAllAccounts={toggleAllAccounts}
              />
            ))}

          {step === 'select-pages' && (
            <BulkSelectPagesStep
              selectedAccounts={selectedAccounts}
              discoverByAccount={discoverByAccount}
              rows={rows}
              selectedPageKeys={selectedPageKeys}
              pageSearchQuery={pageSearchQuery}
              onPageSearchChange={setPageSearchQuery}
              pageSort={pageSort}
              onPageSortChange={setPageSort}
              onTogglePage={togglePage}
              onToggleAllPages={() =>
                setSelectedPageKeys((prev) => toggleSelectAllBulkKeys(rows, prev))
              }
              onRetryDiscover={(accountId) => {
                void retryDiscover(accountId);
              }}
            />
          )}

          {step === 'select-timezone' && (
            <SelectTimezoneStep
              selectedTimezone={selectedTimezone}
              timezoneSearchQuery={timezoneSearchQuery}
              onTimezoneSearchChange={setTimezoneSearchQuery}
              onSelectTimezone={setSelectedTimezone}
            />
          )}

          {step === 'select-posting-times' && selectedTimezone && (
            <SelectPostingTimesStep
              timezone={selectedTimezone}
              postingTimes={postingTimes}
              canAddAnotherPostingTime={canAddAnotherPostingTime(postingTimes)}
              onChangeTimezone={() => setStep('select-timezone')}
              onAddPostingTime={() =>
                updateTimes(setPostingTimes, (prev) => {
                  const next = findFreeAddPagePostingTime(prev);
                  return next ? [...prev, next] : prev;
                })
              }
              onRemovePostingTime={(index) =>
                updateTimes(setPostingTimes, (prev) =>
                  prev.length > 1 ? prev.filter((_, i) => i !== index) : prev
                )
              }
              onPostingTimeChange={(index, slotTime) =>
                updateTimes(setPostingTimes, (prev) =>
                  prev.map((time, i) => (i === index ? { ...time, slotTime } : time))
                )
              }
              onToggleFormat={(index, formatId) =>
                updateTimes(setPostingTimes, (prev) =>
                  toggleFormatIn(prev, index, formatId)
                )
              }
              timingScope={timingScope}
              onTimingScopeChange={handleTimingScopeChange}
              selectedRows={selectedRows}
              perPageTimes={perPageTimes}
              onAddPerPagePostingTime={(key) =>
                updatePerPageTimes(key, (prev) => {
                  const next = findFreeAddPagePostingTime(prev);
                  return next ? [...prev, next] : prev;
                })
              }
              onRemovePerPagePostingTime={(key, index) =>
                updatePerPageTimes(key, (prev) =>
                  prev.length > 1 ? prev.filter((_, i) => i !== index) : prev
                )
              }
              onPerPagePostingTimeChange={(key, index, slotTime) =>
                updatePerPageTimes(key, (prev) =>
                  prev.map((time, i) => (i === index ? { ...time, slotTime } : time))
                )
              }
              onTogglePerPageFormat={(key, index, formatId) =>
                updatePerPageTimes(key, (prev) =>
                  toggleFormatIn(prev, index, formatId)
                )
              }
              capWarning={
                cap.overCap && cap.remaining !== null
                  ? `${selectedRows.length} pages selected · ${cap.remaining} slots left on your plan — deselect ${cap.overBy} ${cap.overBy === 1 ? 'page' : 'pages'} to continue.`
                  : null
              }
            />
          )}
        </div>

        <DialogFooter>
          {step === 'select-account' && !discovering && (
            <>
              <span className="mr-auto text-metadata text-ink-sub">
                {selectedAccountIds.length > 0
                  ? `${selectedAccountIds.length} ${selectedAccountIds.length === 1 ? 'account' : 'accounts'} selected`
                  : ''}
              </span>
              <Button
                type="button"
                data-testid="accounts-next-btn"
                disabled={selectedAccountIds.length === 0}
                onClick={() => {
                  void goToPagesStep();
                }}
              >
                Next
              </Button>
            </>
          )}

          {step === 'select-pages' && (
            <>
              <Button
                type="button"
                variant="outline"
                data-testid="pages-back-btn"
                onClick={() => setStep('select-account')}
              >
                Back
              </Button>
              {capNote}
              <span className="flex-1" />
              <Button
                type="button"
                data-testid="pages-next-btn"
                disabled={selectedRows.length === 0}
                onClick={() => setStep('select-timezone')}
              >
                Next
              </Button>
            </>
          )}

          {step === 'select-timezone' && (
            <>
              <Button
                type="button"
                variant="outline"
                data-testid="timezone-back-btn"
                onClick={() => setStep('select-pages')}
              >
                Back
              </Button>
              {capNote}
              <span className="flex-1" />
              <Button
                type="button"
                data-testid="continue-to-posting-times-btn"
                disabled={!selectedTimezone}
                onClick={() => setStep('select-posting-times')}
              >
                Continue
              </Button>
            </>
          )}

          {step === 'select-posting-times' && (
            <>
              <Button
                type="button"
                variant="outline"
                data-testid="posting-times-back-btn"
                onClick={() => setStep('select-timezone')}
              >
                Back
              </Button>
              {capNote}
              <span className="flex-1" />
              <Button
                type="button"
                data-testid="confirm-add-pages-btn"
                disabled={!isScheduleValid || cap.overCap || isSubmitting}
                onClick={() => {
                  void handleConfirmImport();
                }}
              >
                {isSubmitting
                  ? 'Adding Pages...'
                  : `Add ${selectedRows.length} ${selectedRows.length === 1 ? 'page' : 'pages'}`}
              </Button>
            </>
          )}

          {step === 'result' && (
            <>
              <span className="flex-1" />
              <Button
                type="button"
                variant="outline"
                data-testid="add-more-pages-btn"
                onClick={resetFlow}
              >
                Add more pages
              </Button>
              <Button
                type="button"
                data-testid="add-page-done-btn"
                onClick={() => handleDialogOpenChange(false)}
              >
                Done
              </Button>
            </>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
