import { beforeEach, describe, expect, it, vi } from 'vitest';

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- loose stand-in for database rows
type Row = Record<string, any>;
const db = vi.hoisted(() => ({
  withdrawals: [] as Row[],
  alerts: [] as Row[],
  rpc: vi.fn(),
}));

vi.mock('server-only', () => ({}));
vi.mock('@/lib/supabase/adminClient', () => {
  const from = (table: string) => {
    const filters: ((r: Row) => boolean)[] = [];
    let patch: Row | null = null;
    const field = (r: Row, k: string) =>
      k.startsWith('provider_metadata->brails->>') ? r.provider_metadata?.brails?.[k.slice(28)] ?? null : r[k] ?? null;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- mimics Supabase's chainable builder
    const q: any = {
      select: () => q,
      update: (p: Row) => ((patch = p), q),
      eq: (k: string, v: unknown) => (filters.push((r) => field(r, k) === v), q),
      is: (k: string, v: null) => (filters.push((r) => field(r, k) === v), q),
      in: (k: string, vs: unknown[]) => (filters.push((r) => vs.includes(r[k])), q),
      limit: () => q,
      or: () => (filters.push((r) => [null, 'rejected'].includes(field(r, 'provider_metadata->brails->>payoutId'))), q),
      maybeSingle: async () => {
        const rows = table === 'ops_alert_log' ? db.alerts : db.withdrawals;
        const hit = rows.filter((r) => filters.every((f) => f(r)));
        return { data: hit[0] ?? null, error: null };
      },
      then: (resolve: (v: unknown) => void) => {
        if (table === 'ops_alert_log') return resolve({ data: db.alerts.filter((r) => filters.every((f) => f(r))), error: null });
        const hit = db.withdrawals.filter((r) => filters.every((f) => f(r)));
        if (patch) hit.forEach((r) => Object.assign(r, structuredClone(patch)));
        resolve({ data: hit, error: null });
      },
    };
    return q;
  };
  return { supabaseAdmin: { from, rpc: db.rpc } };
});
const notify = vi.hoisted(() => ({ triggerWithdrawalNotifications: vi.fn() }));
vi.mock('@/lib/supabase/transactions', () => notify);
vi.mock('@/lib/referrals/accrue', () => ({ accrueReferralEarning: vi.fn() }));
const benefits = vi.hoisted(() => ({ releaseBenefitsForOrder: vi.fn() }));
vi.mock('@/lib/referrals/benefits', () => benefits);

const { completeStuckWithdrawal, failStuckWithdrawal, stuckWithdrawalIds } = await import('./stuck-withdrawals');

function seed(brails: Row = {}, status = 'processing', provider = 'brails') {
  db.withdrawals = [{ id: 'w1', status, provider, provider_order_id: 'o1', provider_metadata: { fee_usdc: 0.1, brails } }];
  db.alerts = [{ key: 'brails-uncredited:w1', last_sent_at: '2026-12-02T12:22:06Z' }];
}

