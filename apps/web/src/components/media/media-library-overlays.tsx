'use client';

/**
 * Overlay composition for the media library (spec 133 PR-133-3).
 *
 * Mounts the surface's overlays from the explorer's state: the
 * batch action bar, the library dialogs (move / rename / delete
 * folder / batch delete), the new-folder and batch-caption forms,
 * the leave-page guard, the import modal (PR-133-4's file), and
 * the preview modal (PR-133-5's file). Every library-owned overlay
 * is a shared/ui Dialog/AlertDialog — no hand-rolled fixed layers
 * and no ad-hoc layering values.
 *
 * FROZEN PREVIEW PROPS CONTRACT (frozen in PR-133-3, honoured by
 * PR-133-5): the preview is mounted here as
 *   <MediaPreviewModal item open onOpenChange onSave onDelete />
 * with `MediaPreviewModalProps` as exported from
 * `media-preview-modal.tsx`:
 *   item: MediaItemResponse | null
 *   open: boolean
 *   hasPrevious?: boolean; hasNext?: boolean
 *   onPrevious?: () => void; onNext?: () => void
 *   onOpenChange: (open: boolean) => void
 *   onSave?: (mediaId: string, updates: { name?: string; captionText?: string }) => Promise<void> | void
 *   onUpdateThumbnail?: (mediaId: string, captured: CapturedVideoFrame) => Promise<void> | void
 *   onDelete?: (mediaId: string) => Promise<void> | void
 * PR-133-5 decomposed the preview's internals only — this contract
 * did not change. Its two seam changes in this file (named in the
 * plan): the preview now loads behind next/dynamic (closed-by-default
 * rule, §6.6), and its onSave below goes through the typed API
 * client — the preview's raw fetch was the last app-API raw fetch
 * in the surface (spec §7.1).
 */

import React from 'react';
import dynamic from 'next/dynamic';
import type { MediaFolder, MediaItemResponse } from '@fbuploadpro/contracts';
import { api, buildTenantApiPath } from '@/lib/api';
import { MediaItemSchema } from '@/lib/api/schemas/media';
import { BatchActionBar } from './batch-action-bar';
import { BatchSetCaptionModal } from './batch-set-caption-modal';
import { NewFolderModal } from './new-folder-modal';
import { LeavePageGuardDialog } from './leave-page-guard-dialog';
import { MoveTargetDialog } from './media-move-dialog';
import { RenameFolderDialog } from './media-rename-folder-dialog';
import { DeleteFolderDialog } from './media-delete-folder-dialog';
import { BatchDeleteConfirmDialog } from './media-batch-delete-dialog';
import type { MoveTargetState } from './media-library-helpers';

/**
 * The import dialog is closed-by-default UI (spec 133 §6.5 / 137
 * §3.6.1): it loads behind next/dynamic so a closed import ships
 * nothing in the media route's initial bundle. (PR-133-4's named
 * one-line mount change in this file.)
 */
const MediaImportModal = dynamic(
  () =>
    import('./media-import-modal').then((m) => ({
      default: m.MediaImportModal,
    })),
  { ssr: false }
);

/**
 * The preview modal is closed-by-default UI too (spec 133 §6.6 /
 * 137 §3.6.1): it loads behind next/dynamic so a closed preview
 * ships nothing in the media route's initial bundle. (PR-133-5's
 * named mount change in this file.)
 */
const MediaPreviewModal = dynamic(
  () =>
    import('./media-preview-modal').then((m) => ({
      default: m.MediaPreviewModal,
    })),
  { ssr: false }
);

