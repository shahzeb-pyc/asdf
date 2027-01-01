import { z } from 'zod';
import { PostFormatSchema } from './publishing.js';

export {
  validatePostFormatEligibility,
  getEligiblePostFormatsForMedia,
} from './publishing.js';

export const AllowedMediaMimeTypes = [
  'video/mp4',
  'video/quicktime',
  'video/webm',
  'image/jpeg',
  'image/png',
  'image/webp',
] as const;

export const AllowedThumbnailMimeTypes = ['image/webp', 'image/jpeg'] as const;

/**
 * Text files (spec 337): library-only. `AllowedMediaMimeTypes`
 * above stays the post-safe tuple (video + image) because composer
 * post-staging validates against it — adding 'text/plain' there
 * would silently allow .txt as post media. Library upload paths
 * accept the wider tuple below, and the purpose refinement on the
 * mint schemas refuses text for 'post-staging' explicitly.
 */
export const TextMediaMimeType = 'text/plain' as const;

export const AllowedLibraryMimeTypes = [
  ...AllowedMediaMimeTypes,
  TextMediaMimeType,
] as const;

/** Library media types. Posting surfaces keep their own
 *  image/video unions — 'text' never reaches a post. */
export const MediaTypeSchema = z.enum(['video', 'image', 'text']);
export type MediaType = z.infer<typeof MediaTypeSchema>;

/** Preview cap for the text-content endpoint (spec 337): the modal
 *  reads at most this many bytes and reports truncation beyond it,
 *  so a 500 MB .txt is never fetched whole. */
export const MAX_TEXT_PREVIEW_BYTES = 256 * 1024;

/**
 * Strips the trailing file extension from a filename to produce the default media caption.
 * Example: "My Viral Reel.mp4" -> "My Viral Reel"
 */
export function deriveDefaultCaptionFromFilename(fileName: string): string {
  const trimmed = fileName.trim();
  const lastDotIndex = trimmed.lastIndexOf('.');
  if (lastDotIndex > 0) {
    return trimmed.slice(0, lastDotIndex).trim();
  }
  return trimmed;
}

/**
 * Upload purpose: which key prefix the minted object keys use.
 * 'library' is the historical default — `users/<userId>/media/…`,
 * confirmed into a `media_items` row. 'post-staging' mints
 * `users/<userId>/post-staging/…` for composer device uploads: bytes
 * that belong to a post, never to the library. The confirm route
 * only accepts the library prefix, so a staging key can never be
 * confirmed into the library, by construction.
 */
export const UploadPurposeSchema = z.enum(['library', 'post-staging']);
export type UploadPurpose = z.infer<typeof UploadPurposeSchema>;

const UploadUrlRequestBaseSchema = z.object({
  fileName: z.string().trim().min(1).max(255),
  fileSize: z.number().int().positive().max(524288000), // Max 500 MB
  mimeType: z.enum(AllowedLibraryMimeTypes),
  thumbnailMimeType: z.enum(AllowedThumbnailMimeTypes).default('image/webp'),
  purpose: UploadPurposeSchema.default('library'),
});

/** Text is library-only (spec 337): a .txt minted for post-staging
 *  would become post media, which the owner ruled out. */
function refuseTextForPostStaging(
  body: { mimeType: string; purpose: UploadPurpose },
  ctx: z.RefinementCtx
): void {
  if (body.purpose === 'post-staging' && body.mimeType === TextMediaMimeType) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['mimeType'],
      message: 'Text files can only be uploaded to the Media Library',
    });
  }
}

export const UploadUrlRequestSchema = UploadUrlRequestBaseSchema.superRefine(
  refuseTextForPostStaging
);

export type UploadUrlRequest = z.infer<typeof UploadUrlRequestSchema>;

export const UploadUrlResponseSchema = z.object({
  mediaId: z.string().uuid(),
  mediaKey: z.string().min(1),
  mediaUploadUrl: z.string().url(),
  thumbnailKey: z.string().min(1),
  thumbnailUploadUrl: z.string().url(),
  publicMediaUrl: z.string().url(),
  publicThumbnailUrl: z.string().url(),
  expiresInSeconds: z.number().int().positive(),
});

