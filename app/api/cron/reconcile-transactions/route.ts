import { Database } from '@/types/database';
import { rejectUnauthorizedCron } from '@/lib/auth/cron';
import { getBitnobClient, hasSharedDepositAddress } from '@/lib/bitnob/client';
import { openBeneficiary } from '@/lib/ramp/beneficiary-vault';
import { completeDeferredPayout } from '@/lib/ramp/deferred-settle';
import { getCorridorFee } from '@/lib/ramp/fees';
import { createClient } from '@supabase/supabase-js';
import { NextResponse } from 'next/server';
import { triggerWithdrawalNotifications } from '@/lib/supabase/transactions';

const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL || '';
const supabaseServiceRole = process.env.SUPABASE_SERVICE_ROLE_KEY || '';
const supabaseAdmin = createClient<Database>(supabaseUrl, supabaseServiceRole);

export const runtime = 'nodejs';
export const maxDuration = 300;

// How many users to scan for on-chain deposits per run, and how long to spend on it before
// bailing (the rest are picked up next run — users are ordered least-recently-scanned first).
const DEPOSIT_SCAN_BATCH = 20;
const DEPOSIT_SCAN_BUDGET_MS = 200_000;

/**
 * How often the slow lane runs: everything in this job that is not racing a quote expiry.
 *
 * The cron fires every 2 minutes because Bitnob and Brails quotes die in minutes. Nothing else
 * here needs that. Stale fiat deposits are measured in days, dead sessions in a month, and the
 * deposit sweeps are a backstop under the webhooks. Running all of it ~1,000 times a day was most
 * of this project's Supabase egress and log ingestion, since every run read the user roster and
 * made several requests per swept address. Gated in the database (ops_alert_log) so the Coolify
 * schedule and the GitHub backstop share one clock.
 */
const SLOW_LANE_EVERY_MS = 15 * 60 * 1000;
const NOT_SWEPT = { scanned: 0, inserted: 0 };

/**
 * Reliability net for (1) Bitnob on-chain payouts and (2) on-chain USDC deposit indexing.
 *
 * Payouts: the happy path is driven by the `deposit.success` webhook, which retries `finalize`
 * until the deposit confirms. But that retry loop lives inside a single serverless invocation —
 * if the function is killed, or Bitnob's webhook delivery is missed, a payout can sit in
 * `processing` after its deposit landed. This cron re-drives those (finalize + reconcile RPCs).
 *
 * Deposits: the deposit scanner normally runs when a user opens the app. This cron also scans a
 * rotating batch of least-recently-scanned users so backfills still progress for people who
 * don't open the app often. Both are cheap after the first (cursor-based) scan. These, and the
 * other housekeeping below, run in the slow lane: at most once every SLOW_LANE_EVERY_MS.
 *
 * A GET request, authorised with `Authorization: Bearer $CRON_SECRET`. Scheduled from Coolify
 * every 2 minutes, with .github/workflows/reconcile-transactions.yml as an outside-the-host
 * backstop. The cadence is not cosmetic: a payout quote lives about 16 minutes, so anything
 * slower can only record a failure rather than prevent one.
 *
 * If CRON_SECRET is unset this endpoint REFUSES to run — see lib/auth/cron.ts. It used to serve
 * everyone in that case, which looked identical to a healthy deployment.
 */
