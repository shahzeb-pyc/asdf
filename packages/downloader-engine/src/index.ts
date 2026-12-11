/**
 * Downloader engine — the shared fetch-timeout helpers, imported by the
 * web (@/lib/http/fetch-with-timeout re-exports them for the Facebook
 * OAuth callback, connect platforms and app-verify). The
 * download-resolution modules (resolvers, extractors, mime, errors)
 * were deleted with spec 314, when the Media Library Download feature
 * — their only consumer, alongside the deleted Cloudflare download
 * consumer — was removed entirely. This package keeps its name so
 * the web's import specifier is unchanged.
 */
export * from './http.js';
