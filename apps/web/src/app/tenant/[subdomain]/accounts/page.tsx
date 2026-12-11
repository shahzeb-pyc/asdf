/**
 * Accounts route — server component (spec 131 PR-131-1, spec §8.1/§8.4).
 *
 * The former 1,208-line client route is decomposed: this file is the
 * server-first entry only; the interactive surface lives in
 * `accounts-shell.tsx`, the filter bar / banners in
 * `components/accounts/`, and the pure helpers (sorting, filtering,
 * subtitle, OAuth-notice resolution) in
 * `components/accounts/accounts-helpers.ts` with their names and
 * behaviour preserved for the parity suites.
 *
 * Server-first pattern (spec 137 §3.2.4): the accounts list is
 * fetched here and dehydrated into the React Query cache the shell
 * reads from — zero fetch-on-mount for initial data. The read goes
 * through the cookie-forwarding server variant of the typed API
 * client, validated by the already-shipped zod schemas.
 *
 * Spec 313: the BYOC status is no longer prefetched here — the
 * shell never reads it (Facebook connect falls back to the global
 * app instead of gating on BYOC). The Settings surface keeps its
 * own BYOC fetch.
 *
 * Failure handling: `prefetchQuery` never throws — a failed prefetch
 * simply leaves the key out of the dehydrated state and the shell's
 * query fetches on mount instead, where its error state is the
 * ladder rung (load-error state, never silent).
 * The failure is also reported to the server logs via `reportError`
 * (spec 170 F1), so a dead prefetch no longer goes unnoticed.
 *
 * The shell reads search params (OAuth-return notices), so it is
 * mounted inside a Suspense boundary below — under Next 16 the
 * bailout is contained to the island and the route streams the
 * aligned `loading.tsx` geometry meanwhile.
 */

import * as React from 'react';

import { buildTenantApiPath, buildUrl } from '@/lib/api/client';
import {
  ListFacebookAccountsResponseSchema,
} from '@/lib/api/schemas/accounts';
import { DataHydration, queryKeys } from '@/lib/data';
import {
  createServerQueryClient,
  prefetchServerQueries,
  serverApiFetch,
} from '@/lib/data/server';

import AccountsLoading from './loading';
import { AccountsShell } from './accounts-shell';

interface TenantAccountsPageProps {
  params: Promise<{ subdomain: string }>;
  searchParams?: Promise<{ page?: string }>;
}

export default async function TenantAccountsPage({
  params,
  searchParams,
}: Readonly<TenantAccountsPageProps>) {
  const { subdomain } = await params;
  const tenant = queryKeys.tenant(subdomain);
  const rawPage = Number.parseInt((await searchParams)?.page ?? '', 10);
  const initialPage = Number.isFinite(rawPage) && rawPage >= 1 ? rawPage : 1;

  const queryClient = createServerQueryClient(subdomain);
  const state = await prefetchServerQueries(queryClient, [
    {
      queryKey: tenant.accounts.listPage({
        page: initialPage,
        limit: 30,
        search: '',
        status: 'all',
      }),
      queryFn: () =>
        serverApiFetch(
          buildUrl(buildTenantApiPath(subdomain, '/accounts'), {
            page: initialPage,
            limit: 30,
          }),
          {
            schema: ListFacebookAccountsResponseSchema,
          }
        ),
    },
  ]);

  return (
    <DataHydration state={state}>
      <React.Suspense fallback={<AccountsLoading />}>
        <AccountsShell subdomain={subdomain} />
      </React.Suspense>
    </DataHydration>
  );
}
