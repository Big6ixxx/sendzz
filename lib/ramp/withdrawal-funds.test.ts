import { describe, expect, it, vi } from 'vitest';

vi.mock('server-only', () => ({}));
const db = vi.hoisted(() => ({ result: { data: null as unknown, error: null as unknown } }));
vi.mock('@/lib/supabase/adminClient', () => {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- mimics Supabase's chainable builder
  const q: any = {
    select: () => q, eq: () => q,
    maybeSingle: async () => db.result,
  };
  return { supabaseAdmin: { from: () => q } };
});

const { checkFunds, checkWithdrawalFunds, refuses, fundsRefusal } = await import('./withdrawal-funds');

const EVM = '0x1111111111111111111111111111111111111111';
const SOL = '9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM';
const XLM = 'GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN';
const EVM2 = '0x2222222222222222222222222222222222222222';
const SOL2 = 'HN7cABqLq46Es1jh92dQQisAq662SmxELLLsHHe4YWrH';
const addrs = { evm: [EVM], solana: [SOL], stellar: [XLM] };
const none = { evm: [], solana: [], stellar: [] };
const noWait = async () => {};
const who = { email: 'a@b.c', privyUserId: 'did:privy:a' };
const readers = (evm: Record<string, number | null> = {}, solana: number | null = 0, stellar: number | null = 0) => ({
  evm: vi.fn(async (chain: string, _owner: string): Promise<number | null> => (chain in evm ? evm[chain]! : 0)),
  solana: vi.fn(async (_owner: string): Promise<number | null> => solana),
  stellar: vi.fn(async (_owner: string): Promise<number | null> => stellar),
});

