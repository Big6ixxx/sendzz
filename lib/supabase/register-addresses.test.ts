import { beforeEach, describe, expect, it, vi } from 'vitest';

const OWNER = '0x00000000000000000000000000000000000000a1';
const MINE = '0x1111111111111111111111111111111111111111';
const THEIRS = '0x2222222222222222222222222222222222222222';

vi.mock('server-only', () => ({}));

const m = vi.hoisted(() => ({
  ethWallets: vi.fn(),
  solWallets: vi.fn(),
  write: vi.fn(),
  derive: vi.fn(),
  limit: vi.fn(),
}));
vi.mock('@/lib/auth/session', () => ({
  requireUser: vi.fn(async () => ({ email: 'me@x.io', privyUserId: 'did:privy:me' })),
  privyEthereumWallets: m.ethWallets,
  privySolanaWallets: m.solWallets,
}));
vi.mock('@/lib/web3/circle-client', () => ({ computeCircleSmartAddress: m.derive }));
vi.mock('./user-records', () => ({ writeUserAddresses: m.write, readSmartAccountAddress: vi.fn() }));
vi.mock('@/lib/referrals/attribution', () => ({ attributeReferral: vi.fn() }));
vi.mock('@/lib/security/rate-limit', () => ({ RATE_LIMITS: {}, checkRateLimit: m.limit }));

const { registerMyAddresses } = await import('./users');

beforeEach(() => {
  vi.clearAllMocks();
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  m.write.mockResolvedValue('u1');
  m.limit.mockResolvedValue({ allowed: true });
  m.solWallets.mockResolvedValue([]);
  m.ethWallets.mockResolvedValue([OWNER]);
  m.derive.mockImplementation(async (owner: string) => (owner === OWNER ? MINE : THEIRS));
});

describe('registerMyAddresses', () => {
  it("saves the smart account derived from the user's own Privy wallet", async () => {
    expect(await registerMyAddresses({ address: MINE.toUpperCase().replace('0X', '0x') })).toEqual({ solanaPending: false, evmPending: false });
    expect(m.write).toHaveBeenCalledWith('me@x.io', { smartAccountAddress: MINE, solanaAddress: undefined });
  });

  it("refuses somebody else's address, and does not ask again", async () => {
    expect(await registerMyAddresses({ address: THEIRS })).toEqual({ solanaPending: false, evmPending: false });
    expect(m.write).toHaveBeenCalledWith('me@x.io', { smartAccountAddress: undefined, solanaAddress: undefined });
    expect(m.ethWallets).toHaveBeenLastCalledWith('did:privy:me', { fresh: true });
  });

  it('asks again when Privy cannot be reached or has no wallet yet, saving nothing meanwhile', async () => {
    m.ethWallets.mockRejectedValue(new Error('privy down'));
    expect((await registerMyAddresses({ address: MINE })).evmPending).toBe(true);
    m.ethWallets.mockResolvedValue([]);
    expect((await registerMyAddresses({ address: MINE })).evmPending).toBe(true);
    for (const call of m.write.mock.calls) expect(call[1].smartAccountAddress).toBeUndefined();
  });

  it('ignores Stellar fields a caller sends: Stellar is saved only by provisioning', async () => {
    await registerMyAddresses({ address: MINE, stellarAddress: 'GATTACKER', stellarWalletId: 'w', stellarSignerGranted: true } as never);
    expect(m.write.mock.calls[0][1]).not.toHaveProperty('stellarAddress');
    expect(m.write.mock.calls[0][1]).not.toHaveProperty('stellarWalletId');
  });

  it('drops a value that is not an address at all', async () => {
    expect((await registerMyAddresses({ address: 'not-an-address' })).evmPending).toBe(false);
    expect(m.ethWallets).not.toHaveBeenCalled();
  });

  it('refuses a caller over the limit before asking Privy anything', async () => {
    m.limit.mockResolvedValueOnce({ allowed: false });
    await expect(registerMyAddresses({ address: MINE })).rejects.toThrow(/Too many requests/);
    expect(m.ethWallets).not.toHaveBeenCalled();
    expect(m.write).not.toHaveBeenCalled();
  });
});
