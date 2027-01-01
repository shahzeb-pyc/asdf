import { type NextRequest, NextResponse } from 'next/server';
import { readJsonBody, enforceIpRateLimit, bodyTooLargeResponse } from '@/lib/request-body';
import { MultipartTelemetryRequestSchema } from '@fbuploadpro/contracts';
import {
  authenticateMultipartRequest,
  assertKeyOwnedBySession,
  logUploadTelemetry,
} from '../multipart-lib';

/**
 * Client-reported part failure (spec 366). A part PUT goes browser →
 * storage directly, so when it dies (connection reset, stall, HTTP
 * error) the server otherwise has no trace of the failure at all.
 * The client reports the failure here; the route only records it.
 *
 * Abuse bounds do not rely on the rate limiter (currently paused):
 * session auth + key ownership mean a caller can only report on
 * their own upload, and the contracts schema caps every field
 * (enum error class, bounded sizes/counts/lengths — no free text).
 * The IP limit mirrors the sibling multipart routes for when the
 * limiter resumes; a part failure is at most a few reports per
 * upload attempt, so 120/min is generous.
 */
export async function POST(
  request: NextRequest,
  context: { params: Promise<{ subdomain: string }> }
): Promise<NextResponse> {
  const { subdomain } = await context.params;
  const limited = await enforceIpRateLimit(request, 'tenant_multipart_telemetry', 120);
  if (limited) return limited;

  const auth = await authenticateMultipartRequest(request, subdomain);
  if (auth instanceof NextResponse) return auth;
  const { session } = auth;

  const bodyResult = await readJsonBody(request);
  if (!bodyResult.ok) {
    if (bodyResult.reason === 'too-large') return bodyTooLargeResponse();
    return NextResponse.json({ error: 'INVALID_REQUEST', message: 'Invalid JSON' }, { status: 400 });
  }
  const parsed = MultipartTelemetryRequestSchema.safeParse(bodyResult.value);
  if (!parsed.success) {
    return NextResponse.json(
      { error: 'INVALID_REQUEST', details: parsed.error.flatten() },
      { status: 400 }
    );
  }
  const body = parsed.data;

  const forbidden = assertKeyOwnedBySession(body.key, session);
  if (forbidden) return forbidden;

  logUploadTelemetry({
    stage: 'part_failure',
    subdomain,
    userId: session.userId,
    uploadId: body.uploadId,
    fileSizeBytes: body.fileSize,
    partSizeBytes: body.partSize,
    partNumber: body.partNumber,
    partCount: body.partCount,
    errorClass: body.errorClass,
    ...(body.httpStatus !== undefined ? { httpStatus: body.httpStatus } : {}),
  });
  return NextResponse.json({ ok: true });
}
