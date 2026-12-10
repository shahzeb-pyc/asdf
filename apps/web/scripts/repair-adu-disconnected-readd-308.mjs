#!/usr/bin/env node
/* global process, console, TextEncoder, TextDecoder, crypto, URL, AbortSignal */
/**
 * Repair the 15 Samina Haider ADU pages that were re-added while
 * their destinations were disconnected (spec 308).
 *
 * WHAT HAPPENED: on 2026-12-10 the pages were re-added through the
 * Add Page dialog, which submitted existing destination ids. The
 * add path created active configs but never restored the page
 * tokens or flipped the destinations back to active, so the pages
 * are invisible in the hub (active config, disconnected
 * destination, no token) and nothing posts for them.
 *
 * WHAT IT DOES (per destination, ADU section, Facebook only):
 *   - finds disconnected destinations in the workspace that have
 *     an ACTIVE adu_config (the exact bug population — 15 rows
 *     when this was written);
 *   - re-discovers the owning account's pages live from Facebook
 *     (/me/accounts), matches by Facebook page id, and restores
 *     the destination exactly as `ensureAduDestination`
 *     (apps/web/src/lib/server/adu.ts) does: fresh encrypted page
 *     token, status `active`, follower baseline preserved,
 *     current followers refreshed from Facebook.
 *
 * WHAT IT NEVER DOES:
 *   - It never touches adu_configs, adu_reels, adu_posting_jobs,
 *     followers, or analytics — the configs stay exactly as they
 *     are (same ids, same sources). A re-add would have wiped
 *     them (spec 307); this repair must not.
 *   - It never force-flips a destination: a page the account no
 *     longer returns, or one returning no token, is left
 *     untouched and reported as unrecoverable.
 *   - It never touches paused destinations (disconnected +
 *     fb_status='paused') — those stay paused by design.
 *   - It never touches Schedule / Auto Repost copies or any other
 *     workspace.
 *
 * IDEMPOTENCY: re-running is safe. Already-active destinations
 * are skipped; the update is guarded on the row still being
 * disconnected, so a concurrent change cannot be clobbered (a
 * 0-row update is reported as changedConcurrently, not as a
 * restore).
 *
 * MANUAL, OWNER-TAP ONLY: this script is SHIPPED UNAPPLIED. Run it
 * only on the owner's word, and always run --dry-run first:
 *
 *   node scripts/repair-adu-disconnected-readd-308.mjs --dry-run
 *   node scripts/repair-adu-disconnected-readd-308.mjs --apply
 *
 * Without --apply the script only reports what it WOULD do and
 * writes nothing (no Graph writes — discovery is a read — and no
 * row updates).
 *
 * Environment (same names the web app uses):
 *   SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY (service key: the
 *   script updates rows across workspaces),
 *   TOKEN_ENCRYPTION_KEY (decrypts account tokens, encrypts page
 *   tokens — same scheme as @fbuploadpro/contracts token.ts),
 *   TOKEN_ENCRYPTION_KEY_ID, TOKEN_ENCRYPTION_KEYS_PREVIOUS
 *   (optional, same meaning as in the contracts key ring).
 *
 * Options:
 *   --workspace <id>  Workspace to repair (default: Samina
 *   Haider's workspace, the diagnosed scope).
 *
 * Exit code: 0 when every actionable destination was processed
 * (rows reported unrecoverable do NOT fail the run — they are a
 * data condition, listed in the report, not a script failure); 1
 * on a failed row, which is left untouched for a re-run.
 *
 * The crypto and Graph rules below mirror the app's TypeScript
 * source of truth (packages/contracts/src/crypto/token.ts and
 * packages/contracts/src/domain/facebook.ts fetchAllFacebookPages)
 * — if those change, this script must be updated to match.
 */

import { pathToFileURL } from 'node:url';
import { createClient } from '@supabase/supabase-js';

const APPLY = process.argv.includes('--apply');
const DRY_RUN = !APPLY;
const GRAPH_TIMEOUT_MS = 30_000;

