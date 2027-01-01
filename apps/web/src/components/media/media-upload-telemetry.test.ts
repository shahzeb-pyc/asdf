import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { classifyPartError, reportPartFailure } from './media-upload-telemetry';
import {
  MULTIPART_PART_SIZE_BYTES,
  MULTIPART_THRESHOLD_BYTES,
} from './media-types';
import { MAX_CONCURRENT_UPLOADS } from './media-import-utils';

/**
 * Spec 366 — smaller parts + part-failure telemetry.
 * The constants are pinned behaviourally: parts sit exactly at the
 * 5 MiB S3/B2 minimum (smaller would fail the whole upload at
 * complete time), the threshold equals the part size, and at most
 * two files upload at once.
 */

const apiMocks = vi.hoisted(() => ({ post: vi.fn() }));

vi.mock('@/lib/api', () => ({
  api: { post: apiMocks.post },
  buildTenantApiPath: (_subdomain: string, path: string) => path,
}));

describe('upload sizing constants (spec 366)', () => {
  it('parts are exactly the 5 MiB provider minimum, never below it', () => {
    expect(MULTIPART_PART_SIZE_BYTES).toBe(5 * 1024 * 1024);
    expect(MULTIPART_PART_SIZE_BYTES).toBeGreaterThanOrEqual(5 * 1024 * 1024);
  });

  it('threshold equals part size so every file over 5 MiB resumes', () => {
    expect(MULTIPART_THRESHOLD_BYTES).toBe(MULTIPART_PART_SIZE_BYTES);
  });

  it('at most two files upload concurrently', () => {
    expect(MAX_CONCURRENT_UPLOADS).toBe(2);
  });
});

describe('classifyPartError', () => {
  it('classifies transport drops as network', () => {
    expect(
      classifyPartError(
        new Error('Network error during upload. Check your connection and try again.')
      )
    ).toEqual({ errorClass: 'network' });
    expect(classifyPartError(new Error('Failed to fetch'))).toEqual({
      errorClass: 'network',
    });
  });

  it('classifies the stall watchdog as stall_timeout', () => {
    const err = new Error('StepTimeout:upload');
    err.name = 'StepTimeoutError';
    expect(classifyPartError(err)).toEqual({ errorClass: 'stall_timeout' });
  });

  it('classifies HTTP answers with their status', () => {
    expect(
      classifyPartError(
        Object.assign(
          new Error('Upload failed (server responded 503). Please try again.'),
          { httpStatus: 503 }
        )
      )
    ).toEqual({ errorClass: 'http', httpStatus: 503 });
    expect(classifyPartError(new Error('Upload failed (403). Please try again.'))).toEqual({
      errorClass: 'http',
      httpStatus: 403,
    });
  });

  it('never reports a user abort (negative control)', () => {
    expect(classifyPartError(new DOMException('Upload aborted', 'AbortError'))).toBeNull();
  });

  it('falls back to unknown for anything else', () => {
    expect(classifyPartError(new Error('something else'))).toEqual({
      errorClass: 'unknown',
    });
    expect(classifyPartError('nope')).toEqual({ errorClass: 'unknown' });
  });
});

describe('reportPartFailure', () => {
  beforeEach(() => {
    apiMocks.post.mockReset();
    apiMocks.post.mockResolvedValue({ ok: true });
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  const base = {
    subdomain: 'ws',
    mediaKey: 'users/u1/media/m1/clip.mp4',
    uploadId: 'upload-1',
    fileSizeBytes: 12_582_912,
    partSizeBytes: 5 * 1024 * 1024,
    partNumber: 2,
    partCount: 3,
  };

  it('posts a bounded, content-free report (no filename, no message text)', () => {
    reportPartFailure({ ...base, error: new Error('Network error during upload.') });
    expect(apiMocks.post).toHaveBeenCalledTimes(1);
    const [path, body] = apiMocks.post.mock.calls[0];
    expect(path).toBe('/media/multipart/telemetry');
    expect(body).toEqual({
      key: base.mediaKey,
      uploadId: 'upload-1',
      fileSize: base.fileSizeBytes,
      partSize: base.partSizeBytes,
      partNumber: 2,
      partCount: 3,
      errorClass: 'network',
    });
    // The key travels only for the server's ownership check; the
    // error message text itself is never sent.
    expect(JSON.stringify(body)).not.toContain('Network error');
  });

  it('does not post for a user abort', () => {
    reportPartFailure({
      ...base,
      error: new DOMException('Upload aborted', 'AbortError'),
    });
    expect(apiMocks.post).not.toHaveBeenCalled();
  });

  it('a rejected telemetry post is caught and warned, never thrown', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    apiMocks.post.mockRejectedValue(new Error('telemetry down'));
    expect(() =>
      reportPartFailure({ ...base, error: new Error('Failed to fetch') })
    ).not.toThrow();
    await vi.waitFor(() => expect(warn).toHaveBeenCalledTimes(1));
  });
});
