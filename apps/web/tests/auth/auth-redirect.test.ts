import { describe, it, expect } from 'vitest';
import { sanitizeAuthRedirectUrl } from '../../src/lib/auth-redirect';

describe('Open Redirect Defense - sanitizeAuthRedirectUrl (Spec 017 / AUTH-01)', () => {
  const subdomain = 'acmecorp';
  const rootDomain = 'localhost:3000';
  const defaultHome = 'http://acmecorp.localhost:3000/';

  it('allows safe relative paths starting with single forward slash', () => {
    expect(sanitizeAuthRedirectUrl('/media', subdomain, rootDomain)).toBe(
      'http://acmecorp.localhost:3000/media'
    );
    expect(sanitizeAuthRedirectUrl('/accounts', subdomain, rootDomain)).toBe(
      'http://acmecorp.localhost:3000/accounts'
    );
  });

  it('rejects protocol-relative URLs (//evil.com) and falls back to default home', () => {
    expect(sanitizeAuthRedirectUrl('//evil.com', subdomain, rootDomain)).toBe(defaultHome);
    expect(sanitizeAuthRedirectUrl('//attacker.com/subdomain', subdomain, rootDomain)).toBe(defaultHome);
    expect(sanitizeAuthRedirectUrl('/\\evil.com', subdomain, rootDomain)).toBe(defaultHome);
  });

  it('rejects external URLs attempting subdomain substring spoofing', () => {
    expect(sanitizeAuthRedirectUrl('https://evil.com/?acmecorp', subdomain, rootDomain)).toBe(defaultHome);
    expect(sanitizeAuthRedirectUrl('https://evil.com/acmecorp', subdomain, rootDomain)).toBe(defaultHome);
    expect(sanitizeAuthRedirectUrl('https://acmecorp.evil.com', subdomain, rootDomain)).toBe(defaultHome);
    expect(sanitizeAuthRedirectUrl('https://attacker.com#acmecorp', subdomain, rootDomain)).toBe(defaultHome);
  });

  it('rejects dangerous schemes such as javascript:, data:, and vbscript:', () => {
    expect(sanitizeAuthRedirectUrl('javascript:alert(1)', subdomain, rootDomain)).toBe(defaultHome);
    expect(sanitizeAuthRedirectUrl('data:text/html,<script>alert(1)</script>', subdomain, rootDomain)).toBe(defaultHome);
  });

  it('accepts exact fully-qualified URL matching the users specific tenant workspace', () => {
    const validFullUrl = 'http://acmecorp.localhost:3000/media?filter=ready';
    expect(sanitizeAuthRedirectUrl(validFullUrl, subdomain, rootDomain)).toBe(validFullUrl);
  });

  it('handles null, undefined, whitespace, or malformed inputs gracefully', () => {
    expect(sanitizeAuthRedirectUrl(null, subdomain, rootDomain)).toBe(defaultHome);
    expect(sanitizeAuthRedirectUrl(undefined, subdomain, rootDomain)).toBe(defaultHome);
    expect(sanitizeAuthRedirectUrl('', subdomain, rootDomain)).toBe(defaultHome);
    expect(sanitizeAuthRedirectUrl('   ', subdomain, rootDomain)).toBe(defaultHome);
    expect(sanitizeAuthRedirectUrl('not-a-url', subdomain, rootDomain)).toBe(defaultHome);
  });

  it('routes to tenant path on Cloudflare preview environments without wildcard subdomains', () => {
    // No deployment-URL env exists on Cloudflare (no VERCEL_URL
    // equivalent): the preview host comes from the request host.
    const previewHost = 'fbuploadpro-git-preview-test.workers.dev';
    expect(sanitizeAuthRedirectUrl(null, subdomain, 'localhost:3000', previewHost)).toBe(
      'https://fbuploadpro-git-preview-test.workers.dev/tenant/acmecorp'
    );
    expect(
      sanitizeAuthRedirectUrl('/media', subdomain, 'localhost:3000', previewHost)
    ).toBe('https://fbuploadpro-git-preview-test.workers.dev/media');
    expect(
      sanitizeAuthRedirectUrl(
        'https://fbuploadpro-git-preview-test.workers.dev/tenant/acmecorp',
        subdomain,
        'localhost:3000',
        previewHost
      )
    ).toBe('https://fbuploadpro-git-preview-test.workers.dev/tenant/acmecorp');
  });

  it('routes to requestHost /tenant/[subdomain] when request originates from a .workers.dev host even if rootDomain is a custom domain', () => {
    expect(
      sanitizeAuthRedirectUrl(
        null,
        subdomain,
        'vinsmokemedia.online',
        'fbuploadpro-preview.workers.dev'
      )
    ).toBe('https://fbuploadpro-preview.workers.dev/tenant/acmecorp');
  });

  it('routes to https://<subdomain>.<customDomain>/ when rootDomain is configured and request originates from custom domain', () => {
    expect(
      sanitizeAuthRedirectUrl(
        null,
        subdomain,
        'vinsmokemedia.online',
        'app.vinsmokemedia.online'
      )
    ).toBe('https://acmecorp.vinsmokemedia.online/');
    expect(
      sanitizeAuthRedirectUrl(
        'https://acmecorp.vinsmokemedia.online/',
        subdomain,
        'vinsmokemedia.online'
      )
    ).toBe('https://acmecorp.vinsmokemedia.online/');
  });

  it('strips nested returnUrl parameters from redirect targets to prevent echo loops', () => {
    expect(
      sanitizeAuthRedirectUrl(
        'https://acmecorp.vinsmokemedia.online/?returnUrl=https%3A%2F%2Facmecorp.vinsmokemedia.online%2F',
        subdomain,
        'vinsmokemedia.online'
      )
    ).toBe('https://acmecorp.vinsmokemedia.online/');

    expect(
      sanitizeAuthRedirectUrl(
        '/dashboard?returnUrl=/login',
        subdomain,
        'vinsmokemedia.online'
      )
    ).toBe('https://acmecorp.vinsmokemedia.online/dashboard');
  });
});
