/**
 * Read-only. Checks every saved EVM smart account and Stellar address against the wallets Privy
 * actually holds for that user, and lists the ones that do not match. Writes nothing.
 *
 * Until registration verified them, both columns could be written with any address the browser
 * sent, so a row saved before then may name somebody else's wallet. A row listed here should be
 * looked at before it is trusted (withdrawal funds checks, refunds and deposit scanning read it).
 *
 *   set -a; source .env; set +a
 *   npx tsx --tsconfig scripts/tsconfig.json scripts/audit-wallet-addresses.mts
 */
import { PrivyClient } from '@privy-io/node';
import { getAddress } from 'viem';
import { supabaseAdmin } from '../lib/supabase/adminClient';
import { computeCircleSmartAddress } from '../lib/web3/circle-client';

const privy = new PrivyClient({
  appId: process.env.NEXT_PUBLIC_PRIVY_APP_ID || '',
  appSecret: process.env.PRIVY_APP_SECRET || '',
});

type Row = { id: string; email: string; smart_account_address: string | null; stellar_address: string | null; created_at: string };

const rows: Row[] = [];
for (let from = 0; ; from += 1000) {
  const { data, error } = await supabaseAdmin
    .from('users')
    .select('id, email, smart_account_address, stellar_address, created_at')
    .order('created_at')
    .range(from, from + 999);
  if (error) throw new Error(error.message);
  rows.push(...((data ?? []) as Row[]));
  if (!data || data.length < 1000) break;
}

const toCheck = rows.filter((r) => r.smart_account_address?.trim() || r.stellar_address?.trim());
console.log(`${rows.length} users, ${toCheck.length} with an EVM or Stellar address saved. Checking against Privy...\n`);

let ok = 0;
const problems: string[] = [];
for (const r of toCheck) {
  try {
    let privyUser;
    try {
      privyUser = await privy.users().getByEmailAddress({ address: r.email });
    } catch (e) {
      if ((e as { status?: number }).status === 404) {
        problems.push(`${r.email}  no Privy user for this email  (evm ${r.smart_account_address || '-'}, stellar ${r.stellar_address || '-'})`);
        continue;
      }
      throw e;
    }
    const linked = privyUser.linked_accounts as { type?: string; chain_type?: string; wallet_client_type?: string; address?: string }[];
    let bad = false;

    const evm = r.smart_account_address?.trim();
    if (evm) {
      const owners = linked.filter((a) => a.type === 'wallet' && a.chain_type === 'ethereum' && a.wallet_client_type === 'privy' && a.address);
      const smart = await Promise.all(owners.map(async (o) => getAddress(await computeCircleSmartAddress(o.address!)).toLowerCase()));
      if (!smart.includes(evm.toLowerCase())) {
        bad = true;
        problems.push(`${r.email}  EVM ${evm} is not this user's (theirs: ${smart.join(', ') || 'no embedded wallet'})`);
      }
    }

    const xlm = r.stellar_address?.trim();
    if (xlm) {
      const list = await privy.wallets().list({ user_id: privyUser.id, chain_type: 'stellar' });
      const theirs = (list.data ?? []).map((w) => w.address);
      if (!theirs.includes(xlm)) {
        bad = true;
        problems.push(`${r.email}  Stellar ${xlm} is not this user's (theirs: ${theirs.join(', ') || 'none'})`);
      }
    }
    if (!bad) ok++;
  } catch (e) {
    problems.push(`${r.email}  could not check: ${(e as Error).message}`);
  }
  await new Promise((res) => setTimeout(res, 150)); // stay well inside Privy's rate limits
}

console.log(`${ok} match.`);
if (problems.length) {
  console.log(`\n${problems.length} to look at:`);
  for (const p of problems) console.log(`  ${p}`);
} else {
  console.log('Nothing to look at.');
}
