#!/usr/bin/env node
/* global process, console, TextEncoder, TextDecoder, crypto, URL, AbortSignal */
/**
 * Backfill the accounts/pages wrongly flipped by the page-deactivated
 * mislabel (spec 360).
 *
 * WHAT HAPPENED: a deactivated Facebook Page failed publishing with
 * Graph error 190 "This Page access token belongs to a Page that is
 * not accessible". The classifier read every unrecognised 190 as a
 * dead account token, so the whole account flipped `expired` and
 * every sibling page went error/`invalid_token` in the same second
 * (evidenced: Team X profile 184, page 849 dead, 4 healthy siblings
 * taken down with it). Spec 360 reclassifies at the source; this
 * script repairs the rows already flipped.
 *
 * WHAT IT DOES:
 *   - Finds the mislabelled population from the recorded error
 *     itself: publish_logs (response_code 190 + the evidenced
 *     message), ADU jobs (last_error_code '190' + message), mirrors
 *     (last_error message). Those rows name the dead page(s).
 *   - For each affected account, proves the account token live via
 *     Graph /me/accounts (read-only). Token dead or unreadable ->
 *     nothing for that account is restored; reported, untouched.
 *   - Restores, status flips only: account `expired` -> `active`;
 *     healthy sibling destinations error/`invalid_token` ->
 *     `active` (marker + park anchor cleared); ADU configs
 *     `invalid_token` on restored destinations -> `active`.
 *   - The dead page itself stays in error, relabelled to the spec
 *     360 parked shape: destination `rate_limited` + marker
 *     `page_not_accessible` + anchor at the original flip time (so
 *     the 3-day re-probe timing is honest); its ADU config
 *     `invalid_token` -> `page_not_accessible` with the same anchor;
 *     mirrors carrying the message -> `page_not_accessible` + anchor.
 *   - A sibling page Facebook no longer returns (or returns without
 *     a token) is NOT restored — validity unproven — and is reported.
 *
 * WHAT IT NEVER DOES: delete anything; rewrite tokens; touch
 * followers/analytics/queues; touch paused/disconnected rows; touch
 * accounts/pages with no recorded deactivated-page error.
 *
 * IDEMPOTENCY: guarded updates (old status in the WHERE), already
 * restored/parked rows are skipped and counted. Re-running is safe.
 *
 * MANUAL, OWNER-TAP ONLY: shipped unapplied. Run only after spec
 * 360 merges + deploys, on Shahzeb's word, dry-run first:
 *
 *   node scripts/backfill-page-deactivated-360.mjs            (dry-run)
 *   node scripts/backfill-page-deactivated-360.mjs --apply
 *
 * Dry-run writes nothing; it still proves tokens (Graph reads only)
 * and prints the exact population + counts before/after would-be.
 *
 * Environment (same names the web app uses):
 *   SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY,
 *   TOKEN_ENCRYPTION_KEY, TOKEN_ENCRYPTION_KEY_ID,
 *   TOKEN_ENCRYPTION_KEYS_PREVIOUS (optional).
 *
 * The crypto and Graph rules mirror repair-adu-disconnected-readd-308
 * (packages/contracts token.ts + fetchAllFacebookPages) — if those
 * change, this script must be updated to match.
 */

import { pathToFileURL } from 'node:url';
import { createClient } from '@supabase/supabase-js';

export const DEACTIVATED_MESSAGE =
  'This Page access token belongs to a Page that is not accessible';
const APPLY = process.argv.includes('--apply');
const GRAPH_TIMEOUT_MS = 30_000;
const PAGE = 1000;
// Keep IN lists short: 500 UUIDs made the request URL long enough to
// fail through the egress proxy at the real population size. Every
// chunked load is also range-paginated below, so a chunk returning
// more than PostgREST's 1,000-row cap can never truncate silently.
const IN_CHUNK_SIZE = 50;

// --- Token crypto: mirror of packages/contracts/src/crypto/token.ts ---

