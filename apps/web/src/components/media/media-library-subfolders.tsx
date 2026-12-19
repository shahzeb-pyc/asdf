'use client';

import React from 'react';
import type { MediaFolder } from '@fbuploadpro/contracts';
import { FolderIcon, MoveIcon, PencilIcon, Trash2Icon } from 'lucide-react';

import { cn } from '@/lib/utils';
import type { MediaViewMode } from './media-types';

export interface SubfoldersSectionProps {
  currentSubfolders: MediaFolder[];
  /** Folders follow the grid/list toggle (spec 336): cards in grid
   *  view, rows in table view. */
  viewMode: MediaViewMode;
  isLocked?: boolean | undefined;
  onSelectFolder: (id: string) => void;
  /** Rename / Move / Delete render only when their handler is passed
   *  (the picker is browse + select only and passes none). */
  onStartRename?: ((folder: MediaFolder) => void) | undefined;
  onStartMove?: ((folder: MediaFolder) => void) | undefined;
  onStartDelete?: ((folder: MediaFolder) => void) | undefined;
  /** Drag-onto-folder reparenting; omit to disable dragging (picker). */
  onFilesDrop?: ((e: React.DragEvent, targetFolderId: string | null) => void) | undefined;
}

interface FolderCounts {
  subCount: number;
  fileCount: number;
}

function folderCounts(folder: MediaFolder): FolderCounts {
  // Counts ride on the folder row itself (grouped in SQL, spec 351);
  // no whole-tree list is needed to count a folder's children.
  return {
    subCount: folder.subfolderCount,
    fileCount: folder.itemCount,
  };
}

function countsLabel({ subCount, fileCount }: FolderCounts): string {
  return (
    `${subCount.toLocaleString('en-US')} subfolder${subCount === 1 ? '' : 's'} · ` +
    `${fileCount.toLocaleString('en-US')} file${fileCount === 1 ? '' : 's'}`
  );
}

interface FolderActionButtonsProps {
  folder: MediaFolder;
  isLocked: boolean;
  /** Card overlay buttons sit on the tile surface (dark scrim, as on
   *  media tiles); row buttons are plain, as before. */
  overlay: boolean;
  onStartRename?: ((folder: MediaFolder) => void) | undefined;
  onStartMove?: ((folder: MediaFolder) => void) | undefined;
  onStartDelete?: ((folder: MediaFolder) => void) | undefined;
}

function FolderActionButtons({
  folder,
  isLocked,
  overlay,
  onStartRename,
  onStartMove,
  onStartDelete,
}: Readonly<FolderActionButtonsProps>) {
  if (!onStartRename && !onStartMove && !onStartDelete) return null;

  const buttonClass = overlay
    ? 'inline-flex size-10 cursor-pointer items-center justify-center rounded-xs border border-line bg-neutral-black/75 text-neutral-white backdrop-blur-sm outline-none focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-link disabled:cursor-not-allowed disabled:opacity-60'
    : 'inline-flex size-10 cursor-pointer items-center justify-center rounded-xs border-0 bg-transparent text-ink-sub outline-none hover:bg-hover focus-visible:outline-2 focus-visible:outline-link disabled:cursor-not-allowed disabled:opacity-60';
  const deleteClass = overlay
    ? 'inline-flex size-10 cursor-pointer items-center justify-center rounded-xs border border-line bg-neutral-black/75 text-signal-critical backdrop-blur-sm outline-none focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-link disabled:cursor-not-allowed disabled:opacity-60'
    : 'inline-flex size-10 cursor-pointer items-center justify-center rounded-xs border-0 bg-transparent text-signal-critical outline-none hover:bg-hover hover:text-signal-critical-on-tint focus-visible:outline-2 focus-visible:outline-link disabled:cursor-not-allowed disabled:opacity-60';

  return (
    <div
      className={cn(
        'flex shrink-0 items-center gap-1 transition-opacity',
        overlay && 'absolute top-1 right-1',
        'opacity-0 group-focus-within:opacity-100 group-hover:opacity-100 max-lg:opacity-100'
      )}
    >
      {onStartRename && (
        <button
          type="button"
          data-testid={`rename-folder-${folder.id}`}
          aria-label={`Rename ${folder.name}`}
          disabled={isLocked}
          onClick={(e) => {
            e.stopPropagation();
            if (isLocked) return;
            onStartRename(folder);
          }}
          className={buttonClass}
        >
          <PencilIcon className="size-4" aria-hidden />
        </button>
      )}

      {onStartMove && (
        <button
          type="button"
          data-testid={`move-folder-${folder.id}`}
          aria-label={`Move ${folder.name}`}
          disabled={isLocked}
          onClick={(e) => {
            e.stopPropagation();
            if (isLocked) return;
            onStartMove(folder);
          }}
          className={buttonClass}
        >
          <MoveIcon className="size-4" aria-hidden />
        </button>
      )}

      {onStartDelete && (
        <button
          type="button"
          data-testid={`delete-folder-${folder.id}`}
          aria-label={`Delete ${folder.name}`}
          disabled={isLocked}
          onClick={(e) => {
            e.stopPropagation();
            if (isLocked) return;
            onStartDelete(folder);
          }}
          className={deleteClass}
        >
          <Trash2Icon className="size-4" aria-hidden />
        </button>
      )}
    </div>
  );
}

