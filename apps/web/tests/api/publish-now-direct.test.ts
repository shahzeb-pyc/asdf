import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

import { POST } from '@/app/api/tenant/[subdomain]/publishing/publish-now/route';

/**
 * Publish Now direct-publish route (PR #33), tested with mocked
 * session, Supabase reads, and Facebook Graph responses — no real
 * token, database, or Facebook call. Covers: sequential fan-out
 * that continues after a failure, the restriction reason mapping
 * (code 1 / subcode 2424009), the publish-rights pre-check, the
 * first-comment warning that never fails a published row, and the
 * plain-language validation messages (never a bare INVALID_REQUEST).
 */

vi.mock('@/lib/connect/session', () => ({
  resolveSocialRouteContext: vi.fn(async () => ({
    session: { userId: 'user-1' },
    workspaceId: 'ws-1',
  })),
}));

const idempotencyStore = new Map<string, { status: number; body: unknown }>();
vi.mock('@/lib/publishing/idempotency', () => ({
  parseIdempotencyKeyHeader: (headers: { get(name: string): string | null }) => {
    const raw = headers.get('Idempotency-Key');
    return raw ? { key: raw, invalid: false } : { key: null, invalid: false };
  },
  lookupIdempotencyResult: async (
    _client: unknown,
    scope: { key: string }
  ) => idempotencyStore.get(scope.key) ?? null,
  claimIdempotencyResult: async () => 'claimed',
  completeIdempotencyResult: async (
    _client: unknown,
    scope: { key: string },
    result: { status: number; body: unknown }
  ) => {
    idempotencyStore.set(scope.key, result);
    return true;
  },
  storeIdempotencyResult: async (
    _client: unknown,
    scope: { key: string },
    result: { status: number; body: unknown }
  ) => {
    idempotencyStore.set(scope.key, result);
  },
  updateIdempotencyResult: async (
    _client: unknown,
    scope: { key: string },
    result: { status: number; body: unknown }
  ) => {
    idempotencyStore.set(scope.key, result);
  },
  releaseIdempotencyClaim: async () => undefined,
}));

vi.mock('@/lib/server-analytics', () => ({
  logServerError: vi.fn(),
  trackServerEvent: vi.fn(),
}));

let publicBase: string | null = null;

vi.mock('@/lib/storage', () => ({
  getPublicBaseUrl: () => publicBase,
  // Mirrors the real helper in storage.ts (spec 257).
  encodeStorageKey: (key: string) =>
    key
      .split('/')
      .map((segment) => encodeURIComponent(segment))
      .join('/'),
  // Post-owned keys resolve to media.example.com so the fetch
  // mock below serves their bytes, exactly as the shared public
  // base would in production. Mirrors the real provider (spec 257):
  // the filename segment is percent-encoded.
  getStorageService: () => ({
    listObjects: async ({ prefix }: { prefix: string }) =>
      existingStorageKeys.has(prefix) ? [{ key: prefix }] : [],
    getPublicUrl: (key: string) =>
      `https://media.example.com/${encodeURIComponent(key.split('/').pop() ?? '')}`,
    deleteObject: async (key: string) => {
      deletedStorageKeys.push(key);
      existingStorageKeys.delete(key);
    },
  }),
}));

vi.mock('@fbuploadpro/contracts', async (importOriginal) => {
  const actual = await importOriginal<
    typeof import('@fbuploadpro/contracts')
  >();
  return {
    ...actual,
    decryptToken: async () => 'acct-token',
    getTokenEncryptionKey: () => 'test-key',
  };
});

type GraphPage = {
  id: string;
  name: string;
  tasks: string[];
  access_token: string;
};

let graphPages: GraphPage[] = [];
let feedFailures: Record<
  string,
  { code: number; error_subcode: number } | undefined
> = {};
let commentShouldFail = false;
let permissionsResponse: {
  data: Array<{ permission: string; status: string }>;
} = { data: [] };
let mediaRow: { id: string; media_type: string; url: string } | null = {
  id: '22222222-2222-4222-a222-222222222222',
  media_type: 'image',
  url: 'https://media.example.com/photo.jpg',
};
let mediaFetchShouldFail = false;
let headShouldFail = false;
let existingStorageKeys = new Set<string>();
let deletedStorageKeys: string[] = [];
let videoBodies: Array<Record<string, unknown>> = [];
let photoUploadFailures = new Set<string>();
let mediaFetchFailures = new Set<string>();
let aiLabelShouldFail = false;
let aiLabelCalls = 0;
let feedBodies: Array<Record<string, unknown>> = [];
let feedCallCount = 0;

