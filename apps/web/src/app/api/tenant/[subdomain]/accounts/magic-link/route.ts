import { type NextRequest, NextResponse } from 'next/server';
import {
  GenerateMagicLinkRequestSchema,
  GenerateMagicLinkResponseSchema,
  type DatabaseClient,
} from '@fbuploadpro/contracts';
import type { SupabaseClient } from '@supabase/supabase-js';
import {
  bodyTooLargeResponse,
  enforceIpRateLimit,
  readJsonBody,
} from '@/lib/request-body';
import { logServerError } from '@/lib/server-analytics';
import {
  generateConnectLinkCode,
  hashConnectLinkCode,
  issueConnectLinkCodes,
} from '@/lib/server/connect-link-codes';
import { authorizeMagicLinkGeneration } from '@/lib/server/magic-link-generation';

/**
 * Facebook magic-link generation (spec 326).
 *
 * The link carries a short server-side code (~71 chars total, far
 * under ixBrowser's 255-char platform-link cap that killed the old
 * ~324-char signed tokens). Without `externalReference` this is
 * today's link exactly: 15-minute expiry, reusable within the window
 * (BL3 — not single-use), same response shape the modal depends on.
 * With `externalReference` the link never expires, is reusable, and
 * generating a new one for the same workspace + reference revokes
 * this code; the reference is stamped on the account that connects
 * through it. Malformed hints/reference are a 400, never silently
 * dropped (audit N5).
 */
async function extractGenerateRequest(request: NextRequest): Promise<{
  expectedFbAccountId?: string | undefined;
  expectedDisplayName?: string | undefined;
  externalReference?: string | undefined;
  bodyTooLarge?: boolean;
  bodyInvalid?: boolean;
}> {
  const bodyResult = await readJsonBody(request);
  if (!bodyResult.ok) {
    if (bodyResult.reason === 'too-large') return { bodyTooLarge: true };
    // No/unreadable body: no hints, not an error (the modal posts no
    // body for a fresh connect).
    return {};
  }
  const parsed = GenerateMagicLinkRequestSchema.safeParse(bodyResult.value);
  if (!parsed.success) {
    return { bodyInvalid: true };
  }
  return {
    expectedFbAccountId: parsed.data.expectedFbAccountId,
    expectedDisplayName: parsed.data.expectedDisplayName,
    externalReference: parsed.data.externalReference,
  };
}

export async function handleGenerateMagicLink(
  request: NextRequest,
  subdomain: string,
  dbClient?: DatabaseClient | SupabaseClient
): Promise<NextResponse> {
  const auth = await authorizeMagicLinkGeneration(request, subdomain, dbClient);
  if (!auth.ok) return auth.errorResponse;
  const { session, appUrl, workspaceId, client } = auth;

  const {
    expectedFbAccountId,
    expectedDisplayName,
    externalReference,
    bodyTooLarge,
    bodyInvalid,
  } = await extractGenerateRequest(request);
  if (bodyTooLarge) return bodyTooLargeResponse();
  if (bodyInvalid) {
    return NextResponse.json(
      {
        error:
          'Invalid request payload: expectedFbAccountId and expectedDisplayName must be non-empty strings of at most 255 characters, and externalReference must be 1-64 characters of letters, digits, "-" or "_".',
      },
      { status: 400 }
    );
  }

  const expiresInSeconds = externalReference ? null : 900; // 15 minutes
  const expiresAt = expiresInSeconds
    ? new Date(Date.now() + expiresInSeconds * 1000)
    : null;
  const code = generateConnectLinkCode();

  let revokedCount = 0;
  try {
    const issued = await issueConnectLinkCodes(client, {
      workspaceId,
      tenantSubdomain: subdomain,
      userId: session.userId,
      platform: 'facebook',
      codes: [
        {
          code_hash: hashConnectLinkCode(code),
          external_reference: externalReference ?? null,
          expected_fb_account_id: expectedFbAccountId ?? null,
          expected_display_name: expectedDisplayName ?? null,
          expires_at: expiresAt ? expiresAt.toISOString() : null,
        },
      ],
    });
    // issueConnectLinkCodes validates exactly one result row.
    revokedCount = issued[0].revokedCount;
  } catch (err) {
    // Fail loud: a code that could not be stored must never be handed
    // out as a link — it would land on the expired/invalid page.
    logServerError('[MagicLink] Failed to issue connect link code', err, {
      source: 'magic-link',
      workspaceId,
      tenantSubdomain: subdomain,
    });
    return NextResponse.json(
      {
        error: 'MAGIC_LINK_ISSUE_FAILED',
        message: 'The connect link could not be generated. Please try again.',
      },
      { status: 500 }
    );
  }

  const magicUrl = `${appUrl}/connect/facebook?token=${encodeURIComponent(code)}`;

  return NextResponse.json(
    GenerateMagicLinkResponseSchema.parse({
      success: true,
      magicUrl,
      expiresAt: expiresAt ? expiresAt.toISOString() : null,
      expiresInSeconds,
      ...(externalReference ? { externalReference, revokedCount } : {}),
    })
  );
}

export async function POST(
  request: NextRequest,
  context: { params: Promise<{ subdomain: string }> }
): Promise<NextResponse> {
  const { subdomain } = await context.params;
  const limited = await enforceIpRateLimit(request, 'tenant_magic_link', 10);
  if (limited) return limited;
  return handleGenerateMagicLink(request, subdomain);
}