export type UploadUrlResponse = z.infer<typeof UploadUrlResponseSchema>;

export const ConfirmUploadRequestSchema = z.object({
  mediaId: z.string().uuid(),
  name: z.string().trim().min(1).max(255),
  fileSize: z.number().int().positive(),
  mimeType: z.enum(AllowedLibraryMimeTypes),
  mediaType: MediaTypeSchema,
  storageKey: z.string().min(1).max(500),
  url: z.string().url(),
  thumbnailKey: z.string().min(1).max(500).nullable().optional(),
  thumbnailUrl: z.string().url().nullable().optional(),
  durationSeconds: z.number().nonnegative().nullable().optional(),
  aspectRatio: z.string().min(1).max(20).default('unknown'),
  folderId: z.string().uuid().nullable().optional(),
  captionText: z.string().max(5000).nullable().optional(),
  width: z.number().int().positive().nullable().optional(),
  height: z.number().int().positive().nullable().optional(),
}).superRefine((body, ctx) => {
  // Text pairing (spec 337): a text row must carry the text MIME and
  // vice versa, so no surface ever renders a .txt as image/video or
  // an image/video as text. Video/image cross-checks stay as they
  // were (none) to avoid breaking existing uploaders.
  const isTextMime = body.mimeType === TextMediaMimeType;
  const isTextType = body.mediaType === 'text';
  if (isTextMime !== isTextType) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['mediaType'],
      message: 'mediaType text requires mimeType text/plain, and vice versa',
    });
  }
});

export type ConfirmUploadRequest = z.infer<typeof ConfirmUploadRequestSchema>;
export const ConfirmMediaUploadRequestSchema = ConfirmUploadRequestSchema;
export type ConfirmMediaUploadRequest = z.infer<typeof ConfirmMediaUploadRequestSchema>;

// Batch upload (spec 333): bulk mint/confirm for agent uploaders.
// Auth and the quota check run once per batch instead of once per
// file; per-item results make partial failure explicit, never
// silent. The cap bounds one request's work: confirm verifies each
// object against storage (bounded-parallel) and bulk-inserts, so 50
// keeps a single request's verify fan-out and payload modest while
// still amortizing the fixed auth/quota cost 50×. Results are in
// request order; `clientKey` (mint) and `mediaId` (confirm) let the
// caller correlate each result with its input.
export const MAX_BATCH_UPLOAD_ITEMS = 50;

export const BatchUploadUrlItemRequestSchema = UploadUrlRequestBaseSchema.extend({
  clientKey: z.string().min(1).max(128).optional(),
}).superRefine(refuseTextForPostStaging);
export type BatchUploadUrlItemRequest = z.infer<typeof BatchUploadUrlItemRequestSchema>;

export const BatchUploadUrlRequestSchema = z.object({
  items: z.array(BatchUploadUrlItemRequestSchema).min(1).max(MAX_BATCH_UPLOAD_ITEMS),
});
export type BatchUploadUrlRequest = z.infer<typeof BatchUploadUrlRequestSchema>;

export const BatchUploadUrlItemResultSchema = z.discriminatedUnion('ok', [
  UploadUrlResponseSchema.extend({
    ok: z.literal(true),
    clientKey: z.string().min(1).max(128).nullable(),
  }),
  z.object({
    ok: z.literal(false),
    clientKey: z.string().min(1).max(128).nullable(),
    error: z.string().min(1),
    message: z.string().min(1),
  }),
]);
export type BatchUploadUrlItemResult = z.infer<typeof BatchUploadUrlItemResultSchema>;

export const BatchUploadUrlResponseSchema = z.object({
  results: z.array(BatchUploadUrlItemResultSchema),
});
export type BatchUploadUrlResponse = z.infer<typeof BatchUploadUrlResponseSchema>;

export const BatchConfirmUploadRequestSchema = z
  .object({
    items: z.array(ConfirmUploadRequestSchema).min(1).max(MAX_BATCH_UPLOAD_ITEMS),
  })
  .refine(
    (body) => new Set(body.items.map((item) => item.mediaId)).size === body.items.length,
    { message: 'items must not repeat a mediaId', path: ['items'] }
  );
