import 'server-only';

/**
 * Brails payouts, driven by its webhooks.
 *
 * A Brails withdrawal has no payout until the user's USDC reaches Brails (see
 * lib/ramp/providers/brails.ts). These are the two steps the webhook route runs:
 *
 *   onDeposit — USDC landed: match it to its withdrawal and start the payout.
 *   onPayout  — the payout succeeded or failed: finalise the withdrawal.
 *
 * Neither trusts the webhook's body on its own. Each re-reads the transaction from Brails before
 * acting, so a forged or replayed event cannot start or settle a payout — the signature check in
 * the route is the first gate, this is the second.
 *
 * Server-only rather than in lib/actions: an export there is a public endpoint, and these move
 * money without a user session.
 */
import { getBrailsClient, type BrailsQuote, type BrailsSwapQuote, type BrailsTransaction } from '@/lib/brails/client';
import { openBeneficiary } from '@/lib/ramp/beneficiary-vault';
import {
  brailsNeedsPhoneField,
  brailsNeedsSender,
  brailsNeedsSenderAddress,
  brailsPhone,
  parseBrailsInstitution,
} from '@/lib/ramp/providers/brails';
import { brailsSenderFor } from '@/lib/ramp/brails-sender';
import { STUCK_ALERT_PREFIX } from '@/lib/ramp/stuck-withdrawals';
import { ledgerTransaction } from '@/lib/stellar/privy-wallet';
import { supabaseAdmin } from '@/lib/supabase/adminClient';
import { triggerWithdrawalNotifications } from '@/lib/supabase/transactions';
import { accrueReferralEarning, voidReferralEarning } from '@/lib/referrals/accrue';
import { releaseBenefitsForOrder } from '@/lib/referrals/benefits';
import { redactEmail } from '@/lib/log';
import type { Json } from '@/types/database';
import type { UncreditedFinding } from '@/lib/email/admin-alerts';

export interface BrailsEventData {
  id?: string;
  /** `deposit_usdc` or, before 30 November 2026, `deposit_usd`. */
  action?: string;
  hash?: string;
  status?: string;
  reference?: string;
}

type Outcome = { ok: true; note: string } | { ok: false; note: string; retry: boolean };

/**
 * What a deposit brought in, in major units, or null when it cannot be told.
 *
 * The minor field (`centAmount`) is cents on a USD deposit. Its unit on a USDC deposit is not
 * documented: cents and 6-decimal micro-units differ ten-thousandfold. So when the major
 * `amount` is there it settles which, and without it the reading within a hundredfold of what
 * the withdrawal expected is believed.
 */
function depositAmount(tx: BrailsTransaction, action: string, expected: number): number | null {
  const amount = Number(tx.amount);
  const major = Number.isFinite(amount) && amount > 0 ? amount : null;
  const minor = Number(tx.centAmount);
  if (!(Number.isFinite(minor) && minor > 0)) return major;
  const readings = (action === 'deposit_usdc' ? [100, 1e6] : [100]).map((unit) => minor / unit);
  if (major !== null) return readings.find((r) => Math.abs(r - major) <= major * 0.01) ?? major;
  if (action !== 'deposit_usdc') return readings[0];
  // The two readings are 10,000 apart, so at most one is within a hundredfold of what was
  // expected: an overpayment or a shortfall still reads, and is judged as either later.
  const near = readings.filter((r) => r >= expected / 100 && r <= expected * 100);
  return near.length === 1 ? near[0] : null;
}

/** Our Brails state on the withdrawal row (`provider_metadata.brails`). */
type BrailsMeta = Record<string, unknown> & { payoutId?: string; settledAs?: string };

/**
 * Change `provider_metadata.brails` without losing a concurrent write.
 *
 * The deposit and payout webhooks both write this object, and a payout can be confirmed while
 * the deposit handler is still recording it. Writing back a copy read earlier erased whatever
 * the other had written in between — a settlement claim, or the payout id. So each write is
 * guarded on the two fields the handlers claim (`payoutId`, `settledAs`) being what was read,
 * and a lost race re-reads and tries again.
 *
 * `change` returns the new object, or null when its precondition no longer holds (the claim
 * was taken) — then nothing is written and this returns false.
 */
async function updateBrailsMeta(rowId: string, change: (brails: BrailsMeta) => BrailsMeta | null): Promise<boolean> {
  for (let attempt = 0; attempt < 3; attempt++) {
    const { data } = await supabaseAdmin.from('withdrawals').select('provider_metadata').eq('id', rowId).maybeSingle();
    const meta = (data?.provider_metadata ?? {}) as Record<string, unknown>;
    const current = (meta.brails ?? {}) as BrailsMeta;
    const next = change(current);
    if (!next) return false;

    let update = supabaseAdmin
      .from('withdrawals')
      .update({ provider_metadata: { ...meta, brails: next } as Json })
      .eq('id', rowId);
    update = current.payoutId == null
      ? update.is('provider_metadata->brails->>payoutId', null)
      : update.eq('provider_metadata->brails->>payoutId', current.payoutId);
    update = current.settledAs == null
      ? update.is('provider_metadata->brails->>settledAs', null)
      : update.eq('provider_metadata->brails->>settledAs', current.settledAs);
    const { data: written } = await update.select('id');
    if (written?.length) return true;
  }
  console.error(`[Brails] Could not update withdrawal ${rowId}: its record kept changing underneath.`);
  return false;
}

function brailsOf(row: { provider_metadata: unknown }): BrailsMeta {
  return (((row.provider_metadata ?? {}) as { brails?: BrailsMeta }).brails ?? {}) as BrailsMeta;
}

function omit(brails: BrailsMeta, ...keys: string[]): BrailsMeta {
  const rest = { ...brails };
  for (const k of keys) delete rest[k];
  return rest;
}

/** Drop a claim this handler took, so the event can run again. */
function without(brails: BrailsMeta, key: 'payoutId' | 'settledAs', value: string): BrailsMeta | null {
  return brails[key] === value ? omit(brails, key) : null;
}

/**
 * Stop a withdrawal for a person to settle: the money is at Brails, the payout cannot go on
 * automatically, and nothing says it has failed. The claim is let go (from `from`) and `parked`
 * keeps every payout path off it, so it no longer churns. The admins are emailed at once
 * (alertParked) and it appears on the admin page's stuck list, where it is marked paid or failed
 * by hand. Its finding becomes `parked`, replacing any earlier one: the money did reach Brails.
 */
async function parkForReview(rowId: string, orderId: string, reason: string, from: 'starting' | null): Promise<Outcome> {
  const parked = await updateBrailsMeta(rowId, (b) =>
    (b.payoutId ?? null) === from
      ? {
          ...omit(b, 'payoutId', 'retryAt', 'needsReview', 'corridorDownAt', 'checkOnly', 'payoutStartedAt'),
          parked: reason,
          parkedAt: new Date().toISOString(),
          uncreditedFinding: 'parked',
        }
      : null,
  );
  if (!parked) return { ok: true, note: 'claim moved on' };
  console.error(`[Brails] NEEDS REVIEW ${orderId} parked for an admin: ${reason}`);
  await alertParked(rowId, orderId, reason);
  return { ok: true, note: `parked for review: ${reason}` };
}

const parkedKey = (id: string) => `brails-parked:${id}`;

/**
 * Email the admins about a parked withdrawal, once (`brails-parked:<id>`, apart from the
 * uncredited alert, which may have gone out earlier about something else). It also makes sure the
 * uncredited key exists, which is what puts the row on the admin page's stuck list. Never throws.
 */
async function alertParked(rowId: string, orderId: string, reason: string): Promise<void> {
  try {
    const now = new Date().toISOString();
    const { data: claimed } = await supabaseAdmin
      .from('ops_alert_log')
      .upsert({ key: parkedKey(rowId), last_sent_at: now }, { onConflict: 'key', ignoreDuplicates: true })
      .select('key');
    if (!claimed?.length) return;

    const { data: w } = await supabaseAdmin
      .from('withdrawals')
      .select('user_id, amount_usdc, fiat_currency, tx_hash, created_at, provider_metadata')
      .eq('id', rowId)
      .maybeSingle();
    const meta = (w?.provider_metadata ?? {}) as { network?: string; deposit_address?: string; deposit_memo?: string };
    const { data: user } = w ? await supabaseAdmin.from('users').select('email').eq('id', w.user_id).maybeSingle() : { data: null };
    const { sendUncreditedDepositAlert } = await import('@/lib/email/admin-alerts');
    const delivered = await sendUncreditedDepositAlert({
      orderId,
      userEmail: user?.email ?? null,
      amountUsdc: Number(w?.amount_usdc ?? 0),
      fiatCurrency: w?.fiat_currency ?? null,
      chain: (meta.network ?? '').toLowerCase() || 'unknown',
      txHash: w?.tx_hash ?? '',
      depositAddress: meta.deposit_address ?? null,
      expectedMemo: meta.deposit_memo ?? null,
      memoOnLedger: null,
      finding: 'parked',
      reason,
      createdAt: w?.created_at ?? now,
    });
    if (!delivered) {
      // Given back: resendParkedAlerts tries again on the next scan.
      await supabaseAdmin.from('ops_alert_log').delete().eq('key', parkedKey(rowId));
      return;
    }
    await supabaseAdmin
      .from('ops_alert_log')
      .upsert({ key: `${STUCK_ALERT_PREFIX}${rowId}`, last_sent_at: now }, { onConflict: 'key', ignoreDuplicates: true });
  } catch (err) {
    console.error(`[Brails] ${orderId}: could not email the admins about parking it:`, err);
  }
}

