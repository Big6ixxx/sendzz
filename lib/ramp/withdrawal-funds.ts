import 'server-only';

import { createPublicClient, isAddress, type Address } from 'viem';
import { Connection, PublicKey } from '@solana/web3.js';
import { rpcTransport } from '@/lib/web3/rpc';
import { VIEM_CHAINS } from '@/lib/web3/multichain';
import { USDC_ADDRESSES, type SupportedChain } from '@/lib/circle/gateway';
import { supabaseAdmin } from '@/lib/supabase/adminClient';
import { readSolanaUsdcBalance } from '@/lib/solana/usdc-balance';
import { solanaRpcUrl } from '@/lib/solana/rpc';
import { NETWORK } from '@/lib/network';

/**
 * Does this account actually hold the USDC it is asking to withdraw?
 *
 * Asked by the server before a withdrawal is placed. Until this existed the only balance check
 * ran in the browser, AFTER `executeOffRamp` had already opened a provider order and written a
 * `processing` row, so an empty wallet still produced an order, a ledger row and, once the order
 * expired, a public "failed" withdrawal. A caller skipping our UI skipped even that check.
 *
 * Addresses come from our own records, never from the request: a caller-supplied address would
 * let anyone point the check at somebody else's funded wallet. Those records are the `users` row
 * and, where it falls short, the wallets Privy confirms are the user's own. The row can lag
 * behind the browser (a smart account not verified yet) or name a different wallet (the row
 * holds Privy's primary Solana wallet; the browser may pay from another of the user's own), and
 * neither is a reason to refuse money the user really holds.
 */

export type FundsCheck =
  | { ok: true; held: number }
  /** We hold no usable wallet for the chain the withdrawal settles on. */
  | { ok: false; reason: 'no_wallet' }
  /** Read, and short. */
  | { ok: false; reason: 'insufficient'; held: number }
  /** The balance, or our record of the wallet, could not be read. Never refuses; see `refuses`. */
  | { ok: false; reason: 'unreadable' };

/** USDC held, as a number; null when the read failed (never guessed as zero). */
export type Readers = {
  evm: (chain: SupportedChain, owner: Address) => Promise<number | null>;
  solana: (owner: string) => Promise<number | null>;
  stellar: (owner: string) => Promise<number | null>;
};

/** Every wallet we know is this user's, per chain family. Any one of them may pay. */
export type Addresses = { evm: string[]; solana: string[]; stellar: string[] };

/**
 * How long one balance read may take. A read that runs out is `unreadable`, and an unreadable
 * balance never refuses a withdrawal (see `refuses`), so this only bounds how long the user
 * waits; it is not a verdict on their money.
 */
const READ_TIMEOUT_MS = 8_000;

const BALANCE_OF = [
  {
    name: 'balanceOf',
    type: 'function',
    stateMutability: 'view',
    inputs: [{ name: 'account', type: 'address' }],
    outputs: [{ name: '', type: 'uint256' }],
  },
] as const;

function timeout<T>(p: Promise<T>): Promise<T | null> {
  let id: NodeJS.Timeout;
  return Promise.race([
    p,
    new Promise<null>((resolve) => {
      id = setTimeout(() => resolve(null), READ_TIMEOUT_MS);
    }),
  ]).finally(() => clearTimeout(id));
}

const liveReaders: Readers = {
  async evm(chain, owner) {
    try {
      const client = createPublicClient({ chain: VIEM_CHAINS[chain], transport: rpcTransport(chain) });
      const raw = await timeout(
        client.readContract({ address: USDC_ADDRESSES[chain] as Address, abi: BALANCE_OF, functionName: 'balanceOf', args: [owner] }),
      );
      return raw === null ? null : Number(raw) / 1e6;
    } catch {
      return null;
    }
  },
  async solana(owner) {
    try {
      const bal = await timeout(
        readSolanaUsdcBalance(new Connection(solanaRpcUrl(), 'confirmed'), new PublicKey(owner), new PublicKey(NETWORK.solana.usdcMint)),
      );
      return bal === null ? null : Number(bal);
    } catch {
      return null;
    }
  },
  async stellar(owner) {
    // Read here rather than through getStellarUsdcBalance, which answers '0' on any error and so
    // cannot tell "empty" from "Horizon did not answer". The body is under the time limit too.
    const read = async (): Promise<number | null> => {
      const res = await fetch(`${NETWORK.stellar.horizonUrl}/accounts/${owner}`, { cache: 'no-store' });
      if (res.status === 404) return 0; // account never funded
      if (!res.ok) return null;
      const data = (await res.json()) as {
        balances?: { asset_code?: string; asset_issuer?: string; balance?: string; selling_liabilities?: string }[];
      };
      const usdc = data.balances?.find((b) => b.asset_code === 'USDC' && b.asset_issuer === NETWORK.stellar.usdcIssuer);
      // USDC locked in an open offer is in `balance` but cannot be sent.
      return Math.max(0, Number(usdc?.balance ?? 0) - Number(usdc?.selling_liabilities ?? 0));
    };
    try {
      return await timeout(read());
    } catch {
      return null;
    }
  },
};

