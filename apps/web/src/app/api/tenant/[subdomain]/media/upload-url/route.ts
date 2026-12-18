import { type NextRequest, NextResponse } from 'next/server';
import {
  UploadUrlRequestSchema,
  type IStorageService,
} from '@fbuploadpro/contracts';
import { resolveTenantSession } from '@/lib/agent-auth';
import { getStorageService } from '../../../../../../lib/storage';
import { bodyTooLargeResponse, enforceUploadMintRateLimit, readJsonBody } from '@/lib/request-body';
import { checkStorageQuota } from '@/lib/billing/storage-quota';
import {
  defaultUploadQuotaState,
  mintUploadUrls,
  type UploadQuotaStateProvider,
} from '../upload-lib';

export type UploadUrlQuotaStateProvider = UploadQuotaStateProvider;

export async function handleCreateUploadUrl(
  request: NextRequest,
  subdomain: string,
  storageService?: IStorageService,
  quotaStateProvider?: UploadUrlQuotaStateProvider
): Promise<NextResponse> {
  const resolved = await resolveTenantSession(request, subdomain, {
    allowAgentKey: true,
  });
  if ('errorResponse' in resolved) return resolved.errorResponse;
  const session = resolved.session;

  // 3. Request payload validation
  const bodyResult = await readJsonBody(request);
  if (!bodyResult.ok) {
    if (bodyResult.reason === 'too-large') return bodyTooLargeResponse();
    return NextResponse.json({ error: 'INVALID_REQUEST', message: 'Invalid JSON' }, { status: 400 });
  }
  const rawBody: unknown = bodyResult.value;

  const parsed = UploadUrlRequestSchema.safeParse(rawBody);
  if (!parsed.success) {
    return NextResponse.json(
      { error: 'INVALID_REQUEST', details: parsed.error.flatten() },
      { status: 400 }
    );
  }

  const body = parsed.data;

  // 3a. Mint rate limit (spec 334): per agent key when a key was
  // presented, per IP for browser sessions. Runs after auth and
  // validation so identity is known and invalid requests are free.
  const limited = await enforceUploadMintRateLimit(request, resolved.agentKeyId, 1);
  if (limited) return limited;

  // 3b. Storage quota gate (declared size — advisory: a presigned PUT
  // carries no size bound, so the confirm step re-checks the verified
  // size before anything lands). No active period → quota 0 → refused.
  // Composer staged uploads skip this gate entirely: post-staging
  // bytes never enter the Media Library (no media_items row, not
  // counted in usage), so a plan with no library storage must not
  // refuse them. The plan is still enforced at queue/publish.
  // Library uploads keep the gate exactly as before.
  if (body.purpose !== 'post-staging') {
    try {
      const quotaState = await (quotaStateProvider ?? defaultUploadQuotaState)(session.userId);
      // Admins are never storage-gated (audit fix 2026-11-01).
      if (quotaState && session.role !== 'admin') {
        const check = checkStorageQuota(quotaState, body.fileSize);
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

  // 4-6. Build isolated object keys and presign both PUTs (shared
  // with the batch mint route, spec 333).
  const storage = storageService ?? getStorageService();
  const responsePayload = await mintUploadUrls(storage, session.userId, body);

  return NextResponse.json(responsePayload);
}

export async function POST(
  request: NextRequest,
  context: { params: Promise<{ subdomain: string }> }
): Promise<NextResponse> {
  const { subdomain } = await context.params;
  return handleCreateUploadUrl(request, subdomain);
}
