/**
 * Settings route — server component (spec 135 PR-135-1, spec §6.2).
 *
 * Server-first pattern (spec 137 §3.2.4): the active tab is resolved
 * from `searchParams` here on the server (the 5 ids + the legacy
 * `byoc` → `facebook` alias + default `general`, spec §5.6 as amended
 * 2026-10-25 — youtube/x/tiktok now resolve to `general`), the
 * active tab's initial data plus the workspace list are fetched in
 * parallel, and the result is dehydrated into the React Query cache
 * the client island (`SettingsShell`) reads from — zero fetch-on-mount
 * for initial data, zero raw fetch in the subtree.
 *
 * The per-tab server-data contract is wired generically for all 5
 * tabs, keyed by the existing `queryKeys` factory:
 *   general          → workspace list only
 *   facebook / `byoc` → workspace list + `queryKeys.settings.byoc`
 *   instagram/threads → workspace list + `queryKeys.settings.platformCredentials(platform)`
 *   posting          → workspace list + `queryKeys.settings.posting` (spec 301)
 *
 * Data source: preference (1) of spec 137 §3.2.4 — the `lib/server`
 * data functions (`listWorkspaces`, `getByocSettings`,
 * `getPlatformCredentials`, `getPostingSettings`, spec 286 slices 1–3
 * + spec 301), the same code the API routes call; no HTTP round-trip
 * at all, so the loopback self-fetch `serverApiFetch` performed
 * (Cloudflare 522) is gone from this page.
 *
 * Failure handling: `prefetchQuery` never throws — a failed prefetch
 * simply leaves the key out of the dehydrated state and the client
 * island's query fetches on mount instead. Nothing fails silently at
 * the surface: the client query's error state is the ladder rung.
 *
 * `useSearchParams` discipline (spec §6.2 re-verification): the shell
 * island still reads search params (the credential panels read
 * `?notice=` themselves), so it is mounted inside a Suspense boundary
 * below — under Next 16 the bailout is contained to the island and
 * the route streams the aligned `loading.tsx` geometry meanwhile.
 * Outcome recorded in PR-135-1.
 */

import * as React from 'react';

import type { SessionPayload } from '@fbuploadpro/contracts';
import { ListWorkspacesResponseSchema } from '@/lib/api/schemas/workspaces';
import {
  ByocSettingsResponseSchema,
  PlatformCredentialsResponseSchema,
  PostingSettingsResponseSchema,
} from '@/lib/api/schemas/settings';
import { DataHydration, queryKeys } from '@/lib/data';
import {
  createServerQueryClient,
  fetchServerFirst,
  prefetchServerQueries,
  type ServerPrefetchEntry,
} from '@/lib/data/server';
import {
  getByocSettings,
  getPlatformCredentials,
  getPostingSettings,
  listWorkspaces,
} from '@/lib/server/settings';
import { verifySessionCookie } from '@/lib/server/tenant-session';

import SettingsLoading from './loading';
import { SettingsShell } from './settings-shell';
import { resolveSettingsTab, type SettingsTab } from './settings-tabs';

interface WorkspaceSettingsPageProps {
  params: Promise<{ subdomain: string }>;
  searchParams: Promise<{ tab?: string | string[] | undefined }>;
}

function firstParam(value: string | string[] | undefined): string | undefined {
  return Array.isArray(value) ? value[0] : value;
}

/** The server-prefetch entries for one tab (see the contract above). */
function settingsPrefetchEntries(
  subdomain: string,
  tab: SettingsTab,
  session: SessionPayload | null
): ServerPrefetchEntry[] {
  const tenant = queryKeys.tenant(subdomain);
  const entries: ServerPrefetchEntry[] = [
    {
      queryKey: tenant.workspaces.list,
      queryFn: () =>
        fetchServerFirst({
          serverFn: () => listWorkspaces({ session }),
          schema: ListWorkspacesResponseSchema,
        }),
    },
  ];

  if (tab === 'facebook') {
    entries.push({
      queryKey: tenant.settings.byoc,
      queryFn: () =>
        fetchServerFirst({
          serverFn: () => getByocSettings({ session, subdomain }),
          schema: ByocSettingsResponseSchema,
        }),
    });
  }

  if (tab === 'instagram' || tab === 'threads') {
    entries.push({
      queryKey: tenant.settings.platformCredentials(tab),
      queryFn: () =>
        fetchServerFirst({
          serverFn: () =>
            getPlatformCredentials({ session, subdomain, platform: tab }),
          schema: PlatformCredentialsResponseSchema,
        }),
    });
  }

  if (tab === 'posting') {
    entries.push({
      queryKey: tenant.settings.posting,
      queryFn: () =>
        fetchServerFirst({
          serverFn: () => getPostingSettings({ session, subdomain }),
          schema: PostingSettingsResponseSchema,
        }),
    });
  }

  return entries;
}

export default async function WorkspaceSettingsPage({
  params,
  searchParams,
}: Readonly<WorkspaceSettingsPageProps>) {
  const { subdomain } = await params;
  const { tab: tabParam } = await searchParams;
  const activeTab = resolveSettingsTab(firstParam(tabParam));

  const queryClient = createServerQueryClient(subdomain);
  // The server functions below take the verified session explicitly;
  // a missing/invalid session throws there and leaves the key
  // unhydrated, so the client refetches (and redirects) as before.
  const session = await verifySessionCookie();
  const dehydratedState = await prefetchServerQueries(
    queryClient,
    settingsPrefetchEntries(subdomain, activeTab, session)
  );

  return (
    <DataHydration state={dehydratedState}>
      <React.Suspense fallback={<SettingsLoading />}>
        <SettingsShell subdomain={subdomain} initialTab={activeTab} />
      </React.Suspense>
    </DataHydration>
  );
}
