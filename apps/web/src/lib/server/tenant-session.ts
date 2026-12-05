import { cookies } from 'next/headers';
import { NextResponse } from 'next/server';
import {
  DomainError,
  DomainErrorCode,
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
 * no cookie or the token is invalid — callers turn null into 401 via
 * `requireSession`. Anything else throws: a `cookies()` failure means
 * there is no request scope (a programming error, never an
 * unauthenticated visitor), and a verification failure that is not an
 * invalid token (missing/short secret, crypto failure) is a real
 * failure — both must surface instead of silently answering 401.
 */
export async function verifySessionCookie(
  cookieHeader?: string
): Promise<SessionPayload | null> {
  let header = cookieHeader;
  if (header === undefined) {
    // Deliberately uncaught: `cookies()` only throws outside a request
    // scope, which is a broken render, not an unauthenticated visitor.
    header = (await cookies()).toString();
  }
  const token = parseSessionCookieValue(header);
  if (!token) return null;
  try {
    return await verifySessionToken(token, getSessionSecret());
  } catch (error) {
    // A malformed, tampered, or expired token is an expected auth
    // outcome — null becomes 401 via requireSession. Any other failure
    // (missing/short secret, crypto failure) is real: surface it
    // instead of silently answering 401 to every visitor.
    if (
      error instanceof DomainError &&
      error.code === DomainErrorCode.UNAUTHORIZED
    ) {
      return null;
    }
    throw error;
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