function graphResponse(ok: boolean, status: number, data: unknown) {
  return {
    ok,
    status,
    json: async () => data,
  } as unknown as Response;
}

/**
 * Subscription fixtures for the publish-now plan gate (added
 * with the subscription feature): the route's plan-only gate
 * (assertPaidPlan) still queries the entitlement — an active paid
 * period — before any Facebook call. Publish Now is unlimited
 * (owner decision 2026-10-31): it writes no usage rows and has no
 * per-page cap, so the fake client must answer the entitlement
 * queries the gate makes. Without these, the gate's query chain
 * (.is/.lte/.gt/.order/.limit/.neq) hits a builder that has none
 * of them and every publish-now test fails before Facebook is
 * called.
 */
type SupabaseChain = {
  select: () => SupabaseChain;
  eq: () => SupabaseChain;
  is: () => SupabaseChain;
  lte: () => SupabaseChain;
  gt: () => SupabaseChain;
  neq: () => SupabaseChain;
  order: () => SupabaseChain;
  limit: () => SupabaseChain;
  insert: () => SupabaseChain;
  maybeSingle: () => Promise<unknown>;
  data?: unknown;
  count?: number;
  error?: unknown;
};

let periodRow: Record<string, unknown> = {};
let periodPresent = true;
const insertedTables: string[] = [];

function supabaseBuilder(table: string): SupabaseChain {
  const builder: SupabaseChain = {
    select: () => builder,
    eq: () => builder,
    is: () => builder,
    lte: () => builder,
    gt: () => builder,
    neq: () => builder,
    order: () => builder,
    limit: () => builder,
    insert: () => {
      insertedTables.push(table);
      return builder;
    },
    maybeSingle: async () => {
      if (table === 'media_items') {
        return { data: mediaRow, error: null };
      }
      return {
        data: { encrypted_access_token: 'enc-token' },
        error: null,
      };
    },
  };
  if (table === 'subscription_periods') {
    builder.data = periodPresent ? [periodRow] : [];
    builder.error = null;
  }
  if (table === 'subscription_usage') {
    builder.data = [];
    builder.count = 0;
    builder.error = null;
  }
  return builder;
}

vi.mock('@/lib/auth/clients', () => ({
  getSupabaseAdminClient: () => ({
    from: (table: string) => supabaseBuilder(table),
  }),
}));

