'use server';

import { Connection, PublicKey } from '@solana/web3.js';
import { getAssociatedTokenAddressSync } from '@solana/spl-token';

import { privySolanaWallets, requireUser } from '@/lib/auth/session';
import { SOLANA_USDC_MINT } from '@/lib/circle/solana-gateway';
import { RATE_LIMITS, checkRateLimit, peekRateLimit } from '@/lib/security/rate-limit';
import { rentCheck, signatureLanded } from '@/lib/solana/rent-once';
import { solanaRpcUrl } from '@/lib/solana/rpc';

/**
 * Why a bridge to `owner` on Solana would be refused at the claim, asked before the burn so the
 * USDC never leaves the source chain for an account we will not open. Null when it can go.
 */
export async function solanaClaimRefusal(owner: string, accessToken?: string): Promise<string | null> {
  const unavailable = 'Bridging to Solana is unavailable right now. Please try again shortly.';
  try {
    const user = await requireUser(accessToken).catch(() => null);
    if (!user) return 'Your session has expired. Please sign in again to bridge to Solana.';
    const subject = user.userId ?? user.privyUserId;
    // Only the caller's own wallet, the one the claim would deliver to: this reads and settles
    // rent records, so it is not a lookup for any address.
    if (!(await privySolanaWallets(user.privyUserId)).includes(owner)) {
      return 'That Solana wallet is not on this account.';
    }
    if (!(await checkRateLimit(RATE_LIMITS.read, subject)).allowed) {
      return 'Too many attempts. Please wait a few minutes and try again.';
    }
    const account = getAssociatedTokenAddressSync(SOLANA_USDC_MINT, new PublicKey(owner));
    const connection = new Connection(solanaRpcUrl(), 'confirmed');
    if (await connection.getAccountInfo(account)) return null;
    // Opening it is ours to pay, within the same monthly allowance the claim checks.
    if (!(await peekRateLimit(RATE_LIMITS.solanaAtaRent, subject)).allowed) {
      return "We can't set up a new Solana USDC account for you again this month. Open it in your Solana wallet first, or bridge to another network.";
    }
    const check = await rentCheck([account.toBase58()], (sig) => signatureLanded(connection, sig));
    if (check === 'free') return null;
    if (check === 'used') {
      return 'Your Solana USDC account was closed after we set it up, so we cannot set it up again. Open it in your Solana wallet first, or bridge to another network.';
    }
    if (check === 'busy') return 'Your Solana USDC account is still being set up. Please try again in a few minutes.';
    return unavailable;
  } catch (err) {
    console.error('[solana-claim-check] could not check the destination account:', err);
    return unavailable;
  }
}
