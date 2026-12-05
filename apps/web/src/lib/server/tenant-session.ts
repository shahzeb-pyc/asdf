import { cookies } from 'next/headers';
import { NextResponse } from 'next/server';
import {
  getSessionSecret,
  verifySessionToken,
  type SessionPayload,
} from '@fbuploadpro/contracts';
import {
  ApiError,
  httpError,
  isApiError,
  sessionExpiredError,
} from '@/lib/api/errors';

const SESSION_COOKIE_NAME = 'fbup_session';

/**
 * Extract the `fbup_session` cookie value from a raw Cookie header.
 * Mirrors what `NextRequest.cookies.get('fbup_session')?.value` returns
 * (decoded), without needing a request object.
 */
export function parseSessionCookieValue(cookieHeader: string): string | null {
  for (const part of cookieHeader.split(';')) {
    const trimmed = part.trim();
    if (!trimmed.startsWith(`${SESSION_COOKIE_NAME}=`)) continue;
    const raw = trimmed.slice(SESSION_COOKIE_NAME.length + 1);
    try {
      return decodeURIComponent(raw);
    } catch {
      return raw;
    }
  }
  return null;
}

/**
 * Verify the tenant session from a cookie header.
 *
 * Pass the request's cookie header explicitly (API routes) or omit it
 * (server components / data functions — reads `cookies()` from
 * `next/headers`). Returns the session payload, or null when there is
 * no cookie, the token is invalid, or the header cannot be read.
 * Never throws — callers decide the failure response.
 */
export async function verifySessionCookie(
  cookieHeader?: string
): Promise<SessionPayload | null> {
  let header = cookieHeader;
  if (header === undefined) {
    try {
      header = (await cookies()).toString();
    } catch {
      return null;
    }
  }
  const token = parseSessionCookieValue(header);
  if (!token) return null;
  try {
    return await verifySessionToken(token, getSessionSecret());
  } catch {
    return null;
  }
}

/**
 * Require a verified session, or throw the shared session-expired error
 * (maps to 401 through `tenantErrorResponse`; data functions surface it
 * directly so the client refetches / redirects to sign-in).
 */
export function requireSession(
  session: SessionPayload | null
): SessionPayload {
  if (!session) throw sessionExpiredError();
  return session;
}

/**
 * Map a data-function error to the API response the routes used to build
 * inline: ApiError carries its status and message (401 answers
 * `{ error: 'Unauthorized' }` exactly as before); anything else is
 * rethrown so Next.js answers 500 — a data-function bug must fail loud,
 * never render an empty page or swallow the failure.
 */
export function tenantErrorResponse(error: unknown): NextResponse {
  if (isApiError(error) && error.status !== undefined) {
    return NextResponse.json(
      { error: error.status === 401 ? 'Unauthorized' : error.message },
      { status: error.status }
    );
  }
  throw error;
}

/** Re-exported so data functions can throw with the route's exact status. */
export { ApiError, httpError };