export interface MediaLibraryOverlaysProps {
  subdomain: string;
  selectedIds: string[];
  folders: MediaFolder[];
  currentFolderId: string | null;
  isBatchDeleting: boolean;
  isBatchCaptioning: boolean;
  isMoving: boolean;
  isRenamingFolder: boolean;
  isDeletingFolder: boolean;
  isNewFolderOpen: boolean;
  isImportModalOpen: boolean;
  isBatchCaptionOpen: boolean;
  isLeaveGuardOpen: boolean;
  showBatchDeleteConfirm: boolean;
  stagedFilesForImport: File[];
  previewItem: MediaItemResponse | null;
  moveTarget: MoveTargetState | null;
  moveDestinationFolderId: string | null;
  renameFolderTarget: MediaFolder | null;
  renameDraft: string;
  deleteFolderTarget: MediaFolder | null;
  activeUploadsCount: number;
  furthestAlongUpload: { name: string; progressPercent: number } | null;
  pendingNavigationUrl: string | null;
  setSelectedIds: (ids: string[]) => void;
  setMoveTarget: (t: MoveTargetState | null) => void;
  setMoveDestinationFolderId: (id: string | null) => void;
  setIsBatchCaptionOpen: (open: boolean) => void;
  setShowBatchDeleteConfirm: (show: boolean) => void;
  setIsNewFolderOpen: (open: boolean) => void;
  setIsImportModalOpen: (open: boolean) => void;
  setStagedFilesForImport: (files: File[]) => void;
  setActiveUploadsCount: (count: number) => void;
  setFurthestAlongUpload: (f: { name: string; progressPercent: number } | null) => void;
  setIsLeaveGuardOpen: (open: boolean) => void;
  setPendingNavigationUrl: (url: string | null) => void;
  setPreviewItem: (item: MediaItemResponse | null) => void;
  setRenameFolderTarget: (f: MediaFolder | null) => void;
  setRenameDraft: (draft: string) => void;
  setDeleteFolderTarget: (f: MediaFolder | null) => void;
  handleBatchCaptionApply: (text: string, mode: import('./media-types').BatchCaptionMode) => Promise<void>;
  handleCreateFolder: (name: string, parentId: string | null) => Promise<void>;
  handleDeleteItem: (mediaId: string) => Promise<void>;
  handleReparent: (
    targetFolderId: string | null,
    payload: { mediaId?: string; folderId?: string }
  ) => Promise<void>;
  handleRenameFolder: (folderId: string, newName: string) => Promise<void>;
  handleDeleteFolder: (folderId: string) => Promise<void>;
  handleBatchDelete: () => Promise<void>;
  handleBatchMoveSubmit: (destinationId: string | null) => Promise<void>;
  onUploadSuccess: (item: MediaItemResponse) => void;
  refreshLibraryData: () => Promise<void>;
  showToast: (msg: string) => void;
}