/**
 * Send again any parked withdrawal's email that did not go out. A query of its own, over every
 * parked row whatever its age: parked rows stay processing until an admin settles them, so a
 * newest-first window shared with other rows would one day leave an old one out for good.
 */
async function resendParkedAlerts(stopAt: number): Promise<void> {
  const { data: parked } = await supabaseAdmin
    .from('withdrawals')
    .select('id, provider_order_id, provider_metadata')
    .eq('provider', 'brails')
    .eq('status', 'processing')
    .not('provider_metadata->brails->>parked', 'is', null)
    .limit(KEYS_PER_PARKED_LOOKUP);
  if (!parked?.length) return;
  const { data: sent } = await supabaseAdmin
    .from('ops_alert_log')
    .select('key')
    .in('key', parked.map((w) => parkedKey(w.id)));
  const done = new Set((sent ?? []).map((r) => r.key));
  for (const w of parked) {
    if (Date.now() > stopAt) return;
    if (done.has(parkedKey(w.id))) continue;
    await alertParked(w.id, w.provider_order_id ?? w.id, String(brailsOf(w).parked));
  }
}

/** Parked rows looked at per scan: few by nature, and their keys must fit in one URL. */
const KEYS_PER_PARKED_LOOKUP = 50;

/**
 * Fail a withdrawal whose payout will not be made, with the payout claim already held: the
 * withdrawal is marked failed and the amount recorded as owed to the user. If that cannot be
 * recorded, the claim is given back so a retry can, rather than leaving the debt unwritten.
 */
async function failUnpaid(rowId: string, orderId: string, reason: string): Promise<Outcome> {
  // Failed as ever, refund left to an admin; who needs to know the USDC is now USD at Brails.
  const { data: row } = await supabaseAdmin.from('withdrawals').select('provider_metadata').eq('id', rowId).maybeSingle();
  const swappedUsd = row ? Number(brailsOf(row).swappedUsd) : 0;
  if (swappedUsd > 0) reason = `${reason} (its USDC was already swapped to ${swappedUsd} USD at Brails)`;
  const { error } = await supabaseAdmin.rpc('finalize_withdrawal_failed', {
    p_paycrest_order_id: orderId,
    p_reason: reason,
  });
  if (error) {
    console.error(`[Brails] ${orderId} could not be failed (${reason}): ${error.message}. Will retry.`);
    await updateBrailsMeta(rowId, (b) => without(b, 'payoutId', 'starting'));
    return { ok: false, note: `failure not recorded (${error.message})`, retry: true };
  }
  await updateBrailsMeta(rowId, (b) => ({ ...b, payoutId: 'rejected' }));
  await triggerWithdrawalNotifications(orderId, 'failed');
  await releaseBenefitsForOrder(orderId);
  return { ok: true, note: `withdrawal failed: ${reason}` };
}

/** USDC arrived at a Brails deposit address: start the payout it was sent for. */
export async function onBrailsDeposit(data: BrailsEventData): Promise<Outcome> {
  if (!data.id) return { ok: false, note: 'deposit event without a transaction id', retry: false };

  const tx = await getBrailsClient().getTransaction(data.id);
  if (tx.status?.toLowerCase() !== 'success') {
    return { ok: false, note: `deposit ${data.id} is ${tx.status}, not success`, retry: true };
  }
  const hash = (tx.hash ?? data.hash ?? '').toLowerCase();
  if (!hash) return { ok: false, note: `deposit ${data.id} has no hash`, retry: false };
  const stated = `${tx.amount ?? `${tx.centAmount ?? '?'} minor`}`;

  const { data: candidates } = await supabaseAdmin
    .from('withdrawals')
    .select('id, user_id, status, provider_order_id, amount_usdc, fiat_currency, institution_code, pending_beneficiary, provider_metadata')
    .eq('provider', 'brails')
    .ilike('tx_hash', hash);

  if (!candidates?.length) {
    // The browser saves the hash after its transfer confirms, and this can arrive first.
    // Brails retries a failed delivery; reconcileBrailsDeposits is the backstop after that.
    console.error(
      `[Brails] UNMATCHED DEPOSIT ${hash}: ${stated} (tx ${data.id}) — no Brails withdrawal ` +
        `carries this hash yet.`,
    );
    return { ok: false, note: `no withdrawal for ${hash}`, retry: true };
  }

  // The hash finds the withdrawal; it does not prove the money was sent for it — a hash is
  // public on-chain. So the deposit must also have arrived where that withdrawal's money was
  // to go: its own deposit address and, on Stellar, where one address serves every customer,
  // its memo, read from the ledger rather than from any request.
  const arrivedAt = (tx.address ?? '').trim().toLowerCase();
  let memo: string | undefined;
  if ((tx.chain ?? '').toLowerCase() === 'stellar') {
    const onLedger = await ledgerTransaction(hash);
    if (onLedger.state === 'unknown') return { ok: false, note: 'Stellar memo unreadable — will retry', retry: true };
    memo = 'memo' in onLedger ? onLedger.memo : undefined;
  }
  const matching = candidates.filter((c) => {
    const meta = (c.provider_metadata ?? {}) as { deposit_address?: string; deposit_memo?: string };
    if (!arrivedAt || (meta.deposit_address ?? '').trim().toLowerCase() !== arrivedAt) return false;
    return memo === undefined || (meta.deposit_memo ?? '') === memo;
  });
  if (matching.length !== 1) {
    console.error(
      `[Brails] NEEDS REVIEW deposit ${hash} (tx ${data.id}, ${stated} at ${arrivedAt || '?'}): ` +
        `${matching.length === 0 ? 'no withdrawal with this hash expects it there' : 'several withdrawals claim it'}. ` +
        `Orders: ${candidates.map((c) => c.provider_order_id).join(', ')}.`,
    );
    return { ok: false, note: 'deposit does not belong to a single withdrawal', retry: false };
  }
  const w = matching[0];

  if (!w.provider_order_id) return { ok: false, note: `withdrawal ${w.id} has no order reference`, retry: false };
  const orderId = w.provider_order_id;

  const { payoutId, parked } = brailsOf(w);
  if (payoutId) return { ok: true, note: `payout ${payoutId} already started` };
  if (parked) return { ok: true, note: `parked for review: ${String(parked)}` };
  if (w.status !== 'processing') return { ok: true, note: `withdrawal is ${w.status}` };

  // Whether it arrived as USDC or USD decides whether it is swapped: never guessed.
  const depositAction = (tx.action ?? data.action)?.toLowerCase();
  if (!depositAction) {
    return parkForReview(w.id, orderId, `deposit ${data.id} does not say whether it is USDC or USD`, null);
  }
  const expected = Number(w.amount_usdc);
  const received = depositAmount(tx, depositAction, expected);
  if (received === null) {
    return parkForReview(w.id, orderId, `deposit ${data.id} states ${stated}, which cannot be read as an amount`, null);
  }
  const depositFacts = { depositId: data.id, depositHash: hash, receivedUsd: received, depositAction };
  const inst = parseBrailsInstitution(w.institution_code);
  const bank = openBeneficiary(w.pending_beneficiary);
  // Not payable as it stands: no corridor or beneficiary to pay, or far less arrived than the
  // withdrawal was for. The money is at Brails either way, so the withdrawal fails and the
  // amount is recorded as owed.
  if (!inst || !bank || received < expected * 0.99) {
    const unpayable = !inst || !bank ? 'missing corridor or beneficiary' : `received ${received} USD, expected ${expected}`;
    console.error(`[Brails] NEEDS REVIEW ${orderId} cannot be paid: ${unpayable}.`);
    const claimed = await updateBrailsMeta(w.id, (b) => (b.payoutId || b.parked ? null : { ...b, ...depositFacts, payoutId: 'starting' }));
    if (!claimed) return { ok: true, note: 'payout already being started' };
    return failUnpaid(w.id, orderId, `Brails deposit not payable: ${unpayable}`);
  }
  return attemptPayout(w, orderId, received, null, depositFacts);
}

/** The withdrawal columns a payout attempt reads. */
interface PayoutRow {
  id: string;
  user_id: string;
  amount_usdc: number | string | null;
  fiat_currency: string;
  institution_code: string | null;
  pending_beneficiary: string | null;
  provider_metadata: unknown;
}

