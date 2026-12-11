'use client';

/**
 * Accounts empty state (spec 131 PR-131-1) — rebuilt as a typed
 * shared/ui `EmptyState` (type `first-use`: one primary action, per
 * UI Rule 23 / UX Rule 6) inside the same panel geometry. Copy and
 * testids are preserved verbatim.
 *
 * Spec 313: Connect is never disabled here — Facebook connect falls
 * back to the global app when the workspace has no own Facebook app,
 * so the old BYOC disabled-with-reason behaviour (UX Rule 19) is
 * deleted. The server remains the enforcement point for the
 * neither-configured case.
 */
import * as React from 'react';
import { PlusIcon } from 'lucide-react';

import { Button } from '@/components/shared/ui/button';
import { EmptyState } from '@/components/shared/ui/empty-state';

interface AccountsEmptyStateProps {
  onConnect: () => void;
}

export function AccountsEmptyState({ onConnect }: Readonly<AccountsEmptyStateProps>) {
  return (
    <div className="mx-auto my-10 w-full max-w-xl rounded-md border border-line bg-panel shadow-card">
      <EmptyState
        type="first-use"
        data-testid="accounts-empty-state"
        icon={
          <div
            aria-hidden
            className="mb-2 flex size-14 items-center justify-center rounded-full border border-link bg-primary text-xl font-bold text-on-primary select-none"
          >
            FB
          </div>
        }
        title="Connect your first Facebook account"
        description="Link your Facebook Account to import pages"
        action={
          <Button
            type="button"
            size="lg"
            data-testid="empty-connect-button"
            onClick={onConnect}
          >
            <PlusIcon aria-hidden />
            <span>Connect Facebook Account</span>
          </Button>
        }
      />
      <div className="flex flex-col items-center px-6 pb-12 text-center">
        <p className="mt-4 max-w-105 text-metadata leading-body text-ink-dim">
          We only request permissions to publish reels and manage your pages
        </p>
      </div>
    </div>
  );
}
