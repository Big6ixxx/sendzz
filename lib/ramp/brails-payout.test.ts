import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * The Brails webhook handlers against an in-memory withdrawals table: the money cases are what
 * happens when a step fails half-way, and each must leave the row retryable or settled — never
 * stuck behind a claim nobody will release.
 */

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- a loose stand-in for database rows
type Row = Record<string, any>;
const db = vi.hoisted(() => ({
  rows: [] as Row[],
  rpcError: null as null | { message: string },
  updateError: null as null | { message: string },
  rpcCalls: [] as string[],
  alertKeys: new Set<string>(),
  rpcArgs: [] as Record<string, unknown>[],
}));
const alerts = vi.hoisted(() => ({ send: vi.fn(async (_a: Record<string, unknown>) => true) }));
vi.mock('@/lib/email/admin-alerts', () => ({ sendUncreditedDepositAlert: alerts.send }));

const valueAt = (row: Row, path: string) => {
  const m = path.match(/^provider_metadata->brails->>(\w+)$/);
  if (m) return row.provider_metadata?.brails?.[m[1]] ?? null;
  const top = path.match(/^provider_metadata->>(\w+)$/);
  if (top) return row.provider_metadata?.[top[1]] ?? null;
  return row[path] ?? null;
};

vi.mock('server-only', () => ({}));
vi.mock('@/lib/supabase/adminClient', () => {
  const query = (table: string) => {
    if (table === 'ops_alert_log') {
      // Just enough of the alert log: claim a key once, and give it back.
      return {
        upsert: (row: { key: string }) => {
          const fresh = !db.alertKeys.has(row.key);
          db.alertKeys.add(row.key);
          const done = { data: fresh ? [{ key: row.key }] : [], error: null };
          return { select: async () => done, then: (ok: (v: unknown) => unknown) => Promise.resolve(done).then(ok) };
        },
        delete: () => ({ eq: async (_k: string, key: string) => (db.alertKeys.delete(key), { error: null }) }),
      };
    }
    const filters: ((r: Row) => boolean)[] = [];
    let patch: Row | null = null;
    const rows = () => (table === 'users' ? [{ id: 'u1', email: 'user@example.com' }] : db.rows).filter((r) => filters.every((f) => f(r)));
    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- mimics Supabase's chainable builder
    const q: any = {
      select: () => q,
      update: (p: Row) => ((patch = p), q),
      eq: (k: string, v: unknown) => (filters.push((r) => valueAt(r, k) === v), q),
      ilike: (k: string, v: string) => (filters.push((r) => String(valueAt(r, k) ?? '').toLowerCase() === v.toLowerCase()), q),
      is: (k: string, v: null) => (filters.push((r) => valueAt(r, k) === v), q),
      not: (k: string, op: string, v: unknown) => (
        filters.push((r) =>
          op === 'in' ? !String(v).slice(1, -1).split(',').includes(String(valueAt(r, k))) : valueAt(r, k) !== v,
        ),
        q
      ),
      in: (k: string, vs: unknown[]) => (filters.push((r) => vs.includes(valueAt(r, k))), q),
      order: () => q,
      lte: (k: string, v: string) => (filters.push((r) => String(valueAt(r, k) ?? '') <= v), q),
      lt: () => q,
      gt: () => q,
      limit: () => q,
      maybeSingle: async () => ({ data: rows()[0] ?? null }),
      then: (resolve: (v: unknown) => void) => {
        const hit = rows();
        if (!patch) return resolve({ data: structuredClone(hit) });
        if (db.updateError) return resolve({ data: null, error: db.updateError });
        hit.forEach((r) => Object.assign(r, structuredClone(patch)));
        resolve({ data: hit.map((r) => ({ id: r.id })) });
      },
    };
    return q;
  };
  return {
    supabaseAdmin: {
      from: query,
      rpc: async (name: string, args: Record<string, unknown>) => {
        db.rpcCalls.push(name);
        db.rpcArgs.push(args);
        return { error: db.rpcError };
      },
    },
  };
});

const brails = vi.hoisted(() => ({
  getTransaction: vi.fn(),
  createBeneficiary: vi.fn(),
  getPayoutRate: vi.fn(),
  createPayoutQuote: vi.fn(),
  sendPayout: vi.fn(),
  findPayoutByReference: vi.fn(),
  findDepositByHash: vi.fn(),
  initializeSwap: vi.fn(),
  finalizeSwap: vi.fn(),
}));
vi.mock('@/lib/brails/client', () => ({ getBrailsClient: () => brails }));
const vault = vi.hoisted(() => ({ readable: true }));
vi.mock('@/lib/ramp/beneficiary-vault', () => ({
  openBeneficiary: () => (vault.readable ? { accountNumber: '0123456789', accountName: 'Ada Obi', bankName: 'Kuda' } : null),
}));
const sender = vi.hoisted(() => ({ value: null as null | { accountName: string; country: string; address?: string } }));
vi.mock('@/lib/ramp/brails-sender', () => ({ brailsSenderFor: async () => sender.value }));
vi.mock('@/lib/stellar/privy-wallet', () => ({ ledgerTransaction: async () => ({ state: 'unknown' }) }));
vi.mock('@/lib/supabase/transactions', () => ({ triggerWithdrawalNotifications: async () => {} }));
vi.mock('@/lib/referrals/accrue', () => ({ accrueReferralEarning: async () => {}, voidReferralEarning: async () => {} }));
vi.mock('@/lib/referrals/benefits', () => ({ releaseBenefitsForOrder: async () => {} }));
const chain = vi.hoisted(() => ({ usdcTransfersTo: vi.fn() }));
vi.mock('@/lib/web3/deposit-scanner', () => chain);

const { onBrailsDeposit, onBrailsPayout, reconcileBrailsPayouts, closeUnfundedBrailsWithdrawals, uncreditedFinding } = await import(
  './brails-payout'
);

const HASH = '0xabc';
const DEPOSIT_ADDRESS = '0xBrailsDepositForThisUser';
function seed(brailsMeta: Row = {}) {
  db.rows = [{
    id: 'w1', user_id: 'u1', status: 'processing', provider: 'brails', provider_order_id: 'brails_1',
    amount_usdc: 1, fiat_currency: 'NGN', institution_code: 'NG:090267', pending_beneficiary: 'sealed',
    tx_hash: HASH, provider_metadata: { network: 'base', deposit_address: DEPOSIT_ADDRESS, brails: brailsMeta },
  }];
}
const meta = () => db.rows[0].provider_metadata.brails;

