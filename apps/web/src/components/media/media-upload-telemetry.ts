'use client';

import {
  MultipartTelemetryResponseSchema,
  type MultipartPartErrorClass,
} from '@fbuploadpro/contracts';
import { api, buildTenantApiPath } from '@/lib/api';

/**
 * Client-reported part failures (spec 366). A part PUT goes browser →
 * storage directly; when it dies the server has no trace, which made
 * the user2 upload failures undiagnosable. Both multipart flows
 * (library import engine, composer staged upload) report the failure
 * here, fire-and-forget: telemetry must never block, delay, or fail
 * the upload itself, so a failed report is only a console warning.
 * User aborts (pause/cancel) are not failures and are never reported.
 */

export interface PartFailureReport {
  subdomain: string;
  mediaKey: string;
  uploadId: string;
  fileSizeBytes: number;
  partSizeBytes: number;
  partNumber: number;
  partCount: number;
  error: unknown;
}

interface ClassifiedPartError {
  errorClass: MultipartPartErrorClass;
  httpStatus?: number;
}

/**
 * Map a part PUT failure to the bounded error class the telemetry
 * schema accepts. Returns null for user aborts — those are the user
 * pausing/cancelling, not a failure worth recording.
 */
export function classifyPartError(error: unknown): ClassifiedPartError | null {
  if (error instanceof DOMException && error.name === 'AbortError') return null;
  if (error instanceof Error) {
    const status =
      (error as { httpStatus?: unknown }).httpStatus;
    if (typeof status === 'number') return { errorClass: 'http', httpStatus: status };
    const statusMatch =
      /server responded (\d{3})/.exec(error.message) ??
      /Upload failed \((\d{3})\)/.exec(error.message);
    if (statusMatch) {
      return { errorClass: 'http', httpStatus: Number(statusMatch[1]) };
    }
    if (error.name === 'StepTimeoutError' || /timed out/i.test(error.message)) {
      return { errorClass: 'stall_timeout' };
    }
    if (/network|failed to fetch|load failed|check your connection/i.test(error.message)) {
      return { errorClass: 'network' };
    }
  }
  return { errorClass: 'unknown' };
}

export function reportPartFailure(report: PartFailureReport): void {
  const classified = classifyPartError(report.error);
  if (!classified) return;
  void api
    .post(
      buildTenantApiPath(report.subdomain, '/media/multipart/telemetry'),
      {
        key: report.mediaKey,
        uploadId: report.uploadId,
        fileSize: report.fileSizeBytes,
        partSize: report.partSizeBytes,
        partNumber: report.partNumber,
        partCount: report.partCount,
        errorClass: classified.errorClass,
        ...(classified.httpStatus !== undefined
          ? { httpStatus: classified.httpStatus }
          : {}),
      },
      { schema: MultipartTelemetryResponseSchema }
    )
    .catch((err: unknown) => {
      // Best effort only — the upload's own retry/failure path is
      // unaffected — but logged instead of swallowed so a broken
      // telemetry path is observable in devtools.
      console.warn('Upload telemetry report failed (best effort, ignoring):', err);
    });
}
