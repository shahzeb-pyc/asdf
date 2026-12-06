'use client';

/**
 * Feature-section cap display (Facebook / Instagram / Threads).
 *
 * Reads the billing entitlement endpoint — the same source the
 * server gates enforce — so the numbers shown are the numbers the
 * add endpoints enforce: `used` counts destinations registered
 * against the plan, `allowed` is the purchased count, and
 * `remaining` is what is left. The display renders only for an
 * active paid plan: while loading, on error, for Free/expired
 * users, and for admins (who are never capped) it renders nothing,
 * so it can never flash a wrong number. Freshness comes from the
 * shared query's once-per-session seed — the cap refreshes only
 * after a purchase or a manual refresh, like every other plan
 * surface; no polling, no focus refetch.
 */
import * as React from 'react';

import type { SubscriptionPlatform } from '@fbuploadpro/contracts';
import { useSharedEntitlement } from './entitlement-provider';

export interface FeatureCap {
  used: number;
  allowed: number;
  remaining: number;
  atCap: boolean;
}

type CapPlatform = Extract<SubscriptionPlatform, 'facebook' | 'instagram' | 'threads'>;

export function useFeatureCap(
  subdomain: string,
  platform: CapPlatform
): { cap: FeatureCap | null; isLoading: boolean } {
  void subdomain;
  // Proven-only (billing audit fix, this build): read the shared
  // entitlement, never a private query's retained last success, so
  // a failed refetch clears the cap to neutral like the gate, the
  // sidebar word and My Plan do, instead of showing stale numbers.
  const shared = useSharedEntitlement();
  const data = shared.entitlement;
  const cap = React.useMemo<FeatureCap | null>(() => {
    if (!data || data.plan !== 'paid' || !data.active) return null;
    const used = data.usage[platform];
    const allowed = data.counts[platform];
    const remaining = Math.max(0, allowed - used);
    return { used, allowed, remaining, atCap: remaining === 0 };
  }, [data, platform]);
  return { cap, isLoading: shared.isLoading };
}

export function FeatureCapText({
  cap,
  platform,
}: Readonly<{ cap: FeatureCap; platform: CapPlatform }>) {
  const noun = platform === 'facebook' ? 'pages' : 'accounts';
  // "used", not "connected" (audit fix 2026-11-01): the count is
  // feature usage registered against the cap, not the number of
  // connected accounts.
  const text = cap.atCap
    ? `${cap.used} of ${cap.allowed} ${noun} used · Limit reached`
    : `${cap.used} of ${cap.allowed} ${noun} used · ${cap.remaining} remaining`;
  return (
    <p data-testid="feature-cap-text" className="m-0 text-body text-ink-dim">
      {text}
    </p>
  );
}

/**
 * Cap pill (spec 283, ADU top-section remake): the same cap data as
 * `FeatureCapText`, shown as a white pill beside Add Page — a
 * circular progress ring (r=7, circumference 44, gold arc =
 * used / allowed, rotated -90 so it starts at the top) plus
 * "{used} / {allowed} pages" with thousands separators. At cap the
 * ring is full and the text reads "Limit reached". Same
 * null-when-no-cap semantics as `FeatureCapText` — the caller
 * renders nothing when `cap` is null (Free/expired/admin), so this
 * component never has to decide that itself. The ring arc uses the
 * link token — the same gold as the Accounts tab underline — and
 * the track uses the hairline token; both are token utilities, not
 * literals.
 */
const CAP_RING_CIRCUMFERENCE = 44;

export function FeatureCapPill({
  cap,
  platform,
}: Readonly<{ cap: FeatureCap; platform: CapPlatform }>) {
  const noun = platform === 'facebook' ? 'pages' : 'accounts';
  const fraction =
    cap.allowed > 0 ? Math.min(1, Math.max(0, cap.used / cap.allowed)) : 0;
  const arc = cap.atCap
    ? CAP_RING_CIRCUMFERENCE
    : Math.round(fraction * CAP_RING_CIRCUMFERENCE * 10) / 10;
  const text = cap.atCap
    ? 'Limit reached'
    : `${cap.used.toLocaleString('en-US')} / ${cap.allowed.toLocaleString('en-US')} ${noun}`;
  return (
    <span
      data-testid="feature-cap-pill"
      className="inline-flex items-center gap-2 rounded-full border border-line bg-panel px-3 py-1.75 text-body font-bold whitespace-nowrap tabular-nums text-ink"
    >
      <svg viewBox="0 0 18 18" className="size-4.5 shrink-0" aria-hidden="true">
        <circle cx="9" cy="9" r="7" fill="none" strokeWidth="3" className="stroke-line" />
        <circle
          data-testid="feature-cap-pill-ring-arc"
          cx="9"
          cy="9"
          r="7"
          fill="none"
          strokeWidth="3"
          strokeLinecap="round"
          strokeDasharray={`${arc} ${CAP_RING_CIRCUMFERENCE}`}
          transform="rotate(-90 9 9)"
          className="stroke-link"
        />
      </svg>
      {text}
    </span>
  );
}
