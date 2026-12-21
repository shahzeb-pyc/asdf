import { type NextRequest, NextResponse } from 'next/server';
import { SavePostingSettingsRequestSchema } from '@fbuploadpro/contracts';
import { bodyTooLargeResponse, enforceIpRateLimit, readJsonBody } from '@/lib/request-body';
import { getPostingSettings, savePostingSettings } from '@/lib/server/settings';
import { tenantErrorResponse, verifySessionCookie } from '@/lib/server/tenant-session';

/**
 * Save body cap (spec 359): pools hold up to 3,000 entries per pool,
 * so a legitimate save is hundreds of KB (a full 3,000-text pool is
 * ~335 KB; three full pools ~1 MB) — far over the 64 KB default.
 * 8 MB gives realistic pools wide headroom while still bounding
 * abuse; an over-cap body fails loud with 413, never truncates.
 */
const POSTING_SETTINGS_BODY_LIMIT_BYTES = 8 * 1024 * 1024;

/**
 * Per-workspace posting defaults (spec 357) — one setting row per
 * workspace, resolved from the subdomain. Thin transport wrapper:
 * the session is verified from the request cookie here, then the
 * read and the save delegate to the data functions in
 * `lib/server/settings`, which re-validate the session, the tenant
 * access, the workspace, the body, and the comment-image pool.
 * GET returns the values plus the workspace name (all-off for a
 * workspace with no row); PUT saves and returns the saved values.
 */
export async function GET(
  request: NextRequest,
  context: { params: Promise<{ subdomain: string }> }
): Promise<NextResponse> {
  const { subdomain } = await context.params;
  const session = await verifySessionCookie(request.cookies.toString());
  try {
    const data = await getPostingSettings({ session, subdomain });
    return NextResponse.json(data);
  } catch (error) {
    return tenantErrorResponse(error);
  }
}

export async function PUT(
  request: NextRequest,
  context: { params: Promise<{ subdomain: string }> }
): Promise<NextResponse> {
  const { subdomain } = await context.params;
  const limited = await enforceIpRateLimit(request, 'tenant_posting_save', 20);
  if (limited) return limited;
  const session = await verifySessionCookie(request.cookies.toString());

  const bodyResult = await readJsonBody(request, POSTING_SETTINGS_BODY_LIMIT_BYTES);
  if (!bodyResult.ok) {
    if (bodyResult.reason === 'too-large') return bodyTooLargeResponse();
    return NextResponse.json({ error: 'Invalid JSON request body' }, { status: 400 });
  }

  const parsed = SavePostingSettingsRequestSchema.safeParse(bodyResult.value);
  if (!parsed.success) {
    return NextResponse.json(
      { error: parsed.error.issues[0]?.message ?? 'Invalid request body' },
      { status: 400 }
    );
  }

  try {
    const data = await savePostingSettings({ session, subdomain, values: parsed.data });
    return NextResponse.json(data);
  } catch (error) {
    return tenantErrorResponse(error);
  }
}