beforeEach(() => {
  vi.clearAllMocks();
  db.rpc.mockResolvedValue({ error: null });
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

describe('stuck withdrawals', () => {
  it('lists only alerted ones still processing, with no payout in flight', async () => {
    seed();
    db.withdrawals.push(
      { id: 'w2', status: 'completed', provider: 'brails', provider_metadata: {} },
      { id: 'w3', status: 'processing', provider: 'brails', provider_metadata: { brails: { payoutId: 'retrying' } } },
      { id: 'w4', status: 'processing', provider: 'brails', provider_metadata: {} },
    );
    db.alerts = ['w1', 'w2', 'w3'].map((id) => ({ key: `brails-uncredited:${id}`, last_sent_at: '2026-12-02T12:22:06Z' }));
    expect([...(await stuckWithdrawalIds()).keys()]).toEqual(['w1']);
  });

  it('keeps a row its own "manual" claim was left on, with the alert finding', async () => {
    seed({ payoutId: 'manual', uncreditedFinding: 'wrong_memo' });
    expect((await stuckWithdrawalIds()).get('w1')).toEqual({ alertedAt: '2026-12-02T12:22:06Z', finding: 'wrong_memo' });
  });

  it('marks paid under a "manual" payout claim, so no automatic payout can start', async () => {
    seed();
    await completeStuckWithdrawal('w1', 'ops@x');
    expect(db.withdrawals[0].provider_metadata.brails.payoutId).toBe('manual');
  });

  it('refuses a withdrawal that is not Brails, or was never flagged', async () => {
    seed({}, 'processing', 'paycrest');
    expect(await failStuckWithdrawal('w1', 'ops@x')).toMatchObject({ ok: false });
    seed();
    db.alerts = [];
    expect(await completeStuckWithdrawal('w1', 'ops@x')).toMatchObject({ ok: false });
    expect(await completeStuckWithdrawal('w1', 'script', { requireAlert: false })).toEqual({ ok: true });
    expect(db.rpc).toHaveBeenCalledTimes(1);
  });

  it('owes nothing when the transfer never reached the ledger', async () => {
    seed({ uncreditedFinding: 'not_on_ledger' });
    db.withdrawals[0].refund_owed_usdc = 13.065;
    db.withdrawals[0].refund_tx_hash = null;
    expect(await failStuckWithdrawal('w1', 'ops@x')).toEqual({ ok: true });
    expect(db.withdrawals[0].refund_owed_usdc).toBeNull();
  });

  it('will not mark one paid while a payout is in flight, unless the script insists', async () => {
    seed({ payoutId: 'retrying', retryAt: '2026-12-02T13:00:00Z' });
    expect((await completeStuckWithdrawal('w1', 'ops@x')).ok).toBe(false);
    expect(db.rpc).not.toHaveBeenCalled();
    expect((await completeStuckWithdrawal('w1', 'script', { despitePayout: true })).ok).toBe(true);
  });

  it('gives back only its own claim, keeping what was written meanwhile', async () => {
    seed();
    // Another writer adds a field while the completion runs, and then the completion fails.
    db.rpc.mockImplementationOnce(async () => {
      db.withdrawals[0].provider_metadata.brails.needsReview = true;
      return { error: { message: 'boom' } };
    });
    expect((await completeStuckWithdrawal('w1', 'ops@x')).ok).toBe(false);
    expect(db.withdrawals[0].provider_metadata.brails).toEqual({ needsReview: true });
    expect(db.withdrawals[0].provider_metadata.brails.payoutId).toBeUndefined();
  });

  it('still releases the benefits when the failure notice throws', async () => {
    seed();
    notify.triggerWithdrawalNotifications.mockRejectedValueOnce(new Error('mail down'));
    expect((await failStuckWithdrawal('w1', 'ops@x')).ok).toBe(true);
    expect(benefits.releaseBenefitsForOrder).toHaveBeenCalledWith('o1');
  });

  it('marks one paid: claims it, completes it, sends the receipt', async () => {
    seed();
    expect(await completeStuckWithdrawal('w1', 'ops@x')).toEqual({ ok: true });
    expect(db.withdrawals[0].provider_metadata.brails).toMatchObject({ settledAs: 'success', settledManuallyBy: 'ops@x' });
    expect(db.rpc).toHaveBeenCalledWith('finalize_withdrawal_success', { p_paycrest_order_id: 'o1' });
    expect(notify.triggerWithdrawalNotifications).toHaveBeenCalledWith('o1', 'completed');
  });

  it('gives the claim back when completing fails', async () => {
    seed();
    db.rpc.mockResolvedValueOnce({ error: { message: 'boom' } });
    expect((await completeStuckWithdrawal('w1', 'ops@x')).ok).toBe(false);
    expect(db.withdrawals[0].provider_metadata.brails.settledAs).toBeUndefined();
    expect(notify.triggerWithdrawalNotifications).not.toHaveBeenCalled();
  });

  it('fails one into the refunds owed, without emailing the admins', async () => {
    seed();
    expect(await failStuckWithdrawal('w1', 'ops@x')).toEqual({ ok: true });
    expect(db.withdrawals[0].provider_metadata.brails).toMatchObject({ payoutId: 'rejected', failedManuallyBy: 'ops@x' });
    expect(db.rpc).toHaveBeenCalledWith('finalize_withdrawal_failed', expect.objectContaining({ p_paycrest_order_id: 'o1' }));
    expect(notify.triggerWithdrawalNotifications).toHaveBeenCalledWith('o1', 'failed', { adminTriggered: true });
  });

  it('will not fail one with a payout at the provider', async () => {
    seed({ payoutId: 'c78823ad' });
    expect((await failStuckWithdrawal('w1', 'ops@x')).ok).toBe(false);
    seed({ payoutId: 'starting' });
    expect((await failStuckWithdrawal('w1', 'ops@x')).ok).toBe(false);
    expect(db.rpc).not.toHaveBeenCalled();
  });

  it('leaves one already settled alone', async () => {
    seed({}, 'completed');
    expect((await completeStuckWithdrawal('w1', 'ops@x')).ok).toBe(false);
    seed({ settledAs: 'success' });
    expect((await failStuckWithdrawal('w1', 'ops@x')).ok).toBe(false);
    expect(db.rpc).not.toHaveBeenCalled();
  });
});
