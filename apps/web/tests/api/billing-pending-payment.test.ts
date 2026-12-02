import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';
import { NextRequest } from 'next/server';

import { POST as postBank } from '@/app/api/tenant/[subdomain]/billing/payments/route';

/**
 * One pending payment per user: while any payment with status
 * 'pending' exists for the user, bank submissions are
 * refused with 409 and create nothing — no row, no R2 write (the
 * screenshot uploads before the payment POST now, so the payment
 * route itself never touches storage). After the pending payment is
 * approved or rejected, submissions work again. A race that slips
 * past the check collides on the one-pending-per-user index (23505)
 * and gets the same 409.
 *
 * Tested against a small thenable fake Supabase client — no real
 * database or storage call.
 */

const userId = '11111111-1111-4111-a111-111111111111';

const authRole = vi.hoisted(() => ({ role: 'user' }));

const storageState = vi.hoisted(() => ({
  writeBackend: {
    kind: 'r2',
    config: {
      accountId: 'test-account',
      accessKeyId: 'test-key',
      secretAccessKey: 'test-secret',
      bucketName: 'r2-bucket',
      publicUrl: 'https://media.example.com',
    },
  } as { kind: string; config: Record<string, string>; publicUrl?: string } | null,
  r2Config: {
    accountId: 'test-account',
    accessKeyId: 'test-key',
    secretAccessKey: 'test-secret',
    bucketName: 'r2-bucket',
    publicUrl: 'https://media.example.com',
  } as Record<string, string> | null,
  fetchScript: [
    { status: 200, headers: { 'content-length': '1234', 'content-type': 'image/png' } },
  ] as Array<{ status: number; headers?: Record<string, string>; body?: string }>,
  fetchCalls: [] as Array<{ url: string; method: string }>,
}));

vi.mock('@/lib/route-auth', () => ({
  authenticateTenantRoute: vi.fn(async () => ({
    session: {
      userId,
      email: 'buyer@example.com',
      name: 'Buyer',
      subdomain: 'acme',
      role: authRole.role,
      status: 'active',
    },
  })),
}));

vi.mock('@/lib/server-analytics', () => ({
  logServerError: vi.fn(),
}));

type Row = Record<string, unknown>;

interface FakeDb {
  payments: Row[];
  coupons: Row[];
  redemptions: Row[];
  insertViolation: boolean;
  insertError: boolean;
  linkError: boolean;
  putObjectCalls: number;
  failReleaseOnce: boolean;
}

let db: FakeDb;

const fakeClient = {
  from(table: string) {
    if (table === 'subscription_payments') {
      return new FakeBuilder(
        () => db.payments,
        (row) => {
          db.payments.push(row);
        },
        true
      );
    }
    if (table === 'subscription_periods') {
      // No active period in these tests (fresh-purchase pricing).
      return new FakeBuilder(() => []);
    }
    if (table === 'coupons') {
      return new FakeBuilder(() => db.coupons);
    }
    if (table === 'coupon_redemptions') {
      return new FakeBuilder(
        () => db.redemptions,
        (row) => {
          db.redemptions.push(row);
        }
      );
    }
    throw new Error(`unexpected table ${table}`);
  },
};

class FakeBuilder {
  private filters: Array<(r: Row) => boolean> = [];
  private limitN: number | null = null;
  private insertRow: Row | null = null;
  private updatePatch: Row | null = null;
  private deleteMode = false;

  constructor(
    private getRows: () => Row[],
    private pushRow?: (row: Row) => void,
    private violationApplies = false
  ) {}

  select(): this {
    return this;
  }

  eq(col: string, val: unknown): this {
    this.filters.push((r) => r[col] === val);
    return this;
  }

  is(col: string, val: unknown): this {
    this.filters.push((r) => (val === null ? r[col] == null : r[col] === val));
    return this;
  }

  lte(): this {
    return this;
  }

  gt(): this {
    return this;
  }

  order(): this {
    return this;
  }

