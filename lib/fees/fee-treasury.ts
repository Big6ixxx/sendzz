import { transferFeeTreasury } from '@/lib/actions/fees';
import { CHAIN_NAMES } from '@/lib/circle/gateway';
import { planBatchRoute, type ChainBalances } from '@/lib/web3/routing';

const unavailable = (chain: string) =>
  `Sending on ${CHAIN_NAMES[chain as keyof typeof CHAIN_NAMES] ?? chain} is unavailable right now. Please try again shortly.`;

/**
 * The transfer fee treasury on each of `chains`, read before anything moves so a send never
 * bridges and then stops. A chain with none, or one that cannot be read, refuses rather than
 * sending fee-free. Never throws.
 */
export async function feeTreasuries(
  chains: string[],
  accessToken?: string,
): Promise<{ treasuries: Record<string, string> } | { error: string }> {
  const treasuries: Record<string, string> = {};
  for (const chain of new Set(chains)) {
    const treasury = await transferFeeTreasury(chain, accessToken).catch(() => undefined);
    if (treasury === undefined) return { error: 'Transfers are unavailable right now. Please try again shortly.' };
    if (!treasury) return { error: unavailable(chain) };
    treasuries[chain] = treasury;
  }
  return { treasuries };
}

/** The treasury already read for `chain`; throws if the route moved onto a chain not checked. */
export function treasuryOn(treasuries: Record<string, string>, chain: string): string {
  const treasury = treasuries[chain];
  if (!treasury) throw new Error(unavailable(chain));
  return treasury;
}

/** The refusal to show before the PIN, or null. */
export async function feeTreasuryGap(chains: string[], accessToken?: string): Promise<string | null> {
  const result = await feeTreasuries(chains, accessToken);
  return 'error' in result ? result.error : null;
}

/** The chains a batch will pay on, planned the way batchSend plans it. */
export function batchFeeChains(eachWithFee: string, count: number, balances?: ChainBalances): string[] {
  if (!balances || !Object.keys(balances).length) return ['base'];
  const plan = planBatchRoute(eachWithFee, count, balances, { homeChain: 'base' });
  return plan.feasible ? plan.groups.map((g) => g.chain) : ['base'];
}
