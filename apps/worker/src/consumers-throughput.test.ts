/**
 * Spec 354 — publish consumer throughput fixture (1M posts/day,
 * publishing stage 1).
 *
 * Drives the REAL `handlePublishBatch` consumer through a
 * Cloudflare-shaped dispatcher (batch size x max_concurrency workers
 * per lane) with a fake DB and a stub publisher — Graph is stubbed,
 * no real post is published, Team X data is untouched.
 *
 * Mix: Team X active-slot allocation measured read-only 2026-12-20
 * (carousel 40.5% / reel 39.5% / image 20.0%; slot mix, not
 * published-item mix — the best current evidence, labelled as such).
 * Lane split by contracts routing: fast (image+carousel) 60.5%,
 * heavy (reel) 39.5%.
 *
 * Latencies are ASSUMED (no live per-type duration exists;
 * publish_logs.duration_ms is written NULL): Graph image 2.0 s,
 * carousel 5.0 s (parallel uploads ~3 s + feed ~2 s), reel 18.0 s
 * (start 1 + upload 15 + finish 2); one sequential DB round trip
 * 50 ms. Spec 355 collapsed the publish path to 4 DB calls for
 * every type (context + attempt acquire + persist post id + settle
 * wrapper; heartbeat amortised), from 9/10/9. Service times incl.
 * DB calls: 2.20 s / 5.20 s / 18.20 s. First comment / AI label
 * excluded; sensitivity in spec.
 *
 * Time is compressed 50:1 uniformly (every latency /50), so the
 * equivalent publishes/minute = measured rate / 50. Lane rates are
 * taken over the steady-state window (20%..80% of that lane's
 * publisher completions) to exclude ramp-up and drain-tail
 * quantization; the sustained mix rate is the binding lane's rate
 * divided by its mix share (lanes drain independently, so a raw
 * all-completions rate would overstate sustained throughput).
 *
 * The sizing under test is parsed from apps/worker/wrangler.toml:
 * reverting publish-heavy max_concurrency to 10 fails this test
 * (negative control). The old sizing is also run through the same
 * fixture and must measure below 700/min on the mix.
 */
import { readFileSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';
import { InternalError } from '@fbuploadpro/contracts';
import { handlePublishBatch } from './consumers.js';
import {
  makePublishFixture,
  type FixtureKind,
  type PublishFixture,
} from '../load-harness/publish-fixture.js';

const COMPRESSION = 50;
const TARGET_PER_MINUTE = 700;

/** Assumed Graph latency (ms, uncompressed) per post type. */
const GRAPH_LATENCY_MS: Record<FixtureKind, number> = {
  image: 2_000,
  carousel: 5_000,
  reel: 18_000,
};
/** Assumed latency of one sequential DB round trip (ms, uncompressed). */
const DB_LATENCY_MS = 50;

interface LaneConfig {
  batchSize: number;
  concurrency: number;
}
interface ConsumerConfig {
  fast: LaneConfig;
  heavy: LaneConfig;
}

/** The pre-354 sizing, for the old-vs-new comparison. */
const OLD_CONFIG: ConsumerConfig = {
  fast: { batchSize: 10, concurrency: 20 },
  heavy: { batchSize: 5, concurrency: 10 },
};

function parseWranglerConsumerConfig(): ConsumerConfig {
  const toml = readFileSync(new URL('../wrangler.toml', import.meta.url), 'utf8');
  const blocks = toml.split('[[queues.consumers]]').slice(1);
  const byQueue = new Map<string, LaneConfig>();
  for (const block of blocks) {
    const queue = /queue\s*=\s*"([^"]+)"/.exec(block)?.[1];
    const batchSize = /max_batch_size\s*=\s*(\d+)/.exec(block)?.[1];
    const concurrency = /max_concurrency\s*=\s*(\d+)/.exec(block)?.[1];
    if (queue && batchSize && concurrency) {
      byQueue.set(queue, {
        batchSize: Number(batchSize),
        concurrency: Number(concurrency),
      });
    }
  }
  const fast = byQueue.get('publish-fast');
  const heavy = byQueue.get('publish-heavy');
  if (!fast || !heavy) {
    throw new InternalError('wrangler.toml publish consumer config not found');
  }
  return { fast, heavy };
}