  limit(n: number): this {
    this.limitN = n;
    return this;
  }

  insert(row: Row): this {
    this.insertRow = { ...row, id: `payment-${db.payments.length + 1}`, created_at: '2026-10-31T00:00:00.000Z' };
    return this;
  }

  update(patch: Row): this {
    this.updatePatch = patch;
    return this;
  }

  delete(): this {
    this.deleteMode = true;
    return this;
  }

  private matched(): Row[] {
    let rows = this.getRows().filter((r) => this.filters.every((f) => f(r)));
    if (this.limitN !== null) rows = rows.slice(0, this.limitN);
    return rows;
  }

  async single(): Promise<{ data: Row | null; error: { code: string } | null }> {
    if (this.insertRow) {
      if (db.insertViolation && this.violationApplies) {
        return { data: null, error: { code: '23505' } };
      }
      // Gated on the payments builder (violationApplies): a coupon
      // hold inserts a redemption first, and an insert failure there
      // is a different failure than a payment-insert failure.
      if (db.insertError && this.violationApplies) {
        return { data: null, error: { code: '42501' } };
      }
      this.pushRow?.(this.insertRow);
      const row = this.insertRow;
      this.insertRow = null;
      return { data: row, error: null };
    }
    const row = this.matched()[0] ?? null;
    return { data: row, error: row ? null : { code: 'PGRST116' } };
  }

  async maybeSingle(): Promise<{ data: Row | null; error: null }> {
    return { data: this.matched()[0] ?? null, error: null };
  }

  then(resolve: (value: { data: Row[]; error: { code: string } | null }) => void): void {
    if (this.deleteMode) {
      const rows = this.getRows();
      for (let i = rows.length - 1; i >= 0; i -= 1) {
        if (this.filters.every((f) => f(rows[i] as Row))) rows.splice(i, 1);
      }
      resolve({ data: [], error: null });
      return;
    }
    if (this.updatePatch) {
      // A failing coupon link: the payment-link update errors, so
      // the route deletes the payment and releases the coupon.
      const isLinkUpdate =
        this.getRows() === db.redemptions && this.updatePatch['payment_id'] !== undefined;
      if (isLinkUpdate && db.linkError) {
        resolve({ data: [], error: { code: '500' } });
        return;
      }
      // A failing coupon release: the flip update errors, so
      // releaseRedemption throws and the route logs it (then still
      // returns its 409/422 — the release failure never blocks the
      // refusal itself).
      const isReleaseFlip =
        this.getRows() === db.redemptions && this.updatePatch['status'] === 'released';
      if (isReleaseFlip && db.failReleaseOnce) {
        db.failReleaseOnce = false;
        resolve({ data: [], error: { code: '500' } });
        return;
      }
      const matched = this.matched();
      for (const row of matched) Object.assign(row, this.updatePatch);
      // The real client with .select('id') returns the updated ids;
      // coupon claim/release branches depend on a non-empty result.
      resolve({ data: matched.map((r) => ({ id: r['id'] })), error: null });
      return;
    }
    resolve({ data: this.matched(), error: null });
  }
}

const idempotencyOverride = vi.hoisted(() => ({
  lookup: null as null | ((...args: unknown[]) => unknown),
  store: null as null | ((...args: unknown[]) => unknown),
}));

vi.mock('@/lib/billing/route-helpers', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/billing/route-helpers')>();
  return {
    ...actual,
    getBillingAdminClient: () => fakeClient,
    lookupBillingIdempotency: (...args: unknown[]) =>
      idempotencyOverride.lookup
        ? idempotencyOverride.lookup(...args)
        : (actual.lookupBillingIdempotency as (...args: unknown[]) => unknown)(...args),
    storeBillingIdempotency: (...args: unknown[]) =>
      idempotencyOverride.store
        ? idempotencyOverride.store(...args)
        : (actual.storeBillingIdempotency as (...args: unknown[]) => unknown)(...args),
  };
});

