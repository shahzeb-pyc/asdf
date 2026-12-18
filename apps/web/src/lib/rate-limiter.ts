import { Ratelimit, type Duration } from '@upstash/ratelimit';
import { Redis } from '@upstash/redis';
import { logServerError } from './server-analytics';

export interface RateLimitResult {
  allowed: boolean;
  remaining: number;
  retryAfterSeconds: number;
}

export interface LockoutResult {
  locked: boolean;
  attempts: number;
  remainingAttempts: number;
  retryAfterSeconds: number;
}

interface WindowEntry {
  timestamps: number[];
}

interface LockoutEntry {
  attempts: number;
  lockedUntil: number;
}

const rateLimitStore = new Map<string, WindowEntry>();
// Non-production fallback ONLY (dev/test, single instance). Production
// lockout state lives in Upstash — see the lockout section below.
const lockoutStore = new Map<string, LockoutEntry>();
// ---------------------------------------------------------------------------
// Distributed rate limiting + OTP lockout (production) via Upstash Redis.
//
// The in-memory Maps are per-serverless-instance and therefore only a
// speed bump on Vercel — an attacker can spread requests across instances.
// In production every check goes through Upstash instead: sliding windows
// for rate limits, and a per-key attempts/lockedUntil hash for OTP lockout
// (spec 139 B2 — the lockout trio below mirrors checkRateLimit's pattern:
// same Redis client, same fail-closed discipline).
// ---------------------------------------------------------------------------

/**
 * Spec 341 kill-switch (Shahzeb, 2026-12-18: "remove upstash like
 * pause it completely have a switch for this"). When
 * RATE_LIMITER_PAUSED === 'true' (exact, lowercase — same convention
 * as MAINTENANCE_MODE), the whole limiter pauses: zero Redis calls,
 * every rate-limit check passes immediately on every route
 * (auth/OTP/mint included), and the OTP lockout trio no-ops. That
 * removes brute-force throttling while paused — the accepted
 * trade-off for stopping a Redis outage/quota burn from denying
 * legitimate traffic app-wide. Unset or any other value = limiter
 * active, behaviour exactly as before.
 *
 * The flag is a Doppler `prd` secret synced to GitHub secrets and
 * uploaded to the Worker by deploy-web.yml (optional-secret path);
 * flipping it needs the Doppler value changed + a redeploy to take
 * effect. Read fresh on every call, never captured at import.
 */
export function isRateLimiterPaused(): boolean {
  return process.env.RATE_LIMITER_PAUSED === 'true';
}

let sharedRedis: Redis | null = null;

function getRedis(): Redis {
  if (sharedRedis) return sharedRedis;
  const url = process.env.UPSTASH_REDIS_REST_URL;
  const token = process.env.UPSTASH_REDIS_REST_TOKEN;
  if (!url || !token) {
    throw new Error(
      'UPSTASH_REDIS_REST_URL and UPSTASH_REDIS_REST_TOKEN are strictly required for distributed rate limiting in production.'
    );
  }
  sharedRedis = new Redis({ url, token });
  return sharedRedis;
}

const upstashLimiters = new Map<string, Ratelimit>();

/**
 * Bucket-key prefix shared by the Upstash Ratelimit class (cost-1
 * checks) and the weighted Lua check below, so both paths draw on
 * the same buckets for a given key.
 */
const RATE_LIMIT_KEY_PREFIX = 'fbuploadpro:ratelimit';

/**
 * Spec 341: bucket-key prefixes that fail OPEN when the Redis check
 * itself throws. 2026-12-18: Upstash checks errored intermittently and
 * fail-closed denied everything app-wide — including workspace switch
 * at 11 calls/3h against a 30/min limit. These prefixes are
 * session-authenticated, non-sensitive UI routes (navigation, list
 * reads, own-account settings): during a Redis outage they lose
 * throttling but never authentication (the session check still runs
 * and rejects unauthenticated callers). Everything not listed here —
 * auth/OTP, connect, magic-link minting, secret reveal/save, upload
 * mint, publishing, destructive and unauthenticated routes — stays
 * fail-closed, as does any future unclassified prefix. Fail-open
 * applies only to Redis errors; a genuine over-limit answer from a
 * healthy Redis still denies on every route.
 */
