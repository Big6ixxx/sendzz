import 'server-only';

/**
 * Withdrawals stuck at the provider: the user's USDC reached Brails but no payout followed, so
 * the reconcile job emailed the admins (`sendUncreditedDepositAlert`, key `brails-uncredited:<id>`).
 *
 * Such a withdrawal is still `processing` and owes nothing on paper, so it appears on no admin
 * list; it used to take a script to close. These are the two ways to close one:
 *
 *   completeStuckWithdrawal — an admin paid the recipient on the provider's dashboard.
 *   failStuckWithdrawal     — it will not be paid: fail it, which records the USDC as owed and
 *                             moves it to the refunds list. No "refund owed" email to the admins:
 *                             one of them just did it.
 */
import { supabaseAdmin } from '@/lib/supabase/adminClient';
import type { Json } from '@/types/database';
import type { UncreditedFinding } from '@/lib/email/admin-alerts';

export const STUCK_ALERT_PREFIX = 'brails-uncredited:';

type Result = { ok: true } | { ok: false; reason: string };

type BrailsMeta = Record<string, unknown> & { payoutId?: string; settledAs?: string };

/**
 * `payoutId` values that are not a payout: `rejected` (failed, nothing sent) and `manual` (the
 * claim "Mark as paid" takes). The payout paths claim a row only from an empty `payoutId` or
 * `retrying`, so either one keeps them away.
 */
const NOT_A_PAYOUT = ['rejected', 'manual'];
const NO_PAYOUT_FILTER = `provider_metadata->brails->>payoutId.is.null,${NOT_A_PAYOUT.map(
  (v) => `provider_metadata->brails->>payoutId.eq.${v}`,
).join(',')}`;

/**
 * A payout exists or is being started or retried at Brails (`starting`, `retrying` or its id).
 * Such a row is not stuck, it is in flight: settling it by hand could pay the recipient twice.
 */
export function payoutInFlight(brails: BrailsMeta): boolean {
  return !!brails.payoutId && !NOT_A_PAYOUT.includes(brails.payoutId);
}

/** What the uncredited alert found, saved on the row when it went out (none before 2026-12-02). */
export type StuckFinding = UncreditedFinding | null;

export interface StuckRow {
  alertedAt: string;
  finding: StuckFinding;
}

/** Alert keys asked per request: an id list in the URL must stay well under its length limit. */
const KEYS_PER_LOOKUP = 50;

/**
 * Processing Brails withdrawals the uncredited alert went out for, with when, leaving out any
 * with a payout in flight.
 *
 * Starts from the processing rows, a short list, rather than from the alert log, which is never
 * pruned: every alerted id in one `in` filter would one day overrun the URL and empty the list.
 */
export async function stuckWithdrawalIds(): Promise<Map<string, StuckRow>> {
  const { data: rows, error } = await supabaseAdmin
    .from('withdrawals')
    .select('id, provider_metadata')
    .eq('status', 'processing')
    .eq('provider', 'brails')
    .limit(1000);
  if (error) throw new Error(error.message);
  const brailsOf = (r: { provider_metadata: unknown }) =>
    ((r.provider_metadata ?? {}) as { brails?: BrailsMeta }).brails ?? {};
  const candidates = new Map((rows ?? []).filter((r) => !payoutInFlight(brailsOf(r))).map((r) => [r.id, brailsOf(r)]));
  const ids = [...candidates.keys()];

  const stuck = new Map<string, StuckRow>();
  for (let i = 0; i < ids.length; i += KEYS_PER_LOOKUP) {
    const keys = ids.slice(i, i + KEYS_PER_LOOKUP).map((id) => `${STUCK_ALERT_PREFIX}${id}`);
    const { data: alerts, error: alertError } = await supabaseAdmin
      .from('ops_alert_log')
      .select('key, last_sent_at')
      .in('key', keys);
    if (alertError) throw new Error(alertError.message);
    for (const a of alerts ?? []) {
      const id = a.key.slice(STUCK_ALERT_PREFIX.length);
      const finding = (candidates.get(id)?.uncreditedFinding as UncreditedFinding | undefined) ?? null;
      stuck.set(id, { alertedAt: a.last_sent_at as string, finding });
    }
  }
  return stuck;
}

/**
 * Undo a claim this call took, after the step it guarded failed. Only while the row still holds
 * that claim (its `marker` stamp) and is still processing: anything written since is kept, and a
 * step that did commit (a lost reply) is never rolled back.
 */
