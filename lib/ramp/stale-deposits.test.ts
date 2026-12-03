import { beforeEach, describe, expect, it, vi } from 'vitest';

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- loose stand-in for database rows
type Row = Record<string, any>;
const db = vi.hoisted(() => ({ deposits: [] as Row[], alerts: new Set<string>() }));

vi.mock('server-only', () => ({}));
vi.mock('@/lib/supabase/adminClient', () => {
  const from = (table: string) => {
    const filters: ((r: Row) => boolean)[] = [];
    let patch: Row | null = null;
    let insert: Row | null = null;
    let del = false;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- mimics Supabase's chainable builder
    const q: any = {
      select: () => q,
      update: (p: Row) => ((patch = p), q),
      upsert: (r: Row) => ((insert = r), q),
      delete: () => ((del = true), q),
      eq: (k: string, v: unknown) => (filters.push((r) => r[k] === v), q),
      or: () => (filters.push((r) => !r.provider || r.provider === 'paycrest'), q),
      is: (k: string, v: null) => (
        filters.push((r) => (k.startsWith('provider_metadata->>') ? r.provider_metadata?.[k.slice(20)] ?? null : r[k] ?? null) === v),
        q
      ),
      lt: () => q,
      order: () => q,
      limit: () => q,
      maybeSingle: async () => ({ data: { email: 'user@example.com' } }),
      then: (resolve: (v: unknown) => void) => {
        if (table === 'ops_alert_log') {
          if (insert) {
            // ON CONFLICT DO NOTHING: an existing key returns no row, and no error.
            if (db.alerts.has(insert.key)) return resolve({ data: [], error: null });
            db.alerts.add(insert.key);
            return resolve({ data: [{ key: insert.key }], error: null });
          }
          if (del) db.alerts.clear();
          return resolve({ error: null });
        }
        const hit = db.deposits.filter((r) => filters.every((f) => f(r)));
        if (patch) hit.forEach((r) => Object.assign(r, structuredClone(patch)));
        resolve({ data: hit, error: null });
      },
    };
    return q;
  };
  return { supabaseAdmin: { from } };
});
const paycrest = vi.hoisted(() => ({ getOrder: vi.fn() }));
vi.mock('@/lib/paycrest/client', () => ({ getPaycrestClient: () => paycrest }));
vi.mock('@/lib/supabase/transactions', () => ({ clearOnchainDepositShadow: async () => {} }));
const email = vi.hoisted(() => ({ sendDepositReviewAlert: vi.fn() }));
vi.mock('@/lib/email/admin-alerts', () => email);

const { closeStaleDeposits } = await import('./stale-deposits');

function seed(meta: Row = {}) {
  db.deposits = [{
    id: 'd1', user_id: 'u1', status: 'pending', provider: 'paycrest', provider_order_id: 'pc_1',
    amount_fiat: 2027.64, currency_fiat: 'NGN', amount_usdc: 1.447398, created_at: '2026-11-02T03:37:57Z',
    provider_metadata: meta,
  }];
}

beforeEach(() => {
  vi.clearAllMocks();
  db.alerts.clear();
  email.sendDepositReviewAlert.mockResolvedValue(true);
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

describe('closeStaleDeposits', () => {
  it('confirms one Paycrest settled, with its hash', async () => {
    seed();
    paycrest.getOrder.mockResolvedValue({ status: 'settled', txHash: '0xabc' });
    expect((await closeStaleDeposits()).confirmed).toEqual(['pc_1']);
    expect(db.deposits[0]).toMatchObject({ status: 'confirmed', tx_hash: '0xabc' });
  });

  it('fails one nobody paid', async () => {
    seed();
    paycrest.getOrder.mockResolvedValue({ status: 'pending', amountPaid: '0' });
    expect((await closeStaleDeposits()).failed).toEqual(['pc_1']);
    expect(db.deposits[0].status).toBe('failed');
  });

  it('follows Paycrest when it expired or refunded the order', async () => {
    seed();
    paycrest.getOrder.mockResolvedValue({ status: 'expired' });
    await closeStaleDeposits();
    expect(db.deposits[0].status).toBe('failed');

    seed();
    paycrest.getOrder.mockResolvedValue({ status: 'refunded' });
    await closeStaleDeposits();
    expect(db.deposits[0].status).toBe('reversed');
  });

  it('leaves one held for review pending and emails the admins once', async () => {
    seed();
    paycrest.getOrder.mockResolvedValue({ status: 'pending', statusDetail: 'under_review', amountPaid: '0' });
    expect((await closeStaleDeposits()).underReview).toEqual(['pc_1']);
    await closeStaleDeposits();
    expect(db.deposits[0].status).toBe('pending');
    expect(db.deposits[0].provider_metadata.stale_review_at).toBeTruthy();
    expect(email.sendDepositReviewAlert).toHaveBeenCalledTimes(1);
    expect(paycrest.getOrder).toHaveBeenCalledTimes(1); // set aside after the email
  });

  it('treats money paid, or a compliance hold we recorded, as held', async () => {
    seed();
    paycrest.getOrder.mockResolvedValue({ status: 'pending', amountPaid: '2027.64' });
    expect((await closeStaleDeposits()).underReview).toEqual(['pc_1']);

    seed({ under_review: true });
    db.alerts.clear();
    paycrest.getOrder.mockResolvedValue({ status: 'pending' });
    expect((await closeStaleDeposits()).underReview).toEqual(['pc_1']);
  });

  it('tries the email again next run when it did not go out', async () => {
    seed();
    paycrest.getOrder.mockResolvedValue({ status: 'pending', statusDetail: 'under_review' });
    email.sendDepositReviewAlert.mockResolvedValueOnce(false);
    await closeStaleDeposits();
    await closeStaleDeposits();
    expect(email.sendDepositReviewAlert).toHaveBeenCalledTimes(2);
  });

  it('leaves one still settling for its webhook', async () => {
    seed();
    paycrest.getOrder.mockResolvedValue({ status: 'settling' });
    expect(await closeStaleDeposits()).toEqual({ confirmed: [], failed: [], underReview: [] });
    expect(db.deposits[0].status).toBe('pending');
  });

  it('leaves it for the next run when Paycrest cannot be asked', async () => {
    seed();
    paycrest.getOrder.mockRejectedValue(new Error('timeout'));
    expect(await closeStaleDeposits()).toEqual({ confirmed: [], failed: [], underReview: [] });
    expect(db.deposits[0].status).toBe('pending');
  });
});
