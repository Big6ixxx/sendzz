/**
 * Mark a Brails withdrawal completed by hand, when the payout went through but no webhook or
 * reconcile run ever settled it. Does what onBrailsPayout does on success (lib/ramp/brails-payout.ts),
 * minus asking Brails, which only answers our server's IP: confirm the payout on the Brails
 * dashboard first.
 *
 *   set -a; source .env; set +a
 *   npx tsx --tsconfig scripts/tsconfig.json scripts/complete-brails-withdrawal.mts <order id>             # dry run
 *   npx tsx --tsconfig scripts/tsconfig.json scripts/complete-brails-withdrawal.mts <order id> --confirm   # do it
 *   add --no-email to skip the user's receipt
 */
import { supabaseAdmin } from '../lib/supabase/adminClient';
import type { Json } from '../types/database';

const [order, ...flags] = process.argv.slice(2);
const confirm = flags.includes('--confirm');
const email = !flags.includes('--no-email');
if (!order) throw new Error('usage: complete-brails-withdrawal.mts <order id> [--confirm] [--no-email]');

const { data: w, error } = await supabaseAdmin
  .from('withdrawals')
  .select('id, user_id, status, provider, provider_order_id, amount_usdc, fiat_amount, fiat_currency, tx_hash, created_at, provider_metadata')
  .eq('provider_order_id', order)
  .maybeSingle();
if (error) throw new Error(error.message);
if (!w) throw new Error(`no withdrawal ${order}`);
if (w.provider !== 'brails') throw new Error(`${order} is a ${w.provider} withdrawal, not Brails`);
if (w.status !== 'processing') throw new Error(`${order} is already ${w.status}; nothing to do`);

const meta = (w.provider_metadata ?? {}) as Record<string, unknown>;
const brails = (meta.brails ?? {}) as Record<string, unknown>;
if (brails.settledAs) throw new Error(`${order} is already being settled as ${brails.settledAs}`);

console.log(
  `${order}: ${w.amount_usdc} USDC -> ${w.fiat_amount} ${w.fiat_currency}, created ${w.created_at}, ` +
    `deposit hash ${w.tx_hash ?? 'none'}`,
);
console.log(`Will: mark completed, release the locked balance, write the audit log${email ? ', email the receipt' : ''}, accrue any referral earning.`);
if (!confirm) {
  console.log('Dry run. Re-run with --confirm to do it.');
  process.exit(0);
}

// Same claim the webhook takes, so a late webhook or reconcile run cannot settle it again.
const { data: claimed, error: claimError } = await supabaseAdmin
  .from('withdrawals')
  .update({
    provider_metadata: {
      ...meta,
      brails: { ...brails, settledAs: 'success', payoutStatus: 'SUCCESS', settledManuallyAt: new Date().toISOString() },
    } as Json,
  })
  .eq('id', w.id)
  .eq('status', 'processing')
  .is('provider_metadata->brails->>settledAs', null)
  .select('id');
if (claimError) throw new Error(claimError.message);
if (!claimed?.length) throw new Error(`${order} changed while this ran; nothing done`);

const { error: finalizeError } = await supabaseAdmin.rpc('finalize_withdrawal_success', { p_paycrest_order_id: order });
if (finalizeError) {
  await supabaseAdmin.from('withdrawals').update({ provider_metadata: meta as Json }).eq('id', w.id);
  throw new Error(`finalize failed, claim given back: ${finalizeError.message}`);
}
console.log(`${order}: completed.`);

if (email) {
  const { triggerWithdrawalNotifications } = await import('../lib/supabase/transactions');
  await triggerWithdrawalNotifications(order, 'completed');
  console.log('Receipt sent.');
}
const { accrueReferralEarning } = await import('../lib/referrals/accrue');
await accrueReferralEarning({ providerOrderId: order });
console.log('Referral earning accrued (if any).');
