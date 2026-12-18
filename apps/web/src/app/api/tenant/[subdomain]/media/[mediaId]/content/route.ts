import { type NextRequest, NextResponse } from 'next/server';
import {
  MAX_TEXT_PREVIEW_BYTES,
  MediaTextContentResponseSchema,
  type DatabaseClient,
} from '@fbuploadpro/contracts';
import type { SupabaseClient } from '@supabase/supabase-js';
import { resolveTenantSession } from '@/lib/agent-auth';
import { isLegacyClient, getRouteSupabase } from '@/lib/route-auth';
import { logServerError } from '@/lib/server-analytics';
import { createS3FetchTransport } from '@/lib/storage-signed-fetch';

/**
 * Text preview content (spec 337): the capped head of a library
 * text file, decoded server-side for the preview modal.
 *
 * Why a route instead of fetching the public URL in the browser:
 * B2 CORS for the app origins is unverified, and an uncapped fetch
 * would pull a 500 MB .txt whole. This route authenticates like
 * the other media reads, proves ownership from the row, reads at
 * most MAX_TEXT_PREVIEW_BYTES from storage, and reports truncation
 * explicitly. The client renders `content` as text only, never
 * HTML. There is no download action (spec 314 removed library
 * download deliberately); this is a preview read.
 */

const UUID_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

/** Reads at most `maxBytes` from the start of a stored object. */
export interface TextObjectReader {
  readHead(
    key: string,
    maxBytes: number
  ): Promise<{ body: Uint8Array; totalBytes: number | null } | null>;
}

export function createDefaultTextObjectReader(): TextObjectReader {
  return {
    async readHead(key, maxBytes) {
      const fetched = createS3FetchTransport();
      if (!fetched) return null;
      return fetched.transport.getObjectRange(key, maxBytes);
    },
  };
}

interface TextMediaRow {
  id: string;
  media_type: string;
  storage_key: string;
  file_size: number | string;
}

async function loadOwnedRow(
  dbClient: DatabaseClient | SupabaseClient | undefined,
  userId: string,
  mediaId: string
): Promise<TextMediaRow | null> {
  if (isLegacyClient(dbClient)) {
    const rows = (await dbClient.query(
      `SELECT id, media_type, storage_key, file_size
         FROM media_items
        WHERE id = $1 AND user_id = $2`,
      [mediaId, userId]
    )) as TextMediaRow[];
    return rows[0] ?? null;
  }
  const supabase = getRouteSupabase(dbClient as SupabaseClient | undefined);
  if (!supabase) return null;
  const { data, error } = await supabase
    .from('media_items')
    .select('id, media_type, storage_key, file_size')
    .eq('id', mediaId)
    .eq('user_id', userId)
    .maybeSingle();
  if (error) throw error;
  return (data as TextMediaRow | null) ?? null;
}

export async function handleGetMediaTextContent(
  request: NextRequest,
  subdomain: string,
  mediaId: string,
  dbClient?: DatabaseClient | SupabaseClient,
  reader: TextObjectReader = createDefaultTextObjectReader()
): Promise<NextResponse> {
  const resolved = await resolveTenantSession(request, subdomain, {
    allowAgentKey: true,
    dbClient,
  });
  if ('errorResponse' in resolved) return resolved.errorResponse;
  const session = resolved.session;

  if (!UUID_REGEX.test(mediaId)) {
    return NextResponse.json(
      { error: 'INVALID_REQUEST', message: 'Invalid media ID format' },
      { status: 400 }
    );
  }

  try {
    const row = await loadOwnedRow(dbClient, session.userId, mediaId);
    if (!row) {
      return NextResponse.json(
        { error: 'NOT_FOUND', message: 'Media item not found' },
        { status: 404 }
      );
    }
    if (row.media_type !== 'text') {
      return NextResponse.json(
        {
          error: 'NOT_TEXT',
          message: 'Only text files have readable content',
        },
        { status: 400 }
      );
    }

    const fileSize = Number(row.file_size);
    const head = await reader.readHead(row.storage_key, MAX_TEXT_PREVIEW_BYTES);
    if (!head) {
      logServerError('[media/content] stored object missing', null, {
        source: 'media-text-content',
        subdomain,
        mediaId,
      });
      return NextResponse.json(
        {
          error: 'CONTENT_UNAVAILABLE',
          message: 'This file could not be read. Please try again.',
        },
        { status: 502 }
      );
    }

    // Decode as UTF-8, replacing invalid sequences rather than
    // failing the preview; strip a BOM so it never renders.
    const content = new TextDecoder('utf-8').decode(head.body).replace(/^\uFEFF/, '');
    const totalBytes = head.totalBytes ?? fileSize;
    const truncated =
      totalBytes > head.body.byteLength || fileSize > MAX_TEXT_PREVIEW_BYTES;

    return NextResponse.json(
      MediaTextContentResponseSchema.parse({
        mediaId: row.id,
        content,
        truncated,
        fileSize,
      })
    );
  } catch (err) {
    logServerError('[media/content] failed to read text content', err, {
      source: 'media-text-content',
      subdomain,
      mediaId,
    });
    return NextResponse.json(
      {
        error: 'CONTENT_UNAVAILABLE',
        message: 'This file could not be read. Please try again.',
      },
      { status: 500 }
    );
  }
}

export async function GET(
  request: NextRequest,
  context: { params: Promise<{ subdomain: string; mediaId: string }> }
): Promise<NextResponse> {
  const { subdomain, mediaId } = await context.params;
  return handleGetMediaTextContent(request, subdomain, mediaId);
}