/**
 * When to try again after a payout call with no clear answer, in minutes: Brails' own advice.
 * They confirmed (2026-11-04) that a 5xx or a timeout on the payout call sends nothing, and that
 * a payout reference is unique, so a second call with the same reference continues the first
 * instead of paying twice. That is what makes retrying safe at all.
 */
const PAYOUT_RETRY_MINUTES = [1, 5, 15];

/**
 * A payout refusal that says Brails was not ready for it yet, rather than that it can never be
 * paid. Retried instead of refunded. Matched on Brails' wording, so only refusals seen in
 * production are listed.
 */
function notReadyYet(message: string): boolean {
  return /not properly initiali[sz]ed/i.test(message);
}

/** A claim with no answer after this long belongs to a process that stopped mid-call. */
const STALE_START_MS = 10 * 60_000;

/**
 * Make the payout for a funded withdrawal: claim it, save the beneficiary, quote and send.
 *
 * `claimFrom` is the `payoutId` the row must hold for this attempt to take it: none for the
 * first attempt, `retrying` for one the reconcile job is trying again.
 */
async function attemptPayout(
  w: PayoutRow,
  orderId: string,
  received: number,
  claimFrom: 'retrying' | null,
  facts: Record<string, unknown> = {},
): Promise<Outcome> {
  const inst = parseBrailsInstitution(w.institution_code ?? '');
  const bank = openBeneficiary(w.pending_beneficiary);
  if (!inst || !bank) {
    // onBrailsDeposit checks this before a first attempt, so here it is a retry that can no
    // longer read where the money goes (a rotated key). The money is at Brails: refund it.
    console.error(`[Brails] NEEDS REVIEW ${orderId} cannot be retried: missing corridor or beneficiary.`);
    const claimed = await updateBrailsMeta(w.id, (b) => ((b.payoutId ?? null) === claimFrom ? { ...b, payoutId: 'starting' } : null));
    if (!claimed) return { ok: true, note: 'payout already being started' };
    return failUnpaid(w.id, orderId, 'Brails payout not payable: missing corridor or beneficiary');
  }
  // Never pay out more than this withdrawal was for.
  const payUsd = Math.min(received, Number(w.amount_usdc));

  const { data: user } = await supabaseAdmin.from('users').select('email').eq('id', w.user_id).maybeSingle();
  const customerEmail = user?.email ?? '';

  // Checked when the order was made, so a miss here is Didit or the network, not the user.
  // Looked up before the claim: nothing has been sent, so the event can simply be retried.
  const sender = brailsNeedsSender(inst.country) ? await brailsSenderFor({ id: w.user_id }).catch(() => null) : undefined;
  if (sender === null) {
    console.error(`[Brails] Payout for ${orderId} waits: the sender's verified name could not be read. Will retry.`);
    return { ok: false, note: 'sender unavailable — will retry', retry: true };
  }

  // Claim the payout before making it, so two deliveries of the same event cannot both pass —
  // a read-then-write check here is how a payout gets made twice.
  // The state as claimed, not as read before: another delivery may have swapped in between.
  let brailsNow: BrailsMeta = {};
  const claimed = await updateBrailsMeta(w.id, (b) => {
    if ((b.payoutId ?? null) !== claimFrom || b.parked) return null;
    brailsNow = { ...b, ...facts, payoutId: 'starting', payoutStartedAt: new Date().toISOString() };
    return brailsNow;
  });
  if (!claimed) return { ok: true, note: 'payout already being started' };
  const release = () => updateBrailsMeta(w.id, (b) => without(b, 'payoutId', 'starting'));

  let payout: BrailsTransaction;
  let quote: BrailsQuote;
  // Until sendPayout is called nothing can have been paid, so any failure before it is safe to
  // retry. After it, only a clear refusal is a final answer.
  let sending = false;
  let swapped = false;
  try {
    // Saved first: the payout API takes a beneficiary by id. Our order reference ties the
    // beneficiary and the payout to this withdrawal on Brails' side. A retry reuses the one
    // already saved rather than making a second.
    let beneficiaryId = brailsNow.beneficiaryId as string | undefined;
    if (!beneficiaryId) {
      // A call that timed out may still have saved one, and a second under the same reference
      // could be refused as a duplicate, failing a withdrawal that can be paid. So each try
      // after the first gets its own reference; an orphaned beneficiary costs nothing.
      const tries = Number(brailsNow.beneficiaryTries ?? 0);
      await updateBrailsMeta(w.id, (b) => (b.payoutId === 'starting' ? { ...b, beneficiaryTries: tries + 1 } : null));
      const beneficiary = await getBrailsClient().createBeneficiary({
        reference: tries ? `${orderId}-${tries}` : orderId,
        customerEmail,
        country: inst.country,
        currency: w.fiat_currency.toUpperCase(),
        destination:
          inst.rail === 'bank'
            ? {
                type: 'BANK',
                bankCode: inst.network,
                bankName: bank.bankName,
                accountNumber: bank.accountNumber.replace(/\D/g, ''),
                accountName: bank.accountName,
              }
            : {
                type: 'MOBILEMONEY',
                network: inst.network,
                accountNumber: brailsPhone(bank.accountNumber, inst.country),
                accountName: bank.accountName,
                ...(brailsNeedsPhoneField(inst.country) ? { phoneNumber: brailsPhone(bank.accountNumber, inst.country) } : {}),
                ...(sender
                  ? {
                      sender: brailsNeedsSenderAddress(inst.country)
                        ? sender
                        : { accountName: sender.accountName, country: sender.country },
                    }
                  : {}),
              },
      });
      beneficiaryId = beneficiary.id;
      await updateBrailsMeta(w.id, (b) => (b.payoutId === 'starting' ? { ...b, beneficiaryId } : null));
    }
    // All that arrived is swapped: a corridor fee the user sent on top is part of the budget.
    const swap = await swapToUsd(w.id, orderId, received, brailsNow);
    swapped = swap.swapped;
    const usd = swap.usd;
    // The same 1% a deposit has always been allowed to fall short by (see onBrailsDeposit).
    if (usd < Number(w.amount_usdc) * 0.99) {
      throw new SwapError(`${orderId}: swap gave ${usd} USD for a ${w.amount_usdc} USDC withdrawal — needs review`, { review: true });
    }
    quote = await quoteToFit(Math.min(payUsd, usd), usd, w.fiat_currency, inst.country);
    sending = true;
    payout = await getBrailsClient().sendPayout({
      reference: orderId,
      targetMinor: quote.targetAmount,
      beneficiaryId,
      customerEmail,
      description: `Sendzz withdrawal ${orderId}`,
      quoteId: quote.quoteId,
    });
  } catch (err) {
    const httpStatus = (err as { status?: number }).status ?? 0;
    const message = (err as Error).message;

    if (err instanceof SwapError) {
      // Only our own wallets were touched, so the withdrawal is not failed. Brails merely
      // unavailable: held and tried again. Anything else: parked.
      // Our own side (key, IP whitelist, rate limit): held like any call of ours, until fixed.
      if ([401, 403, 429].includes(httpStatus)) return holdRetry(w.id, orderId, message, httpStatus);
      return err.review ? parkForReview(w.id, orderId, message, 'starting') : holdSwap(w.id, orderId, message, httpStatus);
    }
    const ours = [401, 403, 429].includes(httpStatus);
    const refused = httpStatus >= 400 && httpStatus < 500 && !ours;
    // Only Brails answering 5xx, or not answering in time, says the corridor is down; any other
    // error with no status is ours.
    const corridorDown = httpStatus >= 500 || (err as Error).name === 'TimeoutError';

    if (ours && claimFrom === 'retrying') return holdRetry(w.id, orderId, message, httpStatus);

    if (!refused && !sending) {
      // Nothing was sent: our side (bad key, IP not whitelisted, rate limit) or Brails had no
      // answer before the payout call. Release the claim and let the event run again; past
      // Brails' own retries, reconcileBrailsDeposits picks it up.
      // A reconcile retry stays on the backoff instead: released, it would leave this job and
      // depend on the deposit backstop, which only looks a week back.
      if (claimFrom === 'retrying') {
        return scheduleRetry(w.id, orderId, payUsd, `not started: ${message}`, httpStatus, corridorDown);
      }
      console.error(`[Brails] Payout for ${orderId} not started (${httpStatus || 'no response'}): ${message}. Will retry.`);
      await release();
      return { ok: false, note: `not started (${httpStatus || 'no response'}) — will retry`, retry: true };
    }
    if (refused && sending) {
      // Refused at the payout call itself. Usually nothing was paid — but a refusal of a repeated
      // call (a duplicate reference) can mean the payout already exists, and failing the
      // withdrawal then would refund money the beneficiary was also paid. So ask first.
      const existing = await getBrailsClient().findPayoutByReference(orderId).catch(() => undefined);
      if (existing === undefined) return scheduleRetry(w.id, orderId, payUsd, `refused (${message}) and could not be checked`, httpStatus, false);
      if (existing) {
        await recordExisting(w.id, existing);
        console.log(`[Brails] ${orderId}: payout ${existing.id} already exists — recorded instead of failing.`);
        return { ok: true, note: `payout ${existing.id} already exists` };
      }
    }
    if (refused && sending && swapped && /insufficient (usd |wallet )?(balance|funds)/i.test(message)) {
      // Swapped, yet the USD wallet is short: the credit has not landed yet, or came in under
      // the assumed 1:1. Held and tried again; parked if it does not clear.
      return holdSwap(w.id, orderId, message, httpStatus);
    }
    if (refused && sending && notReadyYet(message)) {
      // Refused because something on Brails' side was not set up yet, not because the payout
      // is wrong. The beneficiary is created a second before the payout and Brails confirms it
      // asynchronously (`beneficiary.status.success`, seconds later): on 12 November a payout
      // sent before that confirmation was refused with "transaction not properly initialized",
      // and failing it refunded a withdrawal that a minute later would have paid. Nothing was
      // sent, so it is retried on the usual schedule; out of attempts, it is refunded as before.
      return scheduleRetry(w.id, orderId, payUsd, `not ready at Brails: ${message}`, httpStatus, false);
    }
    if (refused) {
      // Brails refused it outright (below the corridor minimum, bad number, unsupported
      // network…): nothing was paid, so the withdrawal fails and the amount is owed back.
      return failUnpaid(w.id, orderId, `Brails rejected the payout: ${message}`);
    }
    // The payout call had no clear answer — on KES in November 2026, a 503 while the corridor
    // was down. Nothing was sent, and the same reference cannot pay twice, so try again later.
    return scheduleRetry(w.id, orderId, payUsd, message, httpStatus, corridorDown);
  }

  await updateBrailsMeta(w.id, (b) => ({
    ...omit(b, 'retryAt', 'corridorDownAt', 'lastPayoutError', 'checkOnly', 'needsReview'),
    payoutSentAt: new Date().toISOString(),
    payoutId: payout.id,
    payoutReference: payout.reference,
    payoutStatus: payout.status,
    quoteId: quote.quoteId,
    rate: quote.rate,
    targetMinor: quote.targetAmount,
  }));
  // What the bank will receive is decided here, by the quote just locked, not by the estimate
  // the order was created with: the receipt and history read these columns.
  const { error: figureError } = await supabaseAdmin
    .from('withdrawals')
    .update({
      fiat_amount: quote.targetAmount / 100,
      // The quote's rate, or worked out from its two sides; never blanked when absent.
      exchange_rate: Number(quote.rate) > 0 ? Number(quote.rate) : quote.targetAmount / quote.sourceAmount,
    })
    .eq('id', w.id);
  if (figureError) console.error(`[Brails] ${orderId}: could not record the paid amount:`, figureError.message);

  console.log(
    `[Brails] Payout ${payout.id} sent for ${orderId}: ${quote.sourceAmount / 100} USD → ` +
      `${quote.targetAmount / 100} ${w.fiat_currency} at ${quote.rate} to ${inst.country} ${inst.network} ` +
      `(${redactEmail(customerEmail)}), status ${payout.status}`,
  );
  return { ok: true, note: `payout ${payout.id} ${payout.status}` };
}