const isEvmChain = (n: string): n is SupportedChain => Object.hasOwn(VIEM_CHAINS, n);

function isSolanaAddress(a: string): boolean {
  try {
    new PublicKey(a); // a truncated or mistyped key does not decode to 32 bytes
    return true;
  } catch {
    return false;
  }
}
const isStellarAddress = (a: string) => /^G[A-Z2-7]{55}$/.test(a);

/** The wallets that could pay out on this (supported) network, malformed ones dropped, each once. */
function addressesFor(network: string, a: Addresses): string[] {
  const pick = (list: string[], valid: (x: string) => boolean, key: (x: string) => string = (x) => x) => {
    const seen = new Set<string>();
    return list.filter((x) => x && valid(x) && !seen.has(key(x)) && !!seen.add(key(x)));
  };
  if (network === 'solana') return pick(a.solana, isSolanaAddress);
  if (network === 'stellar') return pick(a.stellar, isStellarAddress);
  return pick(a.evm, (x) => isAddress(x), (x) => x.toLowerCase());
}

function readOne(network: string, address: string, read: Readers): Promise<number | null> {
  if (network === 'solana') return read.solana(address);
  if (network === 'stellar') return read.stellar(address);
  return read.evm(network as SupportedChain, address as Address);
}

/**
 * Pure core: does one of these wallets, on the settlement chain, hold `amountUsdc`?
 *
 * Any one wallet holding it is enough, since the payout is sent from a single wallet, and the
 * browser pays from whichever of the user's own wallets it is using.
 *
 * Only the settlement chain counts, even for a consolidated withdrawal: the browser gathers funds
 * onto it and waits for them to be delivered before placing the order, and the payout is then
 * sent from it alone. Right after such a gathering an RPC node can still answer with the balance
 * from before the bridge landed, so a short read is retried once, and if it is still short it is
 * NOT a refusal: the bridge has already run, and telling the user their money is missing would
 * be wrong. The browser checks the exact total before any money moves. A wallet that does not
 * exist is still refused, consolidated or not.
 *
 * At most two rounds of reads (each capped at READ_TIMEOUT_MS) and one wait, so the user waits
 * well under half a minute however the chain behaves.
 */
export async function checkFunds(
  input: { network: string; amountUsdc: number; consolidated?: boolean },
  addresses: Addresses,
  read: Readers = liveReaders,
  wait: (ms: number) => Promise<void> = (ms) => new Promise((r) => setTimeout(r, ms)),
): Promise<FundsCheck> {
  const { network, amountUsdc, consolidated } = input;
  // A network we cannot read at all says nothing about the user's wallet. Refusing it as "no
  // wallet" would block a withdrawal over a name we do not recognise.
  if (network !== 'solana' && network !== 'stellar' && !isEvmChain(network)) {
    console.warn(`[WithdrawalFunds] no balance reader for network "${network}"; not checked.`);
    return { ok: false, reason: 'unreadable' };
  }
  const owners = addressesFor(network, addresses);
  if (owners.length === 0) return { ok: false, reason: 'no_wallet' };

  const round = async () => {
    const held = await Promise.all(owners.map((o) => readOne(network, o, read)));
    const known = held.filter((h): h is number => h !== null);
    const best = known.length ? Math.max(...known) : null;
    return { best, anyUnread: known.length < held.length };
  };

  let { best, anyUnread } = await round();
  if (best !== null && best + 1e-6 >= amountUsdc) return { ok: true, held: best };
  // Re-read only a balance that came back SHORT: that is the lagging node. One that could not be
  // read at all has already spent the transport's whole fallback walk.
  if (consolidated && !anyUnread) {
    await wait(2000);
    ({ best, anyUnread } = await round());
    if (best !== null && best + 1e-6 >= amountUsdc) return { ok: true, held: best };
  }
  // A wallet we could not read might be the one holding it; a consolidation might not have
  // landed on this node yet. Neither is a fact about the user's money.
  if (anyUnread || best === null || consolidated) return { ok: false, reason: 'unreadable' };
  return { ok: false, reason: 'insufficient', held: best };
}

