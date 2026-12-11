'use client';

/**
 * In-App Schedule empty state (spec 131 PR-131-2) — rebuilt as a typed
 * shared/ui `EmptyState` (type `first-use`: one primary action, per
 * UI Rule 23 / UX Rule 6) inside the same panel geometry. Copy and
 * testids are preserved verbatim.
 *
 * Spec 313: the point-of-need Facebook-app guidance (shown only when
 * the App ID and Secret were known to be missing) is deleted —
 * Facebook connect falls back to the global app, so missing BYOC
 * details never block adding a page.
 */
import * as React from 'react';
import { PlusIcon } from 'lucide-react';

import { Button } from '@/components/shared/ui/button';
import { EmptyState } from '@/components/shared/ui/empty-state';
import {
  FeatureCapText,
  type FeatureCap,
} from '@/components/billing/feature-cap';

export interface InAppScheduleEmptyStateProps {
  onAddPage: () => void;
  /** Disables the Add Page button when the plan cap is fully used. */
  addDisabled?: boolean | undefined;
  /** Plan cap for the header display; shown above the button when present. */
  cap?: FeatureCap | null | undefined;
}

export function InAppScheduleEmptyState({
  onAddPage,
  addDisabled = false,
  cap = null,
}: Readonly<InAppScheduleEmptyStateProps>) {
  return (
    <div className="mx-auto my-10 w-full max-w-140 rounded-md border border-line bg-panel shadow-card">
      <EmptyState
        type="first-use"
        data-testid="inapp-schedule-empty-state"
        className="px-6 pt-16 pb-2"
        icon={
          <div
            aria-hidden
            className="mb-2 flex size-14 items-center justify-center rounded-full border border-link bg-primary text-xl font-bold text-on-primary select-none"
          >
            PG
          </div>
        }
        title="No Facebook Pages added yet"
        description="Choose one of your connected Facebook accounts and select the pages you want to manage and publish posts to — text, photos, videos, reels, and stories."
      />
      <div className="flex flex-col items-center px-6 pb-16">
        {cap ? (
          <div className="mb-4">
            <FeatureCapText cap={cap} platform="facebook" />
          </div>
        ) : null}
        <Button
          type="button"
          size="lg"
          data-testid="empty-state-add-page-btn"
          onClick={onAddPage}
          disabled={addDisabled}
        >
          <PlusIcon aria-hidden />
          <span>Add Page</span>
        </Button>
      </div>
    </div>
  );
}