vi.mock('@/lib/storage', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/storage')>();
  return {
    ...actual,
    getStorageService: () => ({
      putObject: vi.fn(async () => {
        db.putObjectCalls += 1;
      }),
    }),
    // The payments route verifies a bank screenshot against the active
    // write backend first, falling back to R2 on 404 (spec 278), via
    // the real signed-fetch transport — the stubbed global fetch below
    // answers the HEAD, so no live storage call ever leaves the test.
    // The rest of the module stays real: the transport needs
    // writeBackendBucket / encodeStorageKey / getB2Endpoint from it.
    getWriteBackendConfig: () => storageState.writeBackend,
    getR2Config: () => storageState.r2Config,
  };
});

function installScreenshotFetchStub() {
  let index = 0;
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init?: RequestInit) => {
      storageState.fetchCalls.push({ url, method: init?.method ?? 'GET' });
      const step =
        storageState.fetchScript[Math.min(index, storageState.fetchScript.length - 1)];
      index += 1;
      return new Response(step.body ?? '', {
        status: step.status,
        ...(step.headers ? { headers: step.headers } : {}),
      });
    })
  );
}

function resetScreenshotStorageState() {
  storageState.writeBackend = {
    kind: 'r2',
    config: {
      accountId: 'test-account',
      accessKeyId: 'test-key',
      secretAccessKey: 'test-secret',
      bucketName: 'r2-bucket',
      publicUrl: 'https://media.example.com',
    },
  };
  storageState.r2Config = {
    accountId: 'test-account',
    accessKeyId: 'test-key',
    secretAccessKey: 'test-secret',
    bucketName: 'r2-bucket',
    publicUrl: 'https://media.example.com',
  };
  storageState.fetchScript = [
    { status: 200, headers: { 'content-length': '1234', 'content-type': 'image/png' } },
  ];
  storageState.fetchCalls = [];
  installScreenshotFetchStub();
}

beforeEach(() => {
  resetScreenshotStorageState();
});

afterEach(() => {
  vi.unstubAllGlobals();
});

const ZERO_COUNTS = {
  facebook: 0,
  instagram: 0,
  threads: 0,
  x: 0,
  tiktok: 0,
  youtube: 0,
};

function seedPayment(overrides: Row = {}): Row {
  const row: Row = {
    id: `seed-${db.payments.length + 1}`,
    user_id: userId,
    method: 'bank',
    bank_method: 'easypaisa',
    status: 'pending',
    ...ZERO_COUNTS,
    amount_pkr: 70,
    is_upgrade: false,
    screenshot_storage_key: null,
    period_id: null,
    approved_at: null,
    created_at: '2026-10-31T00:00:00.000Z',
    ...overrides,
  };
  db.payments.push(row);
  return row;
}

const SCREENSHOT_KEY = `billing-screenshots/${userId}/22222222-2222-4222-a222-222222222222.png`;

function bankRequest(): NextRequest {
  return new NextRequest('http://localhost:3000/api/tenant/acme/billing/payments', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      counts: { ...ZERO_COUNTS, facebook: 1 },
      bankMethod: 'easypaisa',
      screenshotStorageKey: SCREENSHOT_KEY,
    }),
  });
}

function couponRow(overrides: Row = {}): Row {
  return {
    id: 'coupon-1',
    code: 'HALF50',
    kind: 'percent_multi',
    percent: 50,
    status: 'active',
    consumed_at: null,
    remaining_balance_pkr: null,
    created_at: '2026-10-31T00:00:00.000Z',
    updated_at: '2026-10-31T00:00:00.000Z',
    ...overrides,
  };
}

function bankRequestWithCoupon(): NextRequest {
  return new NextRequest('http://localhost:3000/api/tenant/acme/billing/payments', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      counts: { ...ZERO_COUNTS, facebook: 1 },
      bankMethod: 'easypaisa',
      couponCode: 'HALF50',
      screenshotStorageKey: SCREENSHOT_KEY,
    }),
  });
}

