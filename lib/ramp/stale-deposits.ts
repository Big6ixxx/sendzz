import 'server-only';

/**
 * Fiat deposits still pending two days after the order, settled by the reconcile cron.
 *
 * A deposit's status otherwise moves only on a Paycrest webhook or when its owner opens their
 * activity page, so one whose webhook never came (or that nobody paid) stayed "pending" for
 * weeks. Paycrest itself keeps an unpaid order "pending" long after its payment window closes.
 *
 * Each is looked up at Paycrest and:
 *   - settled there: confirmed, as the webhook would have;
 *   - failed, expired or refunded there: recorded so;
 *   - money received but held (`under_review`, or any amount paid): left pending, the admins
 *     emailed once, and not looked at again (Paycrest's webhook settles it);
 *   - still in flight (settling): left for its webhook;
 *   - otherwise pending and unpaid: failed. Nothing is lost by it: a late settlement webhook still confirms
 *     a failed deposit (app/api/webhook/paycrest).
 * A lookup that fails leaves the deposit for the next run.
 */
import { supabaseAdmin } from '@/lib/supabase/adminClient';
import { clearOnchainDepositShadow } from '@/lib/supabase/transactions';
import { getPaycrestClient } from '@/lib/paycrest/client';

const STALE_AFTER_MS = 48 * 60 * 60_000;
const SETTLED = ['settled', 'completed', 'validated', 'deposited'];
/** The only states in which an order can be unpaid. Any other (settling…) is money on its way. */
const AWAITING_PAYMENT = ['pending', 'initiated'];

export async function closeStaleDeposits(
  stopAt = Date.now() + 20_000,
): Promise<{ confirmed: string[]; failed: string[]; underReview: string[] }> {
  const { data: rows } = await supabaseAdmin
    .from('deposits')
    .select('id, user_id, provider, provider_order_id, amount_fiat, currency_fiat, amount_usdc, created_at, provider_metadata')
    .eq('status', 'pending')
    .or('provider.is.null,provider.eq.paycrest')
    // Held deposits were emailed about and wait on Paycrest's webhook; re-reading them every run
    // would let them crowd out deposits that still need closing.
    .is('provider_metadata->>stale_review_at', null)
    .lt('created_at', new Date(Date.now() - STALE_AFTER_MS).toISOString())
    .order('created_at')
    .limit(30);

  const confirmed: string[] = [];
  const failed: string[] = [];
  const underReview: string[] = [];
  for (const d of rows ?? []) {
    if (Date.now() > stopAt) break;
    const orderId = d.provider_order_id;
    if (!orderId) continue;
    try {
      const order = await getPaycrestClient().getOrder(orderId);
      const status = String(order.status ?? '').toLowerCase();
      const meta = (d.provider_metadata ?? {}) as { under_review?: boolean };

      if (SETTLED.includes(status)) {
        const txHash = order.txHash || order.settlementTxHash || order.transactionHash || null;
        if (txHash) await clearOnchainDepositShadow(orderId, txHash);
        await setStatus(d.id, 'confirmed', txHash);
        confirmed.push(orderId);
        continue;
      }
      if (['refunded', 'refunding'].includes(status)) {
        await setStatus(d.id, 'reversed');
        failed.push(orderId);
        continue;
      }
      if (['failed', 'expired'].includes(status)) {
        await setStatus(d.id, 'failed');
        failed.push(orderId);
        continue;
      }

      // In flight (settling, or a state this code does not know): left for its webhook.
      if (!AWAITING_PAYMENT.includes(status)) continue;

      const paid = Number(order.amountPaid ?? 0) > 0;
      if (order.statusDetail === 'under_review' || meta.under_review || paid) {
        underReview.push(orderId);
        const told = await alertOnce(d, order.statusDetail ?? (paid ? 'payment received' : 'under review'));
        // Set aside only once the admins have it; an email that did not go out is tried next run.
        if (told) await supabaseAdmin
          .from('deposits')
          .update({ provider_metadata: { ...meta, stale_review_at: new Date().toISOString() } })
          .eq('id', d.id);
        continue;
      }

      await setStatus(d.id, 'failed');
      failed.push(orderId);
    } catch (e) {
      console.error(`[Reconcile Deposits] ${orderId}:`, e instanceof Error ? e.message : e);
    }
  }
  if (confirmed.length || failed.length) {
    console.log(`[Reconcile Deposits] confirmed ${confirmed.length}, closed ${failed.length}: ${[...confirmed, ...failed].join(', ')}`);
  }
  if (underReview.length) {
    console.warn(`[Reconcile Deposits] ${underReview.length} deposit(s) held for review at Paycrest: ${underReview.join(', ')}`);
  }
  return { confirmed, failed, underReview };
}

/** Only from pending, so a webhook that settled it meanwhile is never overwritten. */
async function setStatus(id: string, status: 'confirmed' | 'failed' | 'reversed', txHash?: string | null) {
  const { error } = await supabaseAdmin
    .from('deposits')
    .update({ status, ...(txHash ? { tx_hash: txHash } : {}) })
    .eq('id', id)
    .eq('status', 'pending');
  if (error) throw new Error(error.message);
}

/**
 * One email per deposit, claimed before sending and given back if it did not go out. True once
 * the admins have it (now or on an earlier run).
 */
async function alertOnce(
  d: { id: string; user_id: string; provider_order_id: string | null; amount_fiat: number | null; currency_fiat: string | null; amount_usdc: number | null; created_at: string },
  detail: string,
): Promise<boolean> {
  const key = `deposit-review:${d.id}`;
  // ON CONFLICT DO NOTHING: an existing row comes back as no row, not as a logged Postgres error
  // (see lib/ops/alert-cooldown).
  const { data: claimed, error } = await supabaseAdmin
    .from('ops_alert_log')
    .upsert({ key, last_sent_at: new Date().toISOString() }, { onConflict: 'key', ignoreDuplicates: true })
    .select('key');
  if (error) return false; // try next run
  if (!claimed?.length) return true; // already sent: told
  const { data: user } = await supabaseAdmin.from('users').select('email').eq('id', d.user_id).maybeSingle();
  const { sendDepositReviewAlert } = await import('@/lib/email/admin-alerts');
  const sent = await sendDepositReviewAlert({
    orderId: d.provider_order_id ?? d.id,
    userEmail: user?.email ?? null,
    amountFiat: d.amount_fiat,
    currency: d.currency_fiat,
    amountUsdc: d.amount_usdc,
    detail,
    createdAt: d.created_at,
  });
  if (!sent) await supabaseAdmin.from('ops_alert_log').delete().eq('key', key);
  return sent;
}
