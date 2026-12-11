import 'server-only';

import { isPrivySolanaWallet } from '@/lib/auth/session';
import { supabaseAdmin } from '@/lib/supabase/adminClient';

/**
 * Which of `owners` are Sendzz users' Solana wallets, or null when that cannot be told. The
 * stored `users.solana_address` answers most; it can be empty or an older wallet, so any it does
 * not name is asked of Privy.
 */
export async function sendzzSolanaOwners(owners: string[]): Promise<Set<string> | null> {
  const unique = [...new Set(owners)];
  if (!unique.length) return new Set();
  const { data, error } = await supabaseAdmin.from('users').select('solana_address').in('solana_address', unique);
  if (error) {
    console.error('[sendzz-wallets] could not read stored Solana addresses:', error.message);
    return null;
  }
  const ours = new Set((data ?? []).map((u) => u.solana_address).filter((a): a is string => !!a));
  try {
    const rest = unique.filter((o) => !ours.has(o));
    const embedded = await Promise.all(rest.map((o) => isPrivySolanaWallet(o)));
    rest.forEach((o, i) => embedded[i] && ours.add(o));
  } catch (err) {
    console.error('[sendzz-wallets] could not ask Privy about Solana wallets:', err);
    return null;
  }
  return ours;
}