const ctx = { params: Promise.resolve({ subdomain: 'acme' }) };

describe('one pending payment per user', () => {
  beforeEach(() => {
    process.env.NEXT_PUBLIC_APP_URL = 'https://app.example.com';
    db = { payments: [], coupons: [couponRow()], redemptions: [], insertViolation: false, insertError: false, linkError: false, putObjectCalls: 0, failReleaseOnce: false };
  });

  it('bank submission while a bank payment is pending → 409, no row, no R2 write', async () => {
    seedPayment({ status: 'pending' });
    const res = await postBank(bankRequest(), ctx);
    expect(res.status).toBe(409);
    const body = await res.json();
    expect(body.error).toBe('PENDING_PAYMENT_EXISTS');
    expect(body.message).toContain('waiting for approval');
    expect(db.payments).toHaveLength(1);
    expect(db.putObjectCalls).toBe(0);
  });

  it('bank submission while a scheduled downgrade is outstanding → 409, no row (PR #120 send-back B2)', async () => {
    seedPayment({
      status: 'approved',
      period_id: null,
      is_downgrade: true,
      scheduled_starts_at: '2099-01-01T00:00:00.000Z',
    });
    const res = await postBank(bankRequest(), ctx);
    expect(res.status).toBe(409);
    const body = await res.json();
    expect(body.error).toBe('PAYMENT_ALREADY_DECIDED');
    expect(body.message).toContain('already have a lower plan scheduled');
    expect(db.payments).toHaveLength(1);
    expect(db.putObjectCalls).toBe(0);
  });

  it('after rejection of the pending payment, a new bank submission succeeds', async () => {
    seedPayment({ status: 'rejected' });
    const res = await postBank(bankRequest(), ctx);
    expect(res.status).toBe(201);
    expect(db.payments).toHaveLength(2);
    expect(db.payments[1]?.['status']).toBe('pending');
  });

  it('a race that slips past the check collides on the index (23505) → same 409, no second row', async () => {
    db.insertViolation = true;
    const res = await postBank(bankRequest(), ctx);
    expect(res.status).toBe(409);
    const body = await res.json();
    expect(body.error).toBe('PENDING_PAYMENT_EXISTS');
    expect(db.payments).toHaveLength(0);
  });

  it('a screenshot key minted for another user → 400, no row', async () => {
    const req = new NextRequest('http://localhost:3000/api/tenant/acme/billing/payments', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        counts: { ...ZERO_COUNTS, facebook: 1 },
        bankMethod: 'easypaisa',
        screenshotStorageKey:
          'billing-screenshots/33333333-3333-4333-a333-333333333333/22222222-2222-4222-a222-222222222222.png',
      }),
    });
    const res = await postBank(req, ctx);
    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.message).toContain('does not belong to this payment');
    expect(db.payments).toHaveLength(0);
  });

  it('a made-up screenshot key → 400, no row', async () => {
    const req = new NextRequest('http://localhost:3000/api/tenant/acme/billing/payments', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        counts: { ...ZERO_COUNTS, facebook: 1 },
        bankMethod: 'easypaisa',
        screenshotStorageKey: 'users/someone-else/media/shot.png',
      }),
    });
    const res = await postBank(req, ctx);
    expect(res.status).toBe(400);
    expect(db.payments).toHaveLength(0);
  });

  it('a failed insert → specific 500 (never the old generic), no row', async () => {
    db.insertError = true;
    const res = await postBank(bankRequest(), ctx);
    expect(res.status).toBe(500);
    const body = await res.json();
    expect(body.error).toBe('PAYMENT_SAVE_FAILED');
    expect(body.message).toContain('still attached');
    expect(db.payments).toHaveLength(0);
  });

  it('an insert failure after a coupon hold releases the coupon', async () => {
    db.insertError = true;
    const res = await postBank(bankRequestWithCoupon(), ctx);
    expect(res.status).toBe(500);
    const body = await res.json();
    expect(body.error).toBe('PAYMENT_SAVE_FAILED');
    expect(db.payments).toHaveLength(0);
    expect(db.redemptions).toHaveLength(1);
    expect(db.redemptions[0]?.['status']).toBe('released');
  });

  it('a coupon-link failure deletes the payment, releases the coupon, and stays retryable', async () => {
    db.linkError = true;
    const res = await postBank(bankRequestWithCoupon(), ctx);
    expect(res.status).toBe(500);
    const body = await res.json();
    expect(body.error).toBe('PAYMENT_SAVE_FAILED');
    expect(body.message).toContain('still attached');
    expect(db.payments).toHaveLength(0);
    expect(db.redemptions).toHaveLength(1);
    expect(db.redemptions[0]?.['status']).toBe('released');
  });

  it('an empty purchase (no units at all) is refused with 400', async () => {
    const req = new NextRequest('https://app.example.com/api/tenant/acme/billing/payments', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        counts: { facebook: 0, instagram: 0, threads: 0, tiktok: 0, youtube: 0, snapchat: 0 },
        bankMethod: 'easypaisa',
        screenshotStorageKey: SCREENSHOT_KEY,
      }),
    });
    const res = await postBank(req, ctx);
    expect(res.status).toBe(400);
    expect(db.payments).toHaveLength(0);
  });

  it('a failing idempotency store after the insert still returns 201 — the payment exists', async () => {
    idempotencyOverride.store = () => {
      throw new Error('store down');
    };
    const res = await postBank(bankRequest(), ctx);
    expect(res.status).toBe(201);
    expect(db.payments).toHaveLength(1);
    idempotencyOverride.store = null;
  });

  it('Binance submissions use the same manual path and are blocked while pending', async () => {
    seedPayment({ status: 'pending', method: 'bank', bank_method: 'binance' });
    const req = new NextRequest('http://localhost:3000/api/tenant/acme/billing/payments', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        counts: { ...ZERO_COUNTS, facebook: 1 },
        bankMethod: 'binance',
        screenshotStorageKey: SCREENSHOT_KEY,
      }),
    });
    const res = await postBank(req, ctx);
    expect(res.status).toBe(409);
    expect(db.payments).toHaveLength(1);
  });
});