beforeEach(() => {
  graphPages = [
    {
      id: '111',
      name: 'Page One',
      tasks: ['CREATE_CONTENT'],
      access_token: 'page-token-1',
    },
    {
      id: '222',
      name: 'Page Two',
      tasks: ['CREATE_CONTENT'],
      access_token: 'page-token-2',
    },
  ];
  feedFailures = {};
  commentShouldFail = false;
  permissionsResponse = { data: [] };
  mediaRow = {
    id: '22222222-2222-4222-a222-222222222222',
    media_type: 'image',
    url: 'https://media.example.com/photo.jpg',
  };
  mediaFetchShouldFail = false;
  headShouldFail = false;
  publicBase = null;
  videoBodies = [];
  photoUploadFailures = new Set();
  mediaFetchFailures = new Set();
  aiLabelShouldFail = false;
  aiLabelCalls = 0;
  feedBodies = [];
  feedCallCount = 0;
  idempotencyStore.clear();
  periodRow = {
    id: 'period-1',
    user_id: 'user-1',
    facebook_count: 10,
    instagram_count: 10,
    threads_count: 10,
    x_count: 10,
    tiktok_count: 10,
    youtube_count: 10,
    starts_at: '2020-01-01T00:00:00.000Z',
    ends_at: '2099-01-01T00:00:00.000Z',
    superseded_at: null,
  };
  periodPresent = true;
  insertedTables.length = 0;
  existingStorageKeys = new Set([
    POST_OWNED_PHOTO_KEY,
    POST_OWNED_CLIP_KEY,
    POST_OWNED_STAGED_KEY,
  ]);
  deletedStorageKeys = [];

  vi.stubGlobal(
    'fetch',
    async (
      input: unknown,
      init?: { method?: string; body?: unknown }
    ) => {
      const url = String(input);
      if (url.includes('/me/accounts')) {
        return graphResponse(true, 200, { data: graphPages });
      }
      if (url.includes('/me/permissions')) {
        return graphResponse(true, 200, permissionsResponse);
      }
      if (url.includes('/comments')) {
        if (commentShouldFail) {
          return graphResponse(false, 400, {
            error: { message: 'Comment failed', code: 1 },
          });
        }
        return graphResponse(true, 200, { id: 'comment-1' });
      }
      if (url.includes('media.example.com')) {
        if (init?.method === 'HEAD') {
          return headShouldFail
            ? graphResponse(false, 404, {})
            : graphResponse(true, 200, {});
        }
        const mediaName = decodeURIComponent(url.split('/').pop() ?? '');
        if (mediaFetchShouldFail || mediaFetchFailures.has(mediaName)) {
          return {
            ok: false,
            status: 404,
            body: null,
            headers: new Headers(),
            arrayBuffer: async () => new ArrayBuffer(0),
            json: async () => ({}),
          } as unknown as Response;
        }
        return {
          ok: true,
          status: 200,
          body: {},
          headers: new Headers({
            'content-length': String(mediaName.length),
            'content-type': 'image/jpeg',
          }),
          arrayBuffer: async () =>
            new TextEncoder().encode(mediaName).buffer as ArrayBuffer,
          json: async () => ({}),
        } as unknown as Response;
      }
      if (url.includes('rupload.example.com')) {
        return graphResponse(true, 200, {});
      }
      if (url.includes('graph.facebook.com/v27.0/')) {
        aiLabelCalls++;
        if (aiLabelShouldFail) {
          return graphResponse(false, 400, {
            error: { message: 'Label rejected', code: 100 },
          });
        }
        return graphResponse(true, 200, { success: true });
      }
      const photosMatch = url.match(/\/(\d+)\/photos$/);
      if (photosMatch) {
        const form = init?.body as FormData | undefined;
        const source = (form?.get('source') ?? null) as Blob | null;
        const uploadedName = source ? await source.text() : '';
        if (photoUploadFailures.has(uploadedName)) {
          return graphResponse(false, 400, {
            error: { message: 'Photo rejected', code: 100 },
          });
        }
        return graphResponse(true, 200, {
          id: `media-${uploadedName}`,
          post_id: `photo-post-${photosMatch[1]}`,
        });
      }
      const videosMatch = url.match(/\/(\d+)\/videos$/);
      if (videosMatch) {
        if (typeof init?.body === 'string') {
          videoBodies.push(JSON.parse(init.body) as Record<string, unknown>);
        }
        return graphResponse(true, 200, { id: `video-post-${videosMatch[1]}` });
      }
      if (url.includes('/video_reels')) {
        const bodyText =
          typeof init?.body === 'string' ? init.body : '{}';
        const parsedBody = JSON.parse(bodyText) as {
          upload_phase?: string;
        };
        if (parsedBody.upload_phase === 'start') {
          return graphResponse(true, 200, {
            video_id: 'vid-1',
            upload_url: 'https://rupload.example.com/up',
          });
        }
        return graphResponse(true, 200, { post_id: 'reel-post-111' });
      }
      const feedMatch = url.match(/\/(\d+)\/feed$/);
      if (feedMatch) {
        feedCallCount++;
        if (typeof init?.body === 'string') {
          feedBodies.push(JSON.parse(init.body) as Record<string, unknown>);
        }
        const failure = feedFailures[feedMatch[1]];
        if (failure) {
          return graphResponse(false, 400, {
            error: {
              message: 'An unknown error occurred',
              code: failure.code,
              error_subcode: failure.error_subcode,
              fbtrace_id: 'trace-1',
            },
          });
        }
        return graphResponse(true, 200, { id: `post-${feedMatch[1]}` });
      }
      return graphResponse(false, 404, {});
    }
  );
});

const ACCOUNT_ID = '11111111-1111-4111-a111-111111111111';

const POST_OWNED_PHOTO_KEY =
  'users/user-1/post-media/aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaaa/photo.jpg';
const POST_OWNED_CLIP_KEY =
  'users/user-1/post-media/bbbbbbbb-bbbb-4bbb-bbbb-bbbbbbbbbbbb/clip.mp4';
const POST_OWNED_STAGED_KEY =
  'users/user-1/post-staging/cccccccc-cccc-4ccc-cccc-cccccccccccc/photo.jpg';

function postOwnedMedia(key: string, mediaType: 'image' | 'video') {
  return {
    source: 'post-owned' as const,
    mediaId: null,
    tempKey: null,
    postOwnedKey: key,
    url: `https://media.example.com/${key.split('/').pop()}`,
    mediaType,
    aspectRatio: null,
    width: null,
    height: null,
    name: key.split('/').pop()!,
  };
}

