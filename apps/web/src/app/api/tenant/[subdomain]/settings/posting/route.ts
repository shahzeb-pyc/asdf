import { type NextRequest, NextResponse } from 'next/server';
import {
  getSessionSecret,
  SavePostingSettingsRequestSchema,
  verifySessionToken,
  type SessionPayload,
} from '@fbuploadpro/contracts';
import { bodyTooLargeResponse, enforceIpRateLimit, readJsonBody } from '@/lib/request-body';
import { getPostingSettings, savePostingSettings } from '@/lib/server/settings';
import { tenantErrorResponse } from '@/lib/server/tenant-session';

async function extractSession(request: NextRequest): Promise<SessionPayload | null> {
  const token = request.cookies.get('fbup_session')?.value;
  if (!token) return null;
  try {
    return await verifySessionToken(token, getSessionSecret());
  } catch {
    return null;
  }
}

/**
 * Global posting defaults (spec 301) — one setting per user account,
 * the same across ALL their workspaces. Thin transport wrapper: the
 * session is verified from the request cookie here, then the read and
 * the save delegate to the data functions in `lib/server/settings`,
 * which re-validate the session, the tenant access, and the body.
 * GET returns the four values directly (all-off for a fresh user);
 * PUT saves all four and returns the saved values.
 */
export async function GET(
  request: NextRequest,
  context: { params: Promise<{ subdomain: string }> }
): Promise<NextResponse> {
  const { subdomain } = await context.params;
  const session = await extractSession(request);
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
  const session = await extractSession(request);

  const bodyResult = await readJsonBody(request);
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
