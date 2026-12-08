/**
 * ADU RPC-grants rig (SEND BACK fix, PR #43 blocker B + hub bounds).
 *
 * Proves, against a real PostgreSQL database with bootstrap + ALL
 * repo migrations applied (see db/run-migrations.ts, modelled on the
 * spec 139 db-hygiene rig):
 *
 *   (a) All seven ADU claim RPCs from 20261030130000 exist, are
 *       SECURITY DEFINER, and are NOT executable by PUBLIC, anon or
 *       authenticated — but ARE executable by service_role. The
 *       check is both catalog (has_function_privilege) AND live: a
 *       direct call as authenticated must fail with 42501, while the
 *       same call as service_role succeeds. The RPCs are
 *       intentionally global for the service-side claim loop, so no
 *       in-function ownership check is asserted — the control is the
 *       execution scope (see 20261030140000 header comment).
 *   (b) The hub list/stats RPCs — the unified pair from
 *       20261113170000 (F21), one platform-parameterised pair for
 *       all three hubs — exist, are plain (NOT security definer),
 *       and carry the same grant closure.
 *   (c) Hub list/stats behaviour on seeded data: paging (limit +
 *       total_count window), status filter, search across source
 *       username / destination name / external id, Most/Least
 *       Followers sort, and stats sums (total followers = sum of
 *       current_followers; net gained = sum of max(0, current-starting)).
 *       Plus the spec 162 send-back fix (round 2): adu_hub_list
 *       returns followers_updated_at — a stamped config's timestamp
 *       round-trips through the RPC and an unstamped config reads
 *       null, so the Facebook hub route can hand the value to
 *       buildAduConfigView instead of it being null forever.
 *       Plus the spec 283 send-back fix: the new SQL behaviour is
 *       executed, not just shape-asserted — 'Most Followers Gained'
 *       sort order, the 'Error' group sentinel in both functions,
 *       and error_pages ignoring the status filter (with a non-error
 *       status selected, and with the sentinel itself). Two
 *       error-state seeds carry it: one invalid_token config and
 *       one active config with sync_status 'error'.
 *       Plus the spec 294 seeds: H (active config on an error
 *       destination with no marker) and I (invalid_token config on
 *       an error destination with no marker, latest failed job a
 *       generic 190) — the 'Error' sentinel and error_pages must
 *       count destination-error configs too, so the tab and the
 *       cards agree.
 *       Plus F21 platform isolation: the unified function called
 *       with p_platform 'facebook' returns only Facebook configs,
 *       'instagram' only Instagram configs, 'threads' only Threads
 *       configs, and an unknown platform returns zero rows — the
 *       Facebook-direction leak (an Instagram/Threads config on an
 *       adu-section destination appearing in the Facebook hub) is
 *       closed by the platform predicate.
 *   (d) The hub RPC definitions are idempotent: re-applying the
 *       CURRENT hub-RPC block — the 20261113170000 (F21) migration
 *       plus the 20261205120000 (spec 283) migration that grew
 *       adu_hub_stats 3 -> 5 columns plus the 20261208130000
 *       (spec 294) migration that made the 'Error' group count
 *       destination-error configs — exits clean and the grants
 *       above still hold. The F21 file alone is no longer
 *       re-appliable (its adu_hub_stats CREATE OR REPLACE cannot
 *       change the return type, 42P13), so the rig drops the pair
 *       first, then applies the three files in order. The 20261111010000
 *       (spec 162) hub-RPC block is no longer re-appliable: its
 *       CREATE OR REPLACE statements define the old 6-arg/3-arg
 *       signatures, which would resurrect the old functions as
 *       overloads alongside the unified pair instead of replacing
 *       them.
 *   (e) The spec 294 backfill migration is executed, not just
 *       shape-asserted: re-applying it after seeding resolves the
 *       marker-less error destinations the way the migration
 *       promises (H -> active, I -> invalid_token, F's config
 *       restored), leaves zero marker-less error destinations with
 *       a config row, and a second re-application is a no-op.
 *
 * Usage:
 *   ADU_RPC_GRANTS_PG_URL=postgres://postgres@/adu_rpc?host=<socket>&port=5432 \
 *     pnpm --filter @fbuploadpro/worker exec tsx tests/adu-rpc-grants/db/run-migrations.ts
 *   ADU_RPC_GRANTS_PG_URL=... \
 *     pnpm --filter @fbuploadpro/worker exec tsx tests/adu-rpc-grants/check.ts
 */
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Pool, type PoolClient } from 'pg';

const here = dirname(fileURLToPath(import.meta.url));
const migrationsDir = join(here, '..', '..', '..', '..', 'supabase', 'migrations');

