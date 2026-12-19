'use client';

/**
 * Folder destination picker (spec 351): level-by-level browsing
 * over the children-only folders API, replacing the flat Select
 * that listed every folder in the library. Same trigger look as
 * the shared/ui Select it replaces; the panel shows one level at
 * a time — click a folder name to choose it, the chevron to look
 * inside it, Back to go up. The first row chooses the level being
 * browsed ("Library" at the root).
 */

import * as React from 'react';
import { CheckIcon, ChevronDownIcon, ChevronRightIcon, ChevronLeftIcon, FolderIcon } from 'lucide-react';

import { cn } from '@/lib/utils';
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from '@/components/shared/ui/popover';
import {
  useMediaFolderChildren,
  useMediaFolderPath,
} from './media-data';

export interface FolderDestinationSelectProps {
  subdomain: string;
  value: string | null;
  onChange: (folderId: string | null) => void;
  disabled?: boolean | undefined;
  /** Folder being moved: never offered as its own destination. */
  excludeFolderId?: string | null | undefined;
  testId: string;
  id?: string | undefined;
  contentTestId?: string | undefined;
  /** Option rows get `${optionTestIdPrefix}${folderId}`; root gets `${optionTestIdPrefix}root`. */
  optionTestIdPrefix?: string | undefined;
  size?: 'sm' | 'default' | undefined;
  className?: string | undefined;
  ariaLabel?: string | undefined;
  /** Static text before the value (the import picker's "To:"). */
  prefixLabel?: React.ReactNode | undefined;
}

export function FolderDestinationSelect({
  subdomain,
  value,
  onChange,
  disabled = false,
  excludeFolderId = null,
  testId,
  id,
  contentTestId,
  optionTestIdPrefix,
  size = 'default',
  className,
  ariaLabel,
  prefixLabel,
}: Readonly<FolderDestinationSelectProps>) {
  const [open, setOpen] = React.useState(false);
  // The level being browsed; null is the library root. Reset to
  // the root on every open so the picker always starts from a
  // known place.
  const [browseParentId, setBrowseParentId] = React.useState<string | null>(null);

  const childrenQuery = useMediaFolderChildren(subdomain, browseParentId, {
    enabled: open,
  });
  const browsePathQuery = useMediaFolderPath(subdomain, browseParentId, {
    enabled: open && browseParentId !== null,
  });
  const valuePathQuery = useMediaFolderPath(subdomain, value);

  const browsePath = browsePathQuery.data ?? [];
  const browseFolder = browsePath.at(-1) ?? null;
  const valueName =
    value === null ? 'Library' : (valuePathQuery.data?.at(-1)?.name ?? 'Library');
  const children = (childrenQuery.data ?? []).filter(
    (folder) => folder.id !== excludeFolderId
  );

  const choose = (folderId: string | null) => {
    onChange(folderId);
    setOpen(false);
  };

  const rowClass =
    'flex w-full items-center gap-2 rounded-xs px-2 py-1.5 text-left text-body text-ink outline-none hover:bg-hover focus-visible:outline-2 focus-visible:outline-link disabled:cursor-not-allowed disabled:opacity-50';

  return (
    <Popover
      open={open}
      onOpenChange={(next) => {
        if (disabled) return;
        if (next) setBrowseParentId(null);
        setOpen(next);
      }}
    >
      <PopoverTrigger asChild>
        <button
          type="button"
          data-testid={testId}
          id={id}
          aria-label={ariaLabel}
          disabled={disabled}
          className={cn(
            'flex w-fit max-w-full min-w-0 items-center justify-between gap-2 rounded-sm border border-line bg-canvas px-3 text-base whitespace-nowrap text-ink transition-colors duration-fast outline-none focus-visible:border-link disabled:cursor-not-allowed disabled:opacity-50 sm:text-body',
            size === 'sm' ? 'h-control-sm' : 'h-control',
            className
          )}
        >
          <span className="flex min-w-0 items-center gap-1">
            {prefixLabel}
            <span className="truncate">{valueName}</span>
          </span>
          <ChevronDownIcon className="size-4 shrink-0 opacity-50" aria-hidden />
        </button>
      </PopoverTrigger>
      <PopoverContent
        layer="overlayTop"
        align="start"
        data-testid={contentTestId}
        className="w-72 p-1.5"
      >
        <div className="flex items-center gap-1 px-1 pb-1.5">
          {browseParentId !== null && (
            <button
              type="button"
              data-testid="destination-back"
              aria-label="Back to parent folder"
              onClick={() =>
                setBrowseParentId(browseFolder?.parentId ?? null)
              }
              className="inline-flex size-8 shrink-0 cursor-pointer items-center justify-center rounded-xs border-0 bg-transparent text-ink-sub outline-none hover:bg-hover focus-visible:outline-2 focus-visible:outline-link"
            >
              <ChevronLeftIcon className="size-4" aria-hidden />
            </button>
          )}
          <span className="min-w-0 truncate text-metadata font-medium tracking-caption text-ink-dim uppercase">
            {browseParentId === null
              ? 'Library'
              : browsePath.map((entry) => entry.name).join(' / ') || 'Folder'}
          </span>
        </div>

        <div className="max-h-64 overflow-y-auto">
          <button
            type="button"
            data-testid={
              optionTestIdPrefix
                ? `${optionTestIdPrefix}${browseParentId ?? 'root'}`
                : undefined
            }
            disabled={disabled}
            onClick={() => choose(browseParentId)}
            className={rowClass}
          >
            <FolderIcon className="size-4 shrink-0 text-link" aria-hidden />
            <span className="min-w-0 flex-1 truncate">
              {browseParentId === null ? 'Library' : browseFolder?.name ?? 'Folder'}
            </span>
            {value === browseParentId && (
              <CheckIcon className="size-4 shrink-0" aria-hidden />
            )}
          </button>

          {childrenQuery.isPending ? (
            <p className="px-2 py-1.5 text-body text-ink-sub">Loading folders…</p>
          ) : childrenQuery.isError ? (
            <p className="px-2 py-1.5 text-body text-signal-critical">
              Couldn&apos;t load folders. Close and try again.
            </p>
          ) : (
            children.map((folder) => (
              <div key={folder.id} className="flex items-center">
                <button
                  type="button"
                  data-testid={
                    optionTestIdPrefix
                      ? `${optionTestIdPrefix}${folder.id}`
                      : undefined
                  }
                  disabled={disabled}
                  onClick={() => choose(folder.id)}
                  className={cn(rowClass, 'min-w-0 flex-1')}
                >
                  <FolderIcon className="size-4 shrink-0 text-link" aria-hidden />
                  <span className="min-w-0 flex-1 truncate">{folder.name}</span>
                  {value === folder.id && (
                    <CheckIcon className="size-4 shrink-0" aria-hidden />
                  )}
                </button>
                {folder.subfolderCount > 0 && (
                  <button
                    type="button"
                    data-testid={`destination-open-${folder.id}`}
                    aria-label={`Open ${folder.name}`}
                    disabled={disabled}
                    onClick={() => setBrowseParentId(folder.id)}
                    className="inline-flex size-8 shrink-0 cursor-pointer items-center justify-center rounded-xs border-0 bg-transparent text-ink-sub outline-none hover:bg-hover focus-visible:outline-2 focus-visible:outline-link disabled:cursor-not-allowed disabled:opacity-50"
                  >
                    <ChevronRightIcon className="size-4" aria-hidden />
                  </button>
                )}
              </div>
            ))
          )}
        </div>
      </PopoverContent>
    </Popover>
  );
}