function target(fbPageId: string, pageName: string) {
  return { accountId: ACCOUNT_ID, fbPageId, pageName };
}

async function callPost(
  body: unknown,
  extraHeaders: Record<string, string> = {}
) {
  const request = new NextRequest(
    'http://localhost/api/tenant/acme/publishing/publish-now',
    {
      method: 'POST',
      body: JSON.stringify(body),
      headers: { 'content-type': 'application/json', ...extraHeaders },
    }
  );
  const response = await POST(request, {
    params: Promise.resolve({ subdomain: 'acme' }),
  });
  return { status: response.status, body: await response.json() };
}

describe('POST publish-now', () => {
  it('publishes a text post to both pages with a first comment on each', async () => {
    const { status, body } = await callPost({
      caption: 'Hello',
      postType: 'text',
      firstComment: 'Nice!',
      targets: [target('111', 'Page One'), target('222', 'Page Two')],
      media: null,
    });
    expect(status).toBe(200);
    expect(body.results).toHaveLength(2);
    expect(body.results[0]).toMatchObject({
      status: 'published',
      postId: 'post-111',
      firstCommentFailed: null,
    });
    expect(body.results[1]).toMatchObject({
      status: 'published',
      postId: 'post-222',
      firstCommentFailed: null,
    });
  });

  it('publishes even with zero bought pages and writes no usage row (Publish Now is uncapped)', async () => {
    periodRow = { ...periodRow, facebook_count: 0 };
    const { status, body } = await callPost({
      caption: 'Hello',
      postType: 'text',
      targets: [target('111', 'Page One'), target('222', 'Page Two')],
      media: null,
    });
    expect(status).toBe(200);
    expect(body.results).toHaveLength(2);
    expect(body.results[0].status).toBe('published');
    expect(body.results[1].status).toBe('published');
    expect(insertedTables).not.toContain('subscription_usage');
  });

  it('still refuses a user with no paid period', async () => {
    periodPresent = false;
    const { status, body } = await callPost({
      caption: 'Hello',
      postType: 'text',
      targets: [target('111', 'Page One')],
      media: null,
    });
    expect(status).toBe(403);
    expect(body.error).toBe('SUBSCRIPTION_REQUIRED');
  });

  it('continues to the next page when one fails, and maps the restriction', async () => {
    feedFailures = { '222': { code: 1, error_subcode: 2424009 } };
    const { status, body } = await callPost({
      caption: 'Hello',
      postType: 'text',
      targets: [target('111', 'Page One'), target('222', 'Page Two')],
      media: null,
    });
    expect(status).toBe(200);
    expect(body.results[0].status).toBe('published');
    expect(body.results[1]).toMatchObject({
      status: 'failed',
      graphCode: 1,
      graphSubcode: 2424009,
      step: 'feed',
      httpStatus: 400,
    });
    expect(body.results[1].reason).toContain(
      'Facebook has restricted this account from posting'
    );
  });

  it('keeps a published row published when its first comment fails', async () => {
    commentShouldFail = true;
    const { status, body } = await callPost({
      caption: 'Hello',
      postType: 'text',
      firstComment: 'Nice!',
      targets: [target('111', 'Page One')],
      media: null,
    });
    expect(status).toBe(200);
    expect(body.results[0]).toMatchObject({
      status: 'published',
      postId: 'post-111',
      firstCommentFailed: true,
    });
    expect(body.results[0].firstCommentReason).toBeTruthy();
  });

  it('fails fast on the pre-check when the page role cannot create content', async () => {
    graphPages = [
      {
        id: '111',
        name: 'Page One',
        tasks: ['ANALYZE'],
        access_token: 'page-token-1',
      },
    ];
    const { status, body } = await callPost({
      caption: 'Hello',
      postType: 'text',
      targets: [target('111', 'Page One')],
      media: null,
    });
    expect(status).toBe(200);
    expect(body.results[0]).toMatchObject({
      status: 'failed',
      step: 'precheck',
    });
    expect(body.results[0].reason).toContain(
      'does not include creating content'
    );
  });

  it('returns plain-language validation messages, never a bare code', async () => {
    const empty = await callPost({
      caption: 'Hello',
      postType: 'text',
      targets: [],
      media: null,
    });
    expect(empty.status).toBe(400);
    expect(empty.body.message).toBe('Please select at least one page.');

    const blankText = await callPost({
      caption: '   ',
      postType: 'text',
      targets: [target('111', 'Page One')],
      media: null,
    });
    expect(blankText.status).toBe(400);
    expect(blankText.body.message).toBe('A text post needs text.');

    const imageWithoutMedia = await callPost({
      caption: 'Hello',
      postType: 'image',
      targets: [target('111', 'Page One')],
      media: null,
    });
    expect(imageWithoutMedia.status).toBe(400);
    expect(imageWithoutMedia.body.message).toBe(
      'This post type needs media.'
    );

    // A reel with media reaches the per-type limit check; without
    // media the earlier "needs media" check fires first.
    const longReel = await callPost({
      caption: 'x'.repeat(2201),
      postType: 'reel',
      targets: [target('111', 'Page One')],
      media: postOwnedMedia(POST_OWNED_CLIP_KEY, 'video'),
    });
    expect(longReel.status).toBe(400);
    expect(longReel.body.message).toBe(
      'Text exceeds the 2,200-character limit'
    );
  });

  it('publishes a photo from its post-owned copy and cleans the bytes up', async () => {
    const { status, body } = await callPost({
      caption: 'Hello',
      postType: 'image',
      targets: [target('111', 'Page One')],
      media: postOwnedMedia(POST_OWNED_PHOTO_KEY, 'image'),
    });
    expect(status).toBe(200);
    expect(body.results[0]).toMatchObject({
      status: 'published',
      postId: 'photo-post-111',
    });
    // Fully successful run: Facebook holds the post, so the
    // post-owned bytes are removed, never left lingering.
    expect(deletedStorageKeys).toContain(POST_OWNED_PHOTO_KEY);
  });

  it('keepMedia:true full success keeps post-owned bytes for later batches (spec 346)', async () => {
    // Non-final batch of a >50-page publish: deleting here would
    // make batch 2+ fail 400 "upload no longer available".
    const { status, body } = await callPost({
      caption: 'Hello',
      postType: 'image',
      keepMedia: true,
      targets: [target('111', 'Page One')],
      media: postOwnedMedia(POST_OWNED_PHOTO_KEY, 'image'),
    });
    expect(status).toBe(200);
    expect(body.results[0]).toMatchObject({
      status: 'published',
      postId: 'photo-post-111',
    });
    expect(deletedStorageKeys).not.toContain(POST_OWNED_PHOTO_KEY);
    expect(existingStorageKeys.has(POST_OWNED_PHOTO_KEY)).toBe(true);
  });

  it('keepMedia absent full success still deletes post-owned bytes (spec 346 final batch)', async () => {
    const { status, body } = await callPost({
      caption: 'Hello',
      postType: 'image',
      targets: [target('111', 'Page One'), target('222', 'Page Two')],
      media: postOwnedMedia(POST_OWNED_PHOTO_KEY, 'image'),
    });
    expect(status).toBe(200);
    expect(body.results.map((r: { status: string }) => r.status)).toEqual([
      'published',
      'published',
    ]);
    expect(deletedStorageKeys).toContain(POST_OWNED_PHOTO_KEY);
  });

  it('publishes a photo from staged bytes, not a library row', async () => {
    const { status, body } = await callPost({
      caption: 'Hello',
      postType: 'image',
      targets: [target('111', 'Page One')],
      media: postOwnedMedia(POST_OWNED_STAGED_KEY, 'image'),
    });
    expect(status).toBe(200);
    expect(body.results[0]).toMatchObject({
      status: 'published',
      postId: 'photo-post-111',
    });
    expect(deletedStorageKeys).toContain(POST_OWNED_STAGED_KEY);
  });

  it('fails a photo with a media-fetch step when its bytes cannot be fetched, and keeps the bytes for retry', async () => {
    mediaFetchShouldFail = true;
    const { status, body } = await callPost({
      caption: 'Hello',
      postType: 'image',
      targets: [target('111', 'Page One')],
      media: postOwnedMedia(POST_OWNED_PHOTO_KEY, 'image'),
    });
    expect(status).toBe(200);
    expect(body.results[0]).toMatchObject({
      status: 'failed',
      step: 'media-fetch',
    });
    // Failed run: the bytes stay so "Retry failed only" can reuse them.
    expect(deletedStorageKeys).not.toContain(POST_OWNED_PHOTO_KEY);
  });

  it('publishes a video after the reachability guard passes', async () => {
    const { status, body } = await callPost({
      caption: 'Hello',
      postType: 'video',
      targets: [target('111', 'Page One')],
      media: postOwnedMedia(POST_OWNED_CLIP_KEY, 'video'),
    });
    expect(status).toBe(200);
    expect(body.results[0]).toMatchObject({
      status: 'published',
      postId: 'video-post-111',
    });
  });

  it('publishes a temp video with a non-ASCII filename — file_url stays encoded (spec 257)', async () => {
    // Same failure shape as Instagram's: a Devanagari filename whose
    // public URL the old builder left raw, so Facebook could not
    // fetch the media from file_url.
    publicBase = 'https://media.example.com';
    const tempKey =
      'users/user-1/publish-now-temp/abc/कलयुग_का_महासंग्राम.mp4';
    const encodedUrl = `https://media.example.com/${tempKey
      .split('/')
      .map((segment) => encodeURIComponent(segment))
      .join('/')}`;
    const { status, body } = await callPost({
      caption: 'Hello',
      postType: 'video',
      targets: [target('111', 'Page One')],
      media: {
        source: 'temp',
        mediaId: null,
        tempKey,
        url: encodedUrl,
        mediaType: 'video',
        aspectRatio: null,
        width: null,
        height: null,
        name: 'कलयुग_का_महासंग्राम.mp4',
      },
    });
    expect(status).toBe(200);
    expect(body.results[0]).toMatchObject({
      status: 'published',
      postId: 'video-post-111',
    });
    expect(videoBodies[0]).toMatchObject({ file_url: encodedUrl });
  });

  it('sends an encoded file_url for a post-owned video with a non-ASCII filename (spec 257)', async () => {
    const key =
      'users/user-1/post-media/bbbbbbbb-bbbb-4bbb-bbbb-bbbbbbbbbbbb/कलयुग_का_महासंग्राम.mp4';
    existingStorageKeys.add(key);
    const { status, body } = await callPost({
      caption: 'Hello',
      postType: 'video',
      targets: [target('111', 'Page One')],
      media: postOwnedMedia(key, 'video'),
    });
    expect(status).toBe(200);
    expect(body.results[0]).toMatchObject({
      status: 'published',
      postId: 'video-post-111',
    });
    expect(videoBodies[0]).toMatchObject({
      file_url:
        'https://media.example.com/%E0%A4%95%E0%A4%B2%E0%A4%AF%E0%A5%81%E0%A4%97_%E0%A4%95%E0%A4%BE_%E0%A4%AE%E0%A4%B9%E0%A4%BE%E0%A4%B8%E0%A4%82%E0%A4%97%E0%A5%8D%E0%A4%B0%E0%A4%BE%E0%A4%AE.mp4',
    });
  });

  it('rejects a video outright when its URL is not reachable', async () => {
    headShouldFail = true;
    const { status, body } = await callPost({
      caption: 'Hello',
      postType: 'video',
      targets: [target('111', 'Page One')],
      media: postOwnedMedia(POST_OWNED_CLIP_KEY, 'video'),
    });
    expect(status).toBe(400);
    expect(body.message).toContain('Please re-attach the video');
  });

  it('publishes a reel through start, upload, and finish', async () => {
    const { status, body } = await callPost({
      caption: 'Hello',
      postType: 'reel',
      targets: [target('111', 'Page One')],
      media: postOwnedMedia(POST_OWNED_CLIP_KEY, 'video'),
    });
    expect(status).toBe(200);
    expect(body.results[0]).toMatchObject({
      status: 'published',
      postId: 'reel-post-111',
    });
  });

  it('fails fast on the pre-check when posting permission is declined', async () => {
    permissionsResponse = {
      data: [{ permission: 'pages_manage_posts', status: 'declined' }],
    };
    const { status, body } = await callPost({
      caption: 'Hello',
      postType: 'text',
      targets: [target('111', 'Page One')],
      media: null,
    });
    expect(status).toBe(200);
    expect(body.results[0]).toMatchObject({
      status: 'failed',
      step: 'precheck',
    });
    expect(body.results[0].reason).toContain(
      'has not allowed posting to pages'
    );
  });

  it('rejects a library media reference outright — the publish path never reads library rows', async () => {
    const { status, body } = await callPost({
      caption: 'Hello',
      postType: 'image',
      targets: [target('111', 'Page One')],
      media: {
        source: 'library',
        mediaId: '22222222-2222-4222-a222-222222222222',
        tempKey: null,
        url: 'https://media.example.com/photo.jpg',
        mediaType: 'image',
        aspectRatio: null,
        width: null,
        height: null,
        name: 'photo.jpg',
      },
    });
    expect(status).toBe(400);
    expect(body.message).toContain('pick it again');
  });

  it('rejects a post-owned key that no longer exists in storage', async () => {
    const { status, body } = await callPost({
      caption: 'Hello',
      postType: 'image',
      targets: [target('111', 'Page One')],
      media: postOwnedMedia(
        'users/user-1/post-media/dddddddd-dddd-4ddd-dddd-dddddddddddd/gone.jpg',
        'image'
      ),
    });
    expect(status).toBe(400);
    expect(body.message).toContain('no longer available');
  });

  it('rejects a post-owned key outside the caller’s own prefix', async () => {
    const { status, body } = await callPost({
      caption: 'Hello',
      postType: 'image',
      targets: [target('111', 'Page One')],
      media: postOwnedMedia(
        'users/user-2/post-media/eeeeeeee-eeee-4eee-eeee-eeeeeeeeeeee/photo.jpg',
        'image'
      ),
    });
    expect(status).toBe(400);
    expect(body.message).toContain('could not be verified');
  });

  it('rejects temp media whose key does not verify', async () => {
    const { status, body } = await callPost({
      caption: 'Hello',
      postType: 'image',
      targets: [target('111', 'Page One')],
      media: {
        source: 'temp',
        mediaId: null,
        tempKey: 'users/user-1/publish-now-temp/abc/photo.jpg',
        url: 'https://media.example.com/photo.jpg',
        mediaType: 'image',
        aspectRatio: null,
        width: null,
        height: null,
        name: 'photo.jpg',
      },
    });
    // The public-base mock returns null, so no temp URL can verify.
    expect(status).toBe(400);
    expect(body.message).toContain('could not be verified');
  });
});

