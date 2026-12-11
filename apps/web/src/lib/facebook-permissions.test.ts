/**
 * Facebook scope check — the comparison behind hard scope rejection.
 *
 * A global-app account must grant all seven requested scopes before
 * anything is saved; a BYOC account must grant its seven. A declined,
 * absent, or oddly-statused scope is missing, and the rejection
 * names the missing scope in plain language. `public_profile` is
 * requested only on the BYOC set (spec 317): a declined
 * `public_profile` blocks a BYOC connect but never a global one.
 */
import { describe, expect, it } from 'vitest';
import {
  buildScopeRejectionMessage,
  findMissingScopes,
  parseFacebookPermissions,
  parseMissingScopesParam,
  REQUIRED_FACEBOOK_SCOPES,
  REQUIRED_FACEBOOK_SCOPES_BYOC,
} from '@/lib/facebook-permissions';

const ALL_GRANTED = [
  { permission: 'pages_show_list', status: 'granted' },
  { permission: 'pages_read_engagement', status: 'granted' },
  { permission: 'pages_manage_posts', status: 'granted' },
  { permission: 'pages_manage_engagement', status: 'granted' },
  { permission: 'business_management', status: 'granted' },
  { permission: 'read_insights', status: 'granted' },
  { permission: 'pages_read_user_content', status: 'granted' },
];

describe('findMissingScopes', () => {
  it('requires seven scopes on the global set and seven on the BYOC set', () => {
    expect(REQUIRED_FACEBOOK_SCOPES).toHaveLength(7);
    expect(REQUIRED_FACEBOOK_SCOPES).toContain('pages_read_user_content');
    expect(REQUIRED_FACEBOOK_SCOPES).not.toContain('public_profile');
    expect(REQUIRED_FACEBOOK_SCOPES_BYOC).toHaveLength(7);
    expect(REQUIRED_FACEBOOK_SCOPES_BYOC).not.toContain(
      'pages_read_user_content'
    );
    expect(REQUIRED_FACEBOOK_SCOPES_BYOC).toContain('public_profile');
  });

  it('reports nothing missing when all seven scopes are granted', () => {
    expect(findMissingScopes(ALL_GRANTED)).toEqual([]);
  });

  it('reports pages_read_user_content as missing when it is absent', () => {
    const permissions = ALL_GRANTED.filter(
      (entry) => entry.permission !== 'pages_read_user_content'
    );
    expect(findMissingScopes(permissions)).toEqual([
      'pages_read_user_content',
    ]);
  });

  it('never rejects a BYOC account for pages_read_user_content', () => {
    // A BYOC app may not hold the global-only scope, so the BYOC gate
    // must not ask for it: the same permission list passes the
    // BYOC set while failing the global set. (The BYOC list grants
    // public_profile instead — it is a BYOC scope, not a global one.)
    const byocGranted = [
      ...ALL_GRANTED.filter(
        (entry) => entry.permission !== 'pages_read_user_content'
      ),
      { permission: 'public_profile', status: 'granted' },
    ];
    expect(
      findMissingScopes(byocGranted, REQUIRED_FACEBOOK_SCOPES_BYOC)
    ).toEqual([]);
    expect(findMissingScopes(byocGranted)).toEqual([
      'pages_read_user_content',
    ]);
  });

  it('reports a declined scope as missing', () => {
    const permissions = ALL_GRANTED.map((entry) =>
      entry.permission === 'pages_manage_posts'
        ? { ...entry, status: 'declined' }
        : entry
    );
    expect(findMissingScopes(permissions)).toEqual(['pages_manage_posts']);
  });

  it('reports an absent scope as missing', () => {
    const permissions = ALL_GRANTED.filter(
      (entry) => entry.permission !== 'business_management'
    );
    expect(findMissingScopes(permissions)).toEqual(['business_management']);
  });

  it('never treats an unknown status as granted', () => {
    const permissions = ALL_GRANTED.map((entry) =>
      entry.permission === 'pages_show_list'
        ? { ...entry, status: 'unknown_status' }
        : entry
    );
    expect(findMissingScopes(permissions)).toEqual(['pages_show_list']);
  });

  it('reports a declined read_insights as missing', () => {
    const permissions = ALL_GRANTED.map((entry) =>
      entry.permission === 'read_insights'
        ? { ...entry, status: 'declined' }
        : entry
    );
    expect(findMissingScopes(permissions)).toEqual(['read_insights']);
  });

  it('treats a declined public_profile as missing only on the BYOC set (spec 317)', () => {
    // The global flow no longer requests public_profile, so declining
    // it must not block a global connect — but BYOC still requires
    // it, so the same permission list fails the BYOC gate.
    const withDeclinedPublicProfile = [
      ...ALL_GRANTED,
      { permission: 'public_profile', status: 'declined' },
    ];
    expect(findMissingScopes(withDeclinedPublicProfile)).toEqual([]);
    expect(
      findMissingScopes(
        withDeclinedPublicProfile,
        REQUIRED_FACEBOOK_SCOPES_BYOC
      )
    ).toEqual(['public_profile']);
  });

  it('ignores unrelated permissions and treats a missing list as all missing', () => {
    expect(
      findMissingScopes([{ permission: 'user_likes', status: 'granted' }])
    ).toHaveLength(7);
    expect(findMissingScopes(null)).toHaveLength(7);
    expect(findMissingScopes(undefined)).toHaveLength(7);
    // …and seven against the BYOC set.
    expect(
      findMissingScopes(
        [{ permission: 'user_likes', status: 'granted' }],
        REQUIRED_FACEBOOK_SCOPES_BYOC
      )
    ).toHaveLength(7);
  });
});

describe('buildScopeRejectionMessage', () => {
  it('names the actually missing scope in plain language, not just posting', () => {
    expect(buildScopeRejectionMessage(['pages_manage_posts'])).toBe(
      'This Facebook account was not connected. A required permission — posting to Pages — was declined. Please reconnect and allow all requested permissions to continue.'
    );
  });

  it('names every missing scope when more than one is declined', () => {
    expect(
      buildScopeRejectionMessage(['pages_show_list', 'business_management'])
    ).toBe(
      'This Facebook account was not connected. Required permissions — viewing your Pages and managing your business — were declined. Please reconnect and allow all requested permissions to continue.'
    );
  });

  it('names the new scopes in plain language when they are declined', () => {
    expect(buildScopeRejectionMessage(['read_insights'])).toBe(
      'This Facebook account was not connected. A required permission — reading Page insights — was declined. Please reconnect and allow all requested permissions to continue.'
    );
    expect(buildScopeRejectionMessage(['public_profile'])).toBe(
      'This Facebook account was not connected. A required permission — viewing your public profile — was declined. Please reconnect and allow all requested permissions to continue.'
    );
    expect(buildScopeRejectionMessage(['pages_read_user_content'])).toBe(
      'This Facebook account was not connected. A required permission — reading Page posts and content — was declined. Please reconnect and allow all requested permissions to continue.'
    );
  });
});

describe('parseFacebookPermissions / parseMissingScopesParam', () => {
  it('extracts the data list and rejects malformed payloads', () => {
    expect(parseFacebookPermissions({ data: ALL_GRANTED })).toEqual(ALL_GRANTED);
    expect(parseFacebookPermissions({ data: 'nope' })).toEqual([]);
    expect(parseFacebookPermissions(null)).toEqual([]);
  });

  it('keeps only recognised scopes from a redirect param', () => {
    expect(
      parseMissingScopesParam('pages_manage_posts,bogus_scope')
    ).toEqual(['pages_manage_posts']);
    expect(parseMissingScopesParam(null)).toEqual([]);
  });
});