beforeEach(() => {
  vi.clearAllMocks();
  sender.value = null;
  vault.readable = true;
  db.rpcError = null;
  db.updateError = null;
  db.rpcCalls = [];
  db.alertKeys = new Set();
  db.rpcArgs = [];
  alerts.send.mockResolvedValue(true);
  vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.spyOn(console, 'log').mockImplementation(() => {});
  brails.getTransaction.mockResolvedValue({ id: 'd1', status: 'success', hash: HASH, amount: '1', chain: 'base', address: DEPOSIT_ADDRESS.toLowerCase(), action: 'DEPOSIT_USDC' });
  brails.createBeneficiary.mockResolvedValue({ id: 'b1' });
  brails.getPayoutRate.mockResolvedValue({ sellRate: 1380 });
  brails.createPayoutQuote.mockResolvedValue({ quoteId: 'q1', sourceAmount: 100, targetAmount: 138000, rate: 1380, fee: 0, expiresAt: '' });
  brails.initializeSwap.mockResolvedValue({ id: 'sq1' });
  brails.finalizeSwap.mockResolvedValue({ id: 'sq1' });
  brails.sendPayout.mockResolvedValue({ id: 'p1', reference: 'brails_1', status: 'pending' });
});

describe('onBrailsDeposit', () => {
  it('starts the payout and records it without dropping what was there', async () => {
    seed();
    await expect(onBrailsDeposit({ id: 'd1' })).resolves.toMatchObject({ ok: true });
    expect(meta()).toMatchObject({ depositId: 'd1', payoutId: 'p1', quoteId: 'q1' });
    expect(db.rows[0].provider_metadata.network).toBe('base');
  });

  it('gives Brails the phone in its own field where it asks for one (Ethiopia)', async () => {
    seed();
    Object.assign(db.rows[0], { fiat_currency: 'ETB', institution_code: 'ET:ETHIO' });
    sender.value = { accountName: 'Ada Obi', country: 'NG', address: 'Nigeria' };
    await expect(onBrailsDeposit({ id: 'd1' })).resolves.toMatchObject({ ok: true });
    const { destination } = brails.createBeneficiary.mock.calls[0][0];
    // Ethiopia asks for no address, so none is sent.
    expect(destination).toMatchObject({ type: 'MOBILEMONEY', network: 'ETHIO', sender: { accountName: 'Ada Obi', country: 'NG' } });
    expect(destination.sender.address).toBeUndefined();
    expect(destination.phoneNumber).toBe(destination.accountNumber);
  });

  it("sends the sender's address where Brails asks for it (Rwanda)", async () => {
    seed();
    Object.assign(db.rows[0], { fiat_currency: 'RWF', institution_code: 'RW:MTN', amount_usdc: 1 });
    sender.value = { accountName: 'Ada Obi', country: 'NG', address: 'Nigeria' };
    await expect(onBrailsDeposit({ id: 'd1' })).resolves.toMatchObject({ ok: true });
    const { destination } = brails.createBeneficiary.mock.calls[0][0];
    expect(destination).toMatchObject({ network: 'MTN', sender: { accountName: 'Ada Obi', country: 'NG', address: 'Nigeria' } });
  });

  it('sends no phone field where Brails does not ask for one', async () => {
    seed();
    await onBrailsDeposit({ id: 'd1' });
    expect(brails.createBeneficiary.mock.calls[0][0].destination.phoneNumber).toBeUndefined();
  });

  it('releases the claim and asks for a retry when Brails fails before anything is sent', async () => {
    seed();
    brails.createPayoutQuote.mockRejectedValue(Object.assign(new Error('timeout'), { status: 0 }));
    await expect(onBrailsDeposit({ id: 'd1' })).resolves.toMatchObject({ ok: false, retry: true });
    expect(meta().payoutId).toBeUndefined();
    expect(brails.sendPayout).not.toHaveBeenCalled();
  });

  it('schedules a retry when the payout call itself had no answer', async () => {
    seed();
    brails.sendPayout.mockRejectedValue(Object.assign(new Error('Unable to process request at the moment'), { status: 503 }));
    const before = Date.now();
    await expect(onBrailsDeposit({ id: 'd1' })).resolves.toMatchObject({ ok: false, retry: false });
    expect(meta()).toMatchObject({ payoutId: 'retrying', payoutAttempts: 1, beneficiaryId: 'b1' });
    expect(Date.parse(meta().retryAt) - before).toBeGreaterThanOrEqual(60_000);
    expect(meta().corridorDownAt).toBeTruthy();
    expect(db.rpcCalls).toEqual([]);
  });

  it('does not mark the corridor down for an error of our own', async () => {
    seed();
    brails.sendPayout.mockRejectedValue(new TypeError('cannot read properties of undefined'));
    await onBrailsDeposit({ id: 'd1' });
    expect(meta().payoutId).toBe('retrying');
    expect(meta().corridorDownAt).toBeUndefined();
  });

  it('fails the withdrawal on a clear refusal', async () => {
    seed();
    brails.createBeneficiary.mockRejectedValue(Object.assign(new Error('invalid account'), { status: 422 }));
    await expect(onBrailsDeposit({ id: 'd1' })).resolves.toMatchObject({ ok: true });
    expect(db.rpcCalls).toEqual(['finalize_withdrawal_failed']);
    expect(meta().payoutId).toBe('rejected');
  });

  it('fails the withdrawal and records the debt when far less arrived than expected', async () => {
    seed();
    brails.getTransaction.mockResolvedValue({ id: 'd1', status: 'success', hash: HASH, amount: '0.5', chain: 'base', address: DEPOSIT_ADDRESS, action: 'DEPOSIT_USDC' });
    await expect(onBrailsDeposit({ id: 'd1' })).resolves.toMatchObject({ ok: true });
    expect(db.rpcCalls).toEqual(['finalize_withdrawal_failed']);
    expect(meta().payoutId).toBe('rejected');
    expect(brails.sendPayout).not.toHaveBeenCalled();
  });

  it("never pays out a deposit that arrived at someone else's address", async () => {
    // A public hash attached to the wrong order: the money did not go where that order's did.
    seed();
    brails.getTransaction.mockResolvedValue({ id: 'd1', status: 'success', hash: HASH, amount: '1', chain: 'base', address: '0xsomeoneelse', action: 'DEPOSIT_USDC' });
    await expect(onBrailsDeposit({ id: 'd1' })).resolves.toMatchObject({ ok: false, retry: false });
    expect(brails.createBeneficiary).not.toHaveBeenCalled();
    expect(meta().payoutId).toBeUndefined();
  });

  it('records a payout that already exists instead of refunding it', async () => {
    seed();
    brails.sendPayout.mockRejectedValue(Object.assign(new Error('reference already used'), { status: 409 }));
    brails.findPayoutByReference.mockResolvedValue({ id: 'p-old', reference: 'brails_1', status: 'success' });
    await expect(onBrailsDeposit({ id: 'd1' })).resolves.toMatchObject({ ok: true });
    expect(db.rpcCalls).toEqual([]);
    expect(meta().payoutId).toBe('p-old');
  });

  it('refunds a payout refused at the call when none exists', async () => {
    seed();
    brails.getTransaction.mockResolvedValue({ id: 'd1', status: 'success', hash: HASH, amount: '1', chain: 'base', address: DEPOSIT_ADDRESS.toLowerCase(), action: 'DEPOSIT_USD' });
    brails.sendPayout.mockRejectedValue(Object.assign(new Error('invalid account number'), { status: 422 }));
    brails.findPayoutByReference.mockResolvedValue(null);
    await expect(onBrailsDeposit({ id: 'd1' })).resolves.toMatchObject({ ok: true });
    expect(db.rpcCalls).toEqual(['finalize_withdrawal_failed']);
  });

  it('swaps the USDC that arrived into USD before quoting the payout', async () => {
    seed();
    await expect(onBrailsDeposit({ id: 'd1' })).resolves.toMatchObject({ ok: true });
    expect(brails.initializeSwap).toHaveBeenCalledWith({ cents: 100, reference: 'brails_1-swap' });
    expect(brails.finalizeSwap).toHaveBeenCalledWith('sq1');
    expect(brails.finalizeSwap.mock.invocationCallOrder[0]).toBeLessThan(brails.createPayoutQuote.mock.invocationCallOrder[0]);
    expect(meta()).toMatchObject({ swapQuoteId: 'sq1', swappedUsd: 1, payoutId: 'p1' });
  });

  it('never swaps twice for a withdrawal already swapped', async () => {
    seed({ swappedUsd: 1 });
    await expect(onBrailsDeposit({ id: 'd1' })).resolves.toMatchObject({ ok: true });
    expect(brails.initializeSwap).not.toHaveBeenCalled();
    expect(brails.finalizeSwap).not.toHaveBeenCalled();
  });

  it('parks, never fails, a swap Brails refused', async () => {
    seed();
    brails.initializeSwap.mockRejectedValue(Object.assign(new Error('insufficient USDC balance'), { status: 422 }));
    await expect(onBrailsDeposit({ id: 'd1' })).resolves.toMatchObject({ ok: true });
    expect(db.rpcCalls).toEqual([]);
    expect(brails.sendPayout).not.toHaveBeenCalled();
    expect(meta().parked).toMatch(/insufficient USDC balance/);
    expect(meta().payoutId).toBeUndefined();
    // Parked rows stay put: a redelivery does nothing.
    await expect(onBrailsDeposit({ id: 'd1' })).resolves.toMatchObject({ ok: true, note: expect.stringMatching(/^parked/) });
    expect(brails.initializeSwap).toHaveBeenCalledTimes(1);
  });

  it('fails a swapped payout the provider refuses, as before, leaving the refund to an admin', async () => {
    seed();
    brails.sendPayout.mockRejectedValue(Object.assign(new Error('invalid account number'), { status: 422 }));
    brails.findPayoutByReference.mockResolvedValue(null);
    await expect(onBrailsDeposit({ id: 'd1' })).resolves.toMatchObject({ ok: true });
    expect(db.rpcCalls).toEqual(['finalize_withdrawal_failed']);
    expect(meta()).toMatchObject({ swappedUsd: 1, payoutId: 'rejected' });
    expect(db.rpcArgs.at(-1)).toMatchObject({ p_reason: expect.stringMatching(/already swapped to 1 USD/) });
  });

  it('holds a deposit that does not say whether it is USDC or USD', async () => {
    seed();
    brails.getTransaction.mockResolvedValue({ id: 'd1', status: 'success', hash: HASH, amount: '1', chain: 'base', address: DEPOSIT_ADDRESS.toLowerCase() });
    await expect(onBrailsDeposit({ id: 'd1' })).resolves.toMatchObject({ ok: true });
    expect(meta().parked).toMatch(/USDC or USD/);
    expect(brails.initializeSwap).not.toHaveBeenCalled();
    expect(brails.sendPayout).not.toHaveBeenCalled();
  });

  it('parks, rather than retrying for ever, a swap that gave well under the withdrawal', async () => {
    seed();
    brails.finalizeSwap.mockResolvedValue({ id: 'sq1', targetAmount: 96 });
    await expect(onBrailsDeposit({ id: 'd1' })).resolves.toMatchObject({ ok: true });
    expect(meta()).toMatchObject({ swappedUsd: 0.96, parked: expect.stringMatching(/needs review/) });
    expect(meta().payoutId).toBeUndefined();
    expect(brails.sendPayout).not.toHaveBeenCalled();
  });

  it('holds a swapped payout refused for balance, then parks it if it never clears', async () => {
    seed();
    brails.sendPayout.mockRejectedValue(Object.assign(new Error('insufficient balance'), { status: 422 }));
    brails.findPayoutByReference.mockResolvedValue(null);
    await expect(onBrailsDeposit({ id: 'd1' })).resolves.toMatchObject({ ok: false, retry: false });
    expect(meta()).toMatchObject({ payoutId: 'retrying', swapHolds: 1 });
    for (let i = 0; i < 6; i++) {
      meta().retryAt = new Date(Date.now() - 1000).toISOString();
      await reconcileBrailsPayouts();
    }
    expect(db.rpcCalls).toEqual([]);
    expect(meta().parked).toMatch(/after 6 tries/);
    expect(meta().payoutId).toBeUndefined();
  });

  it('reads the major amount when the minor one is in another unit', async () => {
    seed();
    brails.getTransaction.mockResolvedValue({ id: 'd1', status: 'success', hash: HASH, amount: '1', centAmount: '1000000', chain: 'base', address: DEPOSIT_ADDRESS.toLowerCase(), action: 'DEPOSIT_USDC' });
    await expect(onBrailsDeposit({ id: 'd1' })).resolves.toMatchObject({ ok: true });
    expect(meta().receivedUsd).toBe(1);
    expect(brails.initializeSwap).toHaveBeenCalledWith({ cents: 100, reference: 'brails_1-swap' });
  });

  it('does not swap a deposit Brails already credited as USD', async () => {
    seed();
    brails.getTransaction.mockResolvedValue({ id: 'd1', status: 'success', hash: HASH, amount: '1', chain: 'base', address: DEPOSIT_ADDRESS.toLowerCase(), action: 'DEPOSIT_USD' });
    await expect(onBrailsDeposit({ id: 'd1' })).resolves.toMatchObject({ ok: true });
    expect(brails.initializeSwap).not.toHaveBeenCalled();
    expect(meta()).toMatchObject({ depositAction: 'deposit_usd', payoutId: 'p1' });
  });

  it('finalizes the quote it already has, and takes "already finalized" as done', async () => {
    seed({ depositAction: 'deposit_usdc', swapQuoteId: 'sq0' });
    brails.finalizeSwap.mockRejectedValue(Object.assign(new Error('Quote already finalized'), { status: 400 }));
    await expect(onBrailsDeposit({ id: 'd1' })).resolves.toMatchObject({ ok: true });
    expect(brails.initializeSwap).not.toHaveBeenCalled();
    expect(meta()).toMatchObject({ swappedUsd: 1, payoutId: 'p1' });
  });

  it('never swaps again when finalizing its earlier quote had no clear answer', async () => {
    seed({ depositAction: 'deposit_usdc', swapQuoteId: 'sq0' });
    brails.finalizeSwap.mockRejectedValue(Object.assign(new Error('Service unavailable'), { status: 503 }));
    await expect(onBrailsDeposit({ id: 'd1' })).resolves.toMatchObject({ ok: false, retry: false });
    expect(brails.initializeSwap).not.toHaveBeenCalled();
    expect(brails.sendPayout).not.toHaveBeenCalled();
    expect(db.rpcCalls).toEqual([]);
    // Brails was only unavailable: held, not flagged.
    expect(meta().payoutId).toBe('retrying');
    expect(meta().needsReview).toBeUndefined();
  });

  it('holds for review, rather than swapping again, a quote Brails no longer knows', async () => {
    seed({ depositAction: 'deposit_usdc', swapQuoteId: 'sq0' });
    brails.finalizeSwap.mockRejectedValue(Object.assign(new Error('Quote not found'), { status: 404 }));
    await expect(onBrailsDeposit({ id: 'd1' })).resolves.toMatchObject({ ok: true });
    expect(brails.initializeSwap).not.toHaveBeenCalled();
    expect(meta().parked).toMatch(/check on Brails whether it settled/);
  });

  it('parks, never swaps again, when the earlier quote is refused as expired', async () => {
    // A finalize that went through unanswered can come back "expired" on the retry.
    seed({ depositAction: 'deposit_usdc', swapQuoteId: 'sq0', swapTries: 1 });
    brails.finalizeSwap.mockRejectedValueOnce(Object.assign(new Error('Quote has expired'), { status: 400 }));
    await expect(onBrailsDeposit({ id: 'd1' })).resolves.toMatchObject({ ok: true });
    expect(brails.initializeSwap).not.toHaveBeenCalled();
    expect(meta().parked).toMatch(/sq0 refused \(Quote has expired\)/);
  });

  it('pays a swap within 1% of the withdrawal, and parks one further under', async () => {
    seed();
    brails.finalizeSwap.mockResolvedValue({ id: 'sq1', targetAmount: 99 });
    brails.createPayoutQuote.mockResolvedValue({ quoteId: 'q1', sourceAmount: 99, targetAmount: 136620, rate: 1380, fee: 0, expiresAt: '' });
    await expect(onBrailsDeposit({ id: 'd1' })).resolves.toMatchObject({ ok: true });
    expect(meta()).toMatchObject({ swappedUsd: 0.99, payoutId: 'p1' });

    seed();
    brails.finalizeSwap.mockResolvedValue({ id: 'sq1', targetAmount: 98 });
    await onBrailsDeposit({ id: 'd1' });
    expect(meta()).toMatchObject({ swappedUsd: 0.98, parked: expect.stringMatching(/needs review/) });
    expect(meta().swapStated).toBeUndefined();
  });

  it('gives the wait for a swap credit its own six holds, whatever the swap itself used', async () => {
    seed();
    brails.sendPayout.mockRejectedValue(Object.assign(new Error('insufficient balance'), { status: 422 }));
    brails.findPayoutByReference.mockResolvedValue(null);
    Object.assign(meta(), { swapHolds: 5 });
    await onBrailsDeposit({ id: 'd1' });
    expect(meta()).toMatchObject({ payoutId: 'retrying', swapHolds: 1 });
  });

  it('emails the admins once when it parks, and puts it on the stuck list', async () => {
    seed();
    brails.initializeSwap.mockRejectedValue(Object.assign(new Error('Bad request'), { status: 400 }));
    await onBrailsDeposit({ id: 'd1' });
    expect(alerts.send).toHaveBeenCalledTimes(1);
    expect(alerts.send.mock.calls[0][0]).toMatchObject({ orderId: 'brails_1', finding: 'parked', reason: expect.stringMatching(/Bad request/) });
    expect(meta().uncreditedFinding).toBe('parked');
    expect(db.alertKeys).toEqual(new Set(['brails-parked:w1', 'brails-uncredited:w1']));
  });

  it('emails about a parked withdrawal even when an earlier uncredited alert went out', async () => {
    seed({ uncreditedFinding: 'not_on_ledger' });
    db.alertKeys.add('brails-uncredited:w1');
    brails.initializeSwap.mockRejectedValue(Object.assign(new Error('Bad request'), { status: 400 }));
    await onBrailsDeposit({ id: 'd1' });
    expect(alerts.send).toHaveBeenCalledTimes(1);
    // The old finding would have let an admin fail it as owing nothing.
    expect(meta().uncreditedFinding).toBe('parked');
  });

  it('holds, rather than parks, a swap our own key or IP was refused for', async () => {
    seed();
    brails.initializeSwap.mockRejectedValue(Object.assign(new Error('No whitelisted IP'), { status: 403 }));
    await expect(onBrailsDeposit({ id: 'd1' })).resolves.toMatchObject({ ok: false, retry: false });
    expect(meta()).toMatchObject({ payoutId: 'retrying', needsReview: true });
    expect(meta().parked).toBeUndefined();
  });

  it('reads an overpaid minor-only USDC deposit rather than parking it', async () => {
    seed();
    brails.getTransaction.mockResolvedValue({ id: 'd1', status: 'success', hash: HASH, centAmount: '200', chain: 'base', address: DEPOSIT_ADDRESS.toLowerCase(), action: 'DEPOSIT_USDC' });
    await expect(onBrailsDeposit({ id: 'd1' })).resolves.toMatchObject({ ok: true });
    expect(meta().receivedUsd).toBe(2);
    expect(meta().parked).toBeUndefined();
  });

  it('holds, without paying, a swap that states an amount it cannot have given, and keeps holding it', async () => {
    seed();
    brails.finalizeSwap.mockResolvedValue({ id: 'sq1', targetAmount: 40 });
    await expect(onBrailsDeposit({ id: 'd1' })).resolves.toMatchObject({ ok: true });
    expect(meta()).toMatchObject({ swapStated: '40', parked: expect.stringMatching(/stated 40/) });
    // Redelivered: parked, so nothing runs again and "already finalized" is never read as 1:1.
    brails.finalizeSwap.mockRejectedValue(Object.assign(new Error('Quote already finalized'), { status: 400 }));
    await onBrailsDeposit({ id: 'd1' });
    await reconcileBrailsPayouts();
    expect(brails.sendPayout).not.toHaveBeenCalled();
    expect(db.rpcCalls).toEqual([]);
  });

  it('never reads a refusal that mentions "processed" as a finished swap', async () => {
    seed({ depositAction: 'deposit_usdc', swapQuoteId: 'sq0', swapTries: 1 });
    brails.finalizeSwap.mockRejectedValueOnce(Object.assign(new Error('Quote expired and cannot be processed'), { status: 400 }));
    await expect(onBrailsDeposit({ id: 'd1' })).resolves.toMatchObject({ ok: true });
    expect(meta().swappedUsd).toBeUndefined();
    expect(meta().parked).toBeDefined();
    expect(brails.sendPayout).not.toHaveBeenCalled();
  });

  it('gives the next swap its own reference when the quote call timed out', async () => {
    seed();
    brails.initializeSwap.mockRejectedValueOnce(Object.assign(new Error('timed out'), { name: 'TimeoutError' }));
    await expect(onBrailsDeposit({ id: 'd1' })).resolves.toMatchObject({ ok: false, retry: false });
    expect(meta()).toMatchObject({ swapTries: 1, payoutId: 'retrying' });
    meta().retryAt = new Date(Date.now() - 1000).toISOString();
    await reconcileBrailsPayouts();
    expect(meta().payoutId).toBe('p1');
    expect(brails.initializeSwap).toHaveBeenLastCalledWith({ cents: 100, reference: 'brails_1-swap-1' });
  });

  it('swaps the corridor fee the user sent on top, so the recipient is not short', async () => {
    seed();
    brails.getTransaction.mockResolvedValue({ id: 'd1', status: 'success', hash: HASH, amount: '1.02', chain: 'base', address: DEPOSIT_ADDRESS.toLowerCase(), action: 'DEPOSIT_USDC' });
    brails.createPayoutQuote.mockResolvedValue({ quoteId: 'q1', sourceAmount: 100, targetAmount: 138000, rate: 1380, fee: 2, expiresAt: '' });
    await expect(onBrailsDeposit({ id: 'd1' })).resolves.toMatchObject({ ok: true });
    expect(brails.initializeSwap).toHaveBeenCalledWith({ cents: 102, reference: 'brails_1-swap' });
    expect(brails.createPayoutQuote).toHaveBeenCalledTimes(1);
    expect(meta()).toMatchObject({ payoutId: 'p1', targetMinor: 138000 });
  });

  it('holds a USDC deposit whose only amount is in a unit it cannot tell', async () => {
    seed();
    db.rows[0].amount_usdc = 100;
    brails.getTransaction.mockResolvedValue({ id: 'd1', status: 'success', hash: HASH, centAmount: '1000000', chain: 'base', address: DEPOSIT_ADDRESS.toLowerCase(), action: 'DEPOSIT_USDC' });
    await expect(onBrailsDeposit({ id: 'd1' })).resolves.toMatchObject({ ok: true });
    expect(meta().parked).toMatch(/cannot be read as an amount/);
    expect(brails.initializeSwap).not.toHaveBeenCalled();
    expect(brails.sendPayout).not.toHaveBeenCalled();
  });

  it('reads a minor-only USDC amount in the unit that fits the withdrawal', async () => {
    seed();
    brails.getTransaction.mockResolvedValue({ id: 'd1', status: 'success', hash: HASH, centAmount: '1000000', chain: 'base', address: DEPOSIT_ADDRESS.toLowerCase(), action: 'DEPOSIT_USDC' });
    await expect(onBrailsDeposit({ id: 'd1' })).resolves.toMatchObject({ ok: true });
    expect(meta().receivedUsd).toBe(1);
  });

  it('still refunds a USD-funded payout refused for balance, where no swap is pending', async () => {
    seed();
    brails.getTransaction.mockResolvedValue({ id: 'd1', status: 'success', hash: HASH, amount: '1', chain: 'base', address: DEPOSIT_ADDRESS.toLowerCase(), action: 'DEPOSIT_USD' });
    brails.sendPayout.mockRejectedValue(Object.assign(new Error('insufficient balance'), { status: 422 }));
    brails.findPayoutByReference.mockResolvedValue(null);
    await expect(onBrailsDeposit({ id: 'd1' })).resolves.toMatchObject({ ok: true });
    expect(db.rpcCalls).toEqual(['finalize_withdrawal_failed']);
  });

  it('still refunds an amount refused as insufficient for the corridor', async () => {
    seed();
    brails.getTransaction.mockResolvedValue({ id: 'd1', status: 'success', hash: HASH, amount: '1', chain: 'base', address: DEPOSIT_ADDRESS.toLowerCase(), action: 'DEPOSIT_USD' });
    brails.sendPayout.mockRejectedValue(Object.assign(new Error('Amount insufficient for this corridor'), { status: 422 }));
    brails.findPayoutByReference.mockResolvedValue(null);
    await expect(onBrailsDeposit({ id: 'd1' })).resolves.toMatchObject({ ok: true });
    expect(db.rpcCalls).toEqual(['finalize_withdrawal_failed']);
  });

  it('pays no more USD than the swap gave', async () => {
    seed();
    brails.finalizeSwap.mockResolvedValue({ id: 'sq1', targetAmount: 99 });
    brails.createPayoutQuote
      .mockResolvedValueOnce({ quoteId: 'q1', sourceAmount: 100, targetAmount: 138000, rate: 1380, fee: 0, expiresAt: '' })
      .mockResolvedValueOnce({ quoteId: 'q2', sourceAmount: 99, targetAmount: 136620, rate: 1380, fee: 0, expiresAt: '' });
    await expect(onBrailsDeposit({ id: 'd1' })).resolves.toMatchObject({ ok: true });
    expect(meta()).toMatchObject({ swappedUsd: 0.99, payoutId: 'p1', quoteId: 'q2' });
    expect(db.rpcCalls).toEqual([]);
  });

  it('retries, rather than refunds, a payout refused because Brails was not ready yet', async () => {
    // 12 November: the payout went out a few seconds before Brails confirmed the beneficiary.
    seed();
    brails.sendPayout.mockRejectedValue(
      Object.assign(new Error('transaction not properly initialized'), { status: 400 }),
    );
    brails.findPayoutByReference.mockResolvedValue(null);
    await expect(onBrailsDeposit({ id: 'd1' })).resolves.toMatchObject({ ok: false, retry: false });
    expect(db.rpcCalls).toEqual([]);
    expect(meta()).toMatchObject({ payoutId: 'retrying', payoutAttempts: 1 });
  });

  it('stays retryable when a refusal could not be recorded', async () => {
    seed();
    brails.createBeneficiary.mockRejectedValue(Object.assign(new Error('invalid account'), { status: 422 }));
    db.rpcError = { message: 'db down' };
    await expect(onBrailsDeposit({ id: 'd1' })).resolves.toMatchObject({ ok: false, retry: true });
    expect(meta().payoutId).toBeUndefined();
  });
});