export const FAIL_OPEN_RATE_LIMIT_PREFIXES: ReadonlySet<string> = new Set([
  'workspaces_switch',
  'workspaces_update',
  'tenant_accounts_list',
  'tenant_social_list',
  'tenant_social_detail',
  'tenant_posting_save',
]);

function isFailOpenKey(key: string): boolean {
  return FAIL_OPEN_RATE_LIMIT_PREFIXES.has(key.split(':')[0] ?? '');
}

/**
 * Spec 341: name the underlying Redis error in the log line itself.
 * The 2026-12-18 incident's logs carried only our message plus a
 * stack — Workers log serialization dropped the separate error
 * argument's text — so quota exhaustion could not be told from an
 * Upstash outage. Embed name/message/code in the message string and
 * mirror them into structured context.
 */
function redisErrorDetail(err: unknown): {
  summary: string;
  context: Record<string, unknown>;
} {
  if (err instanceof Error) {
    const record = err as unknown as Record<string, unknown>;
    const code =
      typeof record.code === 'string' || typeof record.code === 'number'
        ? record.code
        : undefined;
    const status =
      typeof record.status === 'number' ? record.status : undefined;
    const parts = [`${err.name}: ${err.message}`];
    if (code !== undefined) parts.push(`code=${code}`);
    if (status !== undefined) parts.push(`status=${status}`);
    return {
      summary: parts.join(' '),
      context: {
        redis_error_name: err.name,
        redis_error_message: err.message,
        ...(code !== undefined ? { redis_error_code: code } : {}),
        ...(status !== undefined ? { redis_error_status: status } : {}),
      },
    };
  }
  return {
    summary: String(err),
    context: { redis_error_message: String(err) },
  };
}

function toWindowString(windowMs: number): Duration {
  if (windowMs % 3600000 === 0) return `${windowMs / 3600000} h`;
  if (windowMs % 60000 === 0) return `${windowMs / 60000} m`;
  if (windowMs % 1000 === 0) return `${windowMs / 1000} s`;
  return `${windowMs} ms`;
}

function getUpstashLimiter(maxRequests: number, windowMs: number): Ratelimit {
  const cacheKey = `${maxRequests}:${windowMs}`;
  const cached = upstashLimiters.get(cacheKey);
  if (cached) return cached;
  const limiter = new Ratelimit({
    redis: getRedis(),
    limiter: Ratelimit.slidingWindow(maxRequests, toWindowString(windowMs)),
    // Spec 341: analytics writes extra Redis commands on every check;
    // that volume helped burn the Upstash quota. Off.
    analytics: false,
    prefix: RATE_LIMIT_KEY_PREFIX,
  });
  upstashLimiters.set(cacheKey, limiter);
  return limiter;
}

/**
 * Weighted sliding-window check for production (spec 334).
 *
 * Mirrors @upstash/ratelimit's single-region sliding-window script —
 * same bucket keys (`<prefix>:<key>:<windowIndex>`), same
 * previous-window weighting, same PEXPIRE on first increment — with
 * one correction: the deny check includes the increment. Upstream
 * denies only when `previousWeighted + current >= limit` and then
 * INCRBYs the full cost anyway, so a denied weighted request (a
 * batch mint that does not fit the remaining budget) still consumes
 * budget and pushes the key over its limit, refusing smaller
 * requests that would have fit. Here a request whose full cost does
 * not fit is denied WITHOUT incrementing: exact per-item
 * accounting, matching the in-memory window below.
 *
 * Weighted checks also bypass the Ratelimit class's ephemeral cache
 * and analytics: the cache blocks a denied identifier until the
 * window resets, which would refuse a smaller batch that fits the
 * remaining budget. Cost-1 checks keep using the Ratelimit class
 * unchanged — upstream's script is already exact at cost 1 (a
 * denied request consumes nothing) — and both paths share the same
 * buckets, so a key's single (cost 1) and batch (cost N) mints draw
 * on one budget.
 */