export async function GET(req: Request) {
  const unauthorized = rejectUnauthorizedCron(req);
  if (unauthorized) return unauthorized;

  // Only touch payouts old enough that the webhook's own retry window (~5 min) has passed,
  // and young enough to still be settleable (quotes/payouts don't live forever).
  const olderThan = new Date(Date.now() - 5 * 60 * 1000).toISOString();
  const within = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();

  const { data: stuck, error } = await supabaseAdmin
    .from('withdrawals')
    .select('id, provider_order_id, provider_metadata, amount_usdc, created_at, tx_hash, fiat_currency, pending_beneficiary, source_chain, corridor_fee_usdc')
    .eq('provider', 'bitnob')
    .eq('status', 'processing')
    // The 5-minute floor exists to let the webhook's own retry window pass first. It must not
    // apply to a deferred payout still holding a sealed beneficiary: no payout exists there, so
    // no webhook is driving it, and the quote dies in ~16 minutes. Waiting would burn a third of
    // the only window in which the user's deposit can still be turned into a payout.
    .or(`created_at.lt.${olderThan},pending_beneficiary.not.is.null`)
    .gt('created_at', within);

  if (error) {
    console.error('[Reconcile Bitnob] query failed:', error.message);
    return NextResponse.json({ error: error.message }, { status: 500 });
  }

  const client = getBitnobClient();
  const results: Array<{ id: string; action: string; detail?: string }> = [];

  for (const w of stuck ?? []) {
    const meta = w.provider_metadata as
      | { quote_id?: string; deposit_address?: string; network?: string }
      | null;
    const quoteId = meta?.quote_id;
    const orderId = w.provider_order_id;
    if (!quoteId) {
      results.push({ id: w.id, action: 'skipped', detail: 'no quote_id' });
      continue;
    }

    // 0. Does a payout exist yet?
    //
    // On a shared-address chain the beneficiary is attached only after the deposit is verified,
    // and the browser is normally what triggers that. If the user closed the tab or lost their
    // connection in between, their money is credited and NOTHING else will ever finish the job —
    // so this is where it gets finished. `trip.initialized_at` is the authoritative flag: an
    // uninitialized quote carries no beneficiary and eventually reports EXPIRED.
    const quote = await client.getPayoutQuote(quoteId).catch(() => null);
    const hasPayout = !!quote?.trip?.initialized_at || !!quote?.beneficiary;

    if (quote && !hasPayout) {
      const expired =
        (quote.status || '').toUpperCase() === 'EXPIRED' ||
        (quote.expires_at ? Date.parse(quote.expires_at) < Date.now() : false);

      if (expired) {
        // Dead quote, no payout, and none can be created now. Without a terminal state this row
        // would sit in `processing` forever, holding the user's balance and polling an order
        // Bitnob has never heard of.
        if (orderId) {
          await supabaseAdmin.rpc('finalize_withdrawal_failed', { p_paycrest_order_id: orderId });
          await triggerWithdrawalNotifications(orderId, 'failed');
        }
        results.push({
          id: w.id,
          action: 'failed-quote-expired',
          detail: `quote ${quoteId} expired with no payout — deposit is a balance credit`,
        });
        continue;
      }

      // Still live: recover it. Same gates the browser path runs, including the hash claim.
      const beneficiary = openBeneficiary(w.pending_beneficiary);
      if (!beneficiary || !w.tx_hash) {
        results.push({
          id: w.id,
          action: 'deferred-held',
          detail: !w.tx_hash ? 'no tx_hash recorded yet' : 'no sealed beneficiary to finish with',
        });
        continue;
      }

      const base = w.amount_usdc != null ? Number(w.amount_usdc) : 0;
      const recovered = await completeDeferredPayout(
        {
          rowId: w.id,
          quoteId,
          orderId: orderId ?? '',
          txHash: w.tx_hash,
          // The fee the order was created with, not today's: the deposit was sized on it.
          requiredUsdc: base + (w.corridor_fee_usdc != null ? Number(w.corridor_fee_usdc) : getCorridorFee('bitnob', w.fiat_currency)),
          // No default to 'stellar' any more. Every chain defers now, so a missing network
          // here would verify an EVM deposit against Stellar and never find it — the deposit
          // lookup rejects a hash that arrived on another chain. Falling back to the row's own
          // source_chain keeps the check on the chain the money actually moved on.
          network: meta?.network ?? w.source_chain ?? 'base',
          fiatCurrency: w.fiat_currency,
          bank: beneficiary,
          currentTxHash: w.tx_hash,
          // The cron re-runs every 2 minutes, so it should not sit here holding an invocation.
          maxAttempts: 3,
        },
        `[Reconcile] deferred ${orderId}:`,
      );
      results.push({
        id: w.id,
        action: recovered.ok ? 'deferred-recovered' : 'deferred-incomplete',
        detail: recovered.reason,
      });
      continue;
    }

    // 1. Re-drive finalize, but only against a deposit that has actually SETTLED. Bitnob opens
    // the transition on detection, so its own error is not a sufficient guard.
    //
    // What identifies the deposit depends on the chain: Stellar hands every payout the same
    // static address, so only our own transfer hash can tie one to this row. Matching on the
    // shared address there would settle this payout against whichever deposit happened to be
    // large enough — including another user's.
    const shared = hasSharedDepositAddress(meta?.network);
    const verifyBy = shared
      ? { txHash: w.tx_hash ?? undefined }
      : { address: meta?.deposit_address };
    const canVerify = shared ? !!w.tx_hash : !!meta?.deposit_address;

    const settled = canVerify
      ? await client
          .findSettledDeposit({
            ...verifyBy,
            minAmountUsdc: w.amount_usdc != null ? Number(w.amount_usdc) : undefined,
          })
          .catch(() => null)
      : null;

    if (!settled) {
      results.push({
        id: w.id,
        action: 'finalize-held',
        detail: canVerify
          ? 'deposit not settled'
          : shared
            ? 'no tx_hash to verify a shared-address deposit'
            : 'no deposit_address to verify',
      });
    } else {
      try {
        await client.finalizePayout(quoteId);
        results.push({ id: w.id, action: 'finalized', detail: settled.reference });
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        results.push({ id: w.id, action: 'finalize-skipped', detail: msg.slice(0, 120) });
      }
    }

    // 2. Poll terminal state and reconcile the ledger in case the webhook was missed.
    if (!orderId) continue;
    try {
      const tx = await client.getTransaction(orderId).catch(() => client.getTransaction(quoteId));
      const state = (tx.state || '').toUpperCase();
      if (['SETTLED', 'COMPLETED', 'SUCCESS'].includes(state)) {
        await supabaseAdmin.rpc('finalize_withdrawal_success', { p_paycrest_order_id: orderId });
        await triggerWithdrawalNotifications(orderId, 'completed');
        results.push({ id: w.id, action: 'reconciled-success' });
      } else if (['FAILED', 'REVERSED', 'EXPIRED'].includes(state)) {
        await supabaseAdmin.rpc('finalize_withdrawal_failed', {
          p_paycrest_order_id: orderId,
          p_reason: `reconcile cron: state=${state}`,
        });
        if (state === 'REVERSED') {
          await supabaseAdmin.from('withdrawals').update({ status: 'reversed' }).eq('provider_order_id', orderId);
        } else {
          await triggerWithdrawalNotifications(orderId, 'failed');
        }
        results.push({ id: w.id, action: 'reconciled-failed', detail: state });
      }
    } catch {
      // Not indexed under this id yet — rely on the webhook / next run.
    }
  }

  // Silent when there was nothing stuck to look at, which is the normal state. A line every two
  // minutes saying nothing happened is what buries the one that says something did.
  if (stuck && stuck.length > 0) {
    console.log(`[Reconcile Bitnob] checked=${stuck.length}`, JSON.stringify(results));
  }

  // ── Brails: deposits with no withdrawal, payouts with no answer, orders never funded ──
  //
  // Brails quotes live 90 seconds and are taken at payout time, so unlike Bitnob there is no
  // quote expiry to drive a stuck withdrawal to a refund. These are that clock.
  const { reconcileBrailsDeposits, reconcileBrailsPayouts, closeUnfundedBrailsWithdrawals, alertUncreditedBrailsDeposits } = await import(
    '@/lib/ramp/brails-payout'
  );
  // One budget for both, so together they leave room for the steps after them inside
  // maxDuration: each Brails call can take up to 30s while Brails is struggling. A row cut off
  // mid-payout is picked up again as a stale claim.
  const brailsStopAt = Date.now() + 60_000;
  const brails = await reconcileBrailsDeposits(brailsStopAt).catch((e) => {
    console.error('[Reconcile Brails] failed:', e instanceof Error ? e.message : e);
    return { checked: 0, started: 0 };
  });
  const brailsPayouts = await reconcileBrailsPayouts(brailsStopAt).catch((e) => {
    console.error('[Reconcile Brails] payouts failed:', e instanceof Error ? e.message : e);
    return { retried: 0, settled: 0, review: [] as string[] };
  });
  const brailsUnfunded = await closeUnfundedBrailsWithdrawals(Date.now() + 20_000).catch((e) => {
    console.error('[Reconcile Brails] unfunded check failed:', e instanceof Error ? e.message : e);
    return { closed: [] as string[], matched: [] as string[], review: [] as string[], deferred: [] as string[] };
  });
  // Inside the same Brails budget, so a slow Brails cannot squeeze the steps after it.
  const brailsUncredited = await alertUncreditedBrailsDeposits(brailsStopAt).catch((e) => {
    console.error('[Reconcile Brails] uncredited check failed:', e instanceof Error ? e.message : e);
    return [] as string[];
  });

  // ── Slow lane: claimed at most once per SLOW_LANE_EVERY_MS ───────────────────
  //
  // Everything from here on except pending sends. See SLOW_LANE_EVERY_MS.
  const { claimAlertSlot } = await import('@/lib/ops/alert-cooldown');
  const slowLane = await claimAlertSlot('cron:reconcile-slow-lane', SLOW_LANE_EVERY_MS);

  // ── Fiat deposits still pending two days on ────────────────────────────────
  //
  // Otherwise moved only by a webhook or by the user opening their activity page. See
  // lib/ramp/stale-deposits: settled ones confirmed, unpaid ones failed, held ones emailed about.
  const { closeStaleDeposits } = await import('@/lib/ramp/stale-deposits');
  const staleDeposits = !slowLane ? null : await closeStaleDeposits(Date.now() + 20_000).catch((e) => {
    console.error('[Reconcile Deposits] failed:', e instanceof Error ? e.message : e);
    return { confirmed: [] as string[], failed: [] as string[], underReview: [] as string[] };
  });

  // ── Sends that were broadcast but never confirmed back to us ───────────────
  //
  // Resolves each against the chain by a hash we wrote down before broadcasting, so a transfer
  // is recorded only when that exact transaction is confirmed to have succeeded. See
  // lib/supabase/pendingSends.ts — this cannot invent a transfer that did not happen.
  const { reconcilePendingSends } = await import('@/lib/supabase/pendingSends');
  const sends = await reconcilePendingSends();

  // ── Refunds recorded as deposits ────────────────────────────────────────────
  //
  // A refund that reached the wallet after its withdrawal was settled was recorded by the chain
  // watchers as a deposit. Marks it so it is not counted as money in. See lib/ramp/refund-deposits.
  const { markRecentRefundDeposits } = await import('@/lib/ramp/refund-deposits');
  const refundDepositsMarked = await markRecentRefundDeposits().catch((e) => {
    console.error('[Reconcile] refund deposit check failed:', e);
    return 0;
  });

  // ── Housekeeping: drop sessions that have been dead for a month ────────────
  //
  // A new row per sign-in, never deleted, is a table that only grows. Removes nothing that is
  // still usable — see pruneDeadSessions.
  const { pruneDeadSessions } = await import('@/lib/auth/session');
  const sessionsPruned = slowLane ? await pruneDeadSessions() : 0;

  // ── Users with no Solana address on their row ──────────────────────────────
  //
  // Without one their Solana deposits are never scanned or watched. Filled in from Privy, a few
  // users per run; see lib/supabase/solana-address.
  const { backfillSolanaAddresses } = await import('@/lib/supabase/solana-address');
  const solanaBackfilled = !slowLane ? 0 : await backfillSolanaAddresses().catch((e) => {
    console.error('[Reconcile] Solana address backfill failed:', e instanceof Error ? e.message : e);
    return 0;
  });

  // ── Users with no EVM smart account on their row ───────────────────────────
  //
  // Same idea for EVM: a smart account Privy could not confirm at sign-up is derived here from
  // the user's Privy wallet; see lib/supabase/smart-account-address. Slow lane only, like Solana.
  const { backfillSmartAccounts } = await import('@/lib/supabase/smart-account-address');
  const smartAccountsBackfilled = !slowLane ? 0 : await backfillSmartAccounts().catch((e) => {
    console.error('[Reconcile] smart account backfill failed:', e instanceof Error ? e.message : e);
    return 0;
  });

  // ── Solana rent reservations no request came back to settle ─────────────────
  const rentSettled = !slowLane ? 0 : await (async () => {
    const [{ Connection }, { solanaRpcUrl }, { settleStaleRentReservations, signatureLanded }] = await Promise.all([
      import('@solana/web3.js'),
      import('@/lib/solana/rpc'),
      import('@/lib/solana/rent-once'),
    ]);
    const connection = new Connection(solanaRpcUrl(), 'confirmed');
    return settleStaleRentReservations((sig) => signatureLanded(connection, sig));
  })().catch((e) => {
    console.error('[Reconcile] rent reservation settle failed:', e instanceof Error ? e.message : e);
    return 0;
  });

  // ── Stellar and Solana: swept every slow-lane run until their webhook is set ─
  const [stellar, solana] = slowLane
    ? await Promise.all([sweepRail('stellar'), sweepRail('solana')])
    : [NOT_SWEPT, NOT_SWEPT];

  // ── Full on-chain sweep: once per user per day ─────────────────────────────
  const deposits = slowLane ? await scanStaleUsers() : NOT_SWEPT;

  // ── Money we owe, and money with nowhere to go ─────────────────────────────
  //
  // Both of these are states a user feels before we do. An outstanding refund means someone's
  // USDC left their wallet and has not come back; a failed row still holding a sealed
  // beneficiary means a deposit landed with no payout to belong to. Neither resolves itself,
  // and the only reason the last one was found at all is that the user complained.
  //
  // Surfaced on every slow-lane run so they show up in logs rather than waiting for a support
  // message. Every 15 minutes is still well ahead of the user noticing.
  const owed = !slowLane
    ? null
    : (
        await supabaseAdmin
          .from('withdrawals')
          .select('id, provider_order_id, refund_owed_usdc, tx_hash, source_chain, created_at')
          .not('refund_owed_usdc', 'is', null)
          .is('refund_tx_hash', null)
          .order('created_at', { ascending: false })
          .limit(50)
      ).data;

  const stranded = !slowLane
    ? null
    : (
        await supabaseAdmin
          .from('withdrawals')
          .select('id, provider_order_id, amount_usdc, tx_hash')
          .eq('status', 'failed')
          .not('pending_beneficiary', 'is', null)
          .not('tx_hash', 'is', null)
          .limit(50)
      ).data;

  const owedTotal = (owed ?? []).reduce((t, w) => t + Number(w.refund_owed_usdc ?? 0), 0);
  if (owed && owed.length > 0) {
    console.error(
      `[Reconcile] ⚠ ${owed.length} REFUND(S) OUTSTANDING totalling ${owedTotal.toFixed(6)} USDC — ` +
        owed.map((w) => `${w.provider_order_id}(${w.refund_owed_usdc})`).join(', '),
    );
  }
  if (stranded && stranded.length > 0) {
    console.error(
      `[Reconcile] ⚠ ${stranded.length} DEPOSIT(S) STRANDED — funded withdrawals with no payout: ` +
        stranded.map((w) => w.provider_order_id).join(', '),
    );
  }

  return NextResponse.json({
    slowLane,
    checked: stuck?.length ?? 0,
    results,
    brails,
    brailsPayouts,
    brailsUnfunded,
    staleDeposits,
    brailsUncredited,
    deposits,
    stellar,
    solana,
    sends,
    sessionsPruned,
    solanaBackfilled,
    smartAccountsBackfilled,
    rentSettled,
    refundDepositsMarked,
    refundsOutstanding: { count: owed?.length ?? 0, totalUsdc: owedTotal },
    stranded: stranded?.length ?? 0,
  });
}