describe('onBrailsPayout', () => {
  beforeEach(() => brails.getTransaction.mockResolvedValue({ id: 'p1', status: 'success' }));

  it('settles the withdrawal once', async () => {
    seed({ payoutId: 'p1' });
    await expect(onBrailsPayout({ id: 'p1' }, true)).resolves.toMatchObject({ ok: true });
    expect(meta()).toMatchObject({ payoutId: 'p1', settledAs: 'success', payoutStatus: 'SUCCESS' });
    await expect(onBrailsPayout({ id: 'p1' }, true)).resolves.toMatchObject({ note: 'payout already being settled' });
    expect(db.rpcCalls).toEqual(['finalize_withdrawal_success']);
  });

  it('treats any final state but success as a failure', async () => {
    seed({ payoutId: 'p1' });
    brails.getTransaction.mockResolvedValue({ id: 'p1', status: 'EXPIRED' });
    await expect(onBrailsPayout({ id: 'p1' }, false)).resolves.toMatchObject({ ok: true });
    expect(db.rpcCalls).toEqual(['finalize_withdrawal_failed']);
  });

  it('waits while the payout is still in flight', async () => {
    seed({ payoutId: 'p1' });
    brails.getTransaction.mockResolvedValue({ id: 'p1', status: 'PROCESSING' });
    await expect(onBrailsPayout({ id: 'p1' }, false)).resolves.toMatchObject({ ok: false, retry: true });
    expect(db.rpcCalls).toEqual([]);
  });

  it('gives the settlement back when finalising fails, so the retry can finish it', async () => {
    seed({ payoutId: 'p1' });
    db.rpcError = { message: 'db down' };
    await expect(onBrailsPayout({ id: 'p1' }, true)).resolves.toMatchObject({ ok: false, retry: true });
    expect(meta().settledAs).toBeUndefined();

    db.rpcError = null;
    await expect(onBrailsPayout({ id: 'p1' }, true)).resolves.toMatchObject({ ok: true });
    expect(meta().settledAs).toBe('success');
  });
});