describe('billing submission idempotency (audit fix 2026-11-01, fix 9)', () => {
  beforeEach(() => {
    process.env.NEXT_PUBLIC_APP_URL = 'https://app.example.com';
    db = { payments: [], coupons: [couponRow()], redemptions: [], insertViolation: false, insertError: false, linkError: false, putObjectCalls: 0, failReleaseOnce: false };
    idempotencyOverride.lookup = null;
  });

  it('an invalid Idempotency-Key is rejected with 400 before any payment is created', async () => {
    idempotencyOverride.lookup = () => ({ invalid: true });
    const req = bankRequest();
    req.headers.set('Idempotency-Key', 'not-a-uuid');
    const res = await postBank(req, ctx);
    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.error).toBe('INVALID_REQUEST');
    expect(db.payments).toHaveLength(0);
    expect(db.putObjectCalls).toBe(0);
  });

  it('a replayed key returns the stored response and creates no second payment', async () => {
    idempotencyOverride.lookup = () => ({
      key: '11111111-1111-4111-a111-111111111111',
      replay: { status: 201, body: { id: 'payment-replayed' } },
    });
    const req = bankRequest();
    req.headers.set('Idempotency-Key', '11111111-1111-4111-a111-111111111111');
    const res = await postBank(req, ctx);
    expect(res.status).toBe(201);
    expect(res.headers.get('Idempotency-Replayed')).toBe('true');
    const body = await res.json();
    expect(body.id).toBe('payment-replayed');
    expect(db.payments).toHaveLength(0);
  });
});

