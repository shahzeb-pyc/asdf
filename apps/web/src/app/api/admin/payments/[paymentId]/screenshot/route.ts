import { type NextRequest, NextResponse } from 'next/server';
import { authenticateAdminRoute } from '@/lib/route-auth';
import { logServerError } from '@/lib/server-analytics';
import { getR2Config, getWriteBackendConfig } from '@/lib/storage';
import { getObjectWithR2Fallback } from '@/lib/storage-signed-fetch';
import { getBillingAdminClient } from '@/lib/billing/route-helpers';

/**
 * GET .../admin/payments/[paymentId]/screenshot
 * Admin only. Streams the payment screenshot from storage — the
 * active write backend first (B2 since the spec 259 flip), falling
 * back to R2 on 404 for pre-flip screenshots (spec 278) — via the
 * signed-fetch transport (spec 273), never the AWS SDK's live calls.
 * The screenshot is never given a public URL, and non-admins get
 * 403 before any storage access. The content type comes from
 * the stored key's extension, because the payment row stores
 * only the key.
 */
const CONTENT_TYPES: Record<string, string> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  webp: 'image/webp',
  gif: 'image/gif',
};

export async function GET(
  request: NextRequest,
  context: { params: Promise<{ paymentId: string }> }
): Promise<NextResponse> {
  const { paymentId } = await context.params;
  const auth = await authenticateAdminRoute(request);
  if (auth.errorResponse) return auth.errorResponse;
  if (auth.session.role !== 'admin') {
    return NextResponse.json({ error: 'Forbidden' }, { status: 403 });
  }

  const client = getBillingAdminClient();
  if (!client) {
    return NextResponse.json(
      { error: 'Something went wrong. Please try again.' },
      { status: 503 }
    );
  }

  if (!getWriteBackendConfig() && !getR2Config()) {
    return NextResponse.json(
      { error: 'Screenshots are not available right now. Please try again.' },
      { status: 503 }
    );
  }

  try {
    const { data, error } = await client
      .from('subscription_payments')
      .select('screenshot_storage_key')
      .eq('id', paymentId)
      .maybeSingle();
    const key =
      data !== null && typeof data === 'object'
        ? (data as Record<string, unknown>)['screenshot_storage_key']
        : null;
    if (error) {
      logServerError('[billing] screenshot lookup failed', error, {
        source: 'billing',
        paymentId,
      });
      return NextResponse.json(
        { error: 'Screenshot could not be loaded. Please try again.' },
        { status: 500 }
      );
    }
    if (!data) {
      return NextResponse.json({ error: 'Payment not found' }, { status: 404 });
    }
    if (typeof key !== 'string' || key.length === 0 || key.includes('..')) {
      return NextResponse.json(
        { error: 'SCREENSHOT_MISSING', message: 'No screenshot for this payment.' },
        { status: 404 }
      );
    }
    const extension = key.split('.').pop() ?? '';
    const contentType = CONTENT_TYPES[extension] ?? 'application/octet-stream';
    let object;
    try {
      object = await getObjectWithR2Fallback(key);
    } catch (getErr) {
      // Any failure other than a 404 throws (fail loud): the outer
      // catch logs it and answers 500.
      throw getErr;
    }
    if (!object) {
      return NextResponse.json(
        { error: 'SCREENSHOT_MISSING', message: 'This screenshot file is no longer available.' },
        { status: 404 }
      );
    }
    return new NextResponse(object.body as unknown as BodyInit, {
      headers: {
        'Content-Type': contentType,
        'Cache-Control': 'private, no-store',
      },
    });
  } catch (err) {
    logServerError('[billing] screenshot stream failed', err, { source: 'billing', paymentId });
    return NextResponse.json(
      { error: 'Screenshot could not be loaded. Please try again.' },
      { status: 500 }
    );
  }
}
