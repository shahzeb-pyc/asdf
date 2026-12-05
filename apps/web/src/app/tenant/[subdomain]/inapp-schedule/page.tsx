/**
 * Pages route — server component (spec 131 PR-131-2, spec §8.1/§8.4).
 *
 * The former 844-line client route is decomposed: this file is the
 * server-first entry only; the interactive surface lives in
 * `pages-shell.tsx`, the toolbar in `components/pages/inapp-schedule-toolbar`,
 * and the pure helpers (sorting, filtering, subtitle) in
 * `components/pages/inapp-schedule-helpers.ts` with their names and behaviour
 * preserved for the parity suites.
 *
 * Server-first pattern (spec 137 §3.2.4): the pages list, the
 * accounts list, and the BYOC status are fetched in parallel here
 * and dehydrated into the React Query cache the shell reads from —
 * zero fetch-on-mount for initial data. All three reads go through
 * the cookie-forwarding server variant of the typed API client,
 * validated by the already-shipped zod schemas; the BYOC read shares
 * the Settings surface's single cache entry
 * (`queryKeys.settings.byoc`, one shape per key, spec §8.3).
 *
 * Failure handling: `prefetchServerQueries` never throws — a failed
 * prefetch simply leaves the key out of the dehydrated state and the
 * shell's query fetches on mount instead, where its error state is
 * the ladder rung (load-error state with Retry, never silent).
 */

import * as React from 'react';
import { z } from 'zod';

import { FacebookAccountViewSchema } from '@/lib/api/schemas/accounts';
import { ListFacebookPagesResponseSchema } from '@/lib/api/schemas/pages';
import { ByocSettingsResponseSchema } from '@/lib/api/schemas/settings';
import { DataHydration, queryKeys } from '@/lib/data';
import {
  createServerQueryClient,
  fetchServerFirst,
  prefetchServerQueries,
} from '@/lib/data/server';
import { listAllFacebookAccounts } from '@/lib/server/accounts';
import { listFacebookPages } from '@/lib/server/pages';
import { getByocSettings } from '@/lib/server/settings';
import { verifySessionCookie } from '@/lib/server/tenant-session';

import InAppScheduleLoading from './loading';
import { InAppScheduleShell } from './inapp-schedule-shell';

interface TenantInAppSchedulePageProps {
  params: Promise<{ subdomain: string }>;
  searchParams?: Promise<{ page?: string }>;
}

export default async function TenantInAppSchedulePage({
  params,
  searchParams,
}: Readonly<TenantInAppSchedulePageProps>) {
  const { subdomain } = await params;
  const tenant = queryKeys.tenant(subdomain);
  const rawPage = Number.parseInt((await searchParams)?.page ?? '', 10);
  const initialPage = Number.isFinite(rawPage) && rawPage >= 1 ? rawPage : 1;

  const queryClient = createServerQueryClient(subdomain);
  // The server functions below take the verified session explicitly;
  // a missing/invalid session throws there and leaves these keys
  // unhydrated, so the client refetches (and redirects) as before.
  const session = await verifySessionCookie();
  const state = await prefetchServerQueries(queryClient, [
    {
      queryKey: tenant.pages.listPage({
        page: initialPage,
        limit: 30,
        search: '',
        status: 'all',
        account: 'all',
      }),
      queryFn: () =>
        fetchServerFirst({
          serverFn: () =>
            listFacebookPages({ session, subdomain, page: initialPage, limit: 30 }),
          schema: ListFacebookPagesResponseSchema,
        }),
    },
    {
      // R16: the shell reads the complete accounts set (listAll),
      // so the prefetch walks the accounts list the same way the
      // shell's client query did — a page-1 prefetch would not
      // hydrate the shell's key at all. The walk now runs in the
      // data function instead of over the API.
      queryKey: tenant.accounts.listAll,
      queryFn: () =>
        fetchServerFirst({
          serverFn: () => listAllFacebookAccounts({ session, subdomain }),
          schema: z.object({
            accounts: z.array(FacebookAccountViewSchema),
            total: z.number().int().nonnegative(),
          }),
        }),
    },
    {
      queryKey: tenant.settings.byoc,
      queryFn: () =>
        fetchServerFirst({
          serverFn: () => getByocSettings({ session, subdomain }),
          schema: ByocSettingsResponseSchema,
        }),
    },
  ]);

  return (
    <DataHydration state={state}>
      <React.Suspense fallback={<InAppScheduleLoading />}>
        <InAppScheduleShell subdomain={subdomain} />
      </React.Suspense>
    </DataHydration>
  );
}