function requiredEnv(name) {
  const value = process.env[name];
  if (!value) {
    console.error(`Missing required environment variable: ${name}`);
    process.exit(2);
  }
  return value;
}

function workspaceArg() {
  const idx = process.argv.indexOf('--workspace');
  if (idx >= 0 && process.argv[idx + 1]) return process.argv[idx + 1];
  return 'd72422d6-0d21-4cd4-9e78-311aed90d56b';
}

// --- Token crypto: mirror of packages/contracts/src/crypto/token.ts ---
// AES-256-GCM, 12-byte IV, payload `v1:{iv_hex}:{cipher_hex}` (or the
// legacy bare `{iv_hex}:{cipher_hex}`). Key: 64 hex chars or a
// 32-byte UTF-8 string.

function hexToBytes(hex) {
  const bytes = new Uint8Array(hex.length / 2);
  for (let i = 0; i < bytes.length; i++) {
    bytes[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return bytes;
}

function bytesToHex(bytes) {
  let hex = '';
  for (const byte of bytes) hex += byte.toString(16).padStart(2, '0');
  return hex;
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

function keyRing() {
  const keyId = (process.env.TOKEN_ENCRYPTION_KEY_ID ?? '').trim() || 'v1';
  const rawPrevious = (process.env.TOKEN_ENCRYPTION_KEYS_PREVIOUS ?? '').trim();
  let previousKeys = {};
  if (rawPrevious) previousKeys = JSON.parse(rawPrevious);
  return { keyId, key: requiredEnv('TOKEN_ENCRYPTION_KEY'), previousKeys };
}

export async function encryptToken(plaintext, secretHexOrKey, keyId = 'v1') {
  const keyBytes = parseSecretKey(secretHexOrKey);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const cryptoKey = await crypto.subtle.importKey('raw', keyBytes, { name: 'AES-GCM' }, false, [
    'encrypt',
  ]);
  const encrypted = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv },
    cryptoKey,
    new TextEncoder().encode(plaintext),
  );
  return `${keyId}:${bytesToHex(iv)}:${bytesToHex(new Uint8Array(encrypted))}`;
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
  const keyBytes = parseSecretKey(keyForPayload);
  const cryptoKey = await crypto.subtle.importKey('raw', keyBytes, { name: 'AES-GCM' }, false, [
    'decrypt',
  ]);
  const decrypted = await crypto.subtle.decrypt(
    { name: 'AES-GCM', iv: hexToBytes(ivHex) },
    cryptoKey,
    hexToBytes(cipherHex),
  );
  return new TextDecoder().decode(decrypted);
}

// --- Graph discovery: mirror of fetchAllFacebookPages (contracts) ---
// GET /v26.0/me/accounts, limit=100, following paging.next up to 5
// pages. A first-page failure throws (with .status); a later-page
// failure keeps what was fetched and is reported, never silent.

async function fetchAllFacebookPages(accessToken, fetchFn = globalThis.fetch) {
  const initialUrl = new URL('https://graph.facebook.com/v26.0/me/accounts');
  initialUrl.searchParams.set(
    'fields',
    'id,name,category,tasks,access_token,followers_count,picture{url}',
  );
  initialUrl.searchParams.set('limit', '100');
  const allPages = [];
  let nextUrl = initialUrl.toString();
  let pagesFetched = 0;
  let partial = false;
  while (nextUrl && pagesFetched < 5) {
    pagesFetched += 1;
    const res = await fetchFn(nextUrl, {
      headers: { Authorization: `Bearer ${accessToken}` },
      signal: AbortSignal.timeout(GRAPH_TIMEOUT_MS),
    });
    if (!res.ok) {
      if (pagesFetched === 1) {
        const err = new Error(`Facebook Graph API returned ${res.status}`);
        err.status = res.status;
        throw err;
      }
      partial = true;
      nextUrl = null;
      break;
    }
    const json = await res.json();
    if (Array.isArray(json?.data)) {
      for (const item of json.data) {
        if (item && item.id) allPages.push(item);
      }
    }
    nextUrl = json?.paging?.next || null;
  }
  return { pages: allPages, partial };
}

export async function main() {
  const supabaseUrl = requiredEnv('SUPABASE_URL');
  const supabaseKey = requiredEnv('SUPABASE_SERVICE_ROLE_KEY');
  const workspaceId = workspaceArg();
  const { keyId, key, previousKeys } = keyRing();

  const supabase = createClient(supabaseUrl, supabaseKey, {
    auth: { persistSession: false, autoRefreshToken: false },
  });

  console.log(
    `ADU disconnected re-add repair (spec 308) — ${DRY_RUN ? 'DRY RUN (no writes)' : 'APPLYING'} — workspace ${workspaceId}.`,
  );

  const report = {
    examined: 0,
    restored: [],
    skippedActive: [],
    skippedPaused: [],
    unrecoverable: [],
    failed: [],
    changedConcurrently: [],
  };

  // The bug population: ADU destinations that are disconnected
  // while an ACTIVE config points at them. Page the configs, then
  // load the destinations they point at.
  const configDestinationIds = new Set();
  {
    const PAGE = 1000;
    for (let from = 0; ; from += PAGE) {
      const { data, error } = await supabase
        .from('adu_configs')
        .select('destination_id')
        .eq('workspace_id', workspaceId)
        .eq('status', 'active')
        .range(from, from + PAGE - 1);
      if (error) {
        console.error('Failed to page adu_configs:', error.message);
        process.exit(1);
      }
      for (const row of data ?? []) configDestinationIds.add(row.destination_id);
      if (!data || data.length < PAGE) break;
    }
  }
  if (configDestinationIds.size === 0) {
    console.log(JSON.stringify(report, null, 2));
    console.log('\nNo active ADU configs in this workspace — nothing to repair.');
    return;
  }

  const { data: destRows, error: destError } = await supabase
    .from('destinations')
    .select('id, account_id, external_destination_id, name, status, metadata, encrypted_destination_token')
    .eq('workspace_id', workspaceId)
    .eq('platform', 'facebook')
    .eq('section', 'adu')
    .in('id', [...configDestinationIds]);
  if (destError) {
    console.error('Failed to load destinations:', destError.message);
    process.exit(1);
  }

  const targets = [];
  for (const dest of destRows ?? []) {
    if (dest.status !== 'disconnected') {
      report.skippedActive.push(dest.id);
      continue;
    }
    const md = dest.metadata ?? {};
    if (md.fb_status === 'paused') {
      report.skippedPaused.push(dest.id);
      continue;
    }
    targets.push(dest);
  }
  report.examined = targets.length;

  // One Graph fetch per account, cached for the run.
  const pagesByAccount = new Map();
  async function pagesForAccount(accountId) {
    const cached = pagesByAccount.get(accountId);
    if (cached) return cached;
    const pending = (async () => {
      const { data: account, error: accountError } = await supabase
        .from('social_accounts')
        .select('id, encrypted_access_token')
        .eq('id', accountId)
        .eq('workspace_id', workspaceId)
        .eq('platform', 'facebook')
        .maybeSingle();
      if (accountError || !account) {
        throw new Error('Facebook account not found.');
      }
      const encrypted = account.encrypted_access_token;
      if (!encrypted) {
        throw new Error('Facebook account has no stored credentials.');
      }
      const rawToken = await decryptToken(encrypted, key, previousKeys);
      return fetchAllFacebookPages(rawToken);
    })();
    pagesByAccount.set(accountId, pending);
    return pending;
  }

  for (const dest of targets) {
    let discovered;
    try {
      discovered = await pagesForAccount(dest.account_id);
    } catch (err) {
      report.failed.push({
        id: dest.id,
        error: err instanceof Error ? err.message : String(err),
      });
      continue;
    }
    if (discovered.partial) {
      // A partial list cannot prove the page is missing — do not
      // write anything for this destination on an incomplete read.
      report.failed.push({
        id: dest.id,
        error: 'Facebook page list was incomplete; skipped rather than guessing.',
      });
      continue;
    }
    const page = discovered.pages.find(
      (p) => String(p.id) === String(dest.external_destination_id),
    );
    if (!page) {
      report.unrecoverable.push({
        id: dest.id,
        name: dest.name,
        reason: 'page not returned by Facebook for this account',
      });
      continue;
    }
    if (!page.access_token) {
      report.unrecoverable.push({
        id: dest.id,
        name: dest.name,
        reason: 'page returned no page token from Facebook',
      });
      continue;
    }
    if (DRY_RUN) {
      report.restored.push(dest.id);
      continue;
    }
    // Mirror of ensureAduDestination's upsert for an existing row:
    // fresh encrypted token, status active, baseline preserved,
    // current followers refreshed, fb_status cleared. The update
    // is guarded on the row still being disconnected, so a
    // concurrent change is reported, not clobbered.
    const existingMetadata = dest.metadata ?? {};
    const startingFollowers =
      typeof existingMetadata.starting_followers === 'number'
        ? existingMetadata.starting_followers
        : typeof page.followers_count === 'number'
          ? page.followers_count
          : 0;
    const nextMetadata = {
      ...existingMetadata,
      category: page.category ?? null,
      tasks: Array.isArray(page.tasks) ? page.tasks : [],
      starting_followers: startingFollowers,
      current_followers:
        typeof page.followers_count === 'number' ? Math.max(0, page.followers_count) : 0,
      followers_updated_at: new Date().toISOString(),
    };
    delete nextMetadata.fb_status;
    let encryptedPageToken;
    try {
      encryptedPageToken = await encryptToken(page.access_token, key, keyId);
    } catch (err) {
      report.failed.push({
        id: dest.id,
        error: `Failed to save the page credentials: ${err instanceof Error ? err.message : String(err)}`,
      });
      continue;
    }
    const { data: updated, error: updateError } = await supabase
      .from('destinations')
      .update({
        name: page.name ?? dest.name,
        avatar_url: page.picture?.data?.url ?? null,
        encrypted_destination_token: encryptedPageToken,
        status: 'active',
        metadata: nextMetadata,
        updated_at: new Date().toISOString(),
      })
      .eq('id', dest.id)
      .eq('status', 'disconnected')
      .select('id');
    if (updateError) {
      report.failed.push({ id: dest.id, error: updateError.message });
      continue;
    }
    if (!updated || updated.length === 0) {
      report.changedConcurrently.push(dest.id);
      continue;
    }
    report.restored.push(dest.id);
  }

  console.log(JSON.stringify(report, null, 2));
  if (report.unrecoverable.length > 0) {
    console.log(
      '\nUNRECOVERABLE destinations were left untouched (see report above). ' +
        'Their pages cannot be restored from Facebook as they stand; ' +
        'those pages need reconnecting by hand.',
    );
  }
  if (report.failed.length > 0) {
    console.log(
      '\nFAILED destinations were left untouched (see report above). Fix the ' +
        'cause and re-run; the script is idempotent.',
    );
    process.exit(1);
  }
  if (DRY_RUN) {
    console.log(
      '\nDry run complete — nothing was written. Re-run with --apply ' +
        'to perform the restores above.',
    );
  } else {
    console.log('\nRepair complete.');
  }
}

// Run only when executed directly (`node scripts/...`), not when
// imported — the vitest suite imports this module to run main()
// against fakes and assert on its real behaviour (see
// tests/repair-adu-disconnected-readd-308.test.ts).
const isMainModule =
  typeof process.argv[1] === 'string' &&
  import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMainModule) {
  main().catch((err) => {
    console.error('Repair failed:', err instanceof Error ? err.message : err);
    process.exit(1);
  });
}