async function giveBack(rowId: string, marker: string, stamp: string, remove: string[], restore: BrailsMeta = {}) {
  const { data } = await supabaseAdmin
    .from('withdrawals')
    .select('status, provider_metadata')
    .eq('id', rowId)
    .maybeSingle();
  const meta = (data?.provider_metadata ?? {}) as Record<string, unknown>;
  const brails = { ...((meta.brails ?? {}) as BrailsMeta) };
  if (data?.status !== 'processing' || brails[marker] !== stamp) return;
  for (const k of remove) delete brails[k];
  await supabaseAdmin
    .from('withdrawals')
    .update({ provider_metadata: { ...meta, brails: { ...brails, ...restore } } as Json })
    .eq('id', rowId)
    .eq('status', 'processing')
    .eq(`provider_metadata->brails->>${marker}`, stamp);
}

/**
 * The withdrawal, if it is one these actions may close: a processing Brails withdrawal and,
 * from the admin page (`requireAlert`), one the uncredited alert went out for. Anything else,
 * a Paycrest order still being paid for one, is refused rather than settled by id.
 */
async function load(withdrawalId: string, requireAlert: boolean) {
  const { data: w, error } = await supabaseAdmin
    .from('withdrawals')
    .select('id, status, provider, provider_order_id, provider_metadata')
    .eq('id', withdrawalId)
    .maybeSingle();
  if (error) throw new Error(error.message);
  if (!w) return { error: 'Withdrawal not found.' } as const;
  if (w.status !== 'processing') return { error: `This withdrawal is already ${w.status}.` } as const;
  if (!w.provider_order_id) return { error: 'This withdrawal has no order reference.' } as const;
  if (w.provider !== 'brails') return { error: 'Only Brails withdrawals can be closed here.' } as const;
  if (requireAlert) {
    const { data: alert, error: alertError } = await supabaseAdmin
      .from('ops_alert_log')
      .select('key')
      .eq('key', `${STUCK_ALERT_PREFIX}${w.id}`)
      .maybeSingle();
    if (alertError) throw new Error(alertError.message);
    if (!alert) return { error: 'This withdrawal was never flagged as stuck.' } as const;
  }
  const meta = (w.provider_metadata ?? {}) as Record<string, unknown>;
  return { w, orderId: w.provider_order_id, meta, brails: (meta.brails ?? {}) as BrailsMeta } as const;
}

/**
 * Mark it completed: the recipient was paid by hand on the provider's dashboard. Does what the
 * payout webhook does on success, under the same claim, so a late webhook cannot settle it again.
 */
export async function completeStuckWithdrawal(
  withdrawalId: string,
  by: string,
  {
    notify = true,
    despitePayout = false,
    requireAlert = true,
  }: { notify?: boolean; despitePayout?: boolean; requireAlert?: boolean } = {},
): Promise<Result> {
  const loaded = await load(withdrawalId, requireAlert);
  if ('error' in loaded) return { ok: false, reason: loaded.error! };
  const { w, orderId, meta, brails } = loaded;
  if (brails.settledAs) return { ok: false, reason: `It is already being settled as ${brails.settledAs}.` };
  // A payout under way at Brails will settle it through the webhook; paying by hand as well
  // would pay twice. Only the script may override, once Brails' dashboard has been checked.
  if (payoutInFlight(brails) && !despitePayout) {
    return {
      ok: false,
      reason: `A payout exists or is starting at the provider. Check it there first${requireAlert ? '' : ', then add --despite-payout'}.`,
    };
  }
  const stamp = new Date().toISOString();
  // `manual` keeps every payout path off it from here (they claim only from none or `retrying`).
  // A real payout id is kept: that payout's webhook then finds it settled and does nothing.
  const realPayout = payoutInFlight(brails) && !['starting', 'retrying'].includes(brails.payoutId!);

  const claim = supabaseAdmin
    .from('withdrawals')
    .update({
      provider_metadata: {
        ...meta,
        brails: {
          ...brails,
          ...(realPayout ? {} : { payoutId: 'manual' }),
          settledAs: 'success',
          payoutStatus: 'SUCCESS',
          settledManuallyAt: stamp,
          settledManuallyBy: by,
        },
      } as Json,
    })
    .eq('id', w.id)
    .eq('status', 'processing')
    .is('provider_metadata->brails->>settledAs', null);
  const { data: claimed, error: claimError } = await (despitePayout
    ? claim
    : claim.or(NO_PAYOUT_FILTER)
  ).select('id');
  if (claimError) throw new Error(claimError.message);
  if (!claimed?.length) return { ok: false, reason: 'It changed while this ran; nothing was done. Refresh and look again.' };

  const { error: finalizeError } = await supabaseAdmin.rpc('finalize_withdrawal_success', { p_paycrest_order_id: orderId });
  if (finalizeError) {
    await giveBack(
      w.id,
      'settledManuallyAt',
      stamp,
      ['payoutId', 'settledAs', 'payoutStatus', 'settledManuallyAt', 'settledManuallyBy'],
      {
        ...(brails.payoutId !== undefined ? { payoutId: brails.payoutId } : {}),
        ...(brails.payoutStatus !== undefined ? { payoutStatus: brails.payoutStatus } : {}),
      },
    );
    console.error(`[Stuck] ${orderId}: completing failed, claim given back: ${finalizeError.message}`);
    return { ok: false, reason: 'Could not mark it completed. Nothing was changed.' };
  }
  console.log(`[Stuck] ${orderId} marked completed by ${by} (paid on the provider's dashboard).`);

  // The money is paid and the row says so; what follows must not undo that.
  if (notify) {
    try {
      const { triggerWithdrawalNotifications } = await import('@/lib/supabase/transactions');
      await triggerWithdrawalNotifications(orderId, 'completed');
    } catch (e) {
      console.error(`[Stuck] ${orderId} completed but the receipt failed:`, e);
    }
  }
  try {
    const { accrueReferralEarning } = await import('@/lib/referrals/accrue');
    await accrueReferralEarning({ providerOrderId: orderId });
  } catch (e) {
    console.error(`[Stuck] ${orderId} completed but the referral earning failed:`, e);
  }
  return { ok: true };
}