describe('billing submissions with coupons and admin rejection', () => {
  beforeEach(() => {
    process.env.NEXT_PUBLIC_APP_URL = 'https://app.example.com';
    db = {
      payments: [],
      coupons: [couponRow()],
      redemptions: [],
      insertViolation: false,
      insertError: false,
      linkError: false,
      putObjectCalls: 0,
      failReleaseOnce: false,
    };
    idempotencyOverride.lookup = null;
    authRole.role = 'user';
  });

  it('bank admin submission is refused with 403', async () => {
    authRole.role = 'admin';
    const res = await postBank(bankRequest(), ctx);
    expect(res.status).toBe(403);
    expect(db.payments).toHaveLength(0);
  });

  it('a failing idempotency store returns 500 without creating a payment', async () => {
    idempotencyOverride.lookup = () => {
      throw new Error('store down');
    };
    const res = await postBank(bankRequest(), ctx);
    expect(res.status).toBe(500);
    const body = await res.json();
    expect(body.error).toBe('IDEMPOTENCY_STORE_UNAVAILABLE');
    expect(db.payments).toHaveLength(0);
  });

  it('bank with a coupon charges and records the settled discount and links the redemption', async () => {
    const res = await postBank(bankRequestWithCoupon(), ctx);
    expect(res.status).toBe(201);
    expect(db.payments).toHaveLength(1);
    expect(db.payments[0]).toMatchObject({ amount_pkr: 35, discount_pkr: 35 });
    expect(db.redemptions).toHaveLength(1);
    expect(db.redemptions[0]).toMatchObject({
      status: 'held',
      payment_id: db.payments[0]['id'],
    });
  });

  it('bank race with a held coupon releases the hold before the 409', async () => {
    db.insertViolation = true;
    const res = await postBank(bankRequestWithCoupon(), ctx);
    expect(res.status).toBe(409);
    expect(db.payments).toHaveLength(0);
    expect(db.redemptions).toHaveLength(1);
    expect(db.redemptions[0]).toMatchObject({ status: 'released' });
  });

});

describe('billing submission release-failure logging', () => {
  beforeEach(() => {
    process.env.NEXT_PUBLIC_APP_URL = 'https://app.example.com';
    db = {
      payments: [],
      coupons: [couponRow()],
      redemptions: [],
      insertViolation: false,
      insertError: false,
      linkError: false,
      putObjectCalls: 0,
      failReleaseOnce: false,
    };
    idempotencyOverride.lookup = null;
    authRole.role = 'user';
  });

  it('bank race still 409s when the coupon release itself fails', async () => {
    db.insertViolation = true;
    db.failReleaseOnce = true;
    const res = await postBank(bankRequestWithCoupon(), ctx);
    expect(res.status).toBe(409);
    expect(db.payments).toHaveLength(0);
    // The release failed, so the hold stays held — but the refusal
    // itself still lands; the failure is logged, not swallowed.
    expect(db.redemptions[0]).toMatchObject({ status: 'held' });
  });

});