describe('reconcileBrailsPayouts', () => {
  const due = (extra: Row = {}) => ({
    payoutId: 'retrying', payoutAttempts: 1, retryAt: new Date(Date.now() - 1000).toISOString(),
    receivedUsd: 1, beneficiaryId: 'b-saved', corridorDownAt: new Date().toISOString(),
    depositId: 'd0', depositAction: 'deposit_usd', ...extra,
  });

  it('asks Brails what a claim from before the swap was funded with, and pays a USD one unswapped', async () => {
    seed(due({ depositAction: undefined }));
    brails.getTransaction.mockResolvedValue({ id: 'd0', status: 'success', action: 'DEPOSIT_USD' });
    await reconcileBrailsPayouts();
    expect(brails.getTransaction).toHaveBeenCalledWith('d0');
    expect(brails.initializeSwap).not.toHaveBeenCalled();
    expect(meta()).toMatchObject({ depositAction: 'deposit_usd', payoutId: 'p1' });
  });

  it('accepts a swap that credits a touch more than was sent', async () => {
    seed(due({ depositAction: 'deposit_usdc' }));
    brails.finalizeSwap.mockResolvedValue({ id: 'sq1', targetAmount: '1.01' });
    await reconcileBrailsPayouts();
    expect(meta()).toMatchObject({ swappedUsd: 1.01, payoutId: 'p1' });
  });

  it('retries a due payout with the saved beneficiary and clears the corridor flag', async () => {
    seed(due());
    await expect(reconcileBrailsPayouts()).resolves.toMatchObject({ retried: 1 });
    expect(brails.createBeneficiary).not.toHaveBeenCalled();
    expect(brails.sendPayout.mock.calls[0][0]).toMatchObject({ reference: 'brails_1', beneficiaryId: 'b-saved' });
    expect(meta()).toMatchObject({ payoutId: 'p1' });
    expect(meta().corridorDownAt).toBeUndefined();
  });

  it('leaves a retry that is not due yet alone', async () => {
    seed(due({ retryAt: new Date(Date.now() + 60_000).toISOString() }));
    await expect(reconcileBrailsPayouts()).resolves.toMatchObject({ retried: 0 });
    expect(brails.sendPayout).not.toHaveBeenCalled();
  });

  it('parks a retry whose swap is refused, using up no attempt and failing nothing', async () => {
    seed(due({ depositAction: 'deposit_usdc', payoutAttempts: 3 }));
    brails.initializeSwap.mockRejectedValue(Object.assign(new Error('Bad request'), { status: 400 }));
    await reconcileBrailsPayouts();
    expect(db.rpcCalls).toEqual([]);
    expect(brails.sendPayout).not.toHaveBeenCalled();
    expect(meta()).toMatchObject({ payoutAttempts: 3, parked: expect.stringMatching(/Bad request/) });
  });

  it('refunds once every attempt has failed and Brails has no payout', async () => {
    seed(due({ payoutAttempts: 3 }));
    brails.sendPayout.mockRejectedValue(Object.assign(new Error('Unable to process request'), { status: 503 }));
    brails.findPayoutByReference.mockResolvedValue(null);
    await reconcileBrailsPayouts();
    expect(db.rpcCalls).toEqual(['finalize_withdrawal_failed']);
    expect(meta().payoutId).toBe('rejected');
  });

  it('follows a payout Brails holds only as initiated rather than refund it', async () => {
    seed(due({ payoutAttempts: 3 }));
    brails.sendPayout.mockRejectedValue(Object.assign(new Error('Unable to process request'), { status: 503 }));
    brails.findPayoutByReference.mockResolvedValue({ id: 'p-init', reference: 'brails_1', status: 'initiated' });
    await reconcileBrailsPayouts();
    expect(db.rpcCalls).toEqual([]);
    expect(meta().payoutId).toBe('p-init');
  });

  it('refunds a retry that can no longer read where the money goes', async () => {
    seed(due());
    vault.readable = false;
    await reconcileBrailsPayouts();
    expect(brails.sendPayout).not.toHaveBeenCalled();
    expect(db.rpcCalls).toEqual(['finalize_withdrawal_failed']);
    expect(meta().payoutId).toBe('rejected');
  });

  it('gives a second beneficiary attempt its own reference', async () => {
    seed(due({ beneficiaryId: undefined, beneficiaryTries: 1 }));
    await reconcileBrailsPayouts();
    expect(brails.createBeneficiary.mock.calls[0][0].reference).toBe('brails_1-1');
    expect(meta()).toMatchObject({ payoutId: 'p1', beneficiaryId: 'b1', beneficiaryTries: 2 });
  });

  it('follows a payout Brails turns out to be making instead of refunding it', async () => {
    seed(due({ payoutAttempts: 3 }));
    brails.sendPayout.mockRejectedValue(Object.assign(new Error('timeout'), { status: 0 }));
    brails.findPayoutByReference.mockResolvedValue({ id: 'p-real', reference: 'brails_1', status: 'pending' });
    await reconcileBrailsPayouts();
    expect(db.rpcCalls).toEqual([]);
    expect(meta().payoutId).toBe('p-real');
  });

  it('checks again later, without refunding, when Brails cannot be asked', async () => {
    seed(due({ payoutAttempts: 3 }));
    brails.sendPayout.mockRejectedValue(Object.assign(new Error('timeout'), { status: 0 }));
    brails.findPayoutByReference.mockRejectedValue(new Error('down'));
    await reconcileBrailsPayouts();
    expect(db.rpcCalls).toEqual([]);
    expect(meta()).toMatchObject({ payoutId: 'retrying', payoutAttempts: 3, needsReview: true, checkOnly: true });
  });

  it('only asks Brails, without paying again, once attempts are used up', async () => {
    seed(due({ payoutAttempts: 3, checkOnly: true, needsReview: true }));
    brails.findPayoutByReference.mockResolvedValue(null);
    await reconcileBrailsPayouts();
    expect(brails.sendPayout).not.toHaveBeenCalled();
    expect(db.rpcCalls).toEqual(['finalize_withdrawal_failed']);
  });

  it('uses up no attempt when our own side is rate limited', async () => {
    seed(due());
    brails.getPayoutRate.mockRejectedValue(Object.assign(new Error('too many requests'), { status: 429 }));
    await reconcileBrailsPayouts();
    expect(meta()).toMatchObject({ payoutId: 'retrying', payoutAttempts: 1 });
    expect(meta().needsReview).toBeUndefined();
    expect(Date.parse(meta().retryAt)).toBeGreaterThan(Date.now());
  });

  it('keeps a reopened stale claim due when the attempt goes nowhere', async () => {
    seed({ payoutId: 'starting', payoutStartedAt: new Date(Date.now() - 11 * 60_000).toISOString(), receivedUsd: 1 });
    sender.value = null;
    Object.assign(db.rows[0], { fiat_currency: 'ETB', institution_code: 'ET:ETHIO' });
    await reconcileBrailsPayouts();
    expect(meta().payoutId).toBe('retrying');
    expect(Date.parse(meta().retryAt)).toBeLessThanOrEqual(Date.now());
  });

  it('lists a row Brails keeps refusing to answer about for review', async () => {
    seed(due({ payoutAttempts: 3, needsReview: true, checkOnly: true }));
    brails.sendPayout.mockRejectedValue(Object.assign(new Error('timeout'), { status: 0 }));
    brails.findPayoutByReference.mockRejectedValue(new Error('down'));
    await expect(reconcileBrailsPayouts()).resolves.toMatchObject({ review: ['brails_1'] });
  });

  it('keeps a retry on the backoff when it fails before the payout call', async () => {
    seed(due());
    brails.createPayoutQuote.mockRejectedValue(Object.assign(new Error('Unable to process request'), { status: 503 }));
    await reconcileBrailsPayouts();
    expect(brails.sendPayout).not.toHaveBeenCalled();
    expect(meta()).toMatchObject({ payoutId: 'retrying', payoutAttempts: 2 });
  });

  it('lifts the corridor flag when the payout turns out to exist and be moving', async () => {
    seed(due({ payoutAttempts: 3 }));
    brails.sendPayout.mockRejectedValue(Object.assign(new Error('timeout'), { status: 0 }));
    brails.findPayoutByReference.mockResolvedValue({ id: 'p-real', reference: 'brails_1', status: 'pending' });
    await reconcileBrailsPayouts();
    expect(meta().corridorDownAt).toBeUndefined();
    expect(meta().payoutSentAt).toBeTruthy();
  });

  it('never pays a claim older than the retry code — it may have been paid by hand', async () => {
    seed({ payoutId: 'starting', receivedUsd: 1 });
    await expect(reconcileBrailsPayouts()).resolves.toMatchObject({ review: ['brails_1'] });
    expect(brails.sendPayout).not.toHaveBeenCalled();
  });

  it('retries a claim whose process stopped mid-call', async () => {
    seed({ payoutId: 'starting', payoutStartedAt: new Date(Date.now() - 11 * 60_000).toISOString(), receivedUsd: 1, beneficiaryId: 'b-saved', depositId: 'd0', depositAction: 'deposit_usd' });
    await expect(reconcileBrailsPayouts()).resolves.toMatchObject({ retried: 1 });
    expect(meta().payoutId).toBe('p1');
  });

  it('settles a payout whose final webhook never came', async () => {
    seed({ payoutId: 'p1', payoutStartedAt: new Date(Date.now() - 20 * 60_000).toISOString() });
    brails.getTransaction.mockResolvedValue({ id: 'p1', status: 'SUCCESS' });
    await expect(reconcileBrailsPayouts()).resolves.toMatchObject({ settled: 1 });
    expect(db.rpcCalls).toEqual(['finalize_withdrawal_success']);
  });

  it('keeps waiting on a payout still in flight', async () => {
    seed({ payoutId: 'p1', payoutStartedAt: new Date(Date.now() - 20 * 60_000).toISOString() });
    brails.getTransaction.mockResolvedValue({ id: 'p1', status: 'PENDING' });
    await reconcileBrailsPayouts();
    expect(db.rpcCalls).toEqual([]);
  });
});

