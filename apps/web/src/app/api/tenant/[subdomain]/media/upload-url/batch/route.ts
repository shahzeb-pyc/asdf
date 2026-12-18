import { type NextRequest, NextResponse } from 'next/server';
import {
  BatchUploadUrlRequestSchema,
  BatchUploadUrlResponseSchema,
  type BatchUploadUrlItemResult,
  type IStorageService,
} from '@fbuploadpro/contracts';
import { resolveTenantSession } from '@/lib/agent-auth';
import { getStorageService } from '../../../../../../../lib/storage';
import { bodyTooLargeResponse, enforceUploadMintRateLimit, readJsonBody } from '@/lib/request-body';
import { checkStorageQuota } from '@/lib/billing/storage-quota';
import { logServerError } from '@/lib/server-analytics';
import {
  defaultUploadQuotaState,
  mapWithConcurrency,
  mintUploadUrls,
  type UploadQuotaStateProvider,
} from '../../upload-lib';

/**
 * Batch mint (spec 333): one auth + one advisory quota check for up
 * to MAX_BATCH_UPLOAD_ITEMS files, then N presigned URL pairs.
 * Presigning is local SigV4 crypto, so items mint in parallel with a
 * modest bound. Results are per item, in request order — a mint
 * failure for one file never hides the others. The quota gate is
 * whole-batch on the summed declared library bytes, exactly the
 * single route's advisory semantics applied once; confirm re-checks
 * verified bytes as the real gate. Post-staging items skip the gate,
 * as on the single route.
 */
export async function handleCreateBatchUploadUrls(
  request: NextRequest,
  subdomain: string,
  storageService?: IStorageService,
  quotaStateProvider?: UploadQuotaStateProvider
): Promise<NextResponse> {
  const resolved = await resolveTenantSession(request, subdomain, {
    allowAgentKey: true,
  });
  if ('errorResponse' in resolved) return resolved.errorResponse;
  const session = resolved.session;

  const bodyResult = await readJsonBody(request);
  if (!bodyResult.ok) {
    if (bodyResult.reason === 'too-large') return bodyTooLargeResponse();
    return NextResponse.json({ error: 'INVALID_REQUEST', message: 'Invalid JSON' }, { status: 400 });
  }

  const parsed = BatchUploadUrlRequestSchema.safeParse(bodyResult.value);
  if (!parsed.success) {
    return NextResponse.json(
      { error: 'INVALID_REQUEST', details: parsed.error.flatten() },
      { status: 400 }
    );
  }
  const { items } = parsed.data;

  // Mint rate limit (spec 334): per agent key charged per item, so
  // a batch of 50 costs 50 of the key's per-minute item budget;
  // browser sessions keep the per-IP request limit (one batch =
  // one request, unchanged).
  const limited = await enforceUploadMintRateLimit(
    request,
    resolved.agentKeyId,
    items.length
  );
  if (limited) return limited;

  const libraryBytes = items
    .filter((item) => item.purpose !== 'post-staging')
    .reduce((sum, item) => sum + item.fileSize, 0);
  if (libraryBytes > 0) {
    try {
      const quotaState = await (quotaStateProvider ?? defaultUploadQuotaState)(session.userId);
      // Admins are never storage-gated (audit fix 2026-11-01).
      if (quotaState && session.role !== 'admin') {
        const check = checkStorageQuota(quotaState, libraryBytes);
        if (!check.allowed) {
          return NextResponse.json(
            { error: 'STORAGE_QUOTA_EXCEEDED', message: check.message },
            { status: check.noQuota ? 403 : 413 }
          );
        }
      }
    } catch {
      return NextResponse.json(
        { error: 'Your storage could not be checked. Please try again.' },
        { status: 500 }
      );
    }
  }

  const storage = storageService ?? getStorageService();
  const results = await mapWithConcurrency(
    items,
    10,
    async (item): Promise<BatchUploadUrlItemResult> => {
      const clientKey = item.clientKey ?? null;
      try {
        const minted = await mintUploadUrls(storage, session.userId, item);
        return { ok: true, clientKey, ...minted };
      } catch (err) {
        logServerError('[media/upload-url/batch] Failed to mint upload URLs', err, {
          source: 'media-upload-url-batch',
          subdomain,
        });
        return {
          ok: false,
          clientKey,
          error: 'INTERNAL_ERROR',
          message: 'Failed to create upload URLs for this file. Please try again.',
        };
      }
    }
  );

  const payload = BatchUploadUrlResponseSchema.parse({ results });
  const anyFailed = results.some((result) => !result.ok);
  return NextResponse.json(payload, { status: anyFailed ? 207 : 200 });
}

export async function POST(
  request: NextRequest,
  context: { params: Promise<{ subdomain: string }> }
): Promise<NextResponse> {
  const { subdomain } = await context.params;
  return handleCreateBatchUploadUrls(request, subdomain);
}