const USER_ID = '11111111-1111-4111-a111-111111111111';
const WS_ID = 'aaaaaaaa-aaaa-4111-a111-aaaaaaaaaaaa';
const ACCT_ID = '22222222-2222-4222-a222-222222222222';
const DEST_A = '33333333-3333-4333-a333-333333333333';
const DEST_B = '44444444-4444-4333-a444-444444444444';
const DEST_C = '55555555-5555-4333-a555-555555555555';
const DEST_D = '66666666-6666-4333-a666-666666666666';
const DEST_E = '77777777-7777-4333-a777-777777777777';
const DEST_F = '88888888-8888-4333-a888-888888888888';
const DEST_G = '99999999-9999-4333-a999-999999999999';
// Spec 294: two destination-error Facebook destinations — H is an
// active config on an error destination with no marker (the
// backfill must mark it active), I is an invalid_token config on an
// error destination with no marker whose latest failed job is a 190
// (the backfill must stamp it invalid_token).
const DEST_H = '10101010-1010-4333-a101-101010101010';
const DEST_I = '20202020-2020-4333-a202-202020202020';

const CLAIM_FUNCTIONS = [
  'get_next_pending_adu_config',
  'get_next_browser_pending_adu_config',
  'reset_stuck_adu_configs',
  'reset_stale_adu_reel_downloads',
  'claim_adu_buffer_downloads',
  // Claim split (migration 20261103150000): the Worker claims TikTok
  // rows, the VPS downloader everything else; both keep the same grant
  // closure as the original claim.
  'claim_tiktok_buffer_downloads',
  'claim_non_tiktok_buffer_downloads',
  'mark_adu_reel_downloaded',
  'mark_adu_reel_download_failed',
] as const;

const HUB_FUNCTIONS = ['adu_hub_list', 'adu_hub_stats'] as const;

type Role = 'authenticated' | 'anon' | 'service_role';

let checks = 0;
let failures = 0;

function check(cond: boolean, label: string, detail?: string): void {
  checks += 1;
  if (cond) {
    console.log(`  ok: ${label}`);
  } else {
    failures += 1;
    const suffix = detail ? ` (${detail})` : '';
    console.error(`  FAIL: ${label}${suffix}`);
  }
}

interface Attempt {
  ok: boolean;
  code: string | undefined;
  rows: Record<string, unknown>[];
}

async function asRole(
  pool: Pool,
  role: Role,
  fn: (client: PoolClient) => Promise<void>,
  opts: { commit?: boolean } = {},
): Promise<void> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query(`SET LOCAL ROLE ${role}`);
    await fn(client);
    await client.query(opts.commit ? 'COMMIT' : 'ROLLBACK');
  } finally {
    client.release();
  }
}

async function attempt(
  pool: Pool,
  role: Role,
  sql: string,
  params: unknown[] = [],
): Promise<Attempt> {
  let result: Attempt = { ok: false, code: undefined, rows: [] };
  try {
    await asRole(pool, role, async (client) => {
      try {
        const res = await client.query(sql, params as never[]);
        result = { ok: true, code: undefined, rows: res.rows as Record<string, unknown>[] };
      } catch (err) {
        const e = err as { code?: string; message?: string };
        result = { ok: false, code: e.code, rows: [] };
      }
    });
  } catch (err) {
    if (!result.ok && !result.code) throw err;
  }
  return result;
}

async function catalogGrants(
  pool: Pool,
  fn: string,
): Promise<{ exists: boolean; secdef: boolean; pub: boolean; anon_: boolean; auth_: boolean; svc: boolean }> {
  const { rows } = await pool.query(
    `SELECT EXISTS (SELECT 1 FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
                     WHERE n.nspname = 'public' AND p.proname = $1) AS exists_,
            (SELECT p.prosecdef FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
               WHERE n.nspname = 'public' AND p.proname = $1 LIMIT 1) AS secdef,
            (SELECT has_function_privilege('public', p.oid, 'EXECUTE') FROM pg_proc p
               JOIN pg_namespace n ON n.oid = p.pronamespace
               WHERE n.nspname = 'public' AND p.proname = $1 LIMIT 1) AS pub,
            (SELECT has_function_privilege('anon', p.oid, 'EXECUTE') FROM pg_proc p
               JOIN pg_namespace n ON n.oid = p.pronamespace
               WHERE n.nspname = 'public' AND p.proname = $1 LIMIT 1) AS anon_,
            (SELECT has_function_privilege('authenticated', p.oid, 'EXECUTE') FROM pg_proc p
               JOIN pg_namespace n ON n.oid = p.pronamespace
               WHERE n.nspname = 'public' AND p.proname = $1 LIMIT 1) AS auth_,
            (SELECT has_function_privilege('service_role', p.oid, 'EXECUTE') FROM pg_proc p
               JOIN pg_namespace n ON n.oid = p.pronamespace
               WHERE n.nspname = 'public' AND p.proname = $1 LIMIT 1) AS svc`,
    [fn],
  );
  const r = rows[0] as Record<string, unknown>;
  return {
    exists: r.exists_ === true,
    secdef: r.secdef === true,
    pub: r.pub === true,
    anon_: r.anon_ === true,
    auth_: r.auth_ === true,
    svc: r.svc === true,
  };
}