/**
 * Addresses swept per slow-lane run, per rail.
 *
 * This is the whole cost of the pass, and it does NOT grow with the user base: 20 Horizon
 * requests per slow-lane run whether there are 20 Stellar users or 2,000. What grows
 * instead is how long a full lap takes — users ÷ 20 runs — which only sets how stale the
 * BACKSTOP can be. Opening the app scans that user's own address immediately (see
 * getUserActivities), so this pass only has to cover people who are not looking.
 *
 * Solana is the same shape: one `getSignaturesForAddress` per address per run, plus one
 * `getParsedTransaction` per NEW signature — free on the public RPC lib/solana/rpc falls back
 * to, and rate-limited per IP, which is what the fixed batch protects. Chosen over a push
 * webhook (Helius and similar) because that is a paid plan and a new vendor to verify for what
 * a fixed handful of free reads every two minutes already does.
 */
const STELLAR_SWEEP_BATCH = 20;
const SOLANA_SWEEP_BATCH = 20;

/** How often a rail with a webhook re-offers every address to Alchemy's watch list. */
const WATCH_LIST_SYNC_EVERY_MS = 24 * 60 * 60 * 1000;

/**
 * The rails this cron sweeps itself on every run, until that rail's Alchemy webhook is set.
 * After that the webhook records deposits as they land and the daily full sweep is the net.
 */
