import { describe, it, expect } from 'vitest';
import {
  canonicalizeGmailAddress,
  SignupRequestSchema,
  LoginRequestSchema,
} from '@fbuploadpro/contracts';

describe('[ISSUE-30] Gmail Username Bounds and Reserved Keywords Enforcement', () => {
  describe('canonicalizeGmailAddress', () => {
    it('rejects usernames under 4 characters', () => {
      expect(() => canonicalizeGmailAddress('a@gmail.com')).toThrow();
      expect(() => canonicalizeGmailAddress('ab@gmail.com')).toThrow();
      expect(() => canonicalizeGmailAddress('abc@gmail.com')).toThrow();
      expect(() => canonicalizeGmailAddress('admin@gmail.com')).toThrow();
    });

    it('accepts usernames of 4 and 5 characters', () => {
      expect(canonicalizeGmailAddress('user@gmail.com')).toBe('user@gmail.com');
      expect(canonicalizeGmailAddress('jane1@gmail.com')).toBe('jane1@gmail.com');
    });

    it('rejects usernames over 30 characters', () => {
      const longUsername = 'a'.repeat(31);
      expect(() => canonicalizeGmailAddress(`${longUsername}@gmail.com`)).toThrow();
    });

    it('rejects reserved system keywords', () => {
      expect(() => canonicalizeGmailAddress('billing@gmail.com')).toThrow();
      expect(() => canonicalizeGmailAddress('dashboard@gmail.com')).toThrow();
      expect(() => canonicalizeGmailAddress('internal@gmail.com')).toThrow();
    });

    it('accepts valid 4-30 character Gmail addresses', () => {
      expect(canonicalizeGmailAddress('john@gmail.com')).toBe('john@gmail.com');
      expect(canonicalizeGmailAddress('johndoe@gmail.com')).toBe('johndoe@gmail.com');
      expect(canonicalizeGmailAddress('alexander@gmail.com')).toBe('alexander@gmail.com');
    });
  });

  describe('SignupRequestSchema validation', () => {
    it('rejects signup payload with username under 4 characters', () => {
      const payload = {
        name: 'Short User',
        phone: '+14155552671',
        email: 'abc@gmail.com',
        password: 'Password123!',
      };
      const result = SignupRequestSchema.safeParse(payload);
      expect(result.success).toBe(false);
    });

    it('rejects signup payload with reserved keyword username', () => {
      const payload = {
        name: 'Billing Operator',
        phone: '+14155552671',
        email: 'billing@gmail.com',
        password: 'Password123!',
      };
      const result = SignupRequestSchema.safeParse(payload);
      expect(result.success).toBe(false);
    });

    it('accepts valid signup payload with 4+ character username', () => {
      const payload = {
        name: 'Valid Operator',
        phone: '+14155552671',
        email: 'operator@gmail.com',
        password: 'Password123!',
      };
      const result = SignupRequestSchema.safeParse(payload);
      expect(result.success).toBe(true);
    });
  });

  describe('LoginRequestSchema validation', () => {
    it('rejects login payload with username under 4 characters', () => {
      const payload = {
        email: 'abc@gmail.com',
        password: 'Password123!',
      };
      const result = LoginRequestSchema.safeParse(payload);
      expect(result.success).toBe(false);
    });

    it('rejects login payload with reserved keyword username', () => {
      const payload = {
        email: 'dashboard@gmail.com',
        password: 'Password123!',
      };
      const result = LoginRequestSchema.safeParse(payload);
      expect(result.success).toBe(false);
    });

    it('accepts valid login payload with 4+ character username', () => {
      const payload = {
        email: 'operator@gmail.com',
        password: 'Password123!',
      };
      const result = LoginRequestSchema.safeParse(payload);
      expect(result.success).toBe(true);
    });
  });
});
