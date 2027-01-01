import { type NextRequest, NextResponse } from 'next/server';
import {
  createB2S3Client,
  getWriteBackendConfig,
  writeBackendBucket,
  type SingleBackendConfig,
} from '@/lib/storage';
import {
  createS3FetchTransport,
  type S3SignedFetchTransport,
} from '@/lib/storage-signed-fetch';
import { createHash } from 'node:crypto';
import { resolveTenantSession } from '@/lib/agent-auth';
import { trackServerEvent } from '@/lib/server-analytics';
import type { S3Client } from '@aws-sdk/client-s3';

/**
 * Shared helpers for the multipart (resumable) upload routes (P3).
 *
 * The multipart API deliberately bypasses the IStorageService
 * interface: that interface only knows single PUTs, and widening
 * it would ripple into the worker and the mock provider. These
 * routes talk to the same bucket through the signed-fetch transport
 * for the live calls (spec 273: the SDK's live calls fail from this
 * worker) and keep the S3 client for presigning only (thumbnail /
 * part URLs are crypto, no live call), with the same session +
 * tenant + key-ownership checks as the single-PUT upload-url route.
 * The transport is built from the B2 backend (spec 281: R2 is
 * retired, there is no fallback).
 */

export interface MultipartSession {
  userId: string;
}

/**
 * Server-side size cap for multipart uploads: 500 MB, identical to
 * the single-PUT upload-url cap and the client-side staging bound.
 * Must match the MultipartInitiateRequestSchema fileSize max in
 * packages/contracts/src/domain/media.ts — the schema enforces the
 * declared size at initiate, this constant enforces the actual
 * uploaded bytes at complete.
 */
export const MULTIPART_MAX_FILE_SIZE_BYTES = 524288000;

/** Session auth + tenant isolation, mirroring the upload-url route. */
export async function authenticateMultipartRequest(
  request: NextRequest,
  subdomain: string
): Promise<{ session: MultipartSession } | NextResponse> {
  const resolved = await resolveTenantSession(request, subdomain, {
    allowAgentKey: true,
  });
  if ('errorResponse' in resolved) return resolved.errorResponse;
  return { session: { userId: resolved.session.userId } };
}

/** A multipart key must live under the caller's own users/ prefix. */
export function assertKeyOwnedBySession(
  key: string,
  session: MultipartSession
): NextResponse | null {
  if (!key.startsWith(`users/${session.userId}/`)) {
    return NextResponse.json({ error: 'Forbidden' }, { status: 403 });
  }
  return null;
}

/**
 * Write-backend handles for the multipart routes: the S3 client for
 * presigning only (thumbnail / part URLs — crypto, no live call),
 * the signed-fetch transport for the live calls, and the bucket
 * config. A 503 when no backend is configured (dev mock).
 */
export function getMultipartBackend(): {
  client: S3Client;
  transport: S3SignedFetchTransport;
  config: SingleBackendConfig;
} | NextResponse {
  const backend = getWriteBackendConfig();
  if (!backend) {
    return NextResponse.json(
      { error: 'Storage is not configured for multipart uploads' },
      { status: 503 }
    );
  }
  // The client is built here from the imported factory (not inside
  // storage.ts) so tests can fake the client at the factory seam.
  const client = createB2S3Client(backend.config);
  const resolved = createS3FetchTransport(backend);
  if (!resolved) {
    return NextResponse.json(
      { error: 'Storage is not configured for multipart uploads' },
      { status: 503 }
    );
  }
  return { client, transport: resolved.transport, config: writeBackendBucket(backend) };
}

function trimTrailingSlashes(str: string): string {
  let end = str.length;
  while (end > 0 && str.codePointAt(end - 1) === 47) {
    end -= 1;
  }
  return str.slice(0, end);
}

/** Public URL for a key — same construction as the storage providers. */
export function getMultipartPublicUrl(config: SingleBackendConfig, key: string): string {
  const trimmedBase = trimTrailingSlashes(config.publicUrl);
  const trimmedKey = key.replace(/^\/+/, '');
  return `${trimmedBase}/${trimmedKey}`;
}

/** Filename sanitisation, identical to the upload-url route. */
export function sanitizeMultipartFileName(
  fileName: string,
  mimeType: string
): string {
  const normalizedFileName = fileName.normalize('NFKC');
  let sanitizedFileName = normalizedFileName
    .replaceAll(/[/\\]/g, '_')
    .replace(/[^\p{L}\p{N}._-]/gu, '_')
    .replace(/^_+/, '');

  if (
    !sanitizedFileName ||
    sanitizedFileName === '.' ||
    sanitizedFileName.startsWith('.')
  ) {
    const ext = mimeType.startsWith('image/')
      ? '.jpg'
      : mimeType === 'text/plain'
        ? '.txt'
        : '.mp4';
    sanitizedFileName = `upload_${Date.now()}${ext}`;
  }
  return sanitizedFileName;
}

/** True for the S3 NoSuchUpload error (vanished server-side upload). */
export function isNoSuchUploadError(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'name' in error &&
    (error as { name?: unknown }).name === 'NoSuchUpload'
  );
}

/** 404 whose message carries the NoSuchUpload marker the client keys on. */
export function noSuchUploadResponse(): NextResponse {
  return NextResponse.json(
    { error: 'Multipart upload not found (NoSuchUpload)' },
    { status: 404 }
  );
}

/**
 * Upload telemetry (spec 366): one server-visible record per
 * multipart stage — initiate, client-reported part failure,
 * complete, abort — so a failed upload is diagnosable without the
 * user's browser. Emitted as a structured console line (visible in
 * worker logs even when PostHog is unconfigured) plus the PostHog
 * taxonomy event. Never logs the object key (it embeds the
 * filename), the raw upload id (a truncated hash correlates one
 * upload's stages), filenames, or presigned URLs.
 *
 * Telemetry must never block or fail an upload: this helper cannot
 * throw into a route — a logging failure is itself logged loud.
 */
export interface UploadTelemetryEvent {
  stage: 'initiate' | 'part_failure' | 'complete' | 'abort';
  subdomain: string;
  userId: string;
  uploadId: string;
  fileSizeBytes?: number;
  partSizeBytes?: number;
  partNumber?: number;
  partCount?: number;
  errorClass?: string;
  httpStatus?: number;
  purpose?: string;
}

export function logUploadTelemetry(event: UploadTelemetryEvent): void {
  try {
    const uploadRef = createHash('sha256')
      .update(event.uploadId)
      .digest('hex')
      .slice(0, 12);
    const fields = {
      stage: event.stage,
      tenant_id: event.subdomain,
      upload_ref: uploadRef,
      ...(event.fileSizeBytes !== undefined
        ? { file_size_bytes: event.fileSizeBytes }
        : {}),
      ...(event.partSizeBytes !== undefined
        ? { part_size_bytes: event.partSizeBytes }
        : {}),
      ...(event.partNumber !== undefined
        ? { part_number: event.partNumber }
        : {}),
      ...(event.partCount !== undefined ? { part_count: event.partCount } : {}),
      ...(event.errorClass !== undefined ? { error_class: event.errorClass } : {}),
      ...(event.httpStatus !== undefined ? { http_status: event.httpStatus } : {}),
      ...(event.purpose !== undefined ? { purpose: event.purpose } : {}),
    };
    console.info('[upload-telemetry]', JSON.stringify({ user_id: event.userId, ...fields }));
    void trackServerEvent('media_upload_telemetry', event.userId, fields);
  } catch (error) {
    console.error('[upload-telemetry] failed to record telemetry event', error);
  }
}
