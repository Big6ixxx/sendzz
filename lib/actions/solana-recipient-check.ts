'use server';

import { Connection, PublicKey } from '@solana/web3.js';
import { getAssociatedTokenAddressSync } from '@solana/spl-token';

import { requireUser } from '@/lib/auth/session';
import { SOLANA_USDC_MINT } from '@/lib/circle/solana-gateway';
import { RATE_LIMITS, checkRateLimit } from '@/lib/security/rate-limit';
import { solanaRpcUrl } from '@/lib/solana/rpc';
import { sendzzSolanaOwners } from '@/lib/solana/sendzz-wallets';

/**
 * Whether a Solana send to `address` would be refused for needing a USDC account we will not
 * open (lib/solana/sponsor `externalAccounts`), asked while the address is typed. The sponsor
 * still decides at send time; `unknown` lets the form carry on and leaves it to that.
 */
export async function solanaRecipientCheck(
  address: string,
  accessToken?: string,
): Promise<'ok' | 'needs_account' | 'unknown'> {
  let owner: PublicKey;
  try {
    owner = new PublicKey(address);
  } catch {
    return 'unknown';
  }
  try {
    const user = await requireUser(accessToken);
    if (!(await checkRateLimit(RATE_LIMITS.recipientLookup, user.userId ?? user.privyUserId)).allowed) return 'unknown';
    // Off-curve addresses (program accounts) cannot own an ATA the usual way; leave it to the send.
    const account = getAssociatedTokenAddressSync(SOLANA_USDC_MINT, owner, true);
    if (await new Connection(solanaRpcUrl(), 'confirmed').getAccountInfo(account)) return 'ok';
    const ours = await sendzzSolanaOwners([owner.toBase58()]);
    if (!ours) return 'unknown';
    return ours.size ? 'ok' : 'needs_account';
  } catch {
    return 'unknown';
  }
}