export const WEIGHTED_SLIDING_WINDOW_SCRIPT = `#!lua flags=allow-key-locking
  local currentKey  = KEYS[1]           -- identifier including prefixes
  local previousKey = KEYS[2]           -- key of the previous bucket
  local tokens      = tonumber(ARGV[1]) -- limit per window
  local now         = ARGV[2]           -- current timestamp in milliseconds
  local window      = ARGV[3]           -- interval in milliseconds
  local incrementBy = tonumber(ARGV[4]) -- cost of this request

  local requestsInCurrentWindow = redis.call("GET", currentKey)
  if requestsInCurrentWindow == false then
    requestsInCurrentWindow = 0
  end

  local requestsInPreviousWindow = redis.call("GET", previousKey)
  if requestsInPreviousWindow == false then
    requestsInPreviousWindow = 0
  end
  local percentageInCurrent = ( now % window ) / window
  -- weighted requests to consider from the previous window
  requestsInPreviousWindow = math.floor(( 1 - percentageInCurrent ) * requestsInPreviousWindow)

  -- Deny WITHOUT incrementing when the full cost does not fit.
  if requestsInPreviousWindow + requestsInCurrentWindow + incrementBy > tokens then
    return {-1, tokens}
  end

  local newValue = redis.call("INCRBY", currentKey, incrementBy)
  if newValue == incrementBy then
    -- The first time this key is set, the value will be equal to incrementBy.
    -- So we only need the expire command once
    redis.call("PEXPIRE", currentKey, window * 2 + 1000) -- Enough time to overlap with a new window + 1 second
  end
  return {tokens - ( newValue + requestsInPreviousWindow ), tokens}
`;

async function checkWeightedRateLimitProduction(
  key: string,
  maxRequests: number,
  windowMs: number,
  cost: number
): Promise<RateLimitResult> {
  const now = Date.now();
  const currentWindow = Math.floor(now / windowMs);
  const identifier = `${RATE_LIMIT_KEY_PREFIX}:${key}`;
  const [remainingTokens] = await getRedis().eval<
    [number, number, number, number],
    [number, number]
  >(
    WEIGHTED_SLIDING_WINDOW_SCRIPT,
    [`${identifier}:${currentWindow}`, `${identifier}:${currentWindow - 1}`],
    [maxRequests, now, windowMs, cost]
  );
  const success = remainingTokens >= 0;
  const reset = (currentWindow + 1) * windowMs;
  return {
    allowed: success,
    remaining: Math.max(0, remainingTokens),
    retryAfterSeconds: success
      ? 0
      : Math.max(1, Math.ceil((reset - now) / 1000)),
  };
}

const CLEANUP_INTERVAL_MS = 60 * 1000;

/**
 * Default sliding-window size for auth rate limits (1 minute).
 * Call sites pass this as the window for checkRateLimit().
 */
export const RATE_LIMIT_WINDOW_MS = 60 * 1000;
let lastCleanup = Date.now();

function cleanupStores(): void {
  const now = Date.now();
  if (now - lastCleanup < CLEANUP_INTERVAL_MS) {
    return;
  }
  lastCleanup = now;

  for (const [key, entry] of rateLimitStore.entries()) {
    entry.timestamps = entry.timestamps.filter((t) => now - t < 15 * 60 * 1000);
    if (entry.timestamps.length === 0) {
      rateLimitStore.delete(key);
    }
  }

  for (const [key, entry] of lockoutStore.entries()) {
    if (now > entry.lockedUntil && entry.attempts === 0) {
      lockoutStore.delete(key);
    }
  }
}

