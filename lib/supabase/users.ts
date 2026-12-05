'use server';

/**
 * The account actions a signed-in user may take on their OWN record.
 *
 * Every export here is a POST endpoint that anyone can invoke once they know its action id.
 * That is the whole reason this file looks the way it does.
 *
 * --- What was wrong -----------------------------------------------------------
 *
 * These used to take an email as their first argument and trust it:
 *
 *     registerUserAddress(email, address)   // upsert on email, no authentication
 *
 * Anyone could POST somebody else's email with an address of their own, and the victim's
 * `smart_account_address` was rewritten. The next payment sent to that person — looked up by
 * exactly this email, in useTransfer and batch-send — would be delivered to the attacker, and
 * the victim's balance and deposit scanning would go quiet because both read the same column.
 * No session, no ownership check, no trace.
 *
 * --- The rule now -------------------------------------------------------------
 *
 * Identity comes from the session; arguments say what to do, never who is doing it. There is
 * no email parameter on a self-write, so there is nothing to forge.
 *
 * Work that is legitimately ABOUT somebody else — creating a wallet for a recipient who has
 * never signed in — lives in lib/supabase/user-records.ts, which is not a server action and is
 * reachable only from server code that has already decided the caller may act.
 */

import { privyEthereumWallets, privySolanaWallets, requireUser } from '@/lib/auth/session';
import { smartAddressOf } from '@/lib/web3/smart-address';
import { isAddress } from 'viem';
import { RATE_LIMITS, checkRateLimit } from '@/lib/security/rate-limit';
import {
  readSmartAccountAddress,
  writeUserAddresses,
  type UserAddresses,
} from './user-records';
import { attributeReferral } from '@/lib/referrals/attribution';

/**
 * Record the addresses of the signed-in user's own wallets.
 *
 * Called on every dashboard load once the smart account address has been derived. Idempotent:
 * the same addresses written twice is a no-op upsert.
 *
 * Every address is verified before it is saved; none is taken on the client's word. The EVM
 * smart account must be the one Circle derives from one of this user's own Privy wallets, and
 * the Solana wallet must be one Privy holds for them. Stellar is not accepted here at all: the
 * wallet is created server side by /api/stellar/provision, which saves Privy's own address.
 *
 * These columns are what a withdrawal's funds check reads, where refunds go, and what deposit
 * scanning credits, so a claimed address would let an account borrow somebody else's balance.
 */
export async function registerMyAddresses(input: {
  address: string;
  solanaAddress?: string;
  /**
   * The referral code this browser was carrying, if any. Honoured only for an account with no
   * referrer yet — see lib/referrals/attribution.ts, and migration 054 where the database
   * enforces the same rule again.
   */
  referralCode?: string | null;
  accessToken?: string;
}): Promise<{ solanaPending: boolean; evmPending: boolean }> {
  const { email, privyUserId } = await requireUser(input.accessToken);
  // Verification can cost a fresh Privy lookup and on-chain derivations per call, so a caller
  // looping on it must not be able to spend Privy's limits for everyone.
  {
    const limit = await checkRateLimit(RATE_LIMITS.addressRegister, email);
    if (!limit.allowed) throw new Error('Too many requests. Please wait a few minutes and try again.');
  }
  const [evm, solana] = await Promise.all([
    verifiedSmartAddress(privyUserId, input.address),
    verifiedSolanaAddress(privyUserId, input.solanaAddress),
  ]);

  const userId = await writeUserAddresses(email, {
    smartAccountAddress: evm.address,
    solanaAddress: solana.address,
  });

  // After the row exists, never before. Attribution never throws — a referral that fails to
  // land costs one commission, where an exception here would break sign-in itself.
  if (input.referralCode && userId) {
    await attributeReferral({ userId, code: input.referralCode });
  }

  return { solanaPending: solana.pending, evmPending: evm.pending };
}

/**
 * The EVM smart account address to store (undefined leaves the stored one alone), and whether
 * it was dropped only because it could not be confirmed YET.
 *
 * Saved only when it is the Circle smart account of one of this user's own embedded Privy
 * wallets, worked out here the same way the browser does (`getCircleAddress`). Anything else is
 * dropped rather than thrown, as for Solana: registration runs on every dashboard load.
 *
 * `pending`: Privy could not be asked, or a wallet made moments ago is not on its server yet,
 * so the caller asks again.
 */