describe('billing screenshot verification (spec 278)', () => {
  // The submit check resolves the screenshot against the active
  // write backend first (B2 since the flip), falling back to R2 on
  // 404 for pre-flip screenshots — via the signed-fetch transport,
  // never the AWS SDK. Each test fails if the fallback is removed:
  // the R2-fallback case would answer SCREENSHOT_MISSING and the
  // B2-hit case would hit the wrong endpoint.
  beforeEach(() => {
    process.env.NEXT_PUBLIC_APP_URL = 'https://app.example.com';
    db = { payments: [], coupons: [couponRow()], redemptions: [], insertViolation: false, insertError: false, linkError: false, putObjectCalls: 0, failReleaseOnce: false };
    idempotencyOverride.lookup = null;
    authRole.role = 'user';
  });

  const B2_HEAD_URL = `https://s3.eu-central-003.backblazeb2.com/fbuploadpro-media-prod/${SCREENSHOT_KEY}`;
  const R2_HEAD_URL = `https://test-account.r2.cloudflarestorage.com/r2-bucket/${SCREENSHOT_KEY}`;

  function useB2WriteBackend() {
    storageState.writeBackend = {
      kind: 'b2',
      config: {
        applicationKeyId: 'b2-key-id',
        applicationKey: 'b2-key',
        bucketName: 'fbuploadpro-media-prod',
        region: 'eu-central-003',
      },
      publicUrl: 'https://media.example.com',
    };
  }

  it('a post-flip screenshot found on B2 submits (B2 hit, R2 never called)', async () => {
    useB2WriteBackend();
    const res = await postBank(bankRequest(), ctx);
    expect(res.status).toBe(201);
    expect(db.payments).toHaveLength(1);
    expect(storageState.fetchCalls).toHaveLength(1);
    expect(storageState.fetchCalls[0]).toEqual({ url: B2_HEAD_URL, method: 'HEAD' });
  });

  it('a pre-flip screenshot missing on B2 but present on R2 submits (R2 fallback)', async () => {
    useB2WriteBackend();
    storageState.fetchScript = [
      { status: 404 },
      { status: 200, headers: { 'content-length': '1234', 'content-type': 'image/png' } },
    ];
    const res = await postBank(bankRequest(), ctx);
    expect(res.status).toBe(201);
    expect(db.payments).toHaveLength(1);
    expect(storageState.fetchCalls).toHaveLength(2);
    expect(storageState.fetchCalls[0]?.url).toBe(B2_HEAD_URL);
    expect(storageState.fetchCalls[1]?.url).toBe(R2_HEAD_URL);
  });

  it('a key pointing at nothing in both backends → 400 SCREENSHOT_MISSING, no row', async () => {
    useB2WriteBackend();
    storageState.fetchScript = [{ status: 404 }, { status: 404 }];
    const res = await postBank(bankRequest(), ctx);
    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.error).toBe('SCREENSHOT_MISSING');
    expect(body.message).toContain('could not find your uploaded screenshot');
    expect(db.payments).toHaveLength(0);
  });

  it('a screenshot over 10 MB on R2 → 400 SCREENSHOT_TOO_LARGE, no row', async () => {
    useB2WriteBackend();
    storageState.fetchScript = [
      { status: 404 },
      {
        status: 200,
        headers: { 'content-length': String(11 * 1024 * 1024), 'content-type': 'image/png' },
      },
    ];
    const res = await postBank(bankRequest(), ctx);
    expect(res.status).toBe(400);
    expect((await res.json()).error).toBe('SCREENSHOT_TOO_LARGE');
    expect(db.payments).toHaveLength(0);
  });

  it('a non-image screenshot → 400 SCREENSHOT_INVALID, no row', async () => {
    storageState.fetchScript = [
      { status: 200, headers: { 'content-length': '1234', 'content-type': 'application/pdf' } },
    ];
    const res = await postBank(bankRequest(), ctx);
    expect(res.status).toBe(400);
    expect((await res.json()).error).toBe('SCREENSHOT_INVALID');
    expect(db.payments).toHaveLength(0);
  });

  it('a storage failure that is not a 404 → 502 SCREENSHOT_UNVERIFIED, no row', async () => {
    useB2WriteBackend();
    storageState.fetchScript = [{ status: 503 }, { status: 503 }, { status: 503 }];
    const res = await postBank(bankRequest(), ctx);
    expect(res.status).toBe(502);
    expect((await res.json()).error).toBe('SCREENSHOT_UNVERIFIED');
    expect(db.payments).toHaveLength(0);
    // Three attempts against B2 (the retry loop), none against R2.
    expect(storageState.fetchCalls).toHaveLength(3);
  });

  it('no storage backend configured → 503 SCREENSHOTS_UNAVAILABLE, no row', async () => {
    storageState.writeBackend = null;
    storageState.r2Config = null;
    const res = await postBank(bankRequest(), ctx);
    expect(res.status).toBe(503);
    expect((await res.json()).error).toBe('SCREENSHOTS_UNAVAILABLE');
    expect(db.payments).toHaveLength(0);
    expect(storageState.fetchCalls).toHaveLength(0);
  });
});
