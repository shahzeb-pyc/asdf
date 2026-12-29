/**
 * Spec 358 (publishing stage 3, media path cost): per-type service
 * decomposition through the REAL publisher + client against the
 * media fixture's stubbed Graph, the post-publish tail overlap, and
 * the sensitivity arithmetic that decides whether 700 publishes/min
 * holds at current lane sizing.
 *
 * Every latency below is a labelled ASSUMPTION (scaled down ~100x
 * for test speed; ratios are what the assertions use). No live
 * per-type duration existed before spec 358 — duration_ms recording
 * is what makes the live number exist. Graph stubbed throughout;
 * no real post.
 */
import { describe, expect, it } from 'vitest';
import {
  makeMediaFixture,
  mediaItem,
  MEDIA_DESTINATION,
  MEDIA_TOKENS,
  type MediaLatencies,
} from '../../load-harness/media-fixture.js';

// Assumed Graph latencies, ~100x compressed: reel file_url ingest
// dominates (stage 1 assumed ~18s reel service, mostly ingest wait);
// tail calls 1s each at full scale.
const LAT: MediaLatencies = {
  reelStartMs: 10,
  reelFileUrlMs: 160,
  reelFinishMs: 10,
  carouselPhotoMs: 40,
  carouselFeedMs: 10,
  photoMs: 20,
  aiLabelMs: 50,
  firstCommentMs: 50,
};

async function timedPublish(
  format: 'reel' | 'carousel' | 'image',
  itemOptions?: Parameters<typeof mediaItem>[1],
  fixtureOptions?: Parameters<typeof makeMediaFixture>[1]
) {
  const fixture = makeMediaFixture(LAT, fixtureOptions);
  const startedAt = performance.now();
  const outcome = await fixture.publisher.publish(
    mediaItem(format, itemOptions),
    MEDIA_DESTINATION,
    MEDIA_TOKENS
  );
  return { fixture, outcome, elapsedMs: performance.now() - startedAt };
}

describe('spec 358 media path service decomposition', () => {
  it('reel service is start + file_url ingest wait + finish, sequential', async () => {
    const { fixture, outcome, elapsedMs } = await timedPublish('reel');
    expect(outcome.status).toBe('published');
    expect(fixture.calls.map((c) => c.route)).toEqual([
      'reel-start',
      'reel-file-url',
      'reel-finish',
    ]);
    // Sequential sum of the three assumed latencies (180ms), with
    // generous CI scheduling slack (upper bounds widened after two
    // coverage-run flakes at 264/283ms; shape is proven by the call
    // order + lower bound, not the ceiling); the ingest wait is
    // ~89% of service time and
    // is Meta-side — worker code cannot shorten it.
    expect(elapsedMs).toBeGreaterThanOrEqual(170);
    expect(elapsedMs).toBeLessThan(400);
  });

  it('carousel photo uploads run in parallel; service is slowest photo + feed', async () => {
    const { fixture, outcome, elapsedMs } = await timedPublish('carousel', {
      photoCount: 5,
    });
    expect(outcome.status).toBe('published');
    const photos = fixture.calls.filter((c) => c.route === 'carousel-photo');
    expect(photos).toHaveLength(5);
    // All five uploads in flight at once (bounded by the 10-photo
    // cap), not one-by-one: peak concurrency proves no serialisation.
    expect(fixture.peakConcurrent()).toBeGreaterThanOrEqual(5);
    // Parallel shape: ~40ms uploads + 10ms feed, far under the
    // 5x40+10=210ms a sequential upload loop would cost.
    expect(elapsedMs).toBeLessThan(170);
  });

  it('AI label and first comment overlap instead of stacking on the tail', async () => {
    // Image, not reel: since spec 363 a reel's label rides the finish
    // call and never reaches the tail; the label EDIT (image/carousel/
    // feed video) is what must overlap the first comment.
    const both = await timedPublish('image', {
      aiLabel: true,
      firstComment: true,
    });
    expect(both.outcome.status).toBe('published');
    expect(both.outcome.externalCommentId).toBe('comment_1');
    const tail = both.fixture.calls.filter(
      (c) => c.route === 'ai-label' || c.route === 'first-comment'
    );
    expect(tail).toHaveLength(2);
    // Overlap: the later tail call starts before the earlier ends.
    const [first, second] = [...tail].sort((a, b) => a.startedAt - b.startedAt);
    expect(second.startedAt).toBeLessThan(first.endedAt);
    // Photo 20ms + max(label, comment) 50ms = ~70ms (ceiling has
    // CI slack; the overlap assertion above is what fails if the
    // tail is serialised again).
    expect(both.elapsedMs).toBeLessThan(340);
  });

  it('tail failures stay best-effort warnings when both run concurrently', async () => {
    const { outcome } = await timedPublish(
      'image',
      { aiLabel: true, firstComment: true },
      { aiLabelFails: true, firstCommentFails: true }
    );
    expect(outcome.status).toBe('published');
    expect(outcome.externalPostId).toBe('post_photo_1');
    expect(outcome.commentWarning).toContain('AI content label');
    expect(outcome.commentWarning).toContain('first comment failed');
    expect(outcome.detail).toMatchObject({
      aiLabel: { attempted: true, applied: false },
    });
  });

  it('label-only and comment-only publishes are unchanged in shape', async () => {
    const labelOnly = await timedPublish('image', { aiLabel: true });
    expect(labelOnly.outcome.status).toBe('published');
    expect(labelOnly.fixture.calls.map((c) => c.route)).toEqual([
      'photo',
      'ai-label',
    ]);
    const commentOnly = await timedPublish('image', { firstComment: true });
    expect(commentOnly.outcome.status).toBe('published');
    expect(commentOnly.fixture.calls.map((c) => c.route)).toEqual([
      'photo',
      'first-comment',
    ]);
  });
});