/**
 * Subfolders section (spec 133 §6.2 / PB-15, layout per spec 336):
 * folders follow the grid/list toggle — cards in the media grid's
 * geometry in grid view, rows aligned to the media table in table
 * view. Folder content is identical in both: icon, name,
 * "N subfolders · M files". The Rename / Move / Delete actions are
 * revealed on hover AND equally available on focus-within and touch
 * (UI Rule 19): they are always in the tab order and always visible
 * where hover is unavailable or the viewport is small.
 * Drag-onto-folder reparenting keeps its non-drag twin, the Move
 * dialog (UX Rule 10).
 */
export function SubfoldersSection({
  currentSubfolders,
  viewMode,
  isLocked = false,
  onSelectFolder,
  onStartRename,
  onStartMove,
  onStartDelete,
  onFilesDrop,
}: Readonly<SubfoldersSectionProps>) {
  const interactiveProps = (folder: MediaFolder) => ({
    role: 'button' as const,
    tabIndex: 0,
    onKeyDown: (e: React.KeyboardEvent) => {
      if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        onSelectFolder(folder.id);
      }
    },
    draggable: Boolean(onFilesDrop),
    onDragStart: onFilesDrop
      ? (e: React.DragEvent) => {
          e.dataTransfer.setData(
            'application/x-fbuploadpro-folder',
            JSON.stringify({ folderId: folder.id })
          );
        }
      : undefined,
    onDragOver: onFilesDrop ? (e: React.DragEvent) => e.preventDefault() : undefined,
    onDrop: onFilesDrop ? (e: React.DragEvent) => onFilesDrop(e, folder.id) : undefined,
    onClick: () => onSelectFolder(folder.id),
  });

  return (
    <section aria-label="Subfolders" data-testid="subfolders-grid" className="mb-6 flex flex-col gap-0.5">
      <span className="mb-1.5 text-xs font-semibold tracking-wide text-ink-dim uppercase">
        Folders ({currentSubfolders.length})
      </span>

      {viewMode === 'grid' ? (
        <div className="mt-1 grid grid-cols-2 gap-4 md:grid-cols-3 md:gap-5 xl:grid-cols-4 2xl:grid-cols-5">
          {currentSubfolders.map((folder) => (
            <div
              key={folder.id}
              data-testid={`folder-card-${folder.id}`}
              {...interactiveProps(folder)}
              className="group relative flex cursor-pointer flex-col gap-1 rounded-md outline-none select-none focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-link"
            >
              <div className="relative flex aspect-video w-full items-center justify-center overflow-hidden rounded-md bg-subtle outline outline-line transition-colors group-hover:bg-hover">
                <FolderIcon
                  className="size-11 text-brand-bronze dark:text-primary"
                  aria-hidden
                />
                <FolderActionButtons
                  folder={folder}
                  isLocked={isLocked}
                  overlay
                  onStartRename={onStartRename}
                  onStartMove={onStartMove}
                  onStartDelete={onStartDelete}
                />
              </div>

              <div className="flex flex-col gap-0.5 pt-0.5">
                <span
                  title={folder.name}
                  data-testid={`folder-name-${folder.id}`}
                  className="truncate text-metadata font-medium text-ink"
                >
                  {folder.name}
                </span>
                <span className="text-xs text-ink-dim tabular-nums">
                  {countsLabel(folderCounts(folder))}
                </span>
              </div>
            </div>
          ))}
        </div>
      ) : (
        <div className="flex flex-col border-t border-line">
          {currentSubfolders.map((folder) => (
            <div
              key={folder.id}
              data-testid={`folder-row-${folder.id}`}
              {...interactiveProps(folder)}
              className="group flex cursor-pointer items-center justify-between gap-2 border-b border-line px-1 py-2 transition-colors outline-none hover:bg-hover focus-visible:outline-2 focus-visible:outline-link"
            >
              <div className="flex min-w-0 items-center gap-2">
                <span className="flex h-10 w-11 shrink-0 items-center justify-center rounded-xs border border-line bg-subtle">
                  <FolderIcon
                    className="size-5 text-brand-bronze dark:text-primary"
                    aria-hidden
                  />
                </span>
                <span
                  data-testid={`folder-name-${folder.id}`}
                  className="truncate text-body font-medium text-ink"
                >
                  {folder.name}
                </span>
                <span className="shrink-0 text-xs whitespace-nowrap text-ink-dim tabular-nums">
                  {countsLabel(folderCounts(folder))}
                </span>
              </div>

              <FolderActionButtons
                folder={folder}
                isLocked={isLocked}
                overlay={false}
                onStartRename={onStartRename}
                onStartMove={onStartMove}
                onStartDelete={onStartDelete}
              />
            </div>
          ))}
        </div>
      )}
    </section>
  );
}
