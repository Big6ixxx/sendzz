/**
 * Read-only. Looks into recently created users who placed withdrawals, and compares the two
 * "total volume" figures (explore page vs admin dashboard). Writes nothing.
 *
 *   set -a; source .env; set +a
 *   npx tsx --tsconfig scripts/tsconfig.json scripts/investigate-new-user.mts            # users created in the last 48h
 *   npx tsx --tsconfig scripts/tsconfig.json scripts/investigate-new-user.mts <email>    # one user in detail
 */
import { supabaseAdmin } from '../lib/supabase/adminClient';

const target = process.argv[2]?.toLowerCase();
const blank = (v: string | null | undefined) => (v && v.trim() ? v : '(none)');

async function describeUser(u: { id: string; email: string; created_at: string; smart_account_address: string | null; solana_address: string | null; stellar_address: string | null; referred_by: string | null }) {
  console.log(`\n=== ${u.email}  (user ${u.id})`);
  console.log(`created   ${u.created_at}`);
  console.log(`EVM       ${blank(u.smart_account_address)}`);
  console.log(`Solana    ${blank(u.solana_address)}`);
  console.log(`Stellar   ${blank(u.stellar_address)}`);
  console.log(`referred  ${u.referred_by ?? 'no'}`);

  const [{ data: profile }, { data: w }, { count: dep }, { count: sent }, { count: bridged }] = await Promise.all([
    supabaseAdmin.from('user_profiles').select('*').eq('id', u.id).maybeSingle(),
    supabaseAdmin
      .from('withdrawals')
      .select('created_at, status, source_chain, amount_usdc, fiat_amount, fiat_currency, bank_account_masked, provider, provider_order_id, tx_hash, provider_metadata')
      .eq('user_id', u.id)
      .order('created_at'),
    supabaseAdmin.from('deposits').select('*', { count: 'exact', head: true }).eq('user_id', u.id),
    supabaseAdmin.from('transfers').select('*', { count: 'exact', head: true }).eq('sender_id', u.id),
    supabaseAdmin.from('bridge_transactions').select('*', { count: 'exact', head: true }).eq('user_id', u.id),
  ]);

  const p = (profile ?? {}) as Record<string, unknown>;
  const kycKeys = Object.keys(p).filter((k) => /kyc|verif|pin|tier|country|name/i.test(k) && !/hash|secret|encrypted/i.test(k));
  console.log(`profile   ${kycKeys.map((k) => `${k}=${JSON.stringify(p[k])}`).join('  ') || '(no profile row)'}`);
  console.log(`activity  deposits=${dep ?? 0}  transfers sent=${sent ?? 0}  bridges=${bridged ?? 0}  withdrawals=${w?.length ?? 0}`);

  for (const x of w ?? []) {
    const m = (x.provider_metadata ?? {}) as Record<string, unknown>;
    console.log(
      `  ${x.created_at}  ${String(x.status).padEnd(11)} ${String(x.source_chain ?? '?').padEnd(9)} ` +
        `${x.amount_usdc} USDC -> ${x.fiat_amount ?? '?'} ${x.fiat_currency}  bank ${x.bank_account_masked}  ` +
        `${x.provider ?? '?'} ${x.provider_order_id ?? ''}  sent=${x.tx_hash ? x.tx_hash : 'NO'}` +
        (m.failure_reason || m.error ? `  reason=${JSON.stringify(m.failure_reason ?? m.error)}` : ''),
    );
  }
}

if (target) {
  const { data, error } = await supabaseAdmin
    .from('users')
    .select('id, email, created_at, smart_account_address, solana_address, stellar_address, referred_by')
    .eq('email', target)
    .maybeSingle();
  if (error) throw new Error(error.message);
  if (!data) throw new Error(`no user ${target}`);
  await describeUser(data);
} else {
  const since = new Date(Date.now() - 48 * 3600_000).toISOString();
  const { data, error } = await supabaseAdmin
    .from('users')
    .select('id, email, created_at, smart_account_address, solana_address, stellar_address, referred_by')
    .gte('created_at', since)
    .order('created_at');
  if (error) throw new Error(error.message);
  console.log(`${data?.length ?? 0} user(s) created in the last 48h`);
  for (const u of data ?? []) await describeUser(u);
}

// ── Volume: explore page vs admin dashboard ───────────────────────────────
console.log('\n=== Total volume');
const { data: pub, error: pubErr } = await supabaseAdmin.rpc('get_public_stats');
if (pubErr) console.log(`explore (get_public_stats) failed: ${pubErr.message}`);
const stats = (pub ?? {}) as { total_volume?: number; by_type?: Record<string, { volume: number; count: number }> };

// The admin dashboard reads whole tables with no limit, then filters in JavaScript. The API
// caps a response at its max-rows setting (1000 by default), so compare rows returned against
// the real row count.
const tables = [
  { t: 'deposits', amt: 'amount_usdc', st: 'status', ok: ['confirmed'], label: 'deposit' },
  { t: 'withdrawals', amt: 'amount_usdc', st: 'status', ok: ['completed'], label: 'withdrawal' },
  { t: 'transfers', amt: 'amount', st: 'status', ok: ['completed'], label: 'transfer' },
  { t: 'bridge_transactions', amt: 'amount', st: 'attestation_status', ok: ['complete'], label: 'bridge' },
] as const;

let adminTotal = 0;
for (const { t, amt, st, ok, label } of tables) {
  const [{ data: rows }, { count }] = await Promise.all([
    supabaseAdmin.from(t).select(`${amt}, ${st}`),
    supabaseAdmin.from(t).select('*', { count: 'exact', head: true }),
  ]);
  const list = (rows ?? []) as unknown as Record<string, unknown>[];
  const adminVol = list.filter((r) => (ok as readonly string[]).includes(String(r[st]))).reduce((a, r) => a + (Number(r[amt]) || 0), 0);
  adminTotal += adminVol;
  const explore = stats.by_type?.[label];
  const claimed =
    t === 'transfers'
      ? list.filter((r) => r[st] === 'claimed').reduce((a, r) => a + (Number(r[amt]) || 0), 0)
      : 0;
  console.log(
    `${label.padEnd(10)} admin=${adminVol.toFixed(2).padStart(12)}  explore=${(explore?.volume ?? 0).toFixed(2).padStart(12)}  ` +
      `rows read by admin=${list.length} of ${count ?? '?'}${list.length < (count ?? 0) ? '  <-- TRUNCATED' : ''}` +
      (t === 'transfers' ? `  (claimed email transfers, counted by explore only: ${claimed.toFixed(2)})` : ''),
  );
}
console.log(`TOTAL      admin=${adminTotal.toFixed(2).padStart(12)}  explore=${Number(stats.total_volume ?? 0).toFixed(2).padStart(12)}`);