describe('POST publish-now carousel (spec 328)', () => {
  const carouselKey = (name: string) =>
    `users/user-1/post-media/aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaaa/${name}`;
  function carouselBody(names: string[], overrides: Record<string, unknown> = {}) {
    for (const name of names) existingStorageKeys.add(carouselKey(name));
    return {
      caption: 'Carousel caption',
      postType: 'carousel',
      targets: [target('111', 'Page One')],
      media: null,
      mediaList: names.map((name) => postOwnedMedia(carouselKey(name), 'image')),
      ...overrides,
    };
  }

  it('publishes one feed post with attached_media in shown order and cleans all keys', async () => {
    const { status, body } = await callPost(
      carouselBody(['one.jpg', 'two.jpg', 'three.jpg'])
    );
    expect(status).toBe(200);
    expect(body.results[0]).toMatchObject({
      status: 'published',
      postId: 'post-111',
      publishedPhotoCount: 3,
      requestedPhotoCount: 3,
    });
    expect(feedBodies[0]).toEqual({
      message: 'Carousel caption',
      attached_media: [
        { media_fbid: 'media-one.jpg' },
        { media_fbid: 'media-two.jpg' },
        { media_fbid: 'media-three.jpg' },
      ],
    });
    expect(deletedStorageKeys).toEqual(
      expect.arrayContaining([
        carouselKey('one.jpg'),
        carouselKey('two.jpg'),
        carouselKey('three.jpg'),
      ])
    );
  });

  it('partial upload failure publishes survivors with warning counts and keeps bytes', async () => {
    photoUploadFailures = new Set(['two.jpg']);
    const { body } = await callPost(
      carouselBody(['one.jpg', 'two.jpg', 'three.jpg'], {
        targets: [target('111', 'Page One'), target('222', 'Page Two')],
      })
    );
    // Both pages partial-publish independently; neither blocks the other.
    for (const result of body.results) {
      expect(result).toMatchObject({
        status: 'published',
        publishedPhotoCount: 2,
        requestedPhotoCount: 3,
      });
    }
    expect(feedBodies[0]?.attached_media).toEqual([
      { media_fbid: 'media-one.jpg' },
      { media_fbid: 'media-three.jpg' },
    ]);
    // Any failure keeps bytes: a partial photo failure keeps the
    // whole key set, exactly like a failed page does.
    expect(deletedStorageKeys).not.toContain(carouselKey('one.jpg'));
    expect(deletedStorageKeys).not.toContain(carouselKey('two.jpg'));
  });

  it('publishes a single survivor as a one-photo post', async () => {
    photoUploadFailures = new Set(['two.jpg', 'three.jpg']);
    const { body } = await callPost(
      carouselBody(['one.jpg', 'two.jpg', 'three.jpg'])
    );
    expect(body.results[0]).toMatchObject({
      status: 'published',
      publishedPhotoCount: 1,
      requestedPhotoCount: 3,
    });
  });

  it('a photo whose bytes cannot be fetched counts as a failed photo, not a failed page', async () => {
    mediaFetchFailures = new Set(['two.jpg']);
    const { body } = await callPost(carouselBody(['one.jpg', 'two.jpg']));
    expect(body.results[0]).toMatchObject({
      status: 'published',
      publishedPhotoCount: 1,
      requestedPhotoCount: 2,
    });
  });

  it('fails the page with no feed call when zero photos survive', async () => {
    photoUploadFailures = new Set(['one.jpg', 'two.jpg']);
    const { body } = await callPost(carouselBody(['one.jpg', 'two.jpg']));
    expect(body.results[0]).toMatchObject({
      status: 'failed',
      step: 'photos',
      requestedPhotoCount: 2,
    });
    expect(feedCallCount).toBe(0);
    expect(deletedStorageKeys).not.toContain(carouselKey('one.jpg'));
  });

  it('restricted feed failure fails the page and is reported restricted', async () => {
    feedFailures = { '111': { code: 1, error_subcode: 1404078 } };
    const { body } = await callPost(carouselBody(['one.jpg', 'two.jpg']));
    expect(body.results[0]).toMatchObject({
      status: 'failed',
      graphCode: 1,
      graphSubcode: 1404078,
    });
    expect(body.results[0].reason).toContain('restricted');
    expect(feedCallCount).toBe(1);
  });

  it('first-comment failure on a carousel is a warning only', async () => {
    commentShouldFail = true;
    const { body } = await callPost(
      carouselBody(['one.jpg', 'two.jpg'], { firstComment: 'First!' })
    );
    expect(body.results[0]).toMatchObject({
      status: 'published',
      firstCommentFailed: true,
      publishedPhotoCount: 2,
    });
  });

  it('AI label failure warns and never republishes (carousel and image)', async () => {
    aiLabelShouldFail = true;
    const carousel = await callPost(
      carouselBody(['one.jpg', 'two.jpg'], { aiGeneratedLabel: true })
    );
    expect(carousel.body.results[0]).toMatchObject({
      status: 'published',
      aiLabelFailed: true,
    });
    expect(carousel.body.results[0].aiLabelReason).toContain('Label rejected');
    expect(feedCallCount).toBe(1);

    const image = await callPost({
      caption: 'Hello',
      postType: 'image',
      aiGeneratedLabel: true,
      targets: [target('111', 'Page One')],
      media: postOwnedMedia(POST_OWNED_PHOTO_KEY, 'image'),
    });
    expect(image.body.results[0]).toMatchObject({
      status: 'published',
      postId: 'photo-post-111',
      aiLabelFailed: true,
    });
    expect(aiLabelCalls).toBe(2);
  });

  it('AI label success leaves no warning', async () => {
    const { body } = await callPost(
      carouselBody(['one.jpg', 'two.jpg'], { aiGeneratedLabel: true })
    );
    expect(body.results[0]).toMatchObject({
      status: 'published',
      aiLabelFailed: null,
    });
    expect(aiLabelCalls).toBe(1);
  });

  it('validates every carousel item through per-media validation', async () => {
    const body = carouselBody(['one.jpg', 'two.jpg']);
    body.mediaList[1] = postOwnedMedia(
      'users/user-2/post-media/eeeeeeee-eeee-4eee-eeee-eeeeeeeeeeee/two.jpg',
      'image'
    );
    const { status, body: responseBody } = await callPost(body);
    expect(status).toBe(400);
    expect(responseBody.message).toContain('could not be verified');
    expect(feedCallCount).toBe(0);
  });

  it('idempotent replay returns the stored partial result without re-publishing', async () => {
    photoUploadFailures = new Set(['two.jpg']);
    const headers = { 'Idempotency-Key': 'carousel-run-1' };
    const first = await callPost(
      carouselBody(['one.jpg', 'two.jpg', 'three.jpg']),
      headers
    );
    expect(first.body.results[0]).toMatchObject({
      status: 'published',
      publishedPhotoCount: 2,
      requestedPhotoCount: 3,
    });
    const feedsAfterFirst = feedCallCount;
    const replay = await callPost(
      carouselBody(['one.jpg', 'two.jpg', 'three.jpg']),
      headers
    );
    expect(replay.body.results[0]).toMatchObject({
      status: 'published',
      publishedPhotoCount: 2,
      requestedPhotoCount: 3,
    });
    expect(feedCallCount).toBe(feedsAfterFirst);
  });
});
