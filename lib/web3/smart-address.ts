import 'server-only';

import { getAddress } from 'viem';
import { privyEthereumWallets, privyEthereumWalletsByEmail } from '@/lib/auth/session';
import { computeCircleSmartAddress } from '@/lib/web3/circle-client';

/**
 * The Circle smart accounts a user really owns, worked out on the server.
 *
 * Each embedded EVM wallet Privy holds for the user owns exactly one smart account, derived the
 * same way the browser does (`getCircleAddress`). Nothing here comes from the client.
 */

/** Smart account per owner. Derivation is deterministic, so an entry never goes stale. */
const smartAddressByOwner = new Map<string, string>();

/** The checksummed smart account an EVM owner address controls. */
export async function smartAddressOf(owner: string): Promise<string> {
  const key = owner.toLowerCase();
  const hit = smartAddressByOwner.get(key);
  if (hit) return hit;
  const derived = getAddress(await computeCircleSmartAddress(owner));
  smartAddressByOwner.set(key, derived);
  return derived;
}

/**
 * Every smart account of this Privy user, primary wallet first. Empty when Privy holds no EVM
 * wallet for them (yet). Throws when Privy cannot be reached and nothing is cached.
 */
export async function privySmartAccounts(privyUserId: string): Promise<string[]> {
  return Promise.all((await privyEthereumWallets(privyUserId)).map(smartAddressOf));
}

/** `privySmartAccounts` for server jobs that have an email and no session. */
export async function privySmartAccountsByEmail(email: string): Promise<string[]> {
  return Promise.all((await privyEthereumWalletsByEmail(email)).map(smartAddressOf));
}
