import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('server-only', () => ({}));

type Row = Record<string, unknown>;
let deposits: Row[] = [];
const filters: [string, unknown][] = [];
const updates: [string, Row][] = [];
const getOrder = vi.fn();

function query(table: string) {
  const q: Record<string, unknown> = {};
  for (const m of ['select', 'eq', 'in']) {
    q[m] = (col: string, val: unknown) => {
      filters.push([`${m}:${col}`, val]);
      return q;
    };
  }
  q.then = (ok: (v: unknown) => unknown) => Promise.resolve({ data: deposits, error: null }).then(ok);
  q.update = (patch: Row) => {
    updates.push([table, patch]);
    const done: Record<string, unknown> = {
      eq: () => done,
      select: () => Promise.resolve({ data: [{ id: 'x' }], error: null }),
      then: (ok: (v: unknown) => unknown) => Promise.resolve({ error: null }).then(ok),
    };
    return done;
  };
  return q;
}

vi.mock('@/lib/supabase/adminClient', () => ({ supabaseAdmin: { from: (t: string) => query(t) } }));
vi.mock('@/lib/paycrest/client', () => ({ getPaycrestClient: () => ({ getOrder }) }));

const { markRefundDeposit, isRefundDeposit, normalizeTxHash } = await import('./refund-deposits');

const withdrawal = { id: 'w1', user_id: 'u1', refund_owed_usdc: 20, refund_tx_hash: '0xAbC', provider_order_id: 'ord' };

beforeEach(() => {
  deposits = [];
  filters.length = 0;
  updates.length = 0;
  getOrder.mockReset();
});

describe('markRefundDeposit', () => {
  it('marks the deposit carrying the refund hash reversed and tags it, never deleting', async () => {
    deposits = [{ id: 'd1', amount_usdc: 20, provider_metadata: { from: '0xgw' } }];
    expect(await markRefundDeposit(withdrawal)).toBe(true);
    expect(filters).toContainEqual(['in:tx_hash', ['0xAbC', '0xabc']]);
    expect(updates).toContainEqual(['deposits', { status: 'reversed', provider_metadata: { from: '0xgw', refund_of_withdrawal: 'w1' } }]);
  });

  it('asks Paycrest for the hash when only the placeholder was stored, and keeps it', async () => {
    getOrder.mockResolvedValue({ transactions: [{ status: 'order_refunded', txHash: '0xBEEF' }] });
    deposits = [{ id: 'd1', amount_usdc: 20, provider_metadata: {} }];
    expect(await markRefundDeposit({ ...withdrawal, refund_tx_hash: 'paycrest-refund:ord' })).toBe(true);
    expect(getOrder).toHaveBeenCalledWith('ord');
    expect(updates).toContainEqual(['withdrawals', { refund_tx_hash: '0xbeef' }]);
    expect(filters).toContainEqual(['in:tx_hash', ['0xbeef']]);
  });

  it('never guesses: no hash yet means nothing is marked', async () => {
    getOrder.mockResolvedValue({ transactions: [] });
    deposits = [{ id: 'd1', amount_usdc: 20, provider_metadata: {} }];
    expect(await markRefundDeposit({ ...withdrawal, refund_tx_hash: 'paycrest-refund:ord' })).toBe(false);
    expect(updates).toEqual([]);
  });
});

describe('normalizeTxHash', () => {
  it('lowercases EVM hashes and keeps Solana signatures as written', () => {
    expect(normalizeTxHash(' 0xABcd ')).toBe('0xabcd');
    expect(normalizeTxHash('5KtPn1Ab')).toBe('5KtPn1Ab');
  });
});

describe('isRefundDeposit', () => {
  it('spots a marked row only', () => {
    expect(isRefundDeposit({ provider_metadata: { refund_of_withdrawal: 'w1' } })).toBe(true);
    expect(isRefundDeposit({ provider_metadata: { from: '0x' } })).toBe(false);
    expect(isRefundDeposit({ provider_metadata: null })).toBe(false);
  });
});