describe('withdrawal funds check', () => {
  it('refuses an account with no wallet for the chain, without reading anything', async () => {
    const r = readers();
    expect(await checkFunds({ network: 'base', amountUsdc: 5 }, { evm: [''], solana: [], stellar: [] }, r)).toEqual({ ok: false, reason: 'no_wallet' });
    expect(await checkFunds({ network: 'stellar', amountUsdc: 5 }, { ...addrs, stellar: [] }, r)).toEqual({ ok: false, reason: 'no_wallet' });
    expect(r.evm).not.toHaveBeenCalled();
  });

  it('treats a malformed stored address as no wallet, not as an outage to retry', async () => {
    const r = readers();
    expect(await checkFunds({ network: 'solana', amountUsdc: 5 }, { ...addrs, solana: ['9WzDXwBbmkg8'] }, r)).toEqual({ ok: false, reason: 'no_wallet' });
    expect(await checkFunds({ network: 'stellar', amountUsdc: 5 }, { ...addrs, stellar: ['GABC'] }, r)).toEqual({ ok: false, reason: 'no_wallet' });

    expect(r.solana).not.toHaveBeenCalled();
  });

  it('refuses an empty wallet on every chain', async () => {
    for (const network of ['base', 'polygon', 'arbitrum', 'optimism', 'avalanche', 'solana', 'stellar']) {
      expect(await checkFunds({ network, amountUsdc: 10 }, addrs, readers())).toMatchObject({ ok: false, reason: 'insufficient' });
    }
  });

  it('allows a withdrawal the settlement chain covers', async () => {
    expect(await checkFunds({ network: 'base', amountUsdc: 10 }, addrs, readers({ base: 10 }))).toEqual({ ok: true, held: 10 });
    expect(await checkFunds({ network: 'solana', amountUsdc: 10 }, addrs, readers({}, 12))).toEqual({ ok: true, held: 12 });
  });

  it('never counts money left on another chain', async () => {
    const r = readers({ base: 8, arbitrum: 20 }, 50, 50);
    expect(await checkFunds({ network: 'base', amountUsdc: 10 }, addrs, r)).toEqual({ ok: false, reason: 'insufficient', held: 8 });
  });

  it('does not refuse a consolidated withdrawal the node still reads short: the bridge already ran', async () => {
    const r = readers({ base: 8 });
    expect(await checkFunds({ network: 'base', amountUsdc: 10, consolidated: true }, addrs, r, noWait)).toEqual({ ok: false, reason: 'unreadable' });
    // One retry at most, so the wait stays bounded.
    expect(r.evm).toHaveBeenCalledTimes(2);
  });

  it('still refuses a consolidated withdrawal with no wallet at all', async () => {
    expect(await checkFunds({ network: 'base', amountUsdc: 10, consolidated: true }, none, readers(), noWait)).toEqual({ ok: false, reason: 'no_wallet' });
  });

  it('allows a withdrawal any one of the user\'s wallets covers', async () => {
    const r = readers();
    r.solana.mockImplementation(async (owner: string) => (owner === SOL2 ? 15 : 0));
    expect(await checkFunds({ network: 'solana', amountUsdc: 10 }, { ...none, solana: [SOL, SOL2] }, r)).toEqual({ ok: true, held: 15 });
  });

  it('reads each wallet once, however it is spelled', async () => {
    const r = readers({ base: 1 });
    await checkFunds({ network: 'base', amountUsdc: 10 }, { ...none, evm: [EVM, EVM.toUpperCase().replace('0X', '0x')] }, r);
    expect(r.evm).toHaveBeenCalledTimes(1);
  });

  it('is unreadable, not short, when one wallet could not be read', async () => {
    const r = readers();
    r.evm.mockImplementation(async (_c: string, owner: string) => (owner === EVM ? 1 : null));
    expect(await checkFunds({ network: 'base', amountUsdc: 10 }, { ...none, evm: [EVM, EVM2] }, r)).toEqual({ ok: false, reason: 'unreadable' });
  });

  it('re-reads a consolidated withdrawal whose bridge the node has not caught up with', async () => {
    const r = readers();
    r.evm.mockResolvedValueOnce(2).mockResolvedValueOnce(10);
    expect(await checkFunds({ network: 'base', amountUsdc: 10, consolidated: true }, addrs, r, noWait)).toEqual({ ok: true, held: 10 });
    expect(r.evm).toHaveBeenCalledTimes(2);
  });

  it('does not keep re-reading a balance that could not be read at all', async () => {
    const r = readers({ base: null });
    expect(await checkFunds({ network: 'base', amountUsdc: 10, consolidated: true }, addrs, r, noWait)).toMatchObject({ reason: 'unreadable' });
    expect(r.evm).toHaveBeenCalledTimes(1);
  });

  it('does not refuse a network it cannot read, or take an inherited object key for a chain', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const r = readers({ base: 100 });
    for (const network of ['tron', 'Base', 'bsc', 'constructor', 'toString', '__proto__']) {
      const check = await checkFunds({ network, amountUsdc: 1 }, addrs, r);
      expect(check).toEqual({ ok: false, reason: 'unreadable' });
      expect(refuses(check)).toBe(false);
    }
    expect(r.evm).not.toHaveBeenCalled();
  });

  it('reports a balance that cannot be read as unreadable, never as money', async () => {
    expect(await checkFunds({ network: 'base', amountUsdc: 10 }, addrs, readers({ base: null }))).toEqual({ ok: false, reason: 'unreadable' });
  });

  it('tells a failed address lookup apart from a missing account', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const noPrivy = { evm: async () => [], solana: async () => [] };
    db.result = { data: null, error: { message: 'timeout' } };
    expect(await checkWithdrawalFunds({ ...who, network: 'base', amountUsdc: 1 }, readers(), noPrivy)).toMatchObject({ ok: false, reason: 'unreadable' });
    db.result = { data: null, error: null };
    expect(await checkWithdrawalFunds({ ...who, network: 'base', amountUsdc: 1 }, readers(), noPrivy)).toEqual({ ok: false, reason: 'no_wallet' });
  });

  it('checks the user\'s own Privy wallets when the stored one is missing or short', async () => {
    // Smart account not saved yet, but Privy confirms the user owns a funded one.
    db.result = { data: { smart_account_address: '', solana_address: null, stellar_address: null }, error: null };
    const sources = { evm: vi.fn(async () => [EVM]), solana: vi.fn(async () => []) };
    expect(await checkWithdrawalFunds({ ...who, network: 'base', amountUsdc: 5 }, readers({ base: 9 }), sources)).toEqual({ ok: true, held: 9 });

    // Stored Solana wallet is Privy's primary and empty; the browser pays from the second.
    db.result = { data: { smart_account_address: EVM, solana_address: SOL, stellar_address: null }, error: null };
    const r = readers();
    r.solana.mockImplementation(async (owner: string) => (owner === SOL2 ? 20 : 0));
    const both = { evm: vi.fn(async () => []), solana: vi.fn(async () => [SOL, SOL2]) };
    expect(await checkWithdrawalFunds({ ...who, network: 'solana', amountUsdc: 10 }, r, both)).toEqual({ ok: true, held: 20 });
    // Only the wallet the row did not cover is read again.
    expect(r.solana).toHaveBeenCalledTimes(2);
  });

  it('asks Privy only when the stored wallet would refuse', async () => {
    db.result = { data: { smart_account_address: EVM, solana_address: null, stellar_address: null }, error: null };
    const sources = { evm: vi.fn(async () => [EVM2]), solana: vi.fn(async () => []) };
    await checkWithdrawalFunds({ ...who, network: 'base', amountUsdc: 5 }, readers({ base: 9 }), sources);
    expect(sources.evm).not.toHaveBeenCalled();
  });

  it('refuses when every wallet the user owns is short, with the best balance seen', async () => {
    db.result = { data: { smart_account_address: EVM, solana_address: null, stellar_address: null }, error: null };
    const r = readers();
    r.evm.mockImplementation(async (_c: string, owner: string) => (owner === EVM ? 1 : 3));
    const sources = { evm: async () => [EVM, EVM2], solana: async () => [] };
    expect(await checkWithdrawalFunds({ ...who, network: 'base', amountUsdc: 10 }, r, sources)).toEqual({ ok: false, reason: 'insufficient', held: 3 });
  });

  it('does not refuse when Privy cannot be asked', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    db.result = { data: { smart_account_address: '', solana_address: null, stellar_address: null }, error: null };
    const down = { evm: async () => { throw new Error('privy down'); }, solana: async () => [] };
    expect(await checkWithdrawalFunds({ ...who, network: 'base', amountUsdc: 5 }, readers(), down)).toEqual({ ok: false, reason: 'unreadable' });
  });

  it('refuses only on a confirmed fact, never because a chain could not be read', () => {
    expect(refuses({ ok: false, reason: 'unreadable' })).toBe(false);
    expect(refuses({ ok: true, held: 5 })).toBe(false);
    expect(refuses({ ok: false, reason: 'insufficient', held: 1 })).toBe(true);
    expect(refuses({ ok: false, reason: 'no_wallet' })).toBe(true);
    for (const msg of [fundsRefusal({ ok: false, reason: 'no_wallet' }), fundsRefusal({ ok: false, reason: 'insufficient', held: 0 })]) {
      expect(msg).not.toMatch(/—|base|polygon|arbitrum|stellar|solana|brails|paycrest|bitnob/i);
    }
  });

});