/** Brails gave no answer, a 5xx or a rate limit: nothing said, so the same step can be tried again. */
function unavailable(status: number): boolean {
  return status === 0 || status === 429 || status >= 500;
}

/**
 * A swap that did not complete. Only our own wallets were touched, so the withdrawal is held or
 * parked, never failed. `review` is
 * false only when Brails was merely unavailable (no answer, 5xx, rate limited).
 */
class SwapError extends Error {
  readonly status: number;
  readonly review: boolean;
  constructor(message: string, opts: { status?: number; review?: boolean } = {}) {
    super(message);
    this.name = 'SwapError';
    this.status = opts.status ?? 0;
    this.review = opts.review ?? true;
  }
}

/**
 * Swap what arrived from USDC into USD, once per withdrawal, and return the USD it gave.
 *
 * Since Brails' stablecoin wallet update (30 November 2026) deposits stay in the USDC wallet and
 * payouts can only be drawn from the USD wallet (Brails, 11 December 2026). Two calls, made in
 * the same step as the payout, so the user waits no longer than before. A deposit that arrived
 * as USD (`deposit_usd`) is not swapped; one whose kind was never recorded is asked of Brails.
 *
 * The wallet is shared, so a second swap would take USDC another withdrawal is waiting on. So
 * each step is recorded before it is taken, and a retry finalizes the quote it already has. A
 * refusal of that quote, even "expired", could follow a finalize that went through unanswered,
 * so it is parked for a person to check rather than replaced.
 *
 * The USD credited is what Brails states (cents or dollars, whichever lands within 50–101% of the
 * USDC), or 1:1 when it states nothing, since only the quote id is documented. A stated amount
 * neither can be is recorded (`swapStated`) and the withdrawal parked. Whether the USD is enough
 * is judged once, by the caller, against the withdrawal: the same 1% a USD deposit always had.
 */
async function swapToUsd(
  rowId: string,
  orderId: string,
  usdc: number,
  brails: BrailsMeta,
): Promise<{ usd: number; swapped: boolean }> {
  const client = getBrailsClient();
  const save = async (patch: BrailsMeta, step: string) => {
    const saved = await updateBrailsMeta(rowId, (b) => (b.payoutId === 'starting' ? { ...b, ...patch } : null));
    if (!saved) throw new SwapError(`${orderId}: could not record the swap (${step})`);
  };

  try {
    let action = typeof brails.depositAction === 'string' ? brails.depositAction : undefined;
    if (!action) {
      if (typeof brails.depositId !== 'string') throw new SwapError(`${orderId}: no deposit to tell USDC from USD`);
      action = (await client.getTransaction(brails.depositId)).action?.toLowerCase();
      if (!action) throw new SwapError(`${orderId}: deposit ${brails.depositId} does not say whether it is USDC or USD`);
      await save({ depositAction: action }, 'deposit kind');
    }
    if (action !== 'deposit_usdc') return { usd: usdc, swapped: false };

    const swapped = Number(brails.swappedUsd);
    if (swapped > 0) return { usd: swapped, swapped: true };
    if (brails.swapStated != null) throw new SwapError(`${orderId}: swap stated ${String(brails.swapStated)} USD`);

    const cents = Math.floor(usdc * 100 + 1e-9);
    /** Cents credited per Brails' statement; undefined when it states none. */
    const credited = async (stated: unknown): Promise<number | undefined> => {
      if (stated == null || stated === '') return undefined;
      const n = Number(stated);
      // Only which unit it is in: whether it is enough is judged once, against the withdrawal.
      const plausible = (c: number) => c >= cents * 0.5 && c <= cents * 1.01;
      if (plausible(n)) return n;
      if (plausible(Math.round(n * 100))) return Math.round(n * 100);
      await save({ swapStated: String(stated) }, 'stated amount');
      throw new SwapError(`${orderId}: swap of ${cents}¢ USDC stated ${String(stated)} USD`);
    };

    const storedQuote = typeof brails.swapQuoteId === 'string' ? brails.swapQuoteId : null;
    let quotedCents = Number(brails.swapQuoteCents) || undefined;
    let done: BrailsSwapQuote | null = null;

    if (storedQuote) {
      const quoteId = storedQuote;
      try {
        done = await client.finalizeSwap(quoteId);
      } catch (err) {
        const message = (err as Error).message;
        if (/already (been )?(finali[sz]ed|completed|processed)/i.test(message)) done = { id: quoteId };
        else {
          const status = (err as { status?: number }).status ?? 0;
          // No clear answer: try the same quote again later. Any refusal, "expired" too, may
          // follow a finalize that went through unanswered, so a person checks before a second.
          if (unavailable(status)) throw err;
          throw new SwapError(`swap quote ${quoteId} refused (${message}); check on Brails whether it settled`, { status });
        }
      }
    }
    if (!done) {
      // Counted before the call: one that times out after Brails made the quote leaves its
      // reference taken, so the next try needs its own.
      const tries = Number(brails.swapTries ?? 0);
      await save({ swapTries: tries + 1 }, 'try');
      const quote = await client.initializeSwap({ cents, reference: tries ? `${orderId}-swap-${tries}` : `${orderId}-swap` });
      quotedCents = await credited(quote.targetAmount);
      await save({ swapQuoteId: quote.id, swapQuoteCents: quotedCents }, 'quote');
      done = await client.finalizeSwap(quote.id);
    }

    const usd = ((await credited(done.targetAmount)) ?? quotedCents ?? cents) / 100;
    // Holds spent waiting on the swap do not count against waiting for its credit.
    await save({ swappedUsd: usd, swappedAt: new Date().toISOString(), swapHolds: 0 }, 'result');
    // The whole answer, until Brails documents what a swap returns.
    console.log(`[Brails] ${orderId}: swapped ${cents / 100} USDC to ${usd} USD. Brails said: ${JSON.stringify(done)}`);
    return { usd, swapped: true };
  } catch (err) {
    if (err instanceof SwapError) throw err;
    const status = (err as { status?: number }).status ?? 0;
    throw new SwapError(`USDC to USD swap failed: ${(err as Error).message}`, { status, review: !unavailable(status) });
  }
}

