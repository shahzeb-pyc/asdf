'use client';

/**
 * Move target dialog (spec 133 PR-133-3, spec §6.4).
 *
 * Rebuilt on the shared/ui Dialog: focus trap, Esc/outside dismissal
 * (a plain Dialog — moving is reversible, so it is not an
 * AlertDialog), focus returns to the trigger on close. The folder
 * picker browses one level at a time (spec 351); "Library" is the
 * root destination. Behaviour preserved from the legacy dialog:
 * for a folder move the folder itself is not offered as its own
 * destination (the API also enforces no cycles), and both actions
 * lock out while a move runs.
 */

import * as React from 'react';

import { Button } from '@/components/shared/ui/button';
import {
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/shared/ui/dialog';
import { FolderDestinationSelect } from './media-folder-destination-select';
import type { MoveTargetState } from './media-library-helpers';

export interface MoveTargetDialogProps {
  subdomain: string;
  moveTarget: MoveTargetState;
  destinationFolderId: string | null;
  isMoving: boolean;
  onDestinationChange: (folderId: string | null) => void;
  onClose: () => void;
  onConfirm: () => void;
}

export function MoveTargetDialog({
  subdomain,
  moveTarget,
  destinationFolderId,
  isMoving,
  onDestinationChange,
  onClose,
  onConfirm,
}: Readonly<MoveTargetDialogProps>) {
  return (
    <Dialog
      open
      onOpenChange={(next) => {
        if (!next && !isMoving) onClose();
      }}
    >
      <DialogContent data-testid="move-target-dialog" className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>Move to folder</DialogTitle>
        </DialogHeader>

        <div className="flex flex-col gap-1.5">
          <label
            htmlFor="move-destination-folder-select"
            className="text-metadata font-medium tracking-caption text-ink-dim uppercase"
          >
            Select destination
          </label>
          <FolderDestinationSelect
            subdomain={subdomain}
            value={destinationFolderId}
            onChange={onDestinationChange}
            disabled={isMoving}
            excludeFolderId={
              moveTarget.type === 'folder' ? moveTarget.folder?.id : null
            }
            testId="move-destination-select"
            optionTestIdPrefix="destination-option-"
            id="move-destination-folder-select"
            className="w-full"
          />
        </div>

        <DialogFooter>
          <Button variant="ghost" disabled={isMoving} onClick={onClose}>
            Cancel
          </Button>
          <Button loading={isMoving} onClick={onConfirm}>
            {isMoving ? 'Moving...' : 'Move'}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