type SweptRail = 'stellar' | 'solana';

/**
 * Move an address to the back of its rail's sweep queue.
 *
 * Called BEFORE the scan, not after, for two reasons: a scan that then advances the cursor
 * overwrites this row with the correct value anyway, and a scan that throws has still given up
 * its turn instead of blocking the queue behind it.
 *
 * `deposit_sync_state` is reused as the rotation key rather than adding a column. On its own it
 * would be a poor one — it is a CURSOR, written only when a scan finds something new, so a quiet
 * account would never move and would be handed back forever. Touching it on every sweep is what
 * turns it into "when did we last look", which is the question the ordering actually asks.
 *
 * It updates the timestamp and NEVER the cursor. An upsert carrying a cursor read at the top of
 * the sweep would write that value back — and a scan triggered from the app in the meantime may
 * already have moved it on, so the sweep would quietly rewind another scan's progress and re-read
 * a window it had finished with. Only the row's absence is worth writing, and then with no cursor
 * at all, which reads as "never scanned".
 */
async function touchSweep(userId: string, chain: SweptRail): Promise<void> {
  const { data, error } = await supabaseAdmin
    .from('deposit_sync_state')
    .update({ updated_at: new Date().toISOString() })
    .eq('user_id', userId)
    .eq('chain', chain)
    .select('user_id');

  if (error) {
    console.error(`[Reconcile ${chain}] could not touch sweep cursor:`, error.message);
    return;
  }
  if (data && data.length > 0) return;

  // No row yet: this address has never been scanned. Claim its turn without inventing a cursor.
  const { error: insertError } = await supabaseAdmin
    .from('deposit_sync_state')
    .insert({ user_id: userId, chain, cursor: null });
  // A concurrent run inserting first is a duplicate-key error and is not worth reporting.
  if (insertError && insertError.code !== '23505') {
    console.error(`[Reconcile ${chain}] could not claim sweep turn:`, insertError.message);
  }
}