/**
 * Record a payout Brails already has under our reference, so it is followed to the end. One
 * it is actually making also says the corridor is up; one only `initiated` says nothing yet.
 */
function recordExisting(rowId: string, existing: BrailsTransaction) {
  const moving = existing.status?.toLowerCase() !== 'initiated';
  return updateBrailsMeta(rowId, (b) => ({
    ...omit(b, 'retryAt', 'checkOnly', 'needsReview', ...(moving ? ['corridorDownAt'] : [])),
    ...(moving ? { payoutSentAt: new Date().toISOString() } : {}),
    payoutId: existing.id,
    payoutReference: existing.reference,
    payoutStatus: existing.status,
  }));
}

/**
 * A payout call with no clear answer, with the claim still held: schedule the next attempt, or,
 * out of attempts, settle it on what Brails says it has.
 *
 * A 5xx or a timeout also marks the corridor down (`corridorDownAt`), which routes new
 * withdrawals in that currency to another provider for a while (lib/ramp/brails-corridor.ts).
 */
async function scheduleRetry(
  rowId: string,
  orderId: string,
  payUsd: number,
  reason: string,
  httpStatus: number,
  corridorDown: boolean,
): Promise<Outcome> {
  const now = Date.now();
  let attempt = 0;
  let outOfAttempts = false;
  const scheduled = await updateBrailsMeta(rowId, (b) => {
    if (b.payoutId !== 'starting') return null;
    attempt = Number(b.payoutAttempts ?? 0) + 1;
    outOfAttempts = attempt > PAYOUT_RETRY_MINUTES.length;
    if (outOfAttempts) return null;
    return {
      ...b,
      payoutId: 'retrying',
      payoutAttempts: attempt,
      retryAt: new Date(now + PAYOUT_RETRY_MINUTES[attempt - 1] * 60_000).toISOString(),
      lastPayoutError: `${httpStatus || 'no response'}: ${reason}`,
      ...(corridorDown ? { corridorDownAt: new Date(now).toISOString() } : {}),
    };
  });
  if (scheduled) {
    console.error(
      `[Brails] Payout of ${payUsd} USD for ${orderId} had no clear answer (${httpStatus || 'no response'}: ${reason}). ` +
        `Retry ${attempt} of ${PAYOUT_RETRY_MINUTES.length} in ${PAYOUT_RETRY_MINUTES[attempt - 1]} min.`,
    );
    return { ok: false, note: `payout unconfirmed — retry ${attempt} scheduled`, retry: false };
  }
  if (!outOfAttempts) return { ok: true, note: 'payout claim moved on' };
  return settleOnLookup(rowId, orderId, reason);
}

/**
 * Our own side failed (bad key, IP not whitelisted, rate limited), on a payout retry or on a
 * swap: nothing about the corridor or the payout, so it uses up no attempt — counting it would
 * end in failing a withdrawal that could be paid. Tried again in five minutes; a key or IP
 * problem is flagged, since it will not clear on its own.
 */
async function holdRetry(rowId: string, orderId: string, reason: string, httpStatus: number): Promise<Outcome> {
  await updateBrailsMeta(rowId, (b) =>
    b.payoutId === 'starting'
      ? {
          ...b,
          payoutId: 'retrying',
          retryAt: new Date(Date.now() + 5 * 60_000).toISOString(),
          lastPayoutError: `${httpStatus || 'no response'}: ${reason}`,
          ...(httpStatus === 429 ? {} : { needsReview: true }),
        }
      : null,
  );
  console.error(`[Brails] Payout for ${orderId} held (${httpStatus || 'no response'}: ${reason}). Trying again in 5 min.`);
  return { ok: false, note: `held (${httpStatus || 'no response'}) — will retry`, retry: false };
}

/** Swap holds before a withdrawal is parked: half an hour at five minutes each. */
const MAX_SWAP_HOLDS = 6;

/**
 * Held because the swap, or the USD it should have credited, is not there yet. Uses up no payout
 * attempt, but is counted (`swapHolds`): past MAX_SWAP_HOLDS it is parked for an admin rather
 * than retried for ever with nobody told.
 */
async function holdSwap(rowId: string, orderId: string, reason: string, httpStatus: number): Promise<Outcome> {
  let holds = 0;
  const held = await updateBrailsMeta(rowId, (b) => {
    if (b.payoutId !== 'starting') return null;
    holds = Number(b.swapHolds ?? 0) + 1;
    if (holds > MAX_SWAP_HOLDS) return null;
    return {
      ...b,
      payoutId: 'retrying',
      retryAt: new Date(Date.now() + 5 * 60_000).toISOString(),
      lastPayoutError: `${httpStatus || 'no response'}: ${reason}`,
      swapHolds: holds,
    };
  });
  if (held) {
    console.error(`[Brails] Payout for ${orderId} waits on its swap (${httpStatus || 'no response'}: ${reason}). Hold ${holds} of ${MAX_SWAP_HOLDS}.`);
    return { ok: false, note: `swap held (${holds}) — will retry`, retry: false };
  }
  if (holds > MAX_SWAP_HOLDS) return parkForReview(rowId, orderId, `swap still failing after ${MAX_SWAP_HOLDS} tries: ${reason}`, 'starting');
  return { ok: true, note: 'payout claim moved on' };
}

/**
 * Out of attempts, with the claim held: settle on what Brails has. Any payout under our
 * reference, even one only `initiated`, is followed to the end, since Brails can still move it
 * on and refunding it then would pay twice. Only none at all is refunded.
 *
 * If Brails cannot be asked, the row is left to be asked again in 15 minutes (`checkOnly`), with
 * no further payout attempt, and flagged for review.
 */
async function settleOnLookup(rowId: string, orderId: string, reason: string): Promise<Outcome> {
  const existing = await getBrailsClient().findPayoutByReference(orderId).catch(() => undefined);
  if (existing === undefined) {
    await updateBrailsMeta(rowId, (b) =>
      b.payoutId === 'starting'
        ? { ...b, payoutId: 'retrying', retryAt: new Date(Date.now() + 15 * 60_000).toISOString(), checkOnly: true, needsReview: true }
        : null,
    );
    console.error(`[Brails] ${orderId}: out of payout attempts and Brails could not be asked about it. Asking again in 15 min.`);
    return { ok: false, note: 'out of attempts, payout unknown', retry: false };
  }
  if (existing) {
    await recordExisting(rowId, existing);
    console.log(`[Brails] ${orderId}: payout ${existing.id} found after retries (${existing.status}) — following it.`);
    return { ok: true, note: `payout ${existing.id} found` };
  }
  console.error(`[Brails] ${orderId}: payout never went through after ${PAYOUT_RETRY_MINUTES.length + 1} attempts — refund owed.`);
  return failUnpaid(rowId, orderId, `Brails could not make the payout: ${reason}`);
}

/**
 * The backstop for payouts with no final answer, run by the reconcile cron.
 *
 * - `retrying`, and due: try the payout again, or only ask Brails about it once attempts are
 *   used up (`checkOnly`).
 * - `starting` for over 10 minutes: the process stopped mid-call, so try again. Only a claim
 *   with a start time, which this code writes; one without predates retries, and may have been
 *   paid by hand since, so it is listed for review instead of paid.
 * - a payout Brails has, with no final webhook after 15 minutes: ask Brails for its status and
 *   settle it. Still in flight after a day is listed for review.
 *
 * `stopAt` is checked between rows. One row can still run past it, by as many Brails calls as a
 * payout takes; a row cut off mid-call comes back as a stale claim.
 */