async function verifiedSmartAddress(
  privyUserId: string,
  claimed: string,
): Promise<{ address?: string; pending: boolean }> {
  if (!isAddress(claimed)) {
    console.warn('[Users] Claimed smart account is not an address; not saved.');
    return { pending: false };
  }
  const want = claimed.toLowerCase();
  const match = async (owners: string[]) => {
    for (const owner of owners) {
      const smart = await smartAddressOf(owner);
      if (smart.toLowerCase() === want) return smart;
    }
    return undefined;
  };
  try {
    let owners = await privyEthereumWallets(privyUserId);
    let found = await match(owners);
    if (!found) {
      owners = await privyEthereumWallets(privyUserId, { fresh: true });
      found = await match(owners);
    }
    if (found) return { address: found, pending: false };
    if (owners.length) {
      // This user's wallets are known and none of them owns the claimed account. Not a timing
      // problem, so not worth asking again.
      console.warn(`[Users] Claimed smart account ${claimed} is not owned by Privy user ${privyUserId}; not saved.`);
      return { pending: false };
    }
    console.warn('[Users] No embedded EVM wallet on Privy for this user (yet); smart account not saved.');
  } catch (err) {
    console.warn('[Users] Could not verify the smart account; not saved this time:', (err as Error).message);
  }
  return { pending: true };
}

/**
 * The Solana address to store (undefined leaves the stored one alone), and whether it was
 * dropped only because it could not be confirmed YET.
 *
 * `solana_address` is what sends are verified against, where refunds go, and what deposit
 * scanning credits — so it is only written when Privy confirms the wallet is this user's own
 * embedded wallet. Anything else is dropped rather than thrown: registration runs on every
 * dashboard load, and failing it would break sign-in over a field most users never touch.
 *
 * `pending`: a wallet created seconds earlier is often not on Privy's server yet, so the
 * caller asks again rather than treating the address as saved.
 */
async function verifiedSolanaAddress(
  privyUserId: string,
  claimed: string | undefined,
): Promise<{ address?: string; pending: boolean }> {
  if (!claimed) return { pending: false };
  try {
    // Cached first, so an ordinary dashboard load costs no Privy call. Fresh only when the
    // cached list lacks the wallet, which is the just-created case.
    let wallets = await privySolanaWallets(privyUserId);
    if (!wallets.includes(claimed)) wallets = await privySolanaWallets(privyUserId, { fresh: true });
    // Saved is always Privy's primary, never the client's pick: an older client showing a
    // user's second wallet would otherwise overwrite the right address on every load.
    if (wallets.includes(claimed)) return { address: wallets[0], pending: false };
    console.warn('[Users] Solana address not among this user\'s Privy wallets (yet); not saved.');
  } catch (err) {
    console.warn('[Users] Could not verify Solana address; not saved this time:', (err as Error).message);
  }
  return { pending: true };
}

/**
 * Where to send money for a given email — the recipient of a transfer.
 *
 * An email argument is correct here and cannot be removed: the whole point is to look up
 * somebody OTHER than the caller. What it gains is a session requirement, which turns an open
 * email-to-wallet oracle into one that costs an account.
 *
 * A session alone would only remove the anonymous bulk case, so it is also rate limited per
 * account: probing one address at a time is still probing, and the whole value of this to an
 * attacker is volume.
 *
 * Returns null for an unknown email, which is inherent to the feature: the sender has to know
 * whether to pre-generate a wallet for somebody who has never signed in. A blocked recipient
 * returns `{ blocked }`, the message to show the sender.
 */
export async function lookupRecipientAddress(
  email: string,
  accessToken?: string,
): Promise<string | null | { blocked: string }> {
  const caller = await requireUser(accessToken);

  const limit = await checkRateLimit(RATE_LIMITS.recipientLookup, caller.email);
  if (!limit.allowed) {
    // Thrown rather than returned as null: null means "no wallet yet", and the caller acts on
    // that by creating one. Silently turning a refusal into that answer would have us
    // pre-generating wallets for addresses we declined to look up.
    throw new Error('Too many lookups. Please wait a moment and try again.');
  }

  const { BLOCKED_RECIPIENT_MESSAGE, isEmailBlocked } = await import('@/lib/security/blocklist');
  if (await isEmailBlocked(email)) return { blocked: BLOCKED_RECIPIENT_MESSAGE };

  return readSmartAccountAddress(email);
}

/** Every address the signed-in user holds. */
export async function getMyAddresses(accessToken?: string): Promise<UserAddresses | null> {
  const { email } = await requireUser(accessToken);
  const { readUserAddresses } = await import('./user-records');
  return readUserAddresses(email);
}
