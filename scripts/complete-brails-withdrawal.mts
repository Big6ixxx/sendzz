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
 *   add --despite-payout to close one that has a payout id at Brails (refused otherwise: check
 *   that payout on the dashboard first, or the recipient could be paid twice)
 */
import { supabaseAdmin } from '../lib/supabase/adminClient';

const [order, ...flags] = process.argv.slice(2);
const confirm = flags.includes('--confirm');
const email = !flags.includes('--no-email');
const despitePayout = flags.includes('--despite-payout');
if (!order) throw new Error('usage: complete-brails-withdrawal.mts <order id> [--confirm] [--no-email] [--despite-payout]');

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
if (brails.payoutId && brails.payoutId !== 'rejected') {
  console.log(`⚠ Brails has payout ${brails.payoutId} for it. Check it on the dashboard; closing needs --despite-payout.`);
}

console.log(
  `${order}: ${w.amount_usdc} USDC -> ${w.fiat_amount} ${w.fiat_currency}, created ${w.created_at}, ` +
    `deposit hash ${w.tx_hash ?? 'none'}`,
);
console.log(`Will: mark completed, release the locked balance, write the audit log${email ? ', email the receipt' : ''}, accrue any referral earning.`);
if (!confirm) {
  console.log('Dry run. Re-run with --confirm to do it.');
  process.exit(0);
}

// The same code as the admin refunds page's "Stuck at provider" Mark as paid button.
const { completeStuckWithdrawal } = await import('../lib/ramp/stuck-withdrawals');
const result = await completeStuckWithdrawal(w.id, 'script', { notify: email, despitePayout, requireAlert: false });
if (!result.ok) throw new Error(`${order}: ${result.reason}`);
console.log(`${order}: completed${email ? ', receipt sent' : ''}, referral earning accrued (if any).`);