async function makeFixture(): Promise<PublishFixture> {
  return makePublishFixture({
    dbLatencyMs: DB_LATENCY_MS / COMPRESSION,
    graphLatencyMs: {
      image: GRAPH_LATENCY_MS.image / COMPRESSION,
      carousel: GRAPH_LATENCY_MS.carousel / COMPRESSION,
      reel: GRAPH_LATENCY_MS.reel / COMPRESSION,
    },
  });
}

/** Cloudflare-shaped dispatch: `concurrency` workers per lane, each
 * pulling batches of `batchSize` until the lane queue is empty. */
async function dispatchLane(
  fixture: PublishFixture,
  lane: 'publish-fast' | 'publish-heavy',
  config: LaneConfig,
  messages: Array<ReturnType<PublishFixture['makeMessage']>>
): Promise<void> {
  const queue = [...messages];
  const workers = Array.from({ length: config.concurrency }, async () => {
    for (;;) {
      const batchMessages = queue.splice(0, config.batchSize);
      if (batchMessages.length === 0) return;
      await handlePublishBatch(
        { queue: lane, messages: batchMessages } as never,
        {
          db: fixture.db,
          registry: fixture.registry as never,
          masterKey: fixture.masterKey,
          env: {},
        }
      );
    }
  });
  await Promise.all(workers);
}

/** Equivalent publishes/minute for one lane over its 20%..80%
 * completion window. */
function laneRatePerMinute(
  fixture: PublishFixture,
  kinds: FixtureKind[]
): number {
  const times = fixture.publishCompletions
    .filter((c) => kinds.includes(c.kind as FixtureKind))
    .map((c) => c.at)
    .sort((a, b) => a - b);
  const lo = times[Math.floor(times.length * 0.2)] as number;
  const hi = times[Math.floor(times.length * 0.8)] as number;
  const count = Math.floor(times.length * 0.8) - Math.floor(times.length * 0.2);
  const measuredPerMinute = count / ((hi - lo) / 60_000);
  return measuredPerMinute / COMPRESSION;
}

async function runMix(config: ConsumerConfig): Promise<{
  fixture: PublishFixture;
  ratePerMinute: number;
  fastRatePerMinute: number;
  heavyRatePerMinute: number;
}> {
  const fixture = await makeFixture();
  // 700 items at the Team X slot mix: image 140 (20%), carousel 284
  // (40.6%), reel 276 (39.4%).
  const fastMessages = [
    ...Array.from({ length: 140 }, () =>
      fixture.makeMessage(fixture.addItem('image'), 'publish-fast')
    ),
    ...Array.from({ length: 284 }, () =>
      fixture.makeMessage(fixture.addItem('carousel'), 'publish-fast')
    ),
  ];
  const heavyMessages = Array.from({ length: 276 }, () =>
    fixture.makeMessage(fixture.addItem('reel'), 'publish-heavy')
  );
  await Promise.all([
    dispatchLane(fixture, 'publish-fast', config.fast, fastMessages),
    dispatchLane(fixture, 'publish-heavy', config.heavy, heavyMessages),
  ]);
  const fastRatePerMinute = laneRatePerMinute(fixture, ['image', 'carousel']);
  const heavyRatePerMinute = laneRatePerMinute(fixture, ['reel']);
  // Sustained mix rate: the binding lane divided by its share of the
  // 700-item mix (fast 424/700, heavy 276/700).
  const ratePerMinute = Math.min(
    fastRatePerMinute / (424 / 700),
    heavyRatePerMinute / (276 / 700)
  );
  return { fixture, ratePerMinute, fastRatePerMinute, heavyRatePerMinute };
}