/**
 * Sliding window rate limiter.
 * Checks whether the request with `key` exceeds `maxRequests` in the last `windowMs` milliseconds.
 * `cost` weights the check (default 1): a batch operation charging
 * per item passes its item count and is denied whole when the full
 * cost does not fit in the remaining budget.
 *
 * Production: distributed sliding window via Upstash Redis. Cost-1
 * checks go through the @upstash/ratelimit class; weighted checks
 * (cost > 1) run WEIGHTED_SLIDING_WINDOW_SCRIPT instead, because
 * upstream's script consumes budget on a denied weighted request.
 * Fail-closed — if Redis is unreachable or misconfigured the
 * request is denied rather than silently allowed (brute-force
 * protection must not fail open) — except the spec 341 allowlist
 * (FAIL_OPEN_RATE_LIMIT_PREFIXES): session-authenticated,
 * non-sensitive UI routes fail open on Redis errors only, so a
 * Redis outage cannot lock users out of basic navigation. A
 * genuine over-limit answer still denies everywhere.
 *
 * Non-production: in-memory sliding window (single instance is fine for
 * dev/test).
 */
export async function checkRateLimit(
  key: string,
  maxRequests: number,
  windowMs: number,
  cost: number = 1
): Promise<RateLimitResult> {
  if (isRateLimiterPaused()) {
    return { allowed: true, remaining: maxRequests, retryAfterSeconds: 0 };
  }
  if (process.env.NODE_ENV === 'production') {
    try {
      if (cost > 1) {
        return await checkWeightedRateLimitProduction(
          key,
          maxRequests,
          windowMs,
          cost
        );
      }
      const { success, remaining, reset } = await getUpstashLimiter(
        maxRequests,
        windowMs
      ).limit(key, { rate: cost });
      return {
        allowed: success,
        remaining: Math.max(0, remaining),
        retryAfterSeconds: success
          ? 0
          : Math.max(1, Math.ceil((reset - Date.now()) / 1000)),
      };
    } catch (err) {
      const detail = redisErrorDetail(err);
      if (isFailOpenKey(key)) {
        logServerError(
          `[RateLimiter] Upstash rate-limit check failed; allowing request (fail-open, spec 341). Redis error: ${detail.summary}`,
          err,
          { key: key.slice(0, 32), maxRequests, windowMs, ...detail.context }
        );
        return { allowed: true, remaining: maxRequests, retryAfterSeconds: 0 };
      }
      logServerError(
        `[RateLimiter] Upstash rate-limit check failed; denying request (fail-closed). Redis error: ${detail.summary}`,
        err,
        { key: key.slice(0, 32), maxRequests, windowMs, ...detail.context }
      );
      return { allowed: false, remaining: 0, retryAfterSeconds: 60 };
    }
  }

  cleanupStores();
  const now = Date.now();

  let entry = rateLimitStore.get(key);
  if (!entry) {
    entry = { timestamps: [] };
    rateLimitStore.set(key, entry);
  }

  // Keep only timestamps within window. A weighted check (cost > 1,
  // e.g. a batch mint charging per item — spec 334) records one
  // timestamp per unit of cost and is denied whole, consuming
  // nothing, when the full cost does not fit. The production
  // weighted check enforces the same semantics atomically in Lua
  // (WEIGHTED_SLIDING_WINDOW_SCRIPT above); @upstash/ratelimit's own
  // weighted script does not, which is why production weighted
  // checks bypass it.
  entry.timestamps = entry.timestamps.filter((ts) => now - ts < windowMs);

  if (entry.timestamps.length + cost > maxRequests) {
    const oldestTimestamp = entry.timestamps[0] ?? now;
    const retryAfterMs = Math.max(0, windowMs - (now - oldestTimestamp));
    const retryAfterSeconds = Math.ceil(retryAfterMs / 1000);
    return {
      allowed: false,
      remaining: 0,
      retryAfterSeconds: Math.max(1, retryAfterSeconds),
    };
  }

  for (let i = 0; i < cost; i += 1) entry.timestamps.push(now);
  const remaining = Math.max(0, maxRequests - entry.timestamps.length);

  return {
    allowed: true,
    remaining,
    retryAfterSeconds: 0,
  };
}