/** Where `checkWithdrawalFunds` learns which wallets are the user's own. Swappable in tests. */
export type WalletSources = {
  evm: (privyUserId: string) => Promise<string[]>;
  solana: (privyUserId: string) => Promise<string[]>;
};

const privySources: WalletSources = {
  evm: async (id) => (await import('@/lib/web3/smart-address')).privySmartAccounts(id),
  solana: async (id) => (await import('@/lib/auth/session')).privySolanaWallets(id),
};

/**
 * `checkFunds` for a signed-in account.
 *
 * The `users` row first, which costs no outside call. Only when that would refuse are the user's
 * own wallets asked of Privy and the check run again over all of them, so a row that lags or names
 * a different one of their wallets never refuses money they hold. If Privy cannot be asked, the
 * answer is `unreadable`: we cannot say the user has no money, only that we could not see it.
 */
export async function checkWithdrawalFunds(
  input: { email: string; privyUserId: string; network: string; amountUsdc: number; consolidated?: boolean },
  read: Readers = liveReaders,
  sources: WalletSources = privySources,
): Promise<FundsCheck> {
  // Read here rather than through readUserAddresses, which answers null both for "no such row"
  // and for a failed query. A failed query must say "try again", not "your wallet isn't ready".
  const { data: row, error } = await supabaseAdmin
    .from('users')
    .select('smart_account_address, solana_address, stellar_address')
    .eq('email', input.email.trim().toLowerCase())
    .maybeSingle();
  if (error) {
    console.error('[WithdrawalFunds] address lookup failed:', error.message);
    return { ok: false, reason: 'unreadable' };
  }
  const stored: Addresses = {
    evm: row?.smart_account_address ? [row.smart_account_address] : [],
    solana: row?.solana_address ? [row.solana_address] : [],
    stellar: row?.stellar_address ? [row.stellar_address] : [],
  };
  const first = await checkFunds(input, stored, read);
  if (!refuses(first)) return first;

  // Stellar wallets are created and saved by the server itself, so the row is the whole story.
  if (input.network === 'stellar') return first;
  const family = input.network === 'solana' ? 'solana' : 'evm';
  let own: string[];
  try {
    own = await sources[family](input.privyUserId);
  } catch (e) {
    console.error('[WithdrawalFunds] could not list the user\'s wallets:', e instanceof Error ? e.message : e);
    return { ok: false, reason: 'unreadable' };
  }
  // Only wallets the row did not already cover need reading again.
  // EVM addresses compare case-insensitively; Solana's case is part of the address.
  const norm = (a: string) => (family === 'evm' ? a.toLowerCase() : a);
  const known = new Set(stored[family].map(norm));
  const extra = own.filter((a) => !known.has(norm(a)));
  if (extra.length === 0) return first;
  const second = await checkFunds(input, { evm: [], solana: [], stellar: [], [family]: extra }, read);
  if (second.ok) return second;
  // Short everywhere we looked: report the best balance seen across both reads.
  if (first.reason === 'insufficient' && second.reason === 'insufficient') {
    return { ok: false, reason: 'insufficient', held: Math.max(first.held, second.held) };
  }
  return second.reason === 'no_wallet' ? first : second;
}

/**
 * Whether a check stops the withdrawal. Only a confirmed fact does: no usable wallet, or a balance
 * that was read and is short. A chain that could not be read lets it through, logged: an outage
 * of our own RPC is not the user's doing and must not block every withdrawal on that chain, and
 * the browser still checks the balance before any money moves.
 */
export function refuses(check: FundsCheck): check is Extract<FundsCheck, { reason: 'no_wallet' | 'insufficient' }> {
  return !check.ok && check.reason !== 'unreadable';
}

/** What the user is told. No chain or provider names, no dashes. */
export function fundsRefusal(check: Extract<FundsCheck, { reason: 'no_wallet' | 'insufficient' }>): string {
  return check.reason === 'no_wallet'
    ? "Your wallet isn't ready yet. Please refresh the page and try again."
    : "You don't have enough USDC for this withdrawal.";
}
