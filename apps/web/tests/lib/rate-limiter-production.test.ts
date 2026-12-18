import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * Spec 334 fix round: production weighted rate-limit semantics.
 *
 * The route-level suite (media-upload-rate-limit.test.ts) exercises
 * the in-memory window. Production weighted checks (cost > 1, i.e.
 * batch mint charging per item) run a custom Lua script against
 * Upstash Redis instead, because @upstash/ratelimit's own
 * sliding-window script denies only when the already-used budget
 * reaches the limit and then INCRBYs the full cost anyway — a
 * denied batch consumed budget and pushed the key over its limit.
 *
 * No Lua runtime is available in CI, so the fake Redis below
 * implements the script's contract (atomic check including cost,
 * deny without incrementing, previous-window weighting, PEXPIRE on
 * first increment) and the suite additionally pins the script text
 * itself: the deny condition must include the increment and must
 * precede the INCRBY. Together they prove checkRateLimit's
 * production wiring (bucket keys, arguments, result mapping,
 * fail-closed) and that the script sent to Redis carries the exact
 * accounting semantics.
 */

const fake = vi.hoisted(() => ({
  store: new Map<string, number>(),
  expiries: new Map<string, number>(),
  evalCalls: [] as Array<{ script: string; keys: string[]; args: number[] }>,
  ratelimitCalls: [] as Array<{ identifier: string; options: unknown }>,
  state: { evalError: null as Error | null },
}));

vi.mock('@upstash/redis', () => ({
  Redis: class {
    async eval(script: string, keys: string[], args: number[]) {
      fake.evalCalls.push({ script, keys, args });
      if (fake.state.evalError) throw fake.state.evalError;
      const [currentKey, previousKey] = keys as [string, string];
      const [tokens, now, window, incrementBy] = args as [
        number,
        number,
        number,
        number,
      ];
      const current = fake.store.get(currentKey) ?? 0;
      const percentageInCurrent = (now % window) / window;
      const previousWeighted = Math.floor(
        (1 - percentageInCurrent) * (fake.store.get(previousKey) ?? 0)
      );
      // The script's contract: deny WITHOUT incrementing when the
      // full cost does not fit.
      if (previousWeighted + current + incrementBy > tokens) {
        return [-1, tokens];
      }
      const newValue = current + incrementBy;
      fake.store.set(currentKey, newValue);
      if (newValue === incrementBy) {
        fake.expiries.set(currentKey, window * 2 + 1000);
      }
      return [tokens - (newValue + previousWeighted), tokens];
    }
  },
}));

vi.mock('@upstash/ratelimit', () => ({
  Ratelimit: class {
    static slidingWindow() {
      return () => ({});
    }
    async limit(identifier: string, options: unknown) {
      fake.ratelimitCalls.push({ identifier, options });
      return { success: true, remaining: 29, reset: Date.now() + 60_000 };
    }
  },
}));

vi.mock('../../src/lib/server-analytics', () => ({
  logServerError: vi.fn(),
}));

const KEY = 'tenant_upload_url:key:test-key';
const WINDOW_MS = 60_000;
// 50% through window 1000, so the previous bucket weighs half.
const NOW = WINDOW_MS * 1000 + 30_000;
const CURRENT_BUCKET = `fbuploadpro:ratelimit:${KEY}:1000`;
const PREVIOUS_BUCKET = `fbuploadpro:ratelimit:${KEY}:999`;
const LIMIT = 600;

let checkRateLimit: typeof import('../../src/lib/rate-limiter').checkRateLimit;
let weightedScript: string;