export async function reconcileBrailsPayouts(
  stopAt = Date.now() + 60_000,
): Promise<{ retried: number; settled: number; review: string[] }> {
  const now = Date.now();
  const base = () =>
    supabaseAdmin
      .from('withdrawals')
      .select('id, user_id, status, provider_order_id, amount_usdc, fiat_currency, institution_code, pending_beneficiary, provider_metadata, created_at')
      .eq('provider', 'brails')
      .eq('status', 'processing');
  // Each kind in a query of its own, only rows that have work due, oldest first and with no age
  // limit: a payout still owed an answer must never age out of the only job that gives one, or
  // be crowded out by rows that have nothing to do yet.
  const [{ data: due }, { data: stale }, { data: legacy }, { data: inFlight }] = await Promise.all([
    base()
      .eq('provider_metadata->brails->>payoutId', 'retrying')
      .lte('provider_metadata->brails->>retryAt', new Date(now).toISOString())
      .order('created_at')
      .limit(50),
    base()
      .eq('provider_metadata->brails->>payoutId', 'starting')
      .lt('provider_metadata->brails->>payoutStartedAt', new Date(now - STALE_START_MS).toISOString())
      .order('created_at')
      .limit(50),
    // Claims from before retries existed: listed for review, never paid.
    base().eq('provider_metadata->brails->>payoutId', 'starting').is('provider_metadata->brails->>payoutStartedAt', null).limit(50),
    base()
      .not('provider_metadata->brails->>payoutId', 'is', null)
      .not('provider_metadata->brails->>payoutId', 'in', '(retrying,starting,rejected,manual)')
      .is('provider_metadata->brails->>settledAs', null)
      .lt('created_at', new Date(now - 15 * 60_000).toISOString())
      .order('created_at')
      .limit(50),
  ]);
  const seen = new Set<string>();
  const rows = [...(due ?? []), ...(stale ?? []), ...(legacy ?? []), ...(inFlight ?? [])].filter(
    (r) => !seen.has(r.id) && seen.add(r.id),
  );

  let retried = 0;
  let settled = 0;
  const review: string[] = [];
  for (const w of rows) {
    const orderId = w.provider_order_id;
    if (!orderId) continue;
    const b = brailsOf(w);
    // Listed whether or not there is time to work on them, so the review list is complete.
    if (b.payoutId === 'starting' && !b.payoutStartedAt) {
      review.push(orderId);
      continue;
    }
    if (b.needsReview) review.push(orderId);
    if (Date.now() > stopAt) continue;
    const received = Number(b.receivedUsd);
    try {
      if (b.payoutId === 'retrying' || b.payoutId === 'starting') {
        // A stale claim is reopened as a retry due now, so that if this attempt goes nowhere
        // the row is still due next run rather than lost between the queries.
        if (b.payoutId === 'starting') {
          const reopened = await updateBrailsMeta(w.id, (cur) =>
            cur.payoutId === 'starting' && cur.payoutStartedAt === b.payoutStartedAt
              ? { ...cur, payoutId: 'retrying', retryAt: new Date(now).toISOString() }
              : null,
          );
          if (!reopened) continue;
        }
        let outcome: Outcome;
        if (b.checkOnly) {
          const claimed = await updateBrailsMeta(w.id, (cur) => (cur.payoutId === 'retrying' ? { ...cur, payoutId: 'starting' } : null));
          if (!claimed) continue;
          outcome = await settleOnLookup(w.id, orderId, String(b.lastPayoutError ?? 'no answer'));
        } else {
          outcome = await attemptPayout(w, orderId, received, 'retrying');
        }
        retried++;
        console.log(`[Reconcile Brails] ${orderId}: ${outcome.note}`);
      } else if (b.payoutId) {
        const tx = await getBrailsClient().getTransaction(b.payoutId);
        const status = tx.status?.toLowerCase() ?? '';
        if (!status || ['initiated', 'pending', 'processing'].includes(status)) {
          if (now - Date.parse(w.created_at) > 24 * 60 * 60_000) review.push(orderId);
          continue;
        }
        const outcome = await onBrailsPayout({ id: b.payoutId, reference: orderId }, status === 'success');
        if (outcome.ok) settled++;
        console.log(`[Reconcile Brails] ${orderId}: ${outcome.note}`);
      }
    } catch (e) {
      console.error(`[Reconcile Brails] ${orderId}:`, e instanceof Error ? e.message : e);
    }
  }
  if (Date.now() > stopAt) console.warn(`[Reconcile Brails] Out of time with payouts left to check; the next run picks them up.`);
  if (review.length) {
    console.error(`[Reconcile Brails] ⚠ ${review.length} PAYOUT(S) NEED REVIEW — no answer from Brails: ${review.join(', ')}`);
  }
  return { retried, settled, review };
}

/** How long an order may wait for its deposit before it is closed, if the chain shows none. */
const UNFUNDED_CLOSE_AFTER_MS = 48 * 60 * 60_000;

/**
 * Close withdrawals that were never funded: no transaction hash two days after the order means
 * failed, with nothing owed (no hash, so `finalize_withdrawal_failed` records no refund), and the
 * user told their funds are still in their wallet. Most such orders were abandoned and placed
 * again.
 *
 * The one exception is money we can see. Saving the hash can fail after the transfer went
 * through, so the chain is asked for USDC sent to the order's deposit address since the order,
 * not already matched to another withdrawal. Failing one of those would record nothing owed
 * while we hold the user's money: it is recorded as the order's deposit when it plainly is one
 * (see below), and listed for review otherwise.
 *
 * Two days, not one: an EVM UserOperation can be held for up to a day (pendingSends.ts).
 */
export async function closeUnfundedBrailsWithdrawals(
  stopAt = Date.now() + 20_000,
): Promise<{ closed: string[]; matched: string[]; review: string[]; deferred: string[] }> {
  const { data: rows } = await supabaseAdmin
    .from('withdrawals')
    .select('id, provider_order_id, amount_usdc, created_at, provider_metadata')
    .eq('provider', 'brails')
    .eq('status', 'processing')
    .is('tx_hash', null)
    .is('provider_metadata->brails->>payoutId', null)
    // Rows already listed for review are an admin's now; re-reading them every run would let
    // them crowd out newer orders that still need closing.
    .is('provider_metadata->brails->>unfundedReviewAt', null)
    .lt('created_at', new Date(Date.now() - UNFUNDED_CLOSE_AFTER_MS).toISOString())
    .order('created_at')
    .limit(20);

  const { usdcTransfersTo } = await import('@/lib/web3/deposit-scanner');
  const closed: string[] = [];
  const matched: string[] = [];
  const review: string[] = [];
  const deferred: string[] = [];
  const toReview = async (id: string, orderId: string) => {
    review.push(orderId);
    await updateBrailsMeta(id, (b) => ({ ...b, unfundedReviewAt: new Date().toISOString() }));
  };
  for (const w of rows ?? []) {
    const orderId = w.provider_order_id;
    if (!orderId) continue;
    if (Date.now() > stopAt) {
      deferred.push(orderId);
      continue;
    }
    const meta = (w.provider_metadata ?? {}) as { network?: string; deposit_address?: string };
    const chain = (meta.network ?? '').toLowerCase();
    try {
      // A chain that cannot be checked from here (no Alchemy, or no address) counts as nothing
      // sent, as any order with no hash two days on does. An Alchemy error throws: tried next run.
      const transfers = (meta.deposit_address ? await usdcTransfersTo(chain, meta.deposit_address) : null) ?? [];
      const since = Date.parse(w.created_at);
      const after = transfers.filter((t) => {
        const at = Date.parse(t.metadata?.blockTimestamp ?? '');
        return !Number.isFinite(at) || at >= since;
      });
      // Deposits to this address that already belong to another withdrawal are not this one's.
      // Compared without case, from both the hashes and every withdrawal on this address, so a
      // hash stored in another case is still seen as taken. A lookup that fails decides nothing.
      const hashes = after.map((t) => t.hash).filter(Boolean);
      const variants = [...new Set(hashes.flatMap((h) => [h, h.toLowerCase()]))];
      const [byHash, byAddress] = hashes.length
        ? await Promise.all([
            supabaseAdmin.from('withdrawals').select('tx_hash').in('tx_hash', variants),
            supabaseAdmin
              .from('withdrawals')
              .select('tx_hash')
              .eq('provider_metadata->>deposit_address', meta.deposit_address!)
              .not('tx_hash', 'is', null),
          ])
        : [{ data: [], error: null }, { data: [], error: null }];
      if (byHash.error || byAddress.error) throw new Error((byHash.error ?? byAddress.error)!.message);
      const taken = new Set([...(byHash.data ?? []), ...(byAddress.data ?? [])].map((r) => r.tx_hash?.toLowerCase()));
      const unmatched = after.filter((t) => !taken.has(t.hash.toLowerCase()));
      // One transfer of at least the order's amount within a day of it is this order's deposit
      // with its hash never saved. Recording it hands the row to the deposit backstop and the
      // uncredited-deposit alert, which email the admins; anything less clear-cut is left alone.
      const own = unmatched.filter(
        (t) => (t.value ?? 0) + 1e-6 >= Number(w.amount_usdc) && Date.parse(t.metadata?.blockTimestamp ?? '') - since < 24 * 60 * 60_000,
      );
      if (unmatched.length === 1 && own.length === 1) {
        const { data: saved } = await supabaseAdmin
          .from('withdrawals')
          .update({ tx_hash: own[0].hash })
          .eq('id', w.id)
          .is('tx_hash', null)
          .select('id');
        if (saved?.length) {
          console.error(`[Reconcile Brails] ⚠ ${orderId}: its deposit ${own[0].hash} was never recorded; recorded it now.`);
          matched.push(orderId);
          continue;
        }
      }
      if (unmatched.length) {
        console.error(
          `[Reconcile Brails] ⚠ ${orderId}: no hash recorded, but USDC reached its deposit address since the ` +
            `order (${unmatched.map((t) => t.hash).join(', ')}). Left open: match it by hand.`,
        );
        await toReview(w.id, orderId);
        continue;
      }

      const { error } = await supabaseAdmin.rpc('finalize_withdrawal_failed', {
        p_paycrest_order_id: orderId,
        p_reason: 'No deposit arrived within two days; nothing was sent',
      });
      if (error) {
        console.error(`[Reconcile Brails] ${orderId}: could not close the unfunded order, tried next run: ${error.message}`);
        continue;
      }
      await updateBrailsMeta(w.id, (b) => ({ ...b, payoutId: 'rejected', closedUnfundedAt: new Date().toISOString() }));
      await triggerWithdrawalNotifications(orderId, 'failed');
      await releaseBenefitsForOrder(orderId);
      closed.push(orderId);
    } catch (e) {
      console.error(`[Reconcile Brails] ${orderId}: unfunded check failed, tried next run:`, e instanceof Error ? e.message : e);
    }
  }
  if (closed.length) console.log(`[Reconcile Brails] closed ${closed.length} unfunded withdrawal(s): ${closed.join(', ')}`);
  if (review.length) {
    console.warn(
      `[Reconcile Brails] ${review.length} withdrawal(s) with no transaction two days on could not be closed ` +
        `automatically — check their deposit addresses at Brails: ${review.join(', ')}. Not listed again.`,
    );
  }
  if (matched.length) console.log(`[Reconcile Brails] recovered the deposit of ${matched.length} withdrawal(s): ${matched.join(', ')}`);
  if (deferred.length) console.log(`[Reconcile Brails] out of time; ${deferred.length} unfunded withdrawal(s) left for the next run.`);
  return { closed, matched, review, deferred };
}