export type BatchConfirmUploadRequest = z.infer<typeof BatchConfirmUploadRequestSchema>;

// Multipart (resumable) upload — single source of truth for the
// media/multipart routes and the import engine. The initiate
// request enforces the same bounds as the single-PUT upload-url
// route: trimmed filename (max 255), allowlisted MIMEs, and the
// 500 MB server-side size cap (524288000 bytes). The declared
// fileSize is the initiate-time gate: anything over the cap is
// rejected before any part URL is issued. It is NOT the only
// gate — the complete route sums the actual uploaded part bytes
// and rejects oversized uploads there too, so a client that
// declares a smaller size than it uploads still cannot land an
// over-cap file. The cap must match MULTIPART_MAX_FILE_SIZE_BYTES
// in the multipart routes' multipart-lib.ts and the single-PUT
// UploadUrlRequestSchema max above.
export const MultipartInitiateRequestSchema = z.object({
  fileName: z.string().trim().min(1).max(255),
  fileSize: z.number().int().positive().max(524288000), // Max 500 MB
  mimeType: z.enum(AllowedLibraryMimeTypes),
  thumbnailMimeType: z.enum(AllowedThumbnailMimeTypes).default('image/webp'),
  purpose: UploadPurposeSchema.default('library'),
}).superRefine(refuseTextForPostStaging);

export type MultipartInitiateRequest = z.infer<typeof MultipartInitiateRequestSchema>;

export const MultipartPartUrlRequestSchema = z.object({
  key: z.string().min(1),
  uploadId: z.string().min(1),
  partNumber: z.number().int().min(1).max(10_000),
});

export type MultipartPartUrlRequest = z.infer<typeof MultipartPartUrlRequestSchema>;

export const MultipartCompleteRequestSchema = z.object({
  key: z.string().min(1),
  uploadId: z.string().min(1),
  expectedPartCount: z.number().int().min(1).max(10_000),
});

export type MultipartCompleteRequest = z.infer<typeof MultipartCompleteRequestSchema>;

export const MultipartAbortRequestSchema = z.object({
  key: z.string().min(1),
  uploadId: z.string().min(1),
});

export type MultipartAbortRequest = z.infer<typeof MultipartAbortRequestSchema>;

export const MultipartInitiateResponseSchema = z.object({
  mediaId: z.string(),
  mediaKey: z.string(),
  uploadId: z.string(),
  publicMediaUrl: z.string(),
  thumbnailUploadUrl: z.string().nullable(),
  thumbnailKey: z.string().nullable(),
  publicThumbnailUrl: z.string().nullable(),
});

export type MultipartInitiateResponse = z.infer<typeof MultipartInitiateResponseSchema>;

export const MultipartPartUrlResponseSchema = z.object({
  uploadUrl: z.string(),
  expiresInSeconds: z.number(),
});

export type MultipartPartUrlResponse = z.infer<typeof MultipartPartUrlResponseSchema>;

export const MultipartCompleteResponseSchema = z.object({
  key: z.string(),
});

export type MultipartCompleteResponse = z.infer<typeof MultipartCompleteResponseSchema>;

// Client-reported part failure (spec 366). A part PUT goes browser →
// storage directly, so its failure never reaches the server; the
// client reports it here for diagnosis. The payload is deliberately
// bounded and content-free: no filename, no error message text, only
// sizes, counts, and an error class. The route additionally requires
// session auth + key ownership, so a report can only ever describe
// the caller's own upload.
export const MultipartPartErrorClassSchema = z.enum([
  'network',
  'stall_timeout',
  'http',
  'unknown',
]);
export type MultipartPartErrorClass = z.infer<typeof MultipartPartErrorClassSchema>;

