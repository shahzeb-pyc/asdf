import { describe, it, expect, beforeEach } from 'vitest';
import {
  checkRateLimit,
  recordFailedAttempt,
  isLockedOut,
  clearLockout,
  extractClientIp,
  _resetRateLimiter,
} from '../../src/lib/rate-limiter';

describe('Rate Limiter & Abuse Shield (Spec 014)', () => {
  beforeEach(() => {
    _resetRateLimiter();
  });

  describe('checkRateLimit', () => {
    it('allows requests within limit and tracks remaining quota', async () => {
      const res1 = await checkRateLimit('ip:1.2.3.4', 3, 60000);
      expect(res1.allowed).toBe(true);
      expect(res1.remaining).toBe(2);

      const res2 = await checkRateLimit('ip:1.2.3.4', 3, 60000);
      expect(res2.allowed).toBe(true);
      expect(res2.remaining).toBe(1);

      const res3 = await checkRateLimit('ip:1.2.3.4', 3, 60000);
      expect(res3.allowed).toBe(true);
      expect(res3.remaining).toBe(0);

      // Exceeded
      const res4 = await checkRateLimit('ip:1.2.3.4', 3, 60000);
      expect(res4.allowed).toBe(false);
      expect(res4.remaining).toBe(0);
      expect(res4.retryAfterSeconds).toBeGreaterThan(0);
    });

    it('isolates different keys independently', async () => {
      await checkRateLimit('key:A', 1, 60000);
      const resA = await checkRateLimit('key:A', 1, 60000);
      expect(resA.allowed).toBe(false);

      const resB = await checkRateLimit('key:B', 1, 60000);
      expect(resB.allowed).toBe(true);
    });
  });

  describe('recordFailedAttempt and lockout', () => {
    it('tracks attempts and triggers lockout after threshold', async () => {
      const key = 'user:testuser@gmail.com';
      expect((await isLockedOut(key)).locked).toBe(false);

      for (let i = 1; i <= 4; i++) {
        const attempt = await recordFailedAttempt(key, 5, 60000);
        expect(attempt.locked).toBe(false);
        expect(attempt.remainingAttempts).toBe(5 - i);
      }

      // 5th attempt locks out
      const fifth = await recordFailedAttempt(key, 5, 60000);
      expect(fifth.locked).toBe(true);
      expect(fifth.remainingAttempts).toBe(0);
      expect(fifth.retryAfterSeconds).toBeGreaterThan(0);

      expect((await isLockedOut(key)).locked).toBe(true);

      // Clearing lockout restores access
      await clearLockout(key);
      expect((await isLockedOut(key)).locked).toBe(false);
    });
  });

  describe('extractClientIp', () => {
    it('ignores x-vercel-forwarded-for (no longer a trusted platform header on Cloudflare)', async () => {
      const headers = new Headers();
      headers.set('x-forwarded-for', '1.1.1.1, 2.2.2.2');
      headers.set('x-vercel-forwarded-for', '203.0.113.195');
      expect(extractClientIp(headers)).toBe('2.2.2.2');
    });

    it('prioritizes cf-connecting-ip over spoofed x-forwarded-for', async () => {
      const headers = new Headers();
      headers.set('x-forwarded-for', '1.1.1.1, 2.2.2.2');
      headers.set('cf-connecting-ip', '198.51.100.4');
      expect(extractClientIp(headers)).toBe('198.51.100.4');
    });

    it('prioritizes x-real-ip over spoofed x-forwarded-for', async () => {
      const headers = new Headers();
      headers.set('x-forwarded-for', '1.1.1.1, 2.2.2.2');
      headers.set('x-real-ip', '198.51.100.5');
      expect(extractClientIp(headers)).toBe('198.51.100.5');
    });

    it('extracts rightmost client IP when only x-forwarded-for is present to prevent leftmost client spoofing', async () => {
      const headers = new Headers();
      headers.set('x-forwarded-for', 'spoofed.ip.address, 203.0.113.195');
      expect(extractClientIp(headers)).toBe('203.0.113.195');
    });

    it('falls back to 127.0.0.1 when no IP headers are present', async () => {
      expect(extractClientIp(new Headers())).toBe('127.0.0.1');
    });
  });

});