/** How long a sent deposit may go uncredited, from our first sighting, before an admin is told. */
const UNCREDITED_AFTER_MS = 60 * 60_000;
/** Orders younger than this are not looked at: Brails credits in minutes. */
const FIRST_LOOK_AFTER_MS = 10 * 60_000;
/** The same, for a deposit Brails credited but that never became a payout, or is still settling. */
const UNMATCHED_AFTER_MS = 6 * 60 * 60_000;
/** How far back reconcileBrailsDeposits looks for a credited deposit to match. */
const RECONCILE_WINDOW_MS = 7 * 24 * 60 * 60_000;
/** How often the scan runs. Rows already emailed about are filtered out before any network call. */
const SCAN_EVERY_MS = 10 * 60_000;
const FAILED_DEPOSIT = new Set(['failed', 'rejected', 'reversed', 'cancelled', 'canceled']);

/**
 * What a Stellar payment Brails never credited carried, so the alert says whose mistake it is
 * before anyone writes to Brails: Brails tells Stellar customers apart by memo alone.
 */
export function uncreditedFinding(
  chain: string,
  expectedMemo: string | undefined,
  onLedger: Awaited<ReturnType<typeof ledgerTransaction>> | null,
): Exclude<UncreditedFinding, 'credited'> {
  if (chain !== 'stellar' || !onLedger || onLedger.state === 'unknown') return 'unchecked';
  if (onLedger.state !== 'success') return 'not_on_ledger';
  const memo = onLedger.memoType === 'none' ? undefined : onLedger.memo;
  if (!memo) return 'no_memo';
  // Nothing recorded to compare with: say nothing about whose memo it was.
  if (!expectedMemo) return 'unchecked';
  return onLedger.memoType === 'text' && memo === expectedMemo ? 'memo_ok' : 'wrong_memo';
}

/**
 * Email the admins, once per withdrawal, about USDC sent to Brails that never became a payout:
 * not credited an hour after we first saw it missing, or credited or still settling at Brails
 * six hours after. Without it nothing on our side says the money is held: the withdrawal just
 * stays at processing.
 *
 * The clock starts at our first sighting (`brails-uncredited-seen:<id>`), not at the order: a
 * user can send well after placing it, and an alert fired minutes after sending would be wrong
 * and, being the only one, never corrected. Withdrawals still on the payout retry schedule are
 * left to it; telling an admin to pay one by hand while it retries could pay it twice.
 *
 * "Once" is claimed before sending (`brails-uncredited:<id>`) and given back if the email did
 * not go out, so a failed send is tried again and a delivered one is never repeated.
 */
export async function alertUncreditedBrailsDeposits(stopAt = Date.now() + 20_000): Promise<string[]> {
  if (Date.now() > stopAt) return [];
  const { claimAlertSlot } = await import('@/lib/ops/alert-cooldown');
  if (!(await claimAlertSlot('brails-uncredited-scan', SCAN_EVERY_MS))) return [];
  await resendParkedAlerts(stopAt);

  const now = Date.now();
  const { data: rows } = await supabaseAdmin
    .from('withdrawals')
    .select('id, user_id, provider_order_id, amount_usdc, fiat_currency, tx_hash, created_at, provider_metadata')
    .eq('provider', 'brails')
    .eq('status', 'processing')
    .not('tx_hash', 'is', null)
    .is('provider_metadata->brails->>payoutId', null)
    .lt('created_at', new Date(now - FIRST_LOOK_AFTER_MS).toISOString())
    // Newest first: rows already emailed about and left open cannot hide a new one. Capped so
    // both lookups below fit in one URL.
    .order('created_at', { ascending: false })
    .limit(50);
  if (!rows?.length) return [];

  const sentKey = (id: string) => `${STUCK_ALERT_PREFIX}${id}`;
  const seenKey = (id: string) => `brails-uncredited-seen:${id}`;
  const { data: logged } = await supabaseAdmin
    .from('ops_alert_log')
    .select('key, last_sent_at')
    .in('key', rows.flatMap((w) => [sentKey(w.id), seenKey(w.id)]));
  const log = new Map((logged ?? []).map((r) => [r.key, Date.parse(r.last_sent_at)]));

  const { isPlaceholderHash } = await import('@/lib/explorers');
  const { sendUncreditedDepositAlert } = await import('@/lib/email/admin-alerts');
  const alerted: string[] = [];
  for (const w of rows) {
    if (Date.now() > stopAt) break;
    const hash = w.tx_hash!;
    if (log.has(sentKey(w.id)) || isPlaceholderHash(hash)) continue;
    const meta = (w.provider_metadata ?? {}) as {
      network?: string;
      deposit_address?: string;
      deposit_memo?: string;
      brails?: { retryAt?: string; corridorDownAt?: string; needsReview?: boolean; parked?: string };
    };
    const orderId = w.provider_order_id ?? w.id;
    // Parked: its own email (alertParked, resendParkedAlerts), never this one.
    if (meta.brails?.parked) continue;
    // On the retry schedule, or already listed for review by reconcileBrailsPayouts.
    if (meta.brails?.retryAt || meta.brails?.corridorDownAt || meta.brails?.needsReview) continue;
    try {
      // `undefined` when Brails could not be asked: nothing is known, so nothing is said.
      const deposits = await getBrailsClient().findDepositsByHash(hash).catch(() => undefined);
      if (deposits === undefined) continue;
      const credited = deposits.some((d) => d.status?.toLowerCase() === 'success');
      const settling = deposits.some((d) => !FAILED_DEPOSIT.has(d.status?.toLowerCase() ?? '') && d.status?.toLowerCase() !== 'success');

      const seenAt = log.get(seenKey(w.id));
      if (seenAt === undefined) {
        await supabaseAdmin.from('ops_alert_log').insert({ key: seenKey(w.id), last_sent_at: new Date(now).toISOString() });
        continue;
      }
      // Credited or still settling: give reconcileBrailsDeposits and Brails longer.
      if (now - seenAt < (credited || settling ? UNMATCHED_AFTER_MS : UNCREDITED_AFTER_MS)) continue;

      const chain = (meta.network ?? '').toLowerCase();
      const onLedger = chain === 'stellar' ? await ledgerTransaction(hash) : null;
      const finding: UncreditedFinding = credited
        ? 'credited'
        : settling
          ? 'settling'
          : uncreditedFinding(chain, meta.deposit_memo, onLedger);

      // Claimed before sending, so two runs or a failed write afterwards cannot email twice.
      // ON CONFLICT DO NOTHING: already claimed comes back as no row, not as a logged Postgres
      // error on every scan (see lib/ops/alert-cooldown).
      const { data: claimed, error: claimError } = await supabaseAdmin
        .from('ops_alert_log')
        .upsert({ key: sentKey(w.id), last_sent_at: new Date().toISOString() }, { onConflict: 'key', ignoreDuplicates: true })
        .select('key');
      if (claimError) {
        console.error(`[Reconcile Brails] ${orderId}: could not claim the alert:`, claimError.message);
        continue;
      }
      if (!claimed?.length) continue;

      const { data: user } = await supabaseAdmin.from('users').select('email').eq('id', w.user_id).maybeSingle();
      console.error(`[Reconcile Brails] ⚠ ${orderId}: ${w.amount_usdc} USDC sent (${hash}), no payout at Brails: ${finding}.`);
      const delivered = await sendUncreditedDepositAlert({
        orderId,
        userEmail: user?.email ?? null,
        amountUsdc: Number(w.amount_usdc ?? 0),
        fiatCurrency: w.fiat_currency ?? null,
        chain: chain || 'unknown',
        txHash: hash,
        depositAddress: meta.deposit_address ?? null,
        expectedMemo: meta.deposit_memo ?? null,
        memoOnLedger: onLedger && 'memo' in onLedger ? onLedger.memo ?? null : null,
        finding,
        createdAt: w.created_at,
      });
      if (!delivered) {
        // Given back, so the next scan tries again.
        await supabaseAdmin.from('ops_alert_log').delete().eq('key', sentKey(w.id));
        continue;
      }
      // Kept on the row for the admin page's "Stuck at provider" list, which decides from it
      // whether failing the withdrawal owes the user anything (not when it never hit the ledger).
      await updateBrailsMeta(w.id, (b) => ({ ...b, uncreditedFinding: finding }));
      alerted.push(orderId);
    } catch (e) {
      console.error(`[Reconcile Brails] ${orderId}: uncredited check failed:`, e instanceof Error ? e.message : e);
    }
  }
  return alerted;
}