/**
 * Sweep the least-recently-checked addresses on one webhook-less rail for incoming USDC.
 *
 * Why these rails get their own pass at all: see the `rails` option in lib/web3/deposit-scanner.
 */
async function sweepRail(rail: SweptRail): Promise<{ scanned: number; inserted: number }> {
  const { webhookIdEnv } = await import('@/lib/web3/alchemy-webhook');
  const hasWebhook = !!process.env[webhookIdEnv(rail)];
  // With a webhook, deposits are scanned as they land (lib/web3/rail-webhook) and the daily full
  // sweep is the net, so the only job left here is keeping the watch list complete, once a day.
  // The first run after deploy claims the slot, so existing addresses are watched at once.
  const syncWatchList =
    hasWebhook &&
    (await (await import('@/lib/ops/alert-cooldown')).claimAlertSlot(`watch-sync:${rail}`, WATCH_LIST_SYNC_EVERY_MS));
  if (hasWebhook && !syncWatchList) return { scanned: 0, inserted: 0 };

  const column = rail === 'stellar' ? 'stellar_address' : 'solana_address';
  const batchSize = rail === 'stellar' ? STELLAR_SWEEP_BATCH : SOLANA_SWEEP_BATCH;

  // Every address, not just a batch: covers ones saved before the webhook existed or whose
  // registration failed. A few requests of 100 keys each; re-adding a watched one is a no-op.
  // The only path that still reads the whole roster, and it runs once a day.
  if (syncWatchList) {
    const { data: rows, error } = await supabaseAdmin.from('users').select(column).not(column, 'is', null);
    if (error) {
      console.error(`[Reconcile ${rail}] user query failed:`, error.message);
      await supabaseAdmin.from('ops_alert_log').delete().eq('key', `watch-sync:${rail}`);
      return NOT_SWEPT;
    }
    try {
      const { watchRailAddresses } = await import('@/lib/web3/alchemy-registry');
      await watchRailAddresses(
        rail,
        (rows ?? []).map((u) => (u as Record<string, string | null>)[column] ?? '').filter(Boolean),
      );
    } catch (e) {
      console.error(`[Reconcile ${rail}] watch list sync failed (non-fatal):`, e instanceof Error ? e.message : e);
      // Not synced, so let the next run try instead of waiting a day.
      await supabaseAdmin.from('ops_alert_log').delete().eq('key', `watch-sync:${rail}`);
    }
    return NOT_SWEPT;
  }

  // Never swept first, then longest ago — chosen in the database (migration 067), so a run
  // reads the 20 rows it needs rather than every user and every cursor on the rail.
  const { data: due, error } = await supabaseAdmin.rpc('reconcile_sweep_batch', {
    p_chain: rail,
    p_limit: batchSize,
  });
  if (error) {
    console.error(`[Reconcile ${rail}] sweep batch query failed:`, error.message);
    return NOT_SWEPT;
  }
  if (!due || due.length === 0) return NOT_SWEPT;

  const { scanUsdcDeposits } = await import('@/lib/web3/deposit-scanner');
  let scanned = 0;
  let inserted = 0;

  for (const u of due) {
    try {
      await touchSweep(u.id, rail);
      inserted += await scanUsdcDeposits({
        userId: u.id,
        address: '',
        ...(rail === 'stellar'
          ? { stellarAddress: u.address ?? undefined }
          : { solanaAddress: u.address ?? undefined }),
        rails: rail,
      });
      scanned++;
    } catch (e) {
      console.error(`[Reconcile ${rail}] sweep failed:`, e instanceof Error ? e.message : e);
    }
  }

  if (inserted > 0) {
    console.log(`[Reconcile ${rail}] swept ${scanned} address(es), ${inserted} new deposit(s)`);
  }
  return { scanned, inserted };
}