// ---------------------------------------------------------------------------
// OTP lockout (spec 139 B2). Failed-attempt counters and lockout deadlines
// are shared across instances in production via a Redis hash per key:
//   fbuploadpro:lockout:<key>  { attempts, lockedUntil }
// Semantics (pinned): `maxFailures` failed attempts lock the key for
// `lockoutDurationMs`; a successful verification clears the counter.
// Fail-closed in production, exactly like checkRateLimit — every Redis
// error denies (treats the key as locked) rather than silently allowing.
// Non-production keeps the in-memory Map (single instance is fine there).
// ---------------------------------------------------------------------------

const LOCKOUT_KEY_PREFIX = 'fbuploadpro:lockout';
const LOCKOUT_FAIL_CLOSED_RETRY_SECONDS = 60;

function lockoutRedisKey(key: string): string {
  return `${LOCKOUT_KEY_PREFIX}:${key}`;
}

function parseLockoutEntry(raw: Record<string, unknown> | null): LockoutEntry {
  const attempts = Number(raw?.attempts ?? 0);
  const lockedUntil = Number(raw?.lockedUntil ?? 0);
  return {
    attempts: Number.isFinite(attempts) && attempts > 0 ? Math.floor(attempts) : 0,
    lockedUntil: Number.isFinite(lockedUntil) && lockedUntil > 0 ? lockedUntil : 0,
  };
}

/**
 * Check if a key is currently under a lockout penalty.
 */
export async function isLockedOut(
  key: string
): Promise<{ locked: boolean; retryAfterSeconds: number }> {
  if (isRateLimiterPaused()) {
    return { locked: false, retryAfterSeconds: 0 };
  }
  if (process.env.NODE_ENV === 'production') {
    try {
      const entry = parseLockoutEntry(await getRedis().hgetall(lockoutRedisKey(key)));
      if (entry.lockedUntil > Date.now()) {
        const retryAfterSeconds = Math.ceil((entry.lockedUntil - Date.now()) / 1000);
        return { locked: true, retryAfterSeconds: Math.max(1, retryAfterSeconds) };
      }
      return { locked: false, retryAfterSeconds: 0 };
    } catch (err) {
      const detail = redisErrorDetail(err);
      logServerError(
        `[RateLimiter] Upstash lockout check failed; treating key as locked (fail-closed). Redis error: ${detail.summary}`,
        err,
        { key: key.slice(0, 32), ...detail.context }
      );
      return { locked: true, retryAfterSeconds: LOCKOUT_FAIL_CLOSED_RETRY_SECONDS };
    }
  }

  cleanupStores();
  const now = Date.now();
  const entry = lockoutStore.get(key);
  if (!entry) {
    return { locked: false, retryAfterSeconds: 0 };
  }

  if (now < entry.lockedUntil) {
    const retryAfterSeconds = Math.ceil((entry.lockedUntil - now) / 1000);
    return { locked: true, retryAfterSeconds: Math.max(1, retryAfterSeconds) };
  }

  return { locked: false, retryAfterSeconds: 0 };
}

/**
 * Record a failed attempt. If failed attempts reach `maxFailures`, locks out for `lockoutDurationMs`.
 */