export const MultipartTelemetryRequestSchema = z.object({
  key: z.string().min(1).max(1024),
  uploadId: z.string().min(1).max(512),
  fileSize: z.number().int().positive().max(524288000), // Max 500 MB
  partSize: z.number().int().positive().max(16777216), // Max 16 MiB
  partNumber: z.number().int().min(1).max(10_000),
  partCount: z.number().int().min(1).max(10_000),
  errorClass: MultipartPartErrorClassSchema,
  httpStatus: z.number().int().min(100).max(599).optional(),
});
export type MultipartTelemetryRequest = z.infer<typeof MultipartTelemetryRequestSchema>;

export const MultipartTelemetryResponseSchema = z.object({
  ok: z.boolean(),
});
export type MultipartTelemetryResponse = z.infer<typeof MultipartTelemetryResponseSchema>;

export const MediaItemResponseSchema = z.object({
  id: z.string().uuid(),
  userId: z.string().uuid(),
  folderId: z.string().uuid().nullable(),
  name: z.string(),
  fileSize: z.number().int().positive(),
  mimeType: z.string(),
  mediaType: MediaTypeSchema,
  storageKey: z.string(),
  url: z.string().url(),
  thumbnailKey: z.string().nullable(),
  thumbnailUrl: z.string().min(1).nullable(),
  durationSeconds: z.number().nullable(),
  aspectRatio: z.string(),
  captionText: z.string().nullable(),
  width: z.number().int().positive().nullable().optional(),
  height: z.number().int().positive().nullable().optional(),
  createdAt: z.string(),
  updatedAt: z.string(),
});

export type MediaItemResponse = z.infer<typeof MediaItemResponseSchema>;

// Batch confirm results (spec 333). `alreadyExisted` marks an
// idempotent re-confirm: the mediaId was already in the library, so
// the existing row is returned and nothing was inserted or charged
// against quota again.
export const BatchConfirmUploadItemResultSchema = z.discriminatedUnion('ok', [
  z.object({
    ok: z.literal(true),
    mediaId: z.string().uuid(),
    alreadyExisted: z.boolean(),
    item: MediaItemResponseSchema,
  }),
  z.object({
    ok: z.literal(false),
    mediaId: z.string().uuid(),
    error: z.string().min(1),
    message: z.string().min(1),
  }),
]);
export type BatchConfirmUploadItemResult = z.infer<typeof BatchConfirmUploadItemResultSchema>;

export const BatchConfirmUploadResponseSchema = z.object({
  results: z.array(BatchConfirmUploadItemResultSchema),
});
export type BatchConfirmUploadResponse = z.infer<typeof BatchConfirmUploadResponseSchema>;

export const AllowedAspectRatios = ['9:16', '16:9', '1:1', '4:5'] as const;
export type AllowedAspectRatio = (typeof AllowedAspectRatios)[number];

export const MediaListQuerySchema = z.object({
  folderId: z.string().uuid().or(z.literal('unorganized')).optional(),
  mediaType: MediaTypeSchema.optional(),
  /** Exclude one type server-side (spec 337): the composer picker
   *  lists the library minus text files, with paging totals that
   *  match what it can show. */
  excludeMediaType: MediaTypeSchema.optional(),
  aspectRatio: z.enum(['9:16', '16:9', '1:1', '4:5']).optional(),
  captionStatus: z.enum(['has_caption', 'empty_caption']).optional(),
  search: z.string().optional(),
  sortBy: z.enum(['created_at', 'name', 'file_size']).default('created_at'),
  sortOrder: z.enum(['asc', 'desc']).default('desc'),
  limit: z.coerce.number().int().min(1).max(1000).default(50),
  offset: z.coerce.number().int().min(0).default(0),
  cursor: z.string().optional(),
  postFormat: PostFormatSchema.optional(),
});

export type MediaListQuery = z.infer<typeof MediaListQuerySchema>;

export const MediaListResponseSchema = z.object({
  items: z.array(MediaItemResponseSchema),
  total: z.number().int().nonnegative(),
  limit: z.number().int().positive(),
  offset: z.number().int().nonnegative(),
  nextCursor: z.string().nullable().optional(),
});

export type MediaListResponse = z.infer<typeof MediaListResponseSchema>;