/** Scan the least-recently-scanned users for new on-chain USDC deposits, within a time budget. */
async function scanStaleUsers(): Promise<{ scanned: number; inserted: number }> {
  // Once per user per day, measured from midnight UTC.
  //
  // The webhook is how a deposit is normally noticed now; this sweep only catches what push
  // delivery missed, and a backstop does not need to run every two minutes. Each user costs one
  // `alchemy_getAssetTransfers` call PER CHAIN — the one Alchemy method with no public-RPC
  // fallback, so every call bills — which makes the whole sweep (users × chains) per day
  // regardless of how often the cron fires.
  //
  // Anchored to midnight rather than "24h since last scan" so the day has a fixed edge: everyone
  // falls due at 00:00, the cron works through the roster a batch at a time over the following
  // few minutes, and then finds nothing until the next midnight. A rolling window would drift a
  // little further into the day with every pass.
  const midnightUtc = new Date();
  midnightUtc.setUTCHours(0, 0, 0, 0);
  const dueBefore = midnightUtc.toISOString();
  const { data: users, error } = await supabaseAdmin
    .from('users')
    .select('id, smart_account_address, solana_address, stellar_address')
    .or('smart_account_address.not.is.null,solana_address.not.is.null,stellar_address.not.is.null')
    .or(`last_deposit_scan_at.is.null,last_deposit_scan_at.lt.${dueBefore}`)
    .order('last_deposit_scan_at', { ascending: true, nullsFirst: true })
    .limit(DEPOSIT_SCAN_BATCH);

  if (error) {
    console.error('[Reconcile Deposits] user query failed:', error.message);
    return { scanned: 0, inserted: 0 };
  }

  const { scanUsdcDeposits } = await import('@/lib/web3/deposit-scanner');
  const start = Date.now();
  let scanned = 0;
  let inserted = 0;

  for (const u of users ?? []) {
    if (Date.now() - start > DEPOSIT_SCAN_BUDGET_MS) break; // leave the rest for next run
    try {
      inserted += await scanUsdcDeposits({
        userId: u.id,
        address: u.smart_account_address ?? '',
        solanaAddress: u.solana_address ?? undefined,
        stellarAddress: u.stellar_address ?? undefined,
      });
      scanned++;
    } catch (e) {
      console.error('[Reconcile Deposits] scan failed:', e instanceof Error ? e.message : e);
    }
  }

  // Keep Alchemy's watched-address list converging on reality.
  //
  // Registration also happens at wallet creation; this is the net underneath it, covering users
  // who existed before webhooks were switched on, and any registration that failed at the time.
  // Re-registering an address Alchemy already watches is a no-op at their end, so repeating it
  // costs a request and nothing else — and because this rides the same rotating batch as the
  // scan, every user is re-offered periodically without tracking who has been registered.
  try {
    const { watchAddresses } = await import('@/lib/web3/alchemy-registry');
    await watchAddresses(
      (users ?? [])
        .map((u) => u.smart_account_address)
        .filter((a): a is string => !!a),
    );
  } catch (e) {
    console.error('[Reconcile Deposits] address registration failed:', e);
  }

  // Silent when nothing was due, which is the normal state for most of the day. A line every
  // couple of minutes saying there was nothing to do buries the ones that matter.
  if (scanned > 0) {
    console.log(`[Reconcile Deposits] swept ${scanned} address set(s), ${inserted} new deposit(s)`);
  }
  return { scanned, inserted };
}
