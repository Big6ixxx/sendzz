/**
 * Mark a deposit that has sat in `pending` for weeks as failed, by hand.
 *
 * The reconcile cron fails unpaid ones itself after two days (lib/ramp/stale-deposits.ts), but
 * leaves pending any the provider holds for review or reports money on, and emails the admins
 * instead. This closes one of those once you have decided it will not complete.
 *
 * Nothing is lost by it: a late Paycrest settlement webhook still confirms a failed deposit
 * (app/api/webhook/paycrest), so if the money does arrive the user is still credited.
 *
 *   set -a; source .env; set +a
 *   npx tsx --tsconfig scripts/tsconfig.json scripts/fail-pending-deposit.mts [--days N]       # list ones pending N+ days (default 30)
 *   npx tsx --tsconfig scripts/tsconfig.json scripts/fail-pending-deposit.mts <id>             # dry run (id or provider order id)
 *   npx tsx --tsconfig scripts/tsconfig.json scripts/fail-pending-deposit.mts <id> --confirm   # do it
 */
import { supabaseAdmin } from '../lib/supabase/adminClient';
import type { Json } from '../types/database';

const args = process.argv.slice(2);
const confirm = args.includes('--confirm');
const daysFlag = args.indexOf('--days');
const days = daysFlag >= 0 ? Number(args[daysFlag + 1]) : 30;
if (!Number.isFinite(days) || days <= 0) {
  console.error('Usage: fail-pending-deposit.mts [--days N]   to list, N a positive number of days\n       fail-pending-deposit.mts <id> [--confirm]   to fail one');
  process.exit(1);
}
const target = args.find((a, i) => !a.startsWith('--') && (daysFlag < 0 || i !== daysFlag + 1));

const COLUMNS = 'id, status, provider, provider_order_id, amount_fiat, currency_fiat, amount_usdc, network, created_at, provider_metadata';
const describe = (d: { id: string; provider: string | null; provider_order_id: string | null; amount_fiat: number | null; currency_fiat: string | null; amount_usdc: number | null; created_at: string; provider_metadata: unknown }) => {
  const meta = (d.provider_metadata ?? {}) as Record<string, unknown>;
  const age = Math.floor((Date.now() - Date.parse(d.created_at)) / 86400_000);
  return (
    `${d.id}  ${d.created_at.slice(0, 10)} (${age} days)  ${d.amount_fiat ?? '?'} ${d.currency_fiat ?? ''} -> ${d.amount_usdc ?? '?'} USDC  ` +
    `${d.provider ?? 'onchain'} ${d.provider_order_id ?? ''}${meta.stale_review_at ? '  [admins emailed: held for review]' : ''}`
  );
};

if (!target) {
  const { data, error } = await supabaseAdmin
    .from('deposits')
    .select(COLUMNS)
    .eq('status', 'pending')
    .lt('created_at', new Date(Date.now() - days * 86400_000).toISOString())
    .order('created_at');
  if (error) throw new Error(error.message);
  if (!data?.length) console.log(`No deposits pending for more than ${days} days.`);
  for (const d of data ?? []) console.log(describe(d));
  console.log('\nRe-run with a deposit id (or its provider order id) to fail one.');
  process.exit(0);
}

// Paycrest order ids are UUIDs too, so a UUID is looked for in both columns. Our `id` is a uuid
// column, so anything else is only looked for as a provider order id.
const isUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(target);
// Only a value that has passed the UUID test goes into the raw `.or()` filter; anything else is
// matched with `.eq()`, which quotes it, so a comma or bracket cannot add clauses of its own.
const lookup = supabaseAdmin.from('deposits').select(COLUMNS);
const { data: found, error } = await (isUuid
  ? lookup.or(`id.eq.${target},provider_order_id.eq.${target}`)
  : lookup.eq('provider_order_id', target)
).limit(2);
if (error) throw new Error(error.message);
if (!found?.length) throw new Error(`no deposit with id or provider order id ${target}. Run with no arguments to list them.`);
if (found.length > 1) throw new Error(`${target} matches ${found.length} deposits; use the deposit id from the list instead`);
const d = found[0];
if (d.status !== 'pending') throw new Error(`${target} is already ${d.status}; nothing to do`);

console.log(describe(d));
console.log('Will: mark it failed (only if still pending), and note who failed it and when. No email is sent.');
if (!confirm) {
  console.log('Dry run. Re-run with --confirm to do it.');
  process.exit(0);
}

const meta = (d.provider_metadata ?? {}) as Record<string, unknown>;
const { data: done, error: updateError } = await supabaseAdmin
  .from('deposits')
  .update({
    status: 'failed',
    provider_metadata: { ...meta, failed_manually_at: new Date().toISOString(), failed_manually_by: 'script' } as Json,
  })
  .eq('id', d.id)
  .eq('status', 'pending') // a webhook that settled it meanwhile wins
  .select('id');
if (updateError) throw new Error(updateError.message);
if (!done?.length) throw new Error(`${target} changed while this ran; nothing done`);
console.log(`${target}: marked failed.`);