export function MediaLibraryOverlays({
  subdomain,
  selectedIds,
  folders,
  currentFolderId,
  isBatchDeleting,
  isBatchCaptioning,
  isMoving,
  isRenamingFolder,
  isDeletingFolder,
  isNewFolderOpen,
  isImportModalOpen,
  isBatchCaptionOpen,
  isLeaveGuardOpen,
  showBatchDeleteConfirm,
  stagedFilesForImport,
  previewItem,
  moveTarget,
  moveDestinationFolderId,
  renameFolderTarget,
  renameDraft,
  deleteFolderTarget,
  activeUploadsCount,
  furthestAlongUpload,
  pendingNavigationUrl,
  setSelectedIds,
  setMoveTarget,
  setMoveDestinationFolderId,
  setIsBatchCaptionOpen,
  setShowBatchDeleteConfirm,
  setIsNewFolderOpen,
  setIsImportModalOpen,
  setStagedFilesForImport,
  setActiveUploadsCount,
  setFurthestAlongUpload,
  setIsLeaveGuardOpen,
  setPendingNavigationUrl,
  setPreviewItem,
  setRenameFolderTarget,
  setRenameDraft,
  setDeleteFolderTarget,
  handleBatchCaptionApply,
  handleCreateFolder,
  handleDeleteItem,
  handleReparent,
  handleRenameFolder,
  handleDeleteFolder,
  handleBatchDelete,
  handleBatchMoveSubmit,
  onUploadSuccess,
  refreshLibraryData,
  showToast,
}: Readonly<MediaLibraryOverlaysProps>) {
  const isBusy = isBatchDeleting || isBatchCaptioning || isMoving;

  return (
    <>
      {/* Floating Batch Action Pill (Bottom Center) */}
      <BatchActionBar
        selectedIds={selectedIds}
        isBusy={isBusy}
        onClearSelection={() => {
          if (isBusy) return;
          setSelectedIds([]);
        }}
        onBatchMove={() => {
          if (isBusy) return;
          setMoveTarget({ type: 'batch_media' });
          setMoveDestinationFolderId(currentFolderId);
        }}
        onBatchCaption={() => {
          if (isBusy) return;
          setIsBatchCaptionOpen(true);
        }}
        onBatchDelete={() => {
          if (isBusy) return;
          if (selectedIds.length === 0) return;
          setShowBatchDeleteConfirm(true);
        }}
      />

      {/* Batch Set Caption Modal */}
      <BatchSetCaptionModal
        isOpen={isBatchCaptionOpen}
        selectedCount={selectedIds.length}
        onClose={() => setIsBatchCaptionOpen(false)}
        onApply={handleBatchCaptionApply}
      />

      {/* New Folder Modal */}
      <NewFolderModal
        isOpen={isNewFolderOpen}
        folders={folders}
        initialParentId={currentFolderId}
        onClose={() => setIsNewFolderOpen(false)}
        onCreateFolder={handleCreateFolder}
      />

      {/* Media Import Modal (2-Step Staging & 3-Concurrency Engine) */}
      <MediaImportModal
        subdomain={subdomain}
        isOpen={isImportModalOpen}
        initialFiles={stagedFilesForImport}
        currentFolderId={currentFolderId}
        folders={folders}
        onClose={() => {
          setIsImportModalOpen(false);
          setStagedFilesForImport([]);
        }}
        onUploadSuccess={onUploadSuccess}
        onActiveUploadsChange={(count, furthest) => {
          setActiveUploadsCount(count);
          setFurthestAlongUpload(furthest);
        }}
      />

      {/* Leave Page Protection Dialog */}
      <LeavePageGuardDialog
        isOpen={isLeaveGuardOpen}
        activeUploadsCount={activeUploadsCount}
        furthestAlongFile={furthestAlongUpload}
        onStay={() => {
          setIsLeaveGuardOpen(false);
          setPendingNavigationUrl(null);
        }}
        onLeaveAnyway={() => {
          setIsLeaveGuardOpen(false);
          if (pendingNavigationUrl) {
            window.location.href = pendingNavigationUrl;
          }
        }}
      />

      {/* Two-Column Preview Modal — props contract frozen for PR-133-5 (see header). */}
      <MediaPreviewModal
        item={previewItem}
        subdomain={subdomain}
        open={Boolean(previewItem)}
        onOpenChange={(open) => {
          if (!open) setPreviewItem(null);
        }}
        onSave={async (id, updates) => {
          // Typed client (PR-133-5): this PATCH was the surface's
          // last app-API raw fetch. A failure now throws through
          // the typed client and the preview shell presents it
          // inline, instead of the legacy silent "saved" toast.
          await api.patch(buildTenantApiPath(subdomain, `/media/${id}`), updates, {
            schema: MediaItemSchema,
          });
          showToast('Changes saved');
          await refreshLibraryData();
        }}
        onDelete={async (id) => {
          await handleDeleteItem(id);
          setPreviewItem(null);
        }}
      />

      {/* Move Folder / Media Dialog */}
      {moveTarget && (
        <MoveTargetDialog
          moveTarget={moveTarget}
          destinationFolderId={moveDestinationFolderId}
          folders={folders}
          isMoving={isMoving}
          onDestinationChange={setMoveDestinationFolderId}
          onClose={() => setMoveTarget(null)}
          onConfirm={async () => {
            if (isMoving) return;
            if (moveTarget.type === 'single_media' && moveTarget.mediaItem) {
              await handleReparent(moveDestinationFolderId, {
                mediaId: moveTarget.mediaItem.id,
              });
              setMoveTarget(null);
            } else if (moveTarget.type === 'folder' && moveTarget.folder) {
              await handleReparent(moveDestinationFolderId, {
                folderId: moveTarget.folder.id,
              });
              setMoveTarget(null);
            } else if (moveTarget.type === 'batch_media') {
              await handleBatchMoveSubmit(moveDestinationFolderId);
            }
          }}
        />
      )}

      {/* Rename Folder Dialog */}
      {renameFolderTarget && (
        <RenameFolderDialog
          renameDraft={renameDraft}
          isRenaming={isRenamingFolder}
          onDraftChange={setRenameDraft}
          onClose={() => setRenameFolderTarget(null)}
          onSubmit={() => handleRenameFolder(renameFolderTarget.id, renameDraft.trim())}
        />
      )}

      {/* Delete Folder Dialog */}
      {deleteFolderTarget && (
        <DeleteFolderDialog
          target={deleteFolderTarget}
          folders={folders}
          isDeleting={isDeletingFolder}
          onClose={() => setDeleteFolderTarget(null)}
          onConfirm={() => handleDeleteFolder(deleteFolderTarget.id)}
        />
      )}

      {/* Batch Delete Confirm Dialog */}
      {showBatchDeleteConfirm && (
        <BatchDeleteConfirmDialog
          count={selectedIds.length}
          isDeleting={isBatchDeleting}
          onClose={() => setShowBatchDeleteConfirm(false)}
          onConfirm={async () => {
            await handleBatchDelete();
            setShowBatchDeleteConfirm(false);
          }}
        />
      )}
    </>
  );
}
