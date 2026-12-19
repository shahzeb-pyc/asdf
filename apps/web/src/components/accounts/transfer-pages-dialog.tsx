'use client';

/**
 * Transfer pages dialog (spec 350) — single page and bulk account
 * modes, drawn from the approved mockup. The picker lists connected
 * Facebook accounts in the workspace (paginated fetch, search filter;
 * expired accounts shown disabled with the reason). Submitting sends
 * one idempotency key per confirmed request; per-page refusals render
 * in place with plain-language reasons, bulk shows the full result
 * list. Status is tick/cross in a circle, never a dot.
 */
import * as React from 'react';
import Image from 'next/image';
import { CheckCircle2Icon, Loader2Icon, XCircleIcon } from 'lucide-react';
import {
  TransferAccountPagesResponseSchema,
  TransferPageResponseSchema,
  type TransferPageReason,
  type TransferPageResult,
} from '@fbuploadpro/contracts';

import { api, buildTenantApiPath, buildUrl, isApiError } from '@/lib/api';
import { ListFacebookAccountsResponseSchema } from '@/lib/api/schemas/accounts';
import { reportError } from '@/lib/report-error';
import { getUserInitials } from '@/lib/user-initials';
import { cn } from '@/lib/utils';
import { Button } from '@/components/shared/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/shared/ui/dialog';
import { Input } from '@/components/shared/ui/input';
import { StatusMark } from '@/components/shared/ui/status-mark';
import { getAccountHealth } from './account-health';
import type { FacebookAccountItem } from './account-card';

export type TransferDialogTarget =
  | {
      mode: 'single';
      destinationId: string;
      pageName: string;
      pageAvatarUrl?: string | null | undefined;
      sourceAccountId?: string | null | undefined;
      sourceAccountName?: string | null | undefined;
    }
  | {
      mode: 'bulk';
      sourceAccount: FacebookAccountItem;
    };

export interface TransferPagesDialogProps {
  subdomain: string;
  target: TransferDialogTarget | null;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** Called after any page actually moved, so callers can refresh. */
  onTransferred?: (() => void) | undefined;
}

/** Plain-language reason copy, naming the target account. */
export function transferReasonCopy(
  reason: TransferPageReason,
  targetAccountName: string
): { title: string; detail: string } {
  switch (reason) {
    case 'transferred':
      return { title: 'Transferred', detail: '' };
    case 'already_on_target':
      return {
        title: `Already connected via ${targetAccountName}`,
        detail: 'Nothing needed to move.',
      };
    case 'conflict_existing_copy':
      return {
        title: 'This page is added more than once',
        detail:
          'It has duplicate copies under different accounts. Remove the extra copy first, then transfer again. Nothing was moved.',
      };
    case 'not_on_target_account':
      return {
        title: `${targetAccountName} doesn't have access to this page on Facebook`,
        detail: `Give ${targetAccountName} access to the page on Facebook first, then try again. Nothing was moved.`,
      };
    case 'no_page_token':
      return {
        title: `Facebook didn't give ${targetAccountName} a page token`,
        detail:
          'Reconnect that account so Facebook grants page access, then try again. Nothing was moved.',
      };
    case 'insufficient_tasks':
      return {
        title: `${targetAccountName} can't publish to this page`,
        detail:
          'Give that account permission to create content for the page on Facebook, then try again. Nothing was moved.',
      };
    case 'publishing_in_flight':
      return {
        title: 'A post is publishing right now',
        detail: 'Wait for it to finish, then transfer again. Nothing was moved.',
      };
    case 'cap_reached':
      return {
        title: 'Your page limit is full',
        detail:
          'This page is disconnected, so moving it would use a page slot. Upgrade your plan or disconnect another page, then try again. Nothing was moved.',
      };
    case 'verification_incomplete':
      return {
        title: "Facebook's page list couldn't be checked fully",
        detail: 'Please try again in a moment. Nothing was moved.',
      };
  }
}

function Avatar({
  url,
  name,
  sizeClass = 'size-9',
}: Readonly<{ url?: string | null | undefined; name: string; sizeClass?: string }>) {
  const [failed, setFailed] = React.useState(false);
  if (url && !failed) {
    return (
      <Image
        src={url}
        alt={name}
        width={36}
        height={36}
        unoptimized
        onError={() => setFailed(true)}
        className={cn(sizeClass, 'shrink-0 rounded-full object-cover')}
      />
    );
  }
  return (
    <span
      aria-hidden
      className={cn(
        sizeClass,
        'flex shrink-0 items-center justify-center rounded-full bg-subtle text-metadata font-bold text-ink'
      )}
    >
      {getUserInitials(name)}
    </span>
  );
}

