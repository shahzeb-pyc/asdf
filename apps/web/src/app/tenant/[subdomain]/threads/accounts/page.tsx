/**
 * Threads accounts route — server component (Facebook Accounts
 * parity: server-first entry, interactive surface in the shell).
 *
 * The list page is fetched here and dehydrated into the React Query
 * cache the shell reads from — zero fetch-on-mount for initial data.
 * The list read goes through the `lib/server` data function directly
 * (spec 286 slice 2); the Threads platform credentials still loop back
 * through the cookie-forwarding server variant of the typed API client
 * (Part 2) — the BYOC read shares the Settings surface's
 * platform-credentials cache entry for Threads.
 *
 * Failure handling: `prefetchQuery` never throws — a failed prefetch
 * simply leaves the key out of the dehydrated state and the shell's
 * query fetches on mount instead, where its error state is the
 * ladder rung (retry banner / load-error state, never silent).
 *
 * The shell reads search params (OAuth-return notices), so it is
 * mounted inside a Suspense boundary below — the bailout is
 * contained to the island and the route streams the aligned
 * `loading.tsx` geometry meanwhile.
 */
import * as React from 'react';

import { buildTenantApiPath, buildUrl } from '@/lib/api/client';
import { ListThreadsAccountsResponseSchema } from '@fbuploadpro/contracts';
import { PlatformCredentialsResponseSchema } from '@/lib/api/schemas/settings';
import { DataHydration, queryKeys } from '@/lib/data';
import {
  createServerQueryClient,
  fetchServerFirst,
  prefetchServerQueries,
  serverApiFetch,
} from '@/lib/data/server';
import { listThreadsAccounts } from '@/lib/server/accounts';
import { verifySessionCookie } from '@/lib/server/tenant-session';
import { DEFAULT_PAGE_SIZE } from '@/lib/server/pagination';

import ThreadsAccountsLoading from './loading';
import { ThreadsAccountsShell } from '@/components/accounts/threads-accounts-shell';

interface ThreadsAccountsPageProps {
  params: Promise<{ subdomain: string }>;
  searchParams?: Promise<{ page?: string }>;
}

export default async function ThreadsAccountsPage({
  params,
  searchParams,
}: Readonly<ThreadsAccountsPageProps>) {
  const { subdomain } = await params;
  const tenant = queryKeys.tenant(subdomain);
  const rawPage = Number.parseInt((await searchParams)?.page ?? '', 10);
  const initialPage = Number.isFinite(rawPage) && rawPage >= 1 ? rawPage : 1;

  const queryClient = createServerQueryClient(subdomain);
  // The server function below takes the verified session explicitly;
  // a missing/invalid session throws there and leaves the key
  // unhydrated, so the client refetches (and redirects) as before.
  // The platform-credentials entry still loops back (Part 2).
  const session = await verifySessionCookie();
  const state = await prefetchServerQueries(queryClient, [
    {
      queryKey: tenant.threadsAccounts.listPage({
        page: initialPage,
        limit: DEFAULT_PAGE_SIZE,
        search: '',
        status: 'all',
      }),
      queryFn: () =>
        fetchServerFirst({
          serverFn: () =>
            listThreadsAccounts({
              session,
              subdomain,
              page: initialPage,
              limit: DEFAULT_PAGE_SIZE,
              search: '',
              status: 'all',
            }),
          schema: ListThreadsAccountsResponseSchema,
        }),
    },
    {
      queryKey: tenant.settings.platformCredentials('threads'),
      queryFn: () =>
        serverApiFetch(
          buildTenantApiPath(subdomain, '/settings/platform-credentials/threads'),
          {
            schema: PlatformCredentialsResponseSchema,
          }
        ),
    },
  ]);

  return (
    <DataHydration state={state}>
      <React.Suspense fallback={<ThreadsAccountsLoading />}>
        <ThreadsAccountsShell subdomain={subdomain} initialPage={initialPage} />
      </React.Suspense>
    </DataHydration>
  );
}