async function seed(pool: Pool): Promise<void> {
  await pool.query(`TRUNCATE public.adu_posting_jobs, public.adu_reels, public.adu_configs,
    public.destinations, public.social_accounts, public.workspaces, public.users CASCADE`);
  // The users table's canonicalize trigger only permits gmail/googlemail
  // addresses (see the db-hygiene rig's fixtures), so the rig user is
  // a gmail address, like the claim-rpc rig's.
  await pool.query(`INSERT INTO public.users (id, email, name) VALUES ($1, 'adu.rig@gmail.com', 'ADU Rig')`, [USER_ID]);
  await pool.query(
    `INSERT INTO public.workspaces (id, owner_id, name, subdomain) VALUES ($1, $2, 'ADU Rig WS', 'adu-rig-ws')`,
    [WS_ID, USER_ID],
  );
  await pool.query(
    `INSERT INTO public.social_accounts (id, workspace_id, platform, external_account_id, display_name, encrypted_access_token)
     VALUES ($1, $2, 'facebook', 'acct-ext-1', 'Rig Account', 'x')`,
    [ACCT_ID, WS_ID],
  );
  const dests: Array<[string, string, string, string]> = [
    [DEST_A, 'Alpha Page', 'alpha-ext', 'facebook'],
    [DEST_B, 'Beta Page', 'beta-ext', 'facebook'],
    [DEST_C, 'Gamma Page', 'gamma-ext', 'facebook'],
    // F21 platform isolation: one Instagram and one Threads
    // destination in the same workspace, so the unified function
    // called with p_platform 'facebook' must not return their configs.
    [DEST_D, 'Delta IG', 'delta-ig', 'instagram'],
    [DEST_E, 'Epsilon Threads', 'epsilon-th', 'threads'],
    // Spec 283: two error-state Facebook destinations, so the
    // 'Error' sentinel, the error_pages count and the gained sort
    // are executed against representative data, not just asserted
    // as a shape.
    [DEST_F, 'Zeta Page', 'zeta-ext', 'facebook'],
    [DEST_G, 'Eta Page', 'eta-ext', 'facebook'],
  ];
  for (const [id, name, ext, platform] of dests) {
    await pool.query(
      // Spec 174 1B: the hub RPCs only return `adu` rows, so the
      // seeded destinations must carry the section the rig asserts on.
      `INSERT INTO public.destinations (id, workspace_id, account_id, platform, external_destination_id, name, section)
       VALUES ($1, $2, $3, $4, $5, $6, 'adu')`,
      [id, WS_ID, ACCT_ID, platform, ext, name],
    );
  }
  // Five Facebook configs: A active/150 gained on 100 starting (net 50),
  // B active/300 gained on 300 starting (net 0), C paused/50 on 0 (net 50),
  // F invalid_token/30 on 10 (net 20, error via status),
  // G active/40 on 0 (net 40, error via sync_status — active AND error).
  // Spec 294 adds H (active/0 on 0, error via destination only) and I
  // (invalid_token/0 on 0, error via status AND destination) — both
  // destinations sit in 'error' with NO marker, the state the
  // spec-294 backfill must resolve (H -> active, I -> invalid_token).
  // 'inactive' no longer exists (ADU statuses PR: turning automation
  // off is Pause now), so the third config is seeded 'paused'.
  // A carries a stamped followers_updated_at (spec 162 round 2):
  // the hub list must return the column and the stamp must round-trip.
  // D (Instagram) and E (Threads) exist only for the F21 platform
  // isolation assertions below — they must never appear in the
  // Facebook hub, and their stats must not leak into its sums.
  await pool.query(
    `INSERT INTO public.destinations (id, workspace_id, account_id, platform, external_destination_id, name, section, status)
     VALUES ($1, $2, $3, 'facebook', 'theta-ext', 'Theta Page', 'adu', 'error'),
            ($4, $2, $3, 'facebook', 'iota-ext', 'Iota Page', 'adu', 'error')`,
    [DEST_H, WS_ID, ACCT_ID, DEST_I],
  );
  await pool.query(
    `INSERT INTO public.adu_configs (id, workspace_id, destination_id, source_platform, source_username,
       timezone, posts_per_day, schedule_type, posting_times, status, sync_status, starting_followers, current_followers, followers_updated_at)
     VALUES
       ('a0000000-0000-4000-8000-000000000008', $1, $2, 'tiktok', 'theta_source', 'UTC', 1, 'dailyrandom', '{}', 'active', 'synced', 0, 0, NULL),
       ('a0000000-0000-4000-8000-000000000009', $1, $3, 'tiktok', 'iota_source', 'UTC', 1, 'dailyrandom', '{}', 'invalid_token', 'synced', 0, 0, NULL)`,
    [WS_ID, DEST_H, DEST_I],
  );
  // Spec 294: I's latest failed job is a generic 190 — the backfill
  // must derive 'invalid_token' from it (no checkpoint subcode in
  // the message). H has no failed job at all.
  await pool.query(
    `INSERT INTO public.adu_reels (id, config_id, source_reel_id, status, download_retries)
     VALUES ('b0000000-0000-4000-8000-000000000002',
             'a0000000-0000-4000-8000-000000000009', 'reel-i', 'pending', 0)`,
  );
  await pool.query(
    `INSERT INTO public.adu_posting_jobs (id, config_id, reel_id, status, last_error_code, last_error_message)
     VALUES ('c0000000-0000-4000-8000-000000000001',
             'a0000000-0000-4000-8000-000000000009',
             'b0000000-0000-4000-8000-000000000002',
             'failed_to_publish', '190', 'Access token is invalid or revoked.')`,
  );
  await pool.query(
    `INSERT INTO public.adu_configs (id, workspace_id, destination_id, source_platform, source_username,
       timezone, posts_per_day, schedule_type, posting_times, status, sync_status, starting_followers, current_followers, followers_updated_at)
     VALUES
       ('a0000000-0000-4000-8000-000000000001', $1, $2, 'instagram', 'alpha_source', 'UTC', 1, 'dailyrandom', '{}', 'active', 'synced', 100, 150, '2026-11-10T22:00:00.000Z'),
       ('a0000000-0000-4000-8000-000000000002', $1, $3, 'tiktok', 'beta_source', 'UTC', 2, 'dailyrandom', '{}', 'active', 'synced', 300, 300, NULL),
       ('a0000000-0000-4000-8000-000000000003', $1, $4, 'youtube', 'gamma_source', 'UTC', 1, 'dailyrandom', '{}', 'paused', 'synced', 0, 50, NULL),
       ('a0000000-0000-4000-8000-000000000004', $1, $5, 'instagram', 'delta_source', 'UTC', 1, 'dailyrandom', '{}', 'active', 'synced', 0, 400, NULL),
       ('a0000000-0000-4000-8000-000000000005', $1, $6, 'youtube', 'epsilon_source', 'UTC', 1, 'dailyrandom', '{}', 'active', 'synced', 0, 500, NULL),
       ('a0000000-0000-4000-8000-000000000006', $1, $7, 'tiktok', 'zeta_source', 'UTC', 1, 'dailyrandom', '{}', 'invalid_token', 'synced', 10, 30, NULL),
       ('a0000000-0000-4000-8000-000000000007', $1, $8, 'youtube', 'eta_source', 'UTC', 1, 'dailyrandom', '{}', 'active', 'error', 0, 40, NULL)`,
    [WS_ID, DEST_A, DEST_B, DEST_C, DEST_D, DEST_E, DEST_F, DEST_G],
  );
}

