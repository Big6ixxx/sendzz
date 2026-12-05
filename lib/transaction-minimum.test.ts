import { describe, expect, it } from 'vitest';
import { MIN_TRANSACTION_MESSAGE, belowTransactionMinimum } from './transaction-minimum';

describe('transaction minimum', () => {
  it('refuses anything under 1 USDC, and nonsense', () => {
    for (const a of [0, 0.0001, 0.5, 0.99, NaN, -5, Infinity * 0]) expect(belowTransactionMinimum(a), String(a)).toBe(true);
  });

  it('allows 1 USDC and up, including 1 typed in a local currency', () => {
    for (const a of [1, 1.01, 250, 1500 / 1500.0000001]) expect(belowTransactionMinimum(a), String(a)).toBe(false);
  });

  it('says so without dashes or provider names', () => {
    expect(MIN_TRANSACTION_MESSAGE).not.toMatch(/—|circle|privy|bitnob|paycrest/i);
  });
});