beforeEach(async () => {
  fake.store.clear();
  fake.expiries.clear();
  fake.evalCalls.length = 0;
  fake.ratelimitCalls.length = 0;
  fake.state.evalError = null;
  vi.stubEnv('NODE_ENV', 'production');
  vi.stubEnv('UPSTASH_REDIS_REST_URL', 'https://example.invalid');
  vi.stubEnv('UPSTASH_REDIS_REST_TOKEN', 'test-token');
  vi.spyOn(Date, 'now').mockReturnValue(NOW);
  vi.resetModules();
  const mod = await import('../../src/lib/rate-limiter');
  checkRateLimit = mod.checkRateLimit;
  weightedScript = mod.WEIGHTED_SLIDING_WINDOW_SCRIPT;
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe('production weighted rate limit (spec 334)', () => {
  it('denies a batch whole without consuming budget, and the remainder still fits', async () => {
    const spent = await checkRateLimit(KEY, LIMIT, WINDOW_MS, 580);
    expect(spent).toEqual({ allowed: true, remaining: 20, retryAfterSeconds: 0 });
    expect(fake.store.get(CURRENT_BUCKET)).toBe(580);
    // First increment sets the bucket expiry, as upstream does.
    expect(fake.expiries.get(CURRENT_BUCKET)).toBe(WINDOW_MS * 2 + 1000);

    // 580/600 used: a batch of 50 does not fit and is denied whole…
    const denied = await checkRateLimit(KEY, LIMIT, WINDOW_MS, 50);
    expect(denied).toEqual({
      allowed: false,
      remaining: 0,
      retryAfterSeconds: 30,
    });
    // …consuming nothing: the bucket is untouched, not pushed to 630.
    expect(fake.store.get(CURRENT_BUCKET)).toBe(580);

    // Exactly the remainder still fits, tripping at the limit.
    const remainder = await checkRateLimit(KEY, LIMIT, WINDOW_MS, 20);
    expect(remainder).toEqual({
      allowed: true,
      remaining: 0,
      retryAfterSeconds: 0,
    });
    expect(fake.store.get(CURRENT_BUCKET)).toBe(600);

    const overLimit = await checkRateLimit(KEY, LIMIT, WINDOW_MS, 2);
    expect(overLimit.allowed).toBe(false);
    expect(fake.store.get(CURRENT_BUCKET)).toBe(600);

    // Weighted checks never touch the Ratelimit class (its ephemeral
    // cache would block the smaller batch after the denial).
    expect(fake.ratelimitCalls).toEqual([]);

    // The denied batch was evaluated atomically in Redis with the
    // shared bucket keys and the full cost as an argument.
    const deniedCall = fake.evalCalls[1] as (typeof fake.evalCalls)[number];
    expect(deniedCall.script).toBe(weightedScript);
    expect(deniedCall.keys).toEqual([CURRENT_BUCKET, PREVIOUS_BUCKET]);
    expect(deniedCall.args).toEqual([LIMIT, NOW, WINDOW_MS, 50]);
  });

  it('preserves previous-window weighting in the atomic check', async () => {
    // Previous bucket 200 at 50% through the window weighs 100.
    fake.store.set(PREVIOUS_BUCKET, 200);

    const denied = await checkRateLimit(KEY, LIMIT, WINDOW_MS, 501);
    expect(denied.allowed).toBe(false);
    expect(fake.store.has(CURRENT_BUCKET)).toBe(false);

    const fits = await checkRateLimit(KEY, LIMIT, WINDOW_MS, 500);
    expect(fits).toEqual({ allowed: true, remaining: 0, retryAfterSeconds: 0 });
    expect(fake.store.get(CURRENT_BUCKET)).toBe(500);
  });

  it('keeps cost-1 production checks on the Ratelimit class, unchanged', async () => {
    const result = await checkRateLimit(KEY, 30, WINDOW_MS, 1);
    expect(result).toEqual({
      allowed: true,
      remaining: 29,
      retryAfterSeconds: 0,
    });
    expect(fake.ratelimitCalls).toEqual([
      { identifier: KEY, options: { rate: 1 } },
    ]);
    expect(fake.evalCalls).toEqual([]);
  });

  it('fails closed when Redis errors on a weighted check', async () => {
    fake.state.evalError = new Error('redis unreachable');
    const result = await checkRateLimit(KEY, LIMIT, WINDOW_MS, 50);
    expect(result).toEqual({
      allowed: false,
      remaining: 0,
      retryAfterSeconds: 60,
    });
  });

  it('pins the Lua deny check to include the increment, before any INCRBY', () => {
    const denyCheck = weightedScript.indexOf(
      'requestsInPreviousWindow + requestsInCurrentWindow + incrementBy > tokens'
    );
    const increment = weightedScript.indexOf('INCRBY');
    expect(denyCheck).toBeGreaterThan(-1);
    expect(increment).toBeGreaterThan(denyCheck);
    // Bucket TTL behaviour preserved from upstream.
    expect(weightedScript).toContain('PEXPIRE');
    expect(weightedScript).toContain('window * 2 + 1000');
  });
});