/**
 * Fail it: no payout will be made. Records the user's USDC as owed (the deposit landed), so it
 * moves to the refunds list to be reversed or paid from there. Except when the alert found the
 * transfer never reached the ledger (`not_on_ledger`): the USDC never left the user's wallet,
 * so nothing is owed.
 *
 * Refused while a payout exists or is being started at the provider: failing then could owe
 * the user money the recipient is also being paid.
 */
export async function failStuckWithdrawal(withdrawalId: string, by: string): Promise<Result> {
  const loaded = await load(withdrawalId, true);
  if ('error' in loaded) return { ok: false, reason: loaded.error! };
  const { w, orderId, meta, brails } = loaded;
  if (brails.settledAs) return { ok: false, reason: `It is already being settled as ${brails.settledAs}.` };
  if (payoutInFlight(brails)) {
    return { ok: false, reason: 'A payout exists or is starting at the provider. Check it there first.' };
  }
  const stamp = new Date().toISOString();

  // Taken first, so the payout webhook and the reconcile job leave it alone from here on.
  const { data: claimed, error: claimError } = await supabaseAdmin
    .from('withdrawals')
    .update({
      provider_metadata: {
        ...meta,
        brails: { ...brails, payoutId: 'rejected', failedManuallyAt: stamp, failedManuallyBy: by },
      } as Json,
    })
    .eq('id', w.id)
    .eq('status', 'processing')
    .is('provider_metadata->brails->>settledAs', null)
    .or(NO_PAYOUT_FILTER)
    .select('id');
  if (claimError) throw new Error(claimError.message);
  if (!claimed?.length) return { ok: false, reason: 'It changed while this ran; nothing was done. Refresh and look again.' };

  const { error } = await supabaseAdmin.rpc('finalize_withdrawal_failed', {
    p_paycrest_order_id: orderId,
    p_reason: `No payout made at the provider; failed by ${by}`,
  });
  if (error) {
    await giveBack(w.id, 'failedManuallyAt', stamp, ['payoutId', 'failedManuallyAt', 'failedManuallyBy'],
      brails.payoutId ? { payoutId: brails.payoutId } : {});
    console.error(`[Stuck] ${orderId}: failing failed, claim given back: ${error.message}`);
    return { ok: false, reason: 'Could not fail it. Nothing was changed.' };
  }
  // Never on the ledger: the user's USDC is still theirs, so the debt the RPC recorded is
  // cleared before anyone is told about it (the user's notice reads this column).
  const neverLeft = brails.uncreditedFinding === 'not_on_ledger';
  if (neverLeft) {
    const { error: clearError } = await supabaseAdmin
      .from('withdrawals')
      // Cast: migration 039's columns are not in the generated types yet.
      .update({ refund_owed_usdc: null } as never)
      .eq('id', w.id)
      .is('refund_tx_hash', null);
    if (clearError) console.error(`[Stuck] ${orderId}: failed, but the owed amount could not be cleared: ${clearError.message}`);
  }
  console.log(
    `[Stuck] ${orderId} failed by ${by}; ${neverLeft ? 'nothing owed (never on the ledger)' : 'the USDC is now owed to the user'}.`,
  );

  // Each on its own: a notice that throws must not keep the user's held benefit locked.
  try {
    const { triggerWithdrawalNotifications } = await import('@/lib/supabase/transactions');
    await triggerWithdrawalNotifications(orderId, 'failed', { adminTriggered: true });
  } catch (e) {
    console.error(`[Stuck] ${orderId} failed but the user's notice did not go out:`, e);
  }
  try {
    const { releaseBenefitsForOrder } = await import('@/lib/referrals/benefits');
    await releaseBenefitsForOrder(orderId);
  } catch (e) {
    console.error(`[Stuck] ${orderId} failed but its referral benefits were not released:`, e);
  }
  return { ok: true };
}