export async function recordFailedAttempt(
  key: string,
  maxFailures: number = 5,
  lockoutDurationMs: number = 15 * 60 * 1000 // 15 minutes default
): Promise<LockoutResult> {
  if (isRateLimiterPaused()) {
    return {
      locked: false,
      attempts: 0,
      remainingAttempts: maxFailures,
      retryAfterSeconds: 0,
    };
  }
  if (process.env.NODE_ENV === 'production') {
    const redisKey = lockoutRedisKey(key);
    try {
      const redis = getRedis();
      const now = Date.now();
      const entry = parseLockoutEntry(await redis.hgetall(redisKey));

      // If a previous lockout expired, the counter starts over.
      if (entry.lockedUntil > 0 && now >= entry.lockedUntil) {
        entry.attempts = 0;
        entry.lockedUntil = 0;
      }

      entry.attempts += 1;

      if (entry.attempts >= maxFailures) {
        entry.lockedUntil = now + lockoutDurationMs;
      }

      await redis.hset(redisKey, {
        attempts: entry.attempts,
        lockedUntil: entry.lockedUntil,
      });
      // The whole entry lives for one lockout window: a counting entry
      // decays after `lockoutDurationMs` without further failures, and a
      // locked entry expires exactly when its lockout ends.
      await redis.expire(redisKey, Math.max(1, Math.ceil(lockoutDurationMs / 1000)));

      if (entry.lockedUntil > now) {
        return {
          locked: true,
          attempts: entry.attempts,
          remainingAttempts: 0,
          retryAfterSeconds: Math.ceil((entry.lockedUntil - now) / 1000),
        };
      }

      return {
        locked: false,
        attempts: entry.attempts,
        remainingAttempts: Math.max(0, maxFailures - entry.attempts),
        retryAfterSeconds: 0,
      };
    } catch (err) {
      const detail = redisErrorDetail(err);
      logServerError(
        `[RateLimiter] Upstash lockout record failed; treating key as locked (fail-closed). Redis error: ${detail.summary}`,
        err,
        { key: key.slice(0, 32), maxFailures, lockoutDurationMs, ...detail.context }
      );
      return {
        locked: true,
        attempts: maxFailures,
        remainingAttempts: 0,
        retryAfterSeconds: LOCKOUT_FAIL_CLOSED_RETRY_SECONDS,
      };
    }
  }

  cleanupStores();
  const now = Date.now();
  let entry = lockoutStore.get(key);

  if (!entry) {
    entry = { attempts: 0, lockedUntil: 0 };
    lockoutStore.set(key, entry);
  }

  // If previous lockout expired, reset attempts
  if (entry.lockedUntil > 0 && now >= entry.lockedUntil) {
    entry.attempts = 0;
    entry.lockedUntil = 0;
  }

  entry.attempts += 1;

  if (entry.attempts >= maxFailures) {
    entry.lockedUntil = now + lockoutDurationMs;
    const retryAfterSeconds = Math.ceil(lockoutDurationMs / 1000);
    return {
      locked: true,
      attempts: entry.attempts,
      remainingAttempts: 0,
      retryAfterSeconds,
    };
  }

  return {
    locked: false,
    attempts: entry.attempts,
    remainingAttempts: maxFailures - entry.attempts,
    retryAfterSeconds: 0,
  };
}

/**
 * Clear lockout and attempt count on successful verification.
 */
export async function clearLockout(key: string): Promise<void> {
  if (isRateLimiterPaused()) return;
  if (process.env.NODE_ENV === 'production') {
    try {
      await getRedis().del(lockoutRedisKey(key));
    } catch (err) {
      // Fail-closed by construction: a failed clear leaves the counter in
      // place. Logged — never silently swallowed.
      const detail = redisErrorDetail(err);
      logServerError(
        `[RateLimiter] Upstash lockout clear failed. Redis error: ${detail.summary}`,
        err,
        { key: key.slice(0, 32), ...detail.context }
      );
    }
    return;
  }

  lockoutStore.delete(key);
}

/**
 * Helper to extract client IP from Next.js request headers.
 * Prioritizes the trusted platform header (cf-connecting-ip, set by
 * Cloudflare and not client-spoofable) and falls back to x-real-ip,
 * then to the rightmost IP in x-forwarded-for to prevent
 * client-controlled leftmost spoofing.
 */
export function extractClientIp(headers: Headers): string {
  const cfConnectingIp = headers.get('cf-connecting-ip');
  if (cfConnectingIp?.trim()) {
    return cfConnectingIp.trim();
  }

  const realIp = headers.get('x-real-ip');
  if (realIp?.trim()) {
    return realIp.trim();
  }

  const forwardedFor = headers.get('x-forwarded-for');
  if (forwardedFor) {
    const ips = forwardedFor.split(',').map((ip) => ip.trim()).filter(Boolean);
    if (ips.length > 0) {
      return ips[ips.length - 1] ?? 'unknown';
    }
  }

  return '127.0.0.1';
}

/**
 * Reset all rate limit and lockout stores (for testing).
 */
export function _resetRateLimiter(): void {
  rateLimitStore.clear();
  lockoutStore.clear();
}