function hexToBytes(hex) {
  const bytes = new Uint8Array(hex.length / 2);
  for (let i = 0; i < bytes.length; i++) {
    bytes[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return bytes;
}

function parseSecretKey(secretHexOrKey) {
  if (secretHexOrKey.length === 64 && /^[0-9a-fA-F]+$/.test(secretHexOrKey)) {
    return hexToBytes(secretHexOrKey);
  }
  const bytes = new TextEncoder().encode(secretHexOrKey);
  if (bytes.length !== 32) {
    throw new Error(
      `Secret key must be exactly 256 bits (32 bytes or 64 hex characters), got ${bytes.length} bytes`,
    );
  }
  return bytes;
}

export async function decryptToken(encryptedPayload, secretHexOrKey, keysById = {}) {
  const parts = encryptedPayload.split(':');
  let ivHex;
  let cipherHex;
  let keyForPayload = secretHexOrKey;
  if (parts.length === 3 && /^v[0-9]+$/.test(parts[0])) {
    if (parts[0] !== 'v1') {
      const retired = keysById[parts[0]];
      if (!retired) {
        throw new Error(`Cannot decrypt token: no key available for key id ${parts[0]}`);
      }
      keyForPayload = retired;
    }
    [, ivHex, cipherHex] = parts;
  } else if (parts.length === 2 && parts[0] && parts[1]) {
    [ivHex, cipherHex] = parts;
  } else {
    throw new Error('Invalid encrypted token payload format');
  }
  const cryptoKey = await crypto.subtle.importKey(
    'raw',
    parseSecretKey(keyForPayload),
    { name: 'AES-GCM' },
    false,
    ['decrypt'],
  );
  const decrypted = await crypto.subtle.decrypt(
    { name: 'AES-GCM', iv: hexToBytes(ivHex) },
    cryptoKey,
    hexToBytes(cipherHex),
  );
  return new TextDecoder().decode(decrypted);
}

async function fetchAllFacebookPages(accessToken, fetchFn = globalThis.fetch) {
  const initialUrl = new URL('https://graph.facebook.com/v26.0/me/accounts');
  initialUrl.searchParams.set('fields', 'id,name,access_token');
  initialUrl.searchParams.set('limit', '100');
  const allPages = [];
  let nextUrl = initialUrl.toString();
  let pagesFetched = 0;
  while (nextUrl && pagesFetched < 5) {
    pagesFetched += 1;
    const res = await fetchFn(nextUrl, {
      headers: { Authorization: `Bearer ${accessToken}` },
      signal: AbortSignal.timeout(GRAPH_TIMEOUT_MS),
    });
    if (!res.ok) {
      const err = new Error(`Facebook Graph API returned ${res.status}`);
      err.status = res.status;
      throw err;
    }
    const json = await res.json();
    if (Array.isArray(json?.data)) {
      for (const item of json.data) {
        if (item && item.id) allPages.push(item);
      }
    }
    nextUrl = json?.paging?.next || null;
  }
  return allPages;
}

/**
 * Pure restore planner for one account. Inputs are plain rows;
 * output is the exact status flips to apply. Exported for tests.
 *
 * - deadExternalIds: Facebook page ids proven deactivated by the
 *   recorded error.
 * - healthyExternalIds: page ids /me/accounts returned WITH a token
 *   (account token proven valid by the caller reaching here).
 * - flipAtByExternalId: original flip timestamp per dead page.
 */
export function planAccountRestore({
  account,
  destinations,
  aduConfigs,
  deadExternalIds,
  healthyExternalIds,
  flipAtByExternalId,
}) {
  const plan = {
    restoreAccount: account.status === 'expired',
    restoreDestinations: [],
    parkDestinations: [],
    restoreConfigs: [],
    parkConfigs: [],
    unprovenDestinations: [],
    skippedDestinations: [],
  };
  const restoredDestinationIds = new Set();
  const parkedDestinationIds = new Set();
  for (const dest of destinations) {
    const marker = dest.metadata?.fb_status ?? null;
    const isDead = deadExternalIds.has(dest.external_destination_id);
    if (isDead) {
      if (dest.status === 'error' && (marker === 'invalid_token' || marker === null)) {
        plan.parkDestinations.push({
          id: dest.id,
          flipAt: flipAtByExternalId.get(dest.external_destination_id) ?? null,
        });
        parkedDestinationIds.add(dest.id);
      } else {
        plan.skippedDestinations.push(dest.id);
      }
      continue;
    }
    if (dest.status === 'error' && (marker === 'invalid_token' || marker === null)) {
      if (healthyExternalIds.has(dest.external_destination_id)) {
        plan.restoreDestinations.push(dest.id);
        restoredDestinationIds.add(dest.id);
      } else {
        plan.unprovenDestinations.push(dest.id);
      }
    } else {
      plan.skippedDestinations.push(dest.id);
    }
  }
  for (const config of aduConfigs) {
    if (config.status !== 'invalid_token') continue;
    if (restoredDestinationIds.has(config.destination_id)) {
      plan.restoreConfigs.push(config.id);
    } else if (parkedDestinationIds.has(config.destination_id)) {
      const dest = destinations.find((d) => d.id === config.destination_id);
      plan.parkConfigs.push({
        id: config.id,
        flipAt: dest
          ? (flipAtByExternalId.get(dest.external_destination_id) ?? null)
          : null,
      });
    }
  }
  return plan;
}

/** Metadata with the park marker/anchor removed (restore write). */
export function clearedMetadata(metadata) {
  const next = { ...(metadata ?? {}) };
  delete next.fb_status;
  delete next.rate_limited_at;
  return next;
}

/** Metadata for the parked dead page (marker + original anchor). */
export function parkedMetadata(metadata, flipAt) {
  return {
    ...(metadata ?? {}),
    fb_status: 'page_not_accessible',
    ...(flipAt ? { rate_limited_at: flipAt } : {}),
  };
}

function requiredEnv(name) {
  const value = process.env[name];
  if (!value) {
    console.error(`Missing required environment variable: ${name}`);
    process.exit(2);
  }
  return value;
}

async function pageAll(queryFn, label) {
  const rows = [];
  for (let from = 0; ; from += PAGE) {
    const { data, error } = await queryFn(from, from + PAGE - 1);
    if (error) throw new Error(`${label} failed: ${error.message}`);
    if (!Array.isArray(data)) {
      throw new Error(`${label} failed: expected an array response`);
    }
    rows.push(...data);
    if (data.length < PAGE) break;
  }
  return rows;
}

/**
 * Load every row matching an IN list, in small chunks, paginating
 * each chunk until exhausted. Any chunk/page failure throws, so the
 * caller never plans or writes from a partial population. Exported
 * for tests; queryFn(chunk, from, to) must apply a stable order and
 * .range(from, to).
 */
export async function loadInChunks(ids, label, queryFn) {
  const rows = [];
  for (let i = 0; i < ids.length; i += IN_CHUNK_SIZE) {
    const chunk = ids.slice(i, i + IN_CHUNK_SIZE);
    rows.push(...(await pageAll((from, to) => queryFn(chunk, from, to), label)));
  }
  return rows;
}

export async function main() {
  const supabase = createClient(
    requiredEnv('SUPABASE_URL'),
    requiredEnv('SUPABASE_SERVICE_ROLE_KEY'),
    { auth: { persistSession: false, autoRefreshToken: false } },
  );
  const tokenKey = requiredEnv('TOKEN_ENCRYPTION_KEY');
  const previousKeys = process.env.TOKEN_ENCRYPTION_KEYS_PREVIOUS
    ? JSON.parse(process.env.TOKEN_ENCRYPTION_KEYS_PREVIOUS)
    : {};
  const nowIso = new Date().toISOString();
  console.log(
    `Page-deactivated backfill (spec 360) — ${APPLY ? 'APPLYING' : 'DRY RUN (no writes)'}.`,
  );

  // 1. The recorded-error population.
  const logs = await pageAll(
    (from, to) =>
      supabase
        .from('publish_logs')
        .select('destination_id, created_at')
        .eq('response_code', 190)
        .ilike('response_message', `%${DEACTIVATED_MESSAGE}%`)
        .order('created_at', { ascending: true })
        .range(from, to),
    'publish_logs scan',
  );
  const aduJobs = await pageAll(
    (from, to) =>
      supabase
        .from('adu_posting_jobs')
        .select('config_id, updated_at')
        .eq('last_error_code', '190')
        .ilike('last_error_message', `%${DEACTIVATED_MESSAGE}%`)
        .range(from, to),
    'adu_posting_jobs scan',
  );
  const mirrors = await pageAll(
    (from, to) =>
      supabase
        .from('mirrors')
        .select('id, workspace_id, target_external_id, status, fb_status, updated_at')
        .ilike('last_error', `%${DEACTIVATED_MESSAGE}%`)
        .range(from, to),
    'mirrors scan',
  );

  const flipAtByDestinationId = new Map();
  for (const log of logs) {
    const prev = flipAtByDestinationId.get(log.destination_id);
    if (!prev || log.created_at < prev) {
      flipAtByDestinationId.set(log.destination_id, log.created_at);
    }
  }
  const aduConfigIds = [...new Set(aduJobs.map((j) => j.config_id))];
  const aduFlipConfigs = aduConfigIds.length
    ? await loadInChunks(aduConfigIds, 'adu_configs load', (chunk, from, to) =>
        supabase
          .from('adu_configs')
          .select('id, destination_id')
          .in('id', chunk)
          .order('id', { ascending: true })
          .range(from, to),
      )
    : [];
  for (const job of aduJobs) {
    const config = aduFlipConfigs.find((c) => c.id === job.config_id);
    if (!config) continue;
    const prev = flipAtByDestinationId.get(config.destination_id);
    if (!prev || job.updated_at < prev) {
      flipAtByDestinationId.set(config.destination_id, job.updated_at);
    }
  }

  const deadDestinationIds = [...flipAtByDestinationId.keys()];
  const deadDestinations = deadDestinationIds.length
    ? await loadInChunks(deadDestinationIds, 'dead destinations load', (chunk, from, to) =>
        supabase
          .from('destinations')
          .select('id, workspace_id, account_id, external_destination_id, name, section, status, metadata')
          .in('id', chunk)
          .order('id', { ascending: true })
          .range(from, to),
      )
    : [];

  const report = {
    population: {
      publishLogRows: logs.length,
      aduJobRows: aduJobs.length,
      mirrorRows: mirrors.length,
      deadDestinations: deadDestinations.length,
      accounts: 0,
    },
    before: { expiredAccounts: 0, errorInvalidDestinations: 0, invalidConfigs: 0 },
    after: { expiredAccounts: 0, errorInvalidDestinations: 0, invalidConfigs: 0 },
    restoredAccounts: [],
    restoredDestinations: [],
    parkedDestinations: [],
    restoredConfigs: [],
    parkedConfigs: [],
    parkedMirrors: [],
    unprovenDestinations: [],
    unprovenAccounts: [],
    skipped: [],
    failed: [],
  };

  const accountIds = [...new Set(deadDestinations.map((d) => d.account_id))];
  report.population.accounts = accountIds.length;
  const accounts = accountIds.length
    ? await loadInChunks(accountIds, 'accounts load', (chunk, from, to) =>
        supabase
          .from('social_accounts')
          .select('id, workspace_id, display_name, status, encrypted_access_token')
          .in('id', chunk)
          .order('id', { ascending: true })
          .range(from, to),
      )
    : [];
  const allDestinations = accountIds.length
    ? await loadInChunks(accountIds, 'destinations load', (chunk, from, to) =>
        supabase
          .from('destinations')
          .select('id, workspace_id, account_id, external_destination_id, name, section, status, metadata')
          .eq('platform', 'facebook')
          .in('account_id', chunk)
          .order('id', { ascending: true })
          .range(from, to),
      )
    : [];
  const allConfigs = allDestinations.length
    ? await loadInChunks(
        allDestinations.map((d) => d.id),
        'adu_configs load',
        (chunk, from, to) =>
          supabase
            .from('adu_configs')
            .select('id, destination_id, status')
            .in('destination_id', chunk)
            .order('id', { ascending: true })
            .range(from, to),
      )
    : [];

  const countState = (accountRows, destRows, configRows) => ({
    expiredAccounts: accountRows.filter((a) => a.status === 'expired').length,
    errorInvalidDestinations: destRows.filter(
      (d) => d.status === 'error' && (d.metadata?.fb_status ?? null) === 'invalid_token',
    ).length,
    invalidConfigs: configRows.filter((c) => c.status === 'invalid_token').length,
  });
  report.before = countState(accounts, allDestinations, allConfigs);

  async function guardedUpdate(table, id, patch, guard) {
    if (!APPLY) return true;
    let query = supabase.from(table).update(patch).eq('id', id);
    for (const [column, value] of Object.entries(guard)) {
      query = value === null ? query.is(column, null) : query.eq(column, value);
    }
    const { data, error } = await query.select('id');
    if (error) throw new Error(`${table} update ${id} failed: ${error.message}`);
    return (data ?? []).length === 1;
  }

  for (const account of accounts) {
    const destinations = allDestinations.filter((d) => d.account_id === account.id);
    const deadHere = deadDestinations.filter((d) => d.account_id === account.id);
    const deadExternalIds = new Set(deadHere.map((d) => d.external_destination_id));
    const flipAtByExternalId = new Map(
      deadHere.map((d) => [d.external_destination_id, flipAtByDestinationId.get(d.id)]),
    );
    let healthyExternalIds;
    try {
      const accessToken = await decryptToken(
        account.encrypted_access_token,
        tokenKey,
        previousKeys,
      );
      const pages = await fetchAllFacebookPages(accessToken);
      healthyExternalIds = new Set(
        pages.filter((p) => p.access_token).map((p) => String(p.id)),
      );
    } catch (err) {
      // Token unproven: restore nothing for this account, loud.
      console.error(
        `Account ${account.id} (${account.display_name}) token proof failed: ${err.message} — left untouched.`,
      );
      report.unprovenAccounts.push(account.id);
      continue;
    }
    const plan = planAccountRestore({
      account,
      destinations,
      aduConfigs: allConfigs.filter((c) =>
        destinations.some((d) => d.id === c.destination_id),
      ),
      deadExternalIds,
      healthyExternalIds,
      flipAtByExternalId,
    });
    try {
      if (plan.restoreAccount) {
        const done = await guardedUpdate(
          'social_accounts',
          account.id,
          { status: 'active', updated_at: nowIso },
          { status: 'expired' },
        );
        if (done) report.restoredAccounts.push(account.id);
        else report.skipped.push(account.id);
      }
      for (const id of plan.restoreDestinations) {
        const dest = destinations.find((d) => d.id === id);
        const done = await guardedUpdate(
          'destinations',
          id,
          { status: 'active', metadata: clearedMetadata(dest.metadata), updated_at: nowIso },
          { status: 'error' },
        );
        if (done) report.restoredDestinations.push(id);
        else report.skipped.push(id);
      }
      for (const park of plan.parkDestinations) {
        const dest = destinations.find((d) => d.id === park.id);
        const done = await guardedUpdate(
          'destinations',
          park.id,
          {
            status: 'rate_limited',
            metadata: parkedMetadata(dest.metadata, park.flipAt),
            updated_at: nowIso,
          },
          { status: 'error' },
        );
        if (done) report.parkedDestinations.push(park.id);
        else report.skipped.push(park.id);
      }
      for (const id of plan.restoreConfigs) {
        const done = await guardedUpdate(
          'adu_configs',
          id,
          { status: 'active', rate_limited_at: null, updated_at: nowIso },
          { status: 'invalid_token' },
        );
        if (done) report.restoredConfigs.push(id);
        else report.skipped.push(id);
      }
      for (const park of plan.parkConfigs) {
        const done = await guardedUpdate(
          'adu_configs',
          park.id,
          {
            status: 'page_not_accessible',
            rate_limited_at: park.flipAt ?? nowIso,
            updated_at: nowIso,
          },
          { status: 'invalid_token' },
        );
        if (done) report.parkedConfigs.push(park.id);
        else report.skipped.push(park.id);
      }
      report.unprovenDestinations.push(...plan.unprovenDestinations);
    } catch (err) {
      console.error(`Account ${account.id} restore failed: ${err.message}`);
      report.failed.push(account.id);
    }
  }

  for (const mirror of mirrors) {
    if (mirror.fb_status === 'page_not_accessible') {
      report.skipped.push(mirror.id);
      continue;
    }
    try {
      const done = await guardedUpdate(
        'mirrors',
        mirror.id,
        {
          fb_status: 'page_not_accessible',
          fb_rate_limited_at: mirror.updated_at ?? nowIso,
          updated_at: nowIso,
        },
        { fb_status: mirror.fb_status },
      );
      if (done) report.parkedMirrors.push(mirror.id);
      else report.skipped.push(mirror.id);
    } catch (err) {
      console.error(`Mirror ${mirror.id} park failed: ${err.message}`);
      report.failed.push(mirror.id);
    }
  }

  // After-counts: re-read the same population (apply) or project the
  // plan (dry-run) so before/after always print.
  if (APPLY && accountIds.length) {
    const [accountsAfter, destsAfter, configsAfter] = await Promise.all([
      loadInChunks(accountIds, 'accounts after-count load', (chunk, from, to) =>
        supabase
          .from('social_accounts')
          .select('id, status')
          .in('id', chunk)
          .order('id', { ascending: true })
          .range(from, to),
      ),
      loadInChunks(accountIds, 'destinations after-count load', (chunk, from, to) =>
        supabase
          .from('destinations')
          .select('id, status, metadata')
          .eq('platform', 'facebook')
          .in('account_id', chunk)
          .order('id', { ascending: true })
          .range(from, to),
      ),
      allDestinations.length
        ? loadInChunks(
            allDestinations.map((d) => d.id),
            'adu_configs after-count load',
            (chunk, from, to) =>
              supabase
                .from('adu_configs')
                .select('id, status')
                .in('destination_id', chunk)
                .order('id', { ascending: true })
                .range(from, to),
          )
        : [],
    ]);
    report.after = countState(accountsAfter, destsAfter, configsAfter);
  } else {
    report.after = {
      expiredAccounts: report.before.expiredAccounts - report.restoredAccounts.length,
      errorInvalidDestinations:
        report.before.errorInvalidDestinations -
        report.restoredDestinations.length -
        report.parkedDestinations.length,
      invalidConfigs:
        report.before.invalidConfigs -
        report.restoredConfigs.length -
        report.parkedConfigs.length,
    };
  }

  console.log(JSON.stringify(report, null, 2));
  if (report.failed.length > 0) process.exit(1);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
