/**
 * Making sure every user's EVM smart account is on their user row.
 *
 * `users.smart_account_address` is what deposit watching credits and what a withdrawal's funds
 * check reads first. It is only saved once the server has confirmed the account belongs to one of
 * the user's own Privy wallets (see registerMyAddresses), and a wallet made seconds ago is often
 * not on Privy's server yet. The dashboard asks again for a while, but a user who leaves before
 * then would otherwise stay without one until they came back.
 *
 * So the reconcile cron fills it in, as it does for Solana (lib/supabase/solana-address): it asks
 * Privy for the user's embedded wallet, derives its smart account on the server, and writes it
 * only into an empty column, and only when the user has exactly one such wallet, so there is no
 * doubt which account the browser uses. A saved address is never overwritten from here.
 */
import { claimAlertSlot } from '@/lib/ops/alert-cooldown';
import { supabaseAdmin } from './adminClient';

/** Users repaired per cron run. Each costs one Privy lookup. */
const BACKFILL_PER_RUN = 10;

/** How long before a user Privy had no EVM wallet for is asked about again. */
const RECHECK_AFTER_MS = 6 * 60 * 60 * 1000;

/**
 * Only recent sign-ups are looked at. The gap this fills is a wallet Privy had not confirmed at
 * sign-up; an older account without one has never signed in (an email-transfer recipient, say),
 * and registers itself on its first dashboard load. Bounding the list keeps every run short.
 */
const LOOKBACK_MS = 14 * 24 * 60 * 60 * 1000;
const MAX_CANDIDATES = 200;

/**
 * The cron runs every two minutes; this needs nothing like that. Gated to once per half hour so
 * the database is not queried for it on every run (egress).
 */
const RUN_EVERY_MS = 30 * 60 * 1000;

/** Fill in missing smart account addresses from Privy. Returns how many were saved. */
export async function backfillSmartAccounts(): Promise<number> {
  if (!(await claimAlertSlot('evm-backfill:run', RUN_EVERY_MS))) return 0;
  const { data: candidates, error } = await supabaseAdmin
    .from('users')
    .select('id, email')
    // New rows are created with an empty string rather than null.
    .or('smart_account_address.is.null,smart_account_address.eq.')
    .not('email', 'is', null)
    .gte('created_at', new Date(Date.now() - LOOKBACK_MS).toISOString())
    // Newest first: a user who just signed up is the one most likely to be mid-deposit.
    .order('created_at', { ascending: false })
    .limit(MAX_CANDIDATES);
  if (error) {
    console.error('[SmartAccount] backfill query failed:', error.message);
    return 0;
  }

  const { privySmartAccountsByEmail } = await import('@/lib/web3/smart-address');
  let looked = 0;
  let saved = 0;
  for (const u of candidates ?? []) {
    if (looked >= BACKFILL_PER_RUN) break;
    // One lookup per user per window, so users with no wallet do not use up every run.
    if (!(await claimAlertSlot(`evm-backfill:${u.id}`, RECHECK_AFTER_MS))) continue;
    looked++;

    let accounts: string[];
    try {
      accounts = await privySmartAccountsByEmail(u.email!);
    } catch (e) {
      console.error('[SmartAccount] Privy lookup failed, stopping this run:', e instanceof Error ? e.message : e);
      // Not an answer about this user, so they are not made to wait out the window.
      await supabaseAdmin.from('ops_alert_log').delete().eq('key', `evm-backfill:${u.id}`);
      break;
    }
    // None means no embedded EVM wallet yet, and a later run asks again. More than one, and this
    // job cannot know which the user's browser is using (the dashboard takes the first Privy
    // wallet its client lists), so it leaves the choice to their next dashboard load rather than
    // save an account their deposits may not be going to.
    if (accounts.length !== 1) {
      if (accounts.length > 1) console.warn(`[SmartAccount] ${u.id} has ${accounts.length} EVM wallets; left for the dashboard to register.`);
      continue;
    }
    const address = accounts[0]!;

    const { data: written, error: writeError } = await supabaseAdmin
      .from('users')
      .update({ smart_account_address: address })
      .eq('id', u.id)
      .or('smart_account_address.is.null,smart_account_address.eq.')
      .select('id');
    if (writeError) {
      console.error(`[SmartAccount] save failed for ${u.id}:`, writeError.message);
      continue;
    }
    if (!written?.length) continue;
    saved++;

    try {
      const { watchAddress } = await import('@/lib/web3/alchemy-registry');
      await watchAddress(address);
    } catch (e) {
      // The daily watch-list sync registers it later; saving the address was what mattered.
      console.error('[SmartAccount] Alchemy registration failed (non-fatal):', e);
    }
  }
  if (saved > 0) console.log(`[SmartAccount] backfilled ${saved} smart account address(es)`);
  return saved;
}