async function main(): Promise<void> {
  const url = process.env.ADU_RPC_GRANTS_PG_URL;
  if (!url) throw new Error('ADU_RPC_GRANTS_PG_URL is required');
  const pool = new Pool({ connectionString: url });
  try {
    // Start from empty ADU tables so section (a)'s "claim on empty
    // tables" assertion holds even when the rig is re-run against a
    // database a previous run already seeded.
    await pool.query(
      `TRUNCATE public.adu_posting_jobs, public.adu_reels, public.adu_configs CASCADE`,
    );
    console.log('(a) claim RPC grant closure');
    for (const fn of CLAIM_FUNCTIONS) {
      const g = await catalogGrants(pool, fn);
      check(g.exists, `${fn}() exists`);
      check(g.secdef, `${fn}() is SECURITY DEFINER`);
      check(g.pub === false, `${fn}(): PUBLIC EXECUTE removed`);
      check(g.anon_ === false, `${fn}(): anon EXECUTE removed`);
      check(g.auth_ === false, `${fn}(): authenticated EXECUTE removed`);
      check(g.svc === true, `${fn}(): service_role EXECUTE kept`);
    }
    const claimProbe = await attempt(pool, 'authenticated', 'SELECT public.claim_adu_buffer_downloads(10)');
    check(!claimProbe.ok && claimProbe.code === '42501', 'claim as authenticated -> 42501', claimProbe.code);
    const markProbe = await attempt(
      pool,
      'authenticated',
      'SELECT public.mark_adu_reel_download_failed($1)',
      ['00000000-0000-4000-8000-000000000000'],
    );
    check(!markProbe.ok && markProbe.code === '42501', 'mark failed as authenticated -> 42501', markProbe.code);
    const svcClaim = await attempt(pool, 'service_role', 'SELECT public.claim_adu_buffer_downloads(10)');
    check(svcClaim.ok, 'claim as service_role succeeds', svcClaim.code);
    check(svcClaim.rows.length === 0, 'claim on empty tables returns 0 rows');

    console.log('(b) hub RPC grant closure');
    for (const fn of HUB_FUNCTIONS) {
      const g = await catalogGrants(pool, fn);
      check(g.exists, `${fn}() exists`);
      check(g.secdef === false, `${fn}() is NOT security definer`);
      check(g.pub === false, `${fn}(): PUBLIC EXECUTE removed`);
      check(g.anon_ === false, `${fn}(): anon EXECUTE removed`);
      check(g.auth_ === false, `${fn}(): authenticated EXECUTE removed`);
      check(g.svc === true, `${fn}(): service_role EXECUTE kept`);
    }

    console.log('(c) hub list/stats behaviour on seeded data');
    await seed(pool);
    // The corrected claim RPC (20261030140000 §0) must actually claim:
    // config A is active/synced with an empty buffer and one pending reel.
    await pool.query(
      `INSERT INTO public.adu_reels (id, config_id, source_reel_id, status, download_retries)
       VALUES ('b0000000-0000-4000-8000-000000000001',
               'a0000000-0000-4000-8000-000000000001', 'reel-1', 'pending', 0)`,
    );
    // Committed, not rolled back: the status/retry assertions below
    // read the reel after the claim, so the claim must persist.
    let claimed: Attempt = { ok: false, code: undefined, rows: [] };
    await asRole(pool, 'service_role', async (client) => {
      try {
        const res = await client.query('SELECT * FROM public.claim_adu_buffer_downloads(10)');
        claimed = { ok: true, code: undefined, rows: res.rows as Record<string, unknown>[] };
      } catch (err) {
        claimed = { ok: false, code: (err as { code?: string }).code, rows: [] };
      }
    }, { commit: true });
    check(claimed.ok, 'claim as service_role succeeds on seeded data', claimed.code);
    check(claimed.rows.length === 1, 'claim returns the one hungry pending reel', String(claimed.rows.length));
    check(
      claimed.rows[0]?.source_reel_id === 'reel-1' && claimed.rows[0]?.source_username === 'alpha_source',
      'claim returns the reel id and source identity from its config',
    );
    const reelAfter = await pool.query(
      `SELECT status, download_retries FROM public.adu_reels WHERE id = 'b0000000-0000-4000-8000-000000000001'`,
    );
    check(reelAfter.rows[0]?.status === 'processing', 'claimed reel moves to processing');
    check(Number(reelAfter.rows[0]?.download_retries) === 1, 'claimed reel retry count increments to 1');
    const listPage1 = await attempt(pool, 'service_role',
      'SELECT * FROM public.adu_hub_list($1, $2, NULL, NULL, NULL, 2, 0)', [WS_ID, 'facebook']);
    check(listPage1.ok && listPage1.rows.length === 2, 'hub list page 1 returns 2 rows', String(listPage1.rows.length));
    check(
      listPage1.rows[0]?.total_count === 7 || listPage1.rows[0]?.total_count === '7',
      'hub list total_count is 7 across pages',
      String(listPage1.rows[0]?.total_count),
    );
    const listSearch = await attempt(pool, 'service_role',
      'SELECT * FROM public.adu_hub_list($1, $2, $3, NULL, NULL, 9, 0)', [WS_ID, 'facebook', 'Alpha']);
    check(listSearch.rows.length === 1, 'hub list search by destination name finds 1 row', String(listSearch.rows.length));
    const listSearchSource = await attempt(pool, 'service_role',
      'SELECT * FROM public.adu_hub_list($1, $2, $3, NULL, NULL, 9, 0)', [WS_ID, 'facebook', 'beta_source']);
    check(listSearchSource.rows.length === 1, 'hub list search by source username finds 1 row');
    const listPaused = await attempt(pool, 'service_role',
      'SELECT * FROM public.adu_hub_list($1, $2, NULL, $3, NULL, 9, 0)', [WS_ID, 'facebook', 'paused']);
    check(listPaused.rows.length === 1, 'hub list status filter finds 1 paused row');
    const listMost = await attempt(pool, 'service_role',
      'SELECT * FROM public.adu_hub_list($1, $2, NULL, NULL, $3, 9, 0)', [WS_ID, 'facebook', 'Most Followers']);
    check(
      Number(listMost.rows[0]?.current_followers) === 300,
      'hub list Most Followers sorts by current_followers desc',
      String(listMost.rows[0]?.current_followers),
    );
    // Spec 283: 'Most Followers Gained' orders by net growth
    // greatest(current - starting, 0) desc. Seeded gains are A 50,
    // B 0, C 50, F 20, G 40 — the first row must carry the max (50)
    // and the sequence must be non-increasing (A and C tie at 50,
    // so their relative order is not asserted).
    const listGained = await attempt(pool, 'service_role',
      'SELECT * FROM public.adu_hub_list($1, $2, NULL, NULL, $3, 9, 0)', [WS_ID, 'facebook', 'Most Followers Gained']);
    const gained = listGained.rows.map((r) =>
      Math.max(Number(r.current_followers) - Number(r.starting_followers), 0),
    );
    check(listGained.ok && listGained.rows.length === 7, 'hub list Most Followers Gained returns 7 rows', String(listGained.rows.length));
    check(
      gained[0] === 50,
      'hub list Most Followers Gained first row has the max gain (50)',
      String(gained[0]),
    );
    check(
      gained.every((g, i) => i === 0 || g <= gained[i - 1]),
      'hub list Most Followers Gained is non-increasing',
      gained.join(','),
    );
    // Spec 283: the 'Error' group sentinel returns exactly the
    // error-state rows — F (status invalid_token) and G (active
    // status, sync_status error) — and no healthy config.
    const listError = await attempt(pool, 'service_role',
      'SELECT * FROM public.adu_hub_list($1, $2, NULL, $3, NULL, 9, 0)', [WS_ID, 'facebook', 'Error']);
    check(listError.ok && listError.rows.length === 4, "hub list 'Error' returns exactly the 4 error rows", String(listError.rows.length));
    check(
      listError.rows.length === 4 &&
        listError.rows.every((r) => ['zeta_source', 'eta_source', 'theta_source', 'iota_source'].includes(String(r.source_username))),
      "hub list 'Error' returns only zeta/eta/theta/iota_source",
      listError.rows.map((r) => String(r.source_username)).join(','),
    );
    check(
      listError.rows[0]?.total_count === 4 || listError.rows[0]?.total_count === '4',
      "hub list 'Error' total_count is 4",
      String(listError.rows[0]?.total_count),
    );
    // Spec 162 round 2: the timestamp column must be present in the
    // RPC output at all — without it in RETURNS TABLE the key is
    // absent (not null) and the hub view reads null forever. The
    // stamped config's value must round-trip; unstamped configs read
    // null, never a faked time.
    const listAll = await attempt(pool, 'service_role',
      'SELECT * FROM public.adu_hub_list($1, $2, NULL, NULL, NULL, 9, 0)', [WS_ID, 'facebook']);
    check(listAll.ok && listAll.rows.length === 7, 'hub list returns all 7 rows for timestamp check', String(listAll.rows.length));
    check(
      listAll.rows.every((r) => 'followers_updated_at' in r),
      'hub list rows carry followers_updated_at',
    );
    const stamped = listAll.rows.find((r) => r.source_username === 'alpha_source');
    check(
      stamped !== undefined && new Date(stamped.followers_updated_at as string).toISOString() === '2026-11-10T22:00:00.000Z',
      'hub list returns the stamped followers_updated_at',
      String(stamped?.followers_updated_at),
    );
    check(
      listAll.rows
        .filter((r) => r.source_username !== 'alpha_source')
        .every((r) => r.followers_updated_at === null),
      'hub list returns null followers_updated_at for unstamped configs',
    );
    const stats = await attempt(pool, 'service_role',
      'SELECT * FROM public.adu_hub_stats($1, $2, NULL, NULL)', [WS_ID, 'facebook']);
    check(stats.rows.length === 1, 'hub stats returns 1 row');
    check(Number(stats.rows[0]?.total_count) === 7, 'hub stats total is 7', String(stats.rows[0]?.total_count));
    check(
      Number(stats.rows[0]?.total_followers_sum) === 570,
      'hub stats total followers = sum(current_followers) = 570',
      String(stats.rows[0]?.total_followers_sum),
    );
    check(
      Number(stats.rows[0]?.net_gained_sum) === 160,
      'hub stats net gained = 50 + 0 + 50 + 20 + 40 = 160',
      String(stats.rows[0]?.net_gained_sum),
    );
    // Spec 283: the stats row grew to five columns. The seeded
    // Facebook configs are A active, B active, C paused, F error,
    // G active-but-sync-error — so active is 3 (A, B, G) and error
    // is 2 (F, G; G counts in both).
    // Spec 294 adds H (active config on an error destination) and I
    // (invalid_token config on an error destination): active is 4
    // (A, B, G, H) and error is 4 (F, G, H, I; G and H count in
    // both — G via sync error, H via destination error).
    check(
      Number(stats.rows[0]?.active_pages) === 4,
      'hub stats active pages = 4',
      String(stats.rows[0]?.active_pages),
    );
    check(
      Number(stats.rows[0]?.error_pages) === 4,
      'hub stats error pages = 4',
      String(stats.rows[0]?.error_pages),
    );
    // Spec 283: error_pages ignores the status filter — with a
    // non-error status selected the tab count must stay meaningful.
    // p_status 'active' matches A, B, G, H, but error_pages still
    // counts all four error rows (F, G, H, I).
    const statsActive = await attempt(pool, 'service_role',
      'SELECT * FROM public.adu_hub_stats($1, $2, NULL, $3)', [WS_ID, 'facebook', 'active']);
    check(Number(statsActive.rows[0]?.total_count) === 4, "hub stats with status 'active' total is 4", String(statsActive.rows[0]?.total_count));
    check(Number(statsActive.rows[0]?.active_pages) === 4, "hub stats with status 'active' active pages = 4", String(statsActive.rows[0]?.active_pages));
    check(
      Number(statsActive.rows[0]?.error_pages) === 4,
      "hub stats with status 'active' error pages still 4 (filter ignored)",
      String(statsActive.rows[0]?.error_pages),
    );
    // Spec 283: with the 'Error' sentinel the filtered totals are
    // the error rows only — total 2, followers 30 + 40, gained
    // 20 + 40 — and active_pages is just G (active AND matching).
    // Spec 294: H and I join the error set via their destinations,
    // so the total is 4 (followers and gained unchanged — H and I
    // carry 0) and active_pages is 2 (G and H).
    const statsError = await attempt(pool, 'service_role',
      'SELECT * FROM public.adu_hub_stats($1, $2, NULL, $3)', [WS_ID, 'facebook', 'Error']);
    check(Number(statsError.rows[0]?.total_count) === 4, "hub stats with status 'Error' total is 4", String(statsError.rows[0]?.total_count));
    check(
      Number(statsError.rows[0]?.total_followers_sum) === 70,
      "hub stats with status 'Error' followers = 30 + 40 = 70",
      String(statsError.rows[0]?.total_followers_sum),
    );
    check(
      Number(statsError.rows[0]?.net_gained_sum) === 60,
      "hub stats with status 'Error' net gained = 20 + 40 = 60",
      String(statsError.rows[0]?.net_gained_sum),
    );
    check(Number(statsError.rows[0]?.active_pages) === 2, "hub stats with status 'Error' active pages = 2 (G and H)", String(statsError.rows[0]?.active_pages));
    check(Number(statsError.rows[0]?.error_pages) === 4, "hub stats with status 'Error' error pages = 4", String(statsError.rows[0]?.error_pages));
    const emptyList = await attempt(pool, 'service_role',
      'SELECT * FROM public.adu_hub_list($1, $2, NULL, NULL, NULL, 9, 0)', ['99999999-9999-4999-8999-999999999999', 'facebook']);
    check(emptyList.ok && emptyList.rows.length === 0, 'hub list for unknown workspace returns 0 rows');

    // F21 platform isolation: the same seeded rows through the other
    // platforms' literals, and an unknown platform. The Instagram and
    // Threads configs must never appear in the Facebook hub (the
    // pre-F21 leak), and each platform's stats must count only its
    // own configs.
    const listIg = await attempt(pool, 'service_role',
      'SELECT * FROM public.adu_hub_list($1, $2, NULL, NULL, NULL, 9, 0)', [WS_ID, 'instagram']);
    check(listIg.ok && listIg.rows.length === 1, 'hub list instagram returns 1 row', String(listIg.rows.length));
    check(
      listIg.rows[0]?.source_username === 'delta_source',
      'hub list instagram returns the Instagram config',
      String(listIg.rows[0]?.source_username),
    );
    const listTh = await attempt(pool, 'service_role',
      'SELECT * FROM public.adu_hub_list($1, $2, NULL, NULL, NULL, 9, 0)', [WS_ID, 'threads']);
    check(listTh.ok && listTh.rows.length === 1, 'hub list threads returns 1 row', String(listTh.rows.length));
    check(
      listTh.rows[0]?.source_username === 'epsilon_source',
      'hub list threads returns the Threads config',
      String(listTh.rows[0]?.source_username),
    );
    const listBogus = await attempt(pool, 'service_role',
      'SELECT * FROM public.adu_hub_list($1, $2, NULL, NULL, NULL, 9, 0)', [WS_ID, 'bogus']);
    check(listBogus.ok && listBogus.rows.length === 0, 'hub list unknown platform returns 0 rows');
    const statsIg = await attempt(pool, 'service_role',
      'SELECT * FROM public.adu_hub_stats($1, $2, NULL, NULL)', [WS_ID, 'instagram']);
    check(Number(statsIg.rows[0]?.total_count) === 1, 'hub stats instagram total is 1', String(statsIg.rows[0]?.total_count));
    check(Number(statsIg.rows[0]?.total_followers_sum) === 400, 'hub stats instagram followers = 400', String(statsIg.rows[0]?.total_followers_sum));
    const statsTh = await attempt(pool, 'service_role',
      'SELECT * FROM public.adu_hub_stats($1, $2, NULL, NULL)', [WS_ID, 'threads']);
    check(Number(statsTh.rows[0]?.total_count) === 1, 'hub stats threads total is 1', String(statsTh.rows[0]?.total_count));
    check(Number(statsTh.rows[0]?.total_followers_sum) === 500, 'hub stats threads followers = 500', String(statsTh.rows[0]?.total_followers_sum));

    console.log('(d) hub RPC definition idempotency (F21)');
    // The re-appliable unit is the CURRENT hub-RPC block — the
    // 20261113170000 (F21) migration PLUS the 20261205120000
    // (spec 283) migration that grew adu_hub_stats 3 -> 5 columns
    // PLUS the 20261208130000 (spec 294) migration that made the
    // 'Error' group count destination-error configs too. The F21
    // file alone can no longer re-apply: its CREATE OR REPLACE for
    // adu_hub_stats cannot change the return type (42P13). Drop the
    // pair first (scratch DB only — the landed migrations are never
    // edited), then apply the three files in order; the spec-283
    // file's own DROP + re-CREATE + grant re-issue leaves the
    // current definitions and the grant closure in place.
    // Re-applying must exit clean and leave the grant closure
    // intact. The spec-162 block is NOT re-applied: its
    // old-signature CREATE OR REPLACE statements would resurrect
    // the six old functions as overloads alongside the unified pair.
    await pool.query(
      'DROP FUNCTION IF EXISTS public.adu_hub_list(uuid, text, text, text, text, integer, integer)',
    );
    await pool.query(
      'DROP FUNCTION IF EXISTS public.adu_hub_stats(uuid, text, text, text)',
    );
    const f21 = readFileSync(
      join(migrationsDir, '20261113170000_adu_hub_platform.sql'),
      'utf8',
    );
    await pool.query(f21);
    const spec283 = readFileSync(
      join(migrationsDir, '20261205120000_adu_hub_gained_sort_error_counts.sql'),
      'utf8',
    );
    await pool.query(spec283);
    const spec294rpc = readFileSync(
      join(migrationsDir, '20261208130000_spec294_error_tab_destination_error.sql'),
      'utf8',
    );
    await pool.query(spec294rpc);
    for (const fn of HUB_FUNCTIONS) {
      const g = await catalogGrants(pool, fn);
      check(g.exists, `${fn}() still exists after re-apply`);
      check(g.secdef === false, `${fn}() still NOT security definer after re-apply`);
      check(
        g.pub === false && g.anon_ === false && g.auth_ === false && g.svc === true,
        `${fn}() grant closure still holds after re-apply`,
      );
    }
    // The old per-platform pairs are gone for good: re-applying the
    // F21 migration must not resurrect them.
    for (const fn of [
      'threads_adu_hub_list',
      'threads_adu_hub_stats',
      'instagram_adu_hub_list',
      'instagram_adu_hub_stats',
    ] as const) {
      const g = await catalogGrants(pool, fn);
      check(g.exists === false, `${fn}() stays dropped after re-apply`);
    }
    const g2 = await catalogGrants(pool, 'claim_adu_buffer_downloads');
    check(g2.pub === false && g2.svc === true, 'claim grants still hold after re-applying the hub RPC definitions');

    console.log('(e) spec 294 backfill: marker-less error destinations resolve');
    // The seeded H and I destinations sit in 'error' with NO marker
    // — the exact pre-backfill state from production. Re-apply the
    // backfill migration (it already ran once on the empty tables
    // when all migrations were applied, so this also proves it is
    // idempotent on re-application) and assert each row resolves
    // the way the migration promises:
    //   H (active config, no failed job, account active) -> active;
    //   I (invalid_token config, latest failed job is a generic
    //     190) -> stays error, marker 'invalid_token';
    //   F (invalid_token config, no failed job of its own, account
    //     active) -> restored to active by the cascade-victim rule.
    // Then: zero ADU destinations with a config row sit in error
    // with a null marker, and a second re-application changes
    // nothing (idempotency, proven by re-reading the same rows).
    const spec294backfill = readFileSync(
      join(migrationsDir, '20261208140000_spec294_backfill_error_markers.sql'),
      'utf8',
    );
    await pool.query(spec294backfill);
    const hAfter = await pool.query(
      `SELECT status, metadata->>'fb_status' AS marker FROM public.destinations WHERE id = $1`,
      [DEST_H],
    );
    check(
      hAfter.rows[0]?.status === 'active',
      "backfill marks H (no recoverable reason) active",
      String(hAfter.rows[0]?.status),
    );
    const iAfter = await pool.query(
      `SELECT status, metadata->>'fb_status' AS marker FROM public.destinations WHERE id = $1`,
      [DEST_I],
    );
    check(
      iAfter.rows[0]?.status === 'error' && iAfter.rows[0]?.marker === 'invalid_token',
      "backfill stamps I (latest job 190) invalid_token and leaves it error",
      `${String(iAfter.rows[0]?.status)}/${String(iAfter.rows[0]?.marker)}`,
    );
    const fConfigAfter = await pool.query(
      `SELECT status FROM public.adu_configs WHERE id = 'a0000000-0000-4000-8000-000000000006'`,
    );
    check(
      fConfigAfter.rows[0]?.status === 'active',
      'backfill restores F (invalid_token, no own failed job) to active',
      String(fConfigAfter.rows[0]?.status),
    );
    const unmarked = await pool.query(
      `SELECT COUNT(*)::bigint AS n FROM public.destinations d
       JOIN public.adu_configs c ON c.destination_id = d.id
       WHERE d.section = 'adu' AND d.status = 'error' AND d.metadata->>'fb_status' IS NULL`,
    );
    check(
      Number(unmarked.rows[0]?.n) === 0,
      'zero marker-less error destinations with a config remain after backfill',
      String(unmarked.rows[0]?.n),
    );
    await pool.query(spec294backfill);
    const hAfter2 = await pool.query(
      `SELECT status FROM public.destinations WHERE id = $1`,
      [DEST_H],
    );
    const iAfter2 = await pool.query(
      `SELECT status, metadata->>'fb_status' AS marker FROM public.destinations WHERE id = $1`,
      [DEST_I],
    );
    const unmarked2 = await pool.query(
      `SELECT COUNT(*)::bigint AS n FROM public.destinations d
       JOIN public.adu_configs c ON c.destination_id = d.id
       WHERE d.section = 'adu' AND d.status = 'error' AND d.metadata->>'fb_status' IS NULL`,
    );
    check(
      hAfter2.rows[0]?.status === 'active' &&
        iAfter2.rows[0]?.status === 'error' &&
        iAfter2.rows[0]?.marker === 'invalid_token' &&
        Number(unmarked2.rows[0]?.n) === 0,
      'backfill re-application is a no-op (idempotent)',
      `${String(hAfter2.rows[0]?.status)}/${String(iAfter2.rows[0]?.status)}/${String(unmarked2.rows[0]?.n)}`,
    );
  } finally {
    await pool.end();
  }
  console.log(`\n${checks - failures}/${checks} assertions passed`);
  if (failures > 0) process.exit(1);
}

try {
  await main();
} catch (err) {
  console.error('[adu-rpc-grants] FAILED:', err);
  process.exit(1);
}
