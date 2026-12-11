import { describe, expect, it } from 'vitest';
import { feeSubunits, maxBeforeFee, splitLegsForFee, toSubunits, totalWithFee } from './split-legs';

describe('totalWithFee', () => {
  it('adds the fee on top', () => {
    expect(totalWithFee('10', 0.5)).toBe('10.050000');
    expect(totalWithFee('1', 0)).toBe('1.000000');
  });

  it('rounds the fee to a subunit', () => {
    expect(feeSubunits('1.234567', 0.5)).toBe(6173n);
  });
});

describe('maxBeforeFee', () => {
  it('never leaves the total, fee rounded as charged, over the balance', () => {
    for (const balance of ['10', '10.000001', '0.333333', '123.456789', '1']) {
      for (const percent of [0, 0.3, 0.5, 0.75, 1.25]) {
        const max = maxBeforeFee(balance, percent);
        expect(toSubunits(totalWithFee(max, percent)) <= toSubunits(balance)).toBe(true);
      }
    }
  });
});

describe('splitLegsForFee', () => {
  it('gives a single leg the whole amount, the rest is fee', () => {
    expect(splitLegsForFee([{ chain: 'base', amount: '10.050000' }], '10')).toEqual([
      { chain: 'base', amount: '10.000000', fee: '0.050000' },
    ]);
  });

  it('splits proportionally and the recipient gets exactly the amount', () => {
    const legs = splitLegsForFee(
      [
        { chain: 'base', amount: '3.333333' },
        { chain: 'arbitrum', amount: '6.716667' },
      ],
      '10',
    );
    const shares = legs.reduce((n, l) => n + Math.round(Number(l.amount) * 1e6), 0);
    const fees = legs.reduce((n, l) => n + Math.round(Number(l.fee) * 1e6), 0);
    expect(shares).toBe(10_000_000);
    expect(fees).toBe(50_000);
    for (const l of legs) expect(Number(l.fee)).toBeGreaterThanOrEqual(0);
  });

  it('charges nothing at a zero rate', () => {
    expect(splitLegsForFee([{ chain: 'base', amount: '5' }], '5')).toEqual([
      { chain: 'base', amount: '5.000000', fee: '0.000000' },
    ]);
  });

  it('still pays the full amount when rounding leaves more than the last leg can carry', () => {
    const legs = splitLegsForFee(
      [
        { chain: 'base', amount: '0.000003' },
        { chain: 'arbitrum', amount: '0.000003' },
        { chain: 'polygon', amount: '0.000001' },
      ],
      '0.000006',
    );
    const paid = legs.reduce((sum, l) => sum + Math.round(Number(l.amount) * 1e6), 0);
    expect(paid).toBe(6);
    expect(legs.every((l) => Number(l.fee) >= 0)).toBe(true);
  });

  it('never leaves a leg paying the recipient nothing', () => {
    const legs = splitLegsForFee(
      [
        { chain: 'base', amount: '0.000001' },
        { chain: 'arbitrum', amount: '10.049999' },
      ],
      '10',
    );
    expect(legs.map((l) => l.amount)).toEqual(['0.000001', '9.999999']);
    expect(legs.map((l) => l.fee)).toEqual(['0.000000', '0.050000']);
  });

  it('refuses a route that does not cover the amount', () => {
    expect(() => splitLegsForFee([{ chain: 'base', amount: '4' }], '5')).toThrow();
  });
});