type Phase =
  | { kind: 'pick' }
  | { kind: 'submitting' }
  | { kind: 'single-result'; result: TransferPageResult; targetName: string }
  | {
      kind: 'bulk-results';
      results: TransferPageResult[];
      targetName: string;
      transferredCount: number;
    };

export function TransferPagesDialog({
  subdomain,
  target,
  open,
  onOpenChange,
  onTransferred,
}: Readonly<TransferPagesDialogProps>) {
  const [accounts, setAccounts] = React.useState<FacebookAccountItem[] | null>(
    null
  );
  const [accountsError, setAccountsError] = React.useState<string | null>(null);
  const [search, setSearch] = React.useState('');
  const [selectedId, setSelectedId] = React.useState<string | null>(null);
  const [phase, setPhase] = React.useState<Phase>({ kind: 'pick' });
  const [submitError, setSubmitError] = React.useState<string | null>(null);

  const sourceAccountId =
    target?.mode === 'bulk'
      ? target.sourceAccount.id
      : (target?.sourceAccountId ?? null);
  const sourceAccountName =
    target?.mode === 'bulk'
      ? target.sourceAccount.displayName
      : (target?.sourceAccountName ?? null);

  // Fresh state per open; the account list refetches so a just-
  // reconnected replacement account appears.
  React.useEffect(() => {
    if (!open) return;
    setPhase({ kind: 'pick' });
    setSubmitError(null);
    setSelectedId(null);
    setSearch('');
    setAccounts(null);
    setAccountsError(null);
    let cancelled = false;
    void (async () => {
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
        if (!cancelled) setAccounts(all);
      } catch (error) {
        reportError(error, { source: 'transfer-pages-accounts-load' });
        if (!cancelled) {
          setAccountsError(
            "Your accounts couldn't be loaded. Close this and try again."
          );
        }
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [open, subdomain]);

  if (!target) return null;

  const candidates = (accounts ?? []).filter(
    (account) => account.id !== sourceAccountId
  );
  const visible = candidates.filter((account) =>
    account.displayName.toLowerCase().includes(search.trim().toLowerCase())
  );
  const selected = candidates.find((account) => account.id === selectedId);
  const submitting = phase.kind === 'submitting';

  const handleSubmit = async () => {
    if (!selected || submitting) return;
    setPhase({ kind: 'submitting' });
    setSubmitError(null);
    const idempotencyKey = crypto.randomUUID();
    try {
      if (target.mode === 'single') {
        const data = await api.post(
          buildTenantApiPath(
            subdomain,
            `/pages/${target.destinationId}/transfer`
          ),
          { targetAccountId: selected.id, idempotencyKey },
          { schema: TransferPageResponseSchema }
        );
        setPhase({
          kind: 'single-result',
          result: data.result,
          targetName: data.targetAccountName,
        });
        if (
          data.result.reason === 'transferred' ||
          data.result.reason === 'already_on_target'
        ) {
          onTransferred?.();
        }
      } else {
        const data = await api.post(
          buildTenantApiPath(
            subdomain,
            `/accounts/${target.sourceAccount.id}/transfer-pages`
          ),
          { targetAccountId: selected.id, idempotencyKey },
          { schema: TransferAccountPagesResponseSchema }
        );
        setPhase({
          kind: 'bulk-results',
          results: data.results,
          targetName: data.targetAccountName,
          transferredCount: data.transferredCount,
        });
        if (data.transferredCount > 0) onTransferred?.();
      }
    } catch (error) {
      reportError(error, { source: 'transfer-pages-submit' });
      setPhase({ kind: 'pick' });
      const message =
        isApiError(error) &&
        error.kind === 'http' &&
        error.message.trim().length > 0 &&
        !/^[A-Z][A-Z0-9_]*$/.test(error.message.trim())
          ? error.message.trim()
          : 'The transfer could not be completed. Please try again.';
      setSubmitError(message);
    }
  };

  const title =
    target.mode === 'single'
      ? 'Transfer page to another account'
      : 'Transfer all pages';
  const description =
    target.mode === 'single'
      ? `Move this page${sourceAccountName ? ` from ${sourceAccountName}` : ''} to another connected account in this workspace.`
      : `Move every page connected via ${sourceAccountName} to another connected account in this workspace.`;

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent data-testid="transfer-pages-dialog">
        <DialogHeader>
          <DialogTitle>{title}</DialogTitle>
          <DialogDescription>{description}</DialogDescription>
        </DialogHeader>

        {target.mode === 'single' && phase.kind !== 'single-result' && (
          <div className="flex items-center gap-3 rounded-sm border border-line bg-subtle p-3">
            <Avatar url={target.pageAvatarUrl} name={target.pageName} />
            <div className="min-w-0">
              <p className="m-0 truncate font-semibold text-ink">
                {target.pageName}
              </p>
              {sourceAccountName && (
                <p className="m-0 text-metadata text-ink-dim">
                  Connected via {sourceAccountName}
                </p>
              )}
            </div>
          </div>
        )}

        {phase.kind === 'single-result' &&
          (phase.result.reason === 'transferred' ||
          phase.result.reason === 'already_on_target' ? (
            <div
              data-testid="transfer-success"
              className="flex flex-col items-center gap-2 py-4 text-center"
            >
              <CheckCircle2Icon
                className="size-10 text-signal-operational"
                aria-hidden
              />
              <p className="m-0 text-lg font-bold text-ink">
                {phase.result.reason === 'transferred'
                  ? 'Page transferred'
                  : 'Already on that account'}
              </p>
              <p className="m-0 text-body text-ink-sub">
                {phase.result.pageName} is now connected via{' '}
                {phase.targetName}.
                <br />
                Queue, posting times and followers history moved with it.
              </p>
            </div>
          ) : (
            <div
              role="alert"
              data-testid="transfer-blocked"
              className="flex gap-2 rounded-sm border border-signal-critical/25 bg-signal-critical/10 p-3 text-body text-ink"
            >
              <XCircleIcon
                className="mt-0.5 size-5 shrink-0 text-signal-critical"
                aria-hidden
              />
              <div>
                <p className="m-0 font-semibold">
                  {
                    transferReasonCopy(phase.result.reason, phase.targetName)
                      .title
                  }
                </p>
                <p className="m-0 text-ink-sub">
                  {
                    transferReasonCopy(phase.result.reason, phase.targetName)
                      .detail
                  }
                </p>
              </div>
            </div>
          ))}

        {phase.kind === 'bulk-results' && (
          <div data-testid="transfer-bulk-results" className="grid gap-2">
            <p className="m-0 font-semibold text-ink">
              {phase.transferredCount} of {phase.results.length} pages
              transferred
              {phase.transferredCount < phase.results.length &&
                sourceAccountName
                ? ` · Pages that didn't move stay connected via ${sourceAccountName}.`
                : ''}
            </p>
            <ul className="m-0 grid max-h-72 list-none gap-1 overflow-y-auto p-0">
              {phase.results.map((result) => {
                const ok =
                  result.reason === 'transferred' ||
                  result.reason === 'already_on_target';
                return (
                  <li
                    key={result.externalPageId}
                    data-testid={`transfer-result-${result.externalPageId}`}
                    className="flex items-center gap-3 rounded-sm border border-line p-2"
                  >
                    <Avatar
                      url={result.profilePictureUrl}
                      name={result.pageName}
                    />
                    <div className="min-w-0 flex-1">
                      <p className="m-0 truncate font-medium text-ink">
                        {result.pageName}
                      </p>
                      {!ok && (
                        <p className="m-0 text-metadata text-ink-dim">
                          {
                            transferReasonCopy(result.reason, phase.targetName)
                              .title
                          }
                        </p>
                      )}
                    </div>
                    <StatusMark
                      testId={`transfer-result-mark-${result.externalPageId}`}
                      kind={ok ? 'operational' : 'critical'}
                      label={
                        result.reason === 'already_on_target'
                          ? 'Already there'
                          : ok
                            ? 'Transferred'
                            : 'Not moved'
                      }
                    />
                  </li>
                );
              })}
            </ul>
          </div>
        )}

        {(phase.kind === 'pick' || submitting) && (
          <>
            <div className="grid gap-2">
              <p className="m-0 text-metadata font-semibold text-ink">
                Transfer to
              </p>
              {candidates.length > 6 && (
                <Input
                  data-testid="transfer-account-search"
                  placeholder="Search accounts"
                  value={search}
                  onChange={(event) => setSearch(event.target.value)}
                />
              )}
              {accounts === null && !accountsError && (
                <p className="m-0 flex items-center gap-2 text-body text-ink-sub">
                  <Loader2Icon className="size-4 animate-spin" aria-hidden />
                  Loading accounts…
                </p>
              )}
              {accountsError && (
                <p role="alert" className="m-0 text-body text-signal-critical-on-tint">
                  {accountsError}
                </p>
              )}
              {accounts !== null && candidates.length === 0 && (
                <p className="m-0 text-body text-ink-sub">
                  No other connected account in this workspace. Connect the
                  replacement account first, then transfer.
                </p>
              )}
              <div
                role="radiogroup"
                aria-label="Transfer to"
                className="grid max-h-64 gap-1 overflow-y-auto"
              >
                {visible.map((account) => {
                  const health = getAccountHealth(account);
                  const connected = health === 'connected';
                  const isSelected = selectedId === account.id;
                  return (
                    <button
                      key={account.id}
                      type="button"
                      role="radio"
                      aria-checked={isSelected}
                      aria-disabled={!connected}
                      disabled={!connected || submitting}
                      data-testid={`transfer-account-${account.id}`}
                      onClick={() => setSelectedId(account.id)}
                      className={cn(
                        'flex items-center gap-3 rounded-sm border p-2 text-left outline-none transition-colors focus-visible:outline-2 focus-visible:outline-link',
                        isSelected
                          ? 'border-link bg-subtle'
                          : 'border-line hover:bg-hover',
                        connected ? '' : 'cursor-not-allowed opacity-60'
                      )}
                    >
                      <span
                        aria-hidden
                        className={cn(
                          'flex size-4 shrink-0 items-center justify-center rounded-full border-2',
                          isSelected ? 'border-link' : 'border-line'
                        )}
                      >
                        {isSelected && (
                          <span className="size-2 rounded-full bg-link" />
                        )}
                      </span>
                      <Avatar
                        url={account.profilePictureUrl}
                        name={account.displayName}
                      />
                      <span className="min-w-0 flex-1">
                        <span className="block truncate font-medium text-ink">
                          {account.displayName}
                        </span>
                        <span className="block text-metadata text-ink-dim">
                          {connected
                            ? `Connected ${new Date(account.createdAt).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' })}`
                            : 'Reconnect this account first'}
                        </span>
                      </span>
                      <StatusMark
                        testId={`transfer-account-mark-${account.id}`}
                        kind={connected ? 'operational' : 'critical'}
                        label={connected ? 'Connected' : 'Session expired'}
                      />
                    </button>
                  );
                })}
              </div>
            </div>

            <div className="rounded-sm border border-line bg-subtle p-3 text-body text-ink-sub">
              <strong className="text-ink">
                Schedule, Auto Download/Upload and Auto Repost copies move
                together.
              </strong>{' '}
              Queue, posting times and followers history stay with the
              page — no need to add it again.
              {sourceAccountName
                ? ` ${sourceAccountName} stays connected until you disconnect it.`
                : ''}
            </div>

            {submitting && selected && (
              <p
                data-testid="transfer-verifying"
                className="m-0 flex items-center gap-2 text-body text-ink-sub"
              >
                <Loader2Icon className="size-4 animate-spin" aria-hidden />
                Checking {selected.displayName} can manage{' '}
                {target.mode === 'single' ? 'this page' : 'these pages'} on
                Facebook…
              </p>
            )}
            {submitError && (
              <p
                role="alert"
                data-testid="transfer-error"
                className="m-0 text-body text-signal-critical-on-tint"
              >
                {submitError}
              </p>
            )}
          </>
        )}

        <DialogFooter>
          {phase.kind === 'single-result' || phase.kind === 'bulk-results' ? (
            <>
              {phase.kind === 'single-result' &&
                phase.result.reason !== 'transferred' &&
                phase.result.reason !== 'already_on_target' && (
                  <Button
                    type="button"
                    variant="outline"
                    data-testid="transfer-back-btn"
                    onClick={() => setPhase({ kind: 'pick' })}
                  >
                    Back
                  </Button>
                )}
              <Button
                type="button"
                data-testid="transfer-done-btn"
                onClick={() => onOpenChange(false)}
              >
                Done
              </Button>
            </>
          ) : (
            <>
              <Button
                type="button"
                variant="outline"
                data-testid="transfer-cancel-btn"
                disabled={submitting}
                onClick={() => onOpenChange(false)}
              >
                Cancel
              </Button>
              <Button
                type="button"
                data-testid="transfer-submit-btn"
                disabled={!selected || submitting}
                onClick={() => void handleSubmit()}
              >
                {submitting
                  ? 'Transferring…'
                  : target.mode === 'single'
                    ? 'Transfer page'
                    : 'Transfer all pages'}
              </Button>
            </>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
