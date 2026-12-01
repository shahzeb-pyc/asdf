/**
 * Static-asset cache drift guard (spec 267).
 *
 * Cloudflare Workers Static Assets serves every file with
 * `Cache-Control: public, max-age=0, must-revalidate` unless
 * `public/_headers` says otherwise — and the worker never runs in
 * front of static assets, so next.config.ts headers() cannot fix it.
 * The `_headers` file is copied verbatim by the OpenNext build into
 * `.open-next/assets`, which is what the asset layer reads. These
 * assertions fail if the immutable rule for the hashed
 * `/_next/static/*` tree is removed or weakened (each revalidation
 * round-trip per chunk/CSS/font on every visit comes back), or if a
 * catch-all Cache-Control rule is added (Cloudflare joins duplicate
 * header values and the policy contradicts itself).
 */
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const headersFile = readFileSync(
  path.resolve(process.cwd(), 'public/_headers'),
  'utf8'
);

describe('public/_headers static-asset caching (spec 267)', () => {
  it('gives hashed build assets a 1-year immutable cache', () => {
    expect(headersFile).toContain('/_next/static/*');
    expect(headersFile).toContain(
      'Cache-Control: public, max-age=31536000, immutable'
    );
  });

  it('sets Cache-Control only for the hashed tree, never catch-all', () => {
    const cacheControlLines = headersFile
      .split('\n')
      .filter((line) => line.trim().startsWith('Cache-Control:'));
    expect(cacheControlLines).toHaveLength(1);
    expect(headersFile).not.toMatch(/^\/\*\s*$/m);
  });
});