describe('spec 354 publish consumer throughput', () => {
  it(
    'old sizing (heavy 5x10) cannot sustain 700/min on the Team X mix',
    async () => {
      vi.spyOn(console, 'info').mockImplementation(() => {});
      const { fixture, ratePerMinute, fastRatePerMinute, heavyRatePerMinute } =
        await runMix(OLD_CONFIG);
      console.log(
        `[spec354] old sizing mix rate=${ratePerMinute.toFixed(0)}/min ` +
          `fast=${fastRatePerMinute.toFixed(0)}/min heavy=${heavyRatePerMinute.toFixed(0)}/min ` +
          `dbCalls=${fixture.dbCalls()} for 700 items`
      );
      expect(fixture.publishCalls).toHaveLength(700);
      expect(ratePerMinute).toBeLessThan(TARGET_PER_MINUTE);
    },
    30_000
  );

  it(
    'wrangler.toml sizing sustains 700/min with headroom on the Team X mix',
    async () => {
      vi.spyOn(console, 'info').mockImplementation(() => {});
      const config = parseWranglerConsumerConfig();
      const { fixture, ratePerMinute, fastRatePerMinute, heavyRatePerMinute } =
        await runMix(config);
      const dbCallsPerItem = fixture.dbCalls() / 700;
      console.log(
        `[spec354] wrangler sizing fast=${config.fast.batchSize}x${config.fast.concurrency} ` +
          `heavy=${config.heavy.batchSize}x${config.heavy.concurrency} ` +
          `mix rate=${ratePerMinute.toFixed(0)}/min fast=${fastRatePerMinute.toFixed(0)}/min ` +
          `heavy=${heavyRatePerMinute.toFixed(0)}/min dbCalls/item=${dbCallsPerItem.toFixed(1)}`
      );
      // Spec 355: collapsed publish path — 4 DB calls/item plus
      // amortised heartbeat (was 9.5). Reverting the collapse fails
      // this assertion (negative control).
      expect(dbCallsPerItem).toBeLessThanOrEqual(4.2);
      expect(fixture.publishCalls).toHaveLength(700);
      // Exactly one publish per item at the raised concurrency.
      expect(new Set(fixture.publishCalls.map((c) => c.itemId)).size).toBe(700);
      expect(ratePerMinute).toBeGreaterThanOrEqual(TARGET_PER_MINUTE);
      // Headroom: sized capacity should clear the target by >1.5x on
      // the stated assumptions, not scrape past it.
      expect(ratePerMinute).toBeGreaterThan(TARGET_PER_MINUTE * 1.5);
    },
    30_000
  );

  it(
    'per-type service time through the real consumer supports the lane arithmetic',
    async () => {
      vi.spyOn(console, 'info').mockImplementation(() => {});
      const config = parseWranglerConsumerConfig();
      const inFlight: Record<FixtureKind, number> = {
        image: config.fast.batchSize * config.fast.concurrency,
        carousel: config.fast.batchSize * config.fast.concurrency,
        reel: config.heavy.batchSize * config.heavy.concurrency,
      };
      for (const kind of ['image', 'carousel', 'reel'] as const) {
        const fixture = await makeFixture();
        const lane = kind === 'reel' ? 'publish-heavy' : 'publish-fast';
        const startedAt = Date.now();
        await handlePublishBatch(
          {
            queue: lane,
            messages: [fixture.makeMessage(fixture.addItem(kind), lane)],
          } as never,
          {
            db: fixture.db,
            registry: fixture.registry as never,
            masterKey: fixture.masterKey,
            env: {},
          }
        );
        const serviceSeconds = ((Date.now() - startedAt) * COMPRESSION) / 1000;
        const capacityPerMinute = (inFlight[kind] / serviceSeconds) * 60;
        console.log(
          `[spec354] ${kind} service=${serviceSeconds.toFixed(2)}s ` +
            `inFlight=${inFlight[kind]} capacity=${capacityPerMinute.toFixed(0)}/min`
        );
        // Lane capacity for a single type must clear that type's share
        // of the 700/min target (image 140, carousel 284, reel 276).
        const share = kind === 'image' ? 140 : kind === 'carousel' ? 284 : 276;
        expect(capacityPerMinute).toBeGreaterThan(share);
      }
    },
    30_000
  );
});