describe('spec 358 sensitivity arithmetic (current sizing, Team X slot mix)', () => {
  // In-flight ceilings from spec 354 sizing (wrangler.toml):
  // fast 10x20=200, heavy 5x40=200. Mix: carousel 40.5% / reel
  // 39.5% / image 20.0% slot allocation (video/story are heavy-lane
  // and absent from this mix — a real mix carrying them lowers the
  // heavy ceiling further).
  const HEAVY_IN_FLIGHT = 200;
  const FAST_IN_FLIGHT = 200;
  const REEL_SHARE = 0.395;
  const FAST_SHARE = 0.605;
  const TARGET_PER_MIN = 700;

  function mixCapacityPerMin(reelServiceSec: number): number {
    const reelPerMin = (HEAVY_IN_FLIGHT / reelServiceSec) * 60;
    return reelPerMin / REEL_SHARE;
  }

  it('mean reel service ceiling for 700/min is ~43.4s', () => {
    const ceilingSec =
      (HEAVY_IN_FLIGHT / (REEL_SHARE * TARGET_PER_MIN)) * 60;
    expect(ceilingSec).toBeGreaterThan(43);
    expect(ceilingSec).toBeLessThan(44);
    expect(mixCapacityPerMin(ceilingSec)).toBeCloseTo(TARGET_PER_MIN, 0);
  });

  it('45s mean reel service caps the mix below target (~676/min)', () => {
    expect(mixCapacityPerMin(45)).toBeLessThan(TARGET_PER_MIN);
    expect(mixCapacityPerMin(45)).toBeGreaterThan(660);
  });

  it('assumed 18.45s reel service clears target with headroom', () => {
    expect(mixCapacityPerMin(18.45)).toBeGreaterThan(1600);
  });

  it('fast lane does not bind at assumed carousel/image service', () => {
    // Weighted fast service: (0.405x5.5 + 0.20x2.45) / 0.605 ~= 4.49s.
    const weightedFastSec = (0.405 * 5.5 + 0.2 * 2.45) / FAST_SHARE;
    const fastMixCapacity =
      ((FAST_IN_FLIGHT / weightedFastSec) * 60) / FAST_SHARE;
    expect(fastMixCapacity).toBeGreaterThan(4000);
  });
});