describe('closeUnfundedBrailsWithdrawals', () => {
  const unfunded = () => {
    seed();
    db.rows[0].tx_hash = null;
    db.rows[0].created_at = '2026-11-19T18:59:57Z';
  };

  it('fails a withdrawal the chain shows was never funded, owing nothing', async () => {
    unfunded();
    chain.usdcTransfersTo.mockResolvedValue([]);
    await expect(closeUnfundedBrailsWithdrawals()).resolves.toEqual({ closed: ['brails_1'], matched: [], review: [], deferred: [] });
    expect(db.rpcCalls).toEqual(['finalize_withdrawal_failed']);
    expect(meta().payoutId).toBe('rejected');
  });

  it('ignores deposits made before the order or already matched to another withdrawal', async () => {
    unfunded();
    db.rows.push({ id: 'w0', status: 'completed', provider: 'brails', tx_hash: '0xold' });
    chain.usdcTransfersTo.mockResolvedValue([
      { hash: '0xearlier', metadata: { blockTimestamp: '2026-11-01T00:00:00Z' } },
      { hash: '0xold', metadata: { blockTimestamp: '2026-11-20T00:00:00Z' } },
    ]);
    await expect(closeUnfundedBrailsWithdrawals()).resolves.toEqual({ closed: ['brails_1'], matched: [], review: [], deferred: [] });
  });

  it('records a deposit that plainly is this order\'s, whose hash was never saved', async () => {
    unfunded();
    chain.usdcTransfersTo.mockResolvedValue([{ hash: '0xnew', value: 1, metadata: { blockTimestamp: '2026-11-19T19:00:10Z' } }]);
    await expect(closeUnfundedBrailsWithdrawals()).resolves.toEqual({ closed: [], matched: ['brails_1'], review: [], deferred: [] });
    expect(db.rows[0].tx_hash).toBe('0xnew');
    expect(db.rows[0].status).toBe('processing');
  });

  it('leaves it open when unmatched USDC reached the deposit address but is not plainly this order\'s', async () => {
    unfunded();
    // Less than the order, and more than a day later.
    chain.usdcTransfersTo.mockResolvedValue([{ hash: '0xnew', value: 0.5, metadata: { blockTimestamp: '2026-11-25T00:00:00Z' } }]);
    await expect(closeUnfundedBrailsWithdrawals()).resolves.toEqual({ closed: [], matched: [], review: ['brails_1'], deferred: [] });
    expect(db.rpcCalls).toEqual([]);
    expect(db.rows[0].status).toBe('processing');
    // Listed once, then left to the admin rather than re-read every run.
    expect(meta().unfundedReviewAt).toBeTruthy();
    chain.usdcTransfersTo.mockClear();
    await expect(closeUnfundedBrailsWithdrawals()).resolves.toEqual({ closed: [], matched: [], review: [], deferred: [] });
    expect(chain.usdcTransfersTo).not.toHaveBeenCalled();
  });

  it('treats a hash stored in another case as already taken', async () => {
    unfunded();
    db.rows.push({ id: 'w0', status: 'completed', provider: 'brails', tx_hash: '0xABC', provider_metadata: { deposit_address: DEPOSIT_ADDRESS } });
    chain.usdcTransfersTo.mockResolvedValue([{ hash: '0xabc', value: 1, metadata: { blockTimestamp: '2026-11-19T19:00:10Z' } }]);
    await expect(closeUnfundedBrailsWithdrawals()).resolves.toEqual({ closed: ['brails_1'], matched: [], review: [], deferred: [] });
    expect(db.rows[0].tx_hash).toBeNull();
  });

  it('waits for the next run when the chain lookup fails', async () => {
    unfunded();
    chain.usdcTransfersTo.mockRejectedValueOnce(new Error('Alchemy base transfers 503'));
    await expect(closeUnfundedBrailsWithdrawals()).resolves.toEqual({ closed: [], matched: [], review: [], deferred: [] });
    expect(db.rpcCalls).toEqual([]);
    expect(db.rows[0].status).toBe('processing');
  });

  it('fails one on a chain it cannot check, like any order with no hash', async () => {
    unfunded();
    db.rows[0].provider_metadata.network = 'solana';
    chain.usdcTransfersTo.mockResolvedValueOnce(null);
    await expect(closeUnfundedBrailsWithdrawals()).resolves.toEqual({ closed: ['brails_1'], matched: [], review: [], deferred: [] });
  });
});

