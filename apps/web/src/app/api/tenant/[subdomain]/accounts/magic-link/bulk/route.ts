import { type NextRequest, NextResponse } from 'next/server';
import {
  BulkGenerateMagicLinksRequestSchema,
  BulkGenerateMagicLinksResponseSchema,
  BULK_MAGIC_LINK_MAX_REFERENCES,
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
 * Bulk Facebook reference-link generation (spec 326).
 *
 * One non-expiring, reusable connect link per external reference, for
 * callers that keep a link inside each external profile (e.g. ~1,492
 * ixBrowser profiles — three calls at the 500 cap). Same session,
 * tenant, and Facebook-app guards as the single magic-link route, and
 * the same IP rate limit (own bucket). Issuance is atomic: either
 * every link in the batch is issued (revoking each reference's
 * previous code) or none is — never a silent partial batch. No UI
 * calls this; it exists for API callers.
 */
export async function handleBulkGenerateMagicLinks(
  request: NextRequest,
  subdomain: string,
  dbClient?: DatabaseClient | SupabaseClient
): Promise<NextResponse> {
  const auth = await authorizeMagicLinkGeneration(request, subdomain, dbClient);
  if (!auth.ok) return auth.errorResponse;
  const { session, appUrl, workspaceId, client } = auth;

  const bodyResult = await readJsonBody(request);
  if (!bodyResult.ok) {
    if (bodyResult.reason === 'too-large') return bodyTooLargeResponse();
    return NextResponse.json(
      {
        error: `Invalid request payload: expected { references: string[] } with 1-${BULK_MAGIC_LINK_MAX_REFERENCES} external references.`,
      },
      { status: 400 }
    );
  }
  const parsed = BulkGenerateMagicLinksRequestSchema.safeParse(bodyResult.value);
  if (!parsed.success) {
    return NextResponse.json(
      {
        error: `Invalid request payload: references must be 1-${BULK_MAGIC_LINK_MAX_REFERENCES} unique external references, each 1-64 characters of letters, digits, "-" or "_".`,
      },
      { status: 400 }
    );
  }
  const { references } = parsed.data;

  const codes = references.map((externalReference) => {
    const code = generateConnectLinkCode();
    return {
      code,
      externalReference,
      input: {
        code_hash: hashConnectLinkCode(code),
        external_reference: externalReference,
        expected_fb_account_id: null,
        expected_display_name: null,
        expires_at: null,
      },
    };
  });

  let revokedCount = 0;
  try {
    const issued = await issueConnectLinkCodes(client, {
      workspaceId,
      tenantSubdomain: subdomain,
      userId: session.userId,
      platform: 'facebook',
      codes: codes.map((entry) => entry.input),
    });
    revokedCount = issued.reduce(
      (total, entry) => total + entry.revokedCount,
      0
    );
  } catch (err) {
    // Fail loud, all-or-nothing: no link from a failed batch is handed
    // out, because none of its codes were stored.
    logServerError('[MagicLink] Failed to bulk-issue connect link codes', err, {
      source: 'magic-link-bulk',
      workspaceId,
      tenantSubdomain: subdomain,
    });
    return NextResponse.json(
      {
        error: 'MAGIC_LINK_ISSUE_FAILED',
        message: 'The connect links could not be generated. Please try again.',
      },
      { status: 500 }
    );
  }

  return NextResponse.json(
    BulkGenerateMagicLinksResponseSchema.parse({
      success: true,
      revokedCount,
      links: codes.map((entry) => ({
        externalReference: entry.externalReference,
        magicUrl: `${appUrl}/connect/facebook?token=${encodeURIComponent(entry.code)}`,
      })),
    })
  );
}

export async function POST(
  request: NextRequest,
  context: { params: Promise<{ subdomain: string }> }
): Promise<NextResponse> {
  const { subdomain } = await context.params;
  const limited = await enforceIpRateLimit(
    request,
    'tenant_magic_link_bulk',
    10
  );
  if (limited) return limited;
  return handleBulkGenerateMagicLinks(request, subdomain);
}