/**
 * The backstop for a deposit whose webhook found no withdrawal.
 *
 * The browser saves the transaction hash after the transfer confirms, so the deposit webhook can
 * arrive first, and Brails' three retries come within minutes. Any Brails withdrawal still
 * waiting with a hash but no payout is looked up on Brails by that hash and, if the deposit is
 * there, run through `onBrailsDeposit` exactly as the webhook would have.
 */
export async function reconcileBrailsDeposits(stopAt = Date.now() + 60_000): Promise<{ checked: number; started: number }> {
  const now = Date.now();
  const { data: waiting } = await supabaseAdmin
    .from('withdrawals')
    .select('id, tx_hash, provider_order_id')
    .eq('provider', 'brails')
    .eq('status', 'processing')
    .not('tx_hash', 'is', null)
    .is('provider_metadata->brails->>payoutId', null)
    .is('provider_metadata->brails->>parked', null)
    .lt('created_at', new Date(now - 5 * 60_000).toISOString())
    // A week, not a day: a deposit matched late is still a payout, where unmatched it sits at
    // Brails with nothing to tell anyone it is there. Newest first, so hashes that will never
    // match (sent to the wrong place) cannot hold back a fresh deposit whose webhook was missed.
    .gt('created_at', new Date(now - RECONCILE_WINDOW_MS).toISOString())
    .order('created_at', { ascending: false })
    .limit(20);

  let started = 0;
  for (const w of waiting ?? []) {
    if (Date.now() > stopAt) break;
    try {
      const deposit = await getBrailsClient().findDepositByHash(w.tx_hash!);
      if (!deposit) continue;
      // Brails' transaction record carries no hash; the one it was found by is the one to match.
      const outcome = await onBrailsDeposit({ id: deposit.id, action: deposit.action, hash: w.tx_hash! });
      if (outcome.ok) started++;
      console.log(`[Reconcile Brails] ${w.provider_order_id}: ${outcome.note}`);
    } catch (e) {
      console.error(`[Reconcile Brails] ${w.provider_order_id}:`, e instanceof Error ? e.message : e);
    }
  }
  return { checked: waiting?.length ?? 0, started };
}

/**
 * The biggest payout `usd` can fund, as a locked quote.
 *
 * Brails quotes by what the RECIPIENT gets (in minor units of the payout currency) and answers
 * with what it costs in US cents, plus its own flat `fee` where the corridor has one (Tanzania,
 * Zambia: 200¢ on top). So guess the target from the live rate, and if the quote's cost is over
 * `usd`, or its cost plus fee is over what actually arrived, scale it down once and re-quote. The
 * fee is covered by the corridor fee the user sent on top (`providerFee`), never by the
 * recipient's amount or our wallet. A quote is good for 90 seconds, which is why it is taken
 * here, at payout time.
 */
async function quoteToFit(usd: number, receivedUsd: number, currency: string, country: string): Promise<BrailsQuote> {
  const cents = (v: number) => Math.floor(v * 100 + 1e-9);
  const budgetFor = (q: BrailsQuote) => Math.min(cents(usd), cents(receivedUsd) - (Number(q.fee) || 0));
  const { sellRate } = await getBrailsClient().getPayoutRate(currency);
  let target = Math.floor(usd * Number(sellRate) * 100);
  let quote = await getBrailsClient().createPayoutQuote({ targetCurrency: currency, targetMinor: target, country });
  if (quote.sourceAmount > budgetFor(quote)) {
    target = Math.floor((target * budgetFor(quote)) / quote.sourceAmount);
    quote = await getBrailsClient().createPayoutQuote({ targetCurrency: currency, targetMinor: target, country });
    if (quote.sourceAmount > budgetFor(quote)) {
      throw Object.assign(
        new Error(`quote needs ${quote.sourceAmount}¢ + ${quote.fee}¢ fee, only ${cents(receivedUsd)}¢ received`),
        { status: 422 },
      );
    }
  }
  return quote;
}

/** A payout finished: settle the withdrawal it belongs to. */
export async function onBrailsPayout(data: BrailsEventData, succeeded: boolean): Promise<Outcome> {
  if (!data.id) return { ok: false, note: 'payout event without a transaction id', retry: false };

  const tx = await getBrailsClient().getTransaction(data.id);
  const status = tx.status?.toLowerCase() ?? '';
  // A failure is any final state but success — FAILED, EXPIRED, or a reversal — so a refund is
  // never missed over the word Brails used. Still in flight means ask again later.
  const inFlight = ['initiated', 'pending', 'processing'].includes(status);
  if (succeeded ? status !== 'success' : inFlight || status === 'success' || !status) {
    return { ok: false, note: `payout ${data.id} is ${tx.status}, event said ${succeeded ? 'success' : 'failed'}`, retry: true };
  }

  // By the payout id we stored, or by our order reference, which Brails echoes back — the
  // second catches a payout that was not started by onBrailsDeposit (e.g. sent by hand).
  const select = 'id, status, provider_order_id, provider_metadata';
  const byId = await supabaseAdmin
    .from('withdrawals')
    .select(select)
    .eq('provider', 'brails')
    .eq('provider_metadata->brails->>payoutId', data.id)
    .maybeSingle();
  const w =
    byId.data ??
    (data.reference
      ? (await supabaseAdmin.from('withdrawals').select(select).eq('provider', 'brails').eq('provider_order_id', data.reference).maybeSingle()).data
      : null);
  if (!w?.provider_order_id) return { ok: false, note: `no withdrawal for payout ${data.id}`, retry: true };
  if (w.status !== 'processing') return { ok: true, note: `withdrawal already ${w.status}` };

  // Claim the settlement, so a second delivery of this event cannot send a second receipt.
  const settledAs = succeeded ? 'success' : 'failed';
  const claimed = await updateBrailsMeta(w.id, (b) =>
    b.settledAs ? null : { ...b, settledAs, payoutStatus: succeeded ? 'SUCCESS' : 'FAILED' },
  );
  if (!claimed) return { ok: true, note: 'payout already being settled' };
  // An unrecorded outcome must stay retryable, so a failed finalise gives the claim back.
  const unsettle = () => updateBrailsMeta(w.id, (b) => without(b, 'settledAs', settledAs));

  const orderId = w.provider_order_id;
  if (succeeded) {
    const { error } = await supabaseAdmin.rpc('finalize_withdrawal_success', { p_paycrest_order_id: orderId });
    if (error) {
      await unsettle();
      return { ok: false, note: error.message, retry: true };
    }
    await triggerWithdrawalNotifications(orderId, 'completed');
    await accrueReferralEarning({ providerOrderId: orderId });
    return { ok: true, note: `withdrawal ${orderId} completed` };
  }

  // The USD is back in our Brails wallet; the debt is recorded so it is refunded, not lost.
  const { error } = await supabaseAdmin.rpc('finalize_withdrawal_failed', {
    p_paycrest_order_id: orderId,
    p_reason: 'Brails could not complete the payout',
  });
  if (error) {
    await unsettle();
    return { ok: false, note: error.message, retry: true };
  }
  await triggerWithdrawalNotifications(orderId, 'failed');
  await voidReferralEarning({ providerOrderId: orderId });
  await releaseBenefitsForOrder(orderId);
  return { ok: true, note: `withdrawal ${orderId} failed` };
}