describe('uncreditedFinding', () => {
  const MEMO = '123456789012345678';
  it('says a Stellar payment that landed without a memo went out without one', () => {
    expect(uncreditedFinding('stellar', MEMO, { state: 'success', memoType: 'none' })).toBe('no_memo');
    expect(uncreditedFinding('stellar', MEMO, { state: 'success', memo: '', memoType: 'text' })).toBe('no_memo');
  });
  it('tells a wrong memo from the right one', () => {
    expect(uncreditedFinding('stellar', MEMO, { state: 'success', memo: '999', memoType: 'text' })).toBe('wrong_memo');
    expect(uncreditedFinding('stellar', MEMO, { state: 'success', memo: MEMO, memoType: 'text' })).toBe('memo_ok');
  });
  it('calls a memo of another type wrong, and judges none without a recorded memo', () => {
    expect(uncreditedFinding('stellar', MEMO, { state: 'success', memo: MEMO, memoType: 'hash' })).toBe('wrong_memo');
    expect(uncreditedFinding('stellar', undefined, { state: 'success', memo: MEMO, memoType: 'text' })).toBe('unchecked');
  });
  it('says a hash that never succeeded on the ledger moved nothing', () => {
    expect(uncreditedFinding('stellar', MEMO, { state: 'absent' })).toBe('not_on_ledger');
    expect(uncreditedFinding('stellar', MEMO, { state: 'failed' })).toBe('not_on_ledger');
  });
  it('claims nothing it could not check', () => {
    expect(uncreditedFinding('stellar', MEMO, { state: 'unknown' })).toBe('unchecked');
    expect(uncreditedFinding('base', undefined, null)).toBe('unchecked');
  });
});