export const UpdateMediaItemRequestSchema = z.object({
  name: z.string().trim().min(1).max(255).optional(),
  folderId: z.string().uuid().nullable().optional(),
  captionText: z.string().max(5000).nullable().optional(),
  thumbnailKey: z.string().min(1).max(500).nullable().optional(),
  thumbnailUrl: z.string().min(1).nullable().optional(),
  width: z.number().int().positive().nullable().optional(),
  height: z.number().int().positive().nullable().optional(),
});

export type UpdateMediaItemRequest = z.infer<typeof UpdateMediaItemRequestSchema>;

export const DeleteMediaItemResponseSchema = z.object({
  success: z.literal(true),
  mediaId: z.string().uuid(),
});

export type DeleteMediaItemResponse = z.infer<typeof DeleteMediaItemResponseSchema>;

/**
 * Fail-safe delete failure (spec 281 §7.4): when a storage delete
 * fails, the row is kept and the route answers 500 with this body
 * instead of reporting success. `failedKeys` names the storage keys
 * whose delete threw; `affectedCount` counts the items whose rows
 * were deleted (the ones that fully succeeded), so a retry resumes
 * exactly where the failure left off.
 */
export const StorageDeleteFailureSchema = z.object({
  error: z.literal('STORAGE_DELETE_FAILED'),
  message: z.string().min(1),
  failedKeys: z.array(z.string().min(1)),
  affectedCount: z.number().int().min(0),
});

export type StorageDeleteFailure = z.infer<typeof StorageDeleteFailureSchema>;

export const BatchMediaRequestSchema = z.discriminatedUnion('action', [
  z.object({
    action: z.literal('move'),
    mediaIds: z.array(z.string().uuid()).min(1).max(500),
    folderId: z.string().uuid().nullable(),
  }),
  z.object({
    action: z.literal('delete'),
    mediaIds: z.array(z.string().uuid()).min(1).max(500),
  }),
  z.object({
    action: z.literal('caption'),
    mediaIds: z.array(z.string().uuid()).min(1).max(500),
    captionText: z.string().max(5000).nullable(),
  }),
]);

export type BatchMediaRequest = z.infer<typeof BatchMediaRequestSchema>;

export const BatchMediaResponseSchema = z.object({
  success: z.literal(true),
  action: z.enum(['move', 'delete', 'caption']),
  affectedCount: z.number().int().min(0),
});

export type BatchMediaResponse = z.infer<typeof BatchMediaResponseSchema>;

// Pre-upload Duplicate Check Schemas
export const CheckDuplicatesEntrySchema = z.object({
  clientKey: z.string().min(1),
  name: z.string().min(1),
  fileSize: z.number().int().nonnegative(),
  folderId: z.string().uuid().nullable().optional(),
});

export type CheckDuplicatesEntry = z.infer<typeof CheckDuplicatesEntrySchema>;

export const CheckDuplicatesRequestSchema = z.object({
  folderId: z.string().uuid().nullable().optional(),
  entries: z.array(CheckDuplicatesEntrySchema).min(1).max(500),
});

export type CheckDuplicatesRequest = z.infer<typeof CheckDuplicatesRequestSchema>;

export const DuplicateMatchSchema = z.object({
  clientKey: z.string().min(1),
  existingItem: MediaItemResponseSchema,
});

export type DuplicateMatch = z.infer<typeof DuplicateMatchSchema>;

export const CheckDuplicatesResponseSchema = z.object({
  duplicates: z.array(DuplicateMatchSchema),
});

export type CheckDuplicatesResponse = z.infer<typeof CheckDuplicatesResponseSchema>;

/**
 * Text preview content (spec 337): the capped head of a text file,
 * decoded server-side. `truncated` is true when the file is larger
 * than MAX_TEXT_PREVIEW_BYTES and only the first part is returned.
 */
export const MediaTextContentResponseSchema = z.object({
  mediaId: z.string().uuid(),
  content: z.string(),
  truncated: z.boolean(),
  fileSize: z.number().int().positive(),
});

export type MediaTextContentResponse = z.infer<
  typeof MediaTextContentResponseSchema
>;
