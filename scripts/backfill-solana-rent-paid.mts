/**
 * One-off, after migration 069. Records every USDC account our Solana fee payer has already paid
 * rent to open, so accounts opened before the rent-once rule (lib/solana/rent-once) cannot be
 * opened on us again. Safe to re-run: existing rows are left alone.
 *
 *   set -a; source .env; set +a
 *   npx tsx --tsconfig scripts/tsconfig.json scripts/backfill-solana-rent-paid.mts           # dry run
 *   npx tsx --tsconfig scripts/tsconfig.json scripts/backfill-solana-rent-paid.mts --write   # write
 */
import { Connection, PublicKey, type ParsedTransactionWithMeta } from '@solana/web3.js';
import { supabaseAdmin } from '../lib/supabase/adminClient';

const rpcUrl = process.env.SOLANA_RPC_URL || process.env.NEXT_PUBLIC_SOLANA_RPC_URL;
const feePayerAddress = process.env.CIRCLE_SOLANA_FEEPAYER_ADDRESS;
if (!rpcUrl || !feePayerAddress) throw new Error('Set SOLANA_RPC_URL and CIRCLE_SOLANA_FEEPAYER_ADDRESS.');
const write = process.argv.includes('--write');

const connection = new Connection(rpcUrl, 'confirmed');
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function allSignatures(address: PublicKey) {
  const out: string[] = [];
  let before: string | undefined;
  for (;;) {
    const page = await connection.getSignaturesForAddress(address, { before, limit: 1000 });
    if (!page.length) return out;
    out.push(...page.filter((s) => !s.err).map((s) => s.signature));
    before = page[page.length - 1]!.signature;
  }
}

async function fetchAll(sigs: string[]) {
  const txs: { sig: string; tx: ParsedTransactionWithMeta }[] = [];
  for (let i = 0; i < sigs.length; i += 25) {
    const batch = sigs.slice(i, i + 25);
    for (let attempt = 0; ; attempt++) {
      try {
        const got = await connection.getParsedTransactions(batch, { maxSupportedTransactionVersion: 0 });
        got.forEach((tx, j) => tx && txs.push({ sig: batch[j]!, tx }));
        break;
      } catch (err) {
        if (attempt >= 5) throw err;
        await sleep(1000 * 2 ** attempt);
      }
    }
  }
  return txs;
}

async function main() {
  const sigs = await allSignatures(new PublicKey(feePayerAddress!));
  console.log(`${sigs.length} successful fee payer transactions.`);

  // Latest opening per account wins, so the row points at the most recent payment.
  const opened = new Map<string, { owner: string; signature: string; at: string }>();
  for (const { sig, tx } of (await fetchAll(sigs)).reverse()) {
    const keys = tx.transaction.message.accountKeys;
    const existed = new Set((tx.meta?.preTokenBalances ?? []).map((b) => keys[b.accountIndex]!.pubkey.toBase58()));
    const ixs = [...tx.transaction.message.instructions, ...(tx.meta?.innerInstructions ?? []).flatMap((i) => i.instructions)];
    for (const ix of ixs) {
      if (!('parsed' in ix) || ix.program !== 'spl-associated-token-account' || typeof ix.parsed !== 'object') continue;
      const { type, info } = ix.parsed as { type: string; info: Record<string, string> };
      if (!type.startsWith('create') || info.source !== feePayerAddress || existed.has(info.account)) continue;
      opened.set(info.account, {
        owner: info.wallet,
        signature: sig,
        at: tx.blockTime ? new Date(tx.blockTime * 1000).toISOString() : new Date().toISOString(),
      });
    }
  }
  console.log(`${opened.size} USDC accounts opened on our rent.`);

  const rows = [...opened].map(([token_account, o]) => ({
    token_account,
    owner: o.owner,
    status: 'paid' as const,
    signature: o.signature,
    paid_for: 'backfill',
    reserved_at: o.at,
    paid_at: o.at,
  }));
  if (!write) {
    for (const r of rows.slice(0, 20)) console.log(`  ${r.token_account}  owner ${r.owner}  ${r.paid_at.slice(0, 16)}`);
    if (rows.length > 20) console.log(`  … and ${rows.length - 20} more`);
    console.log('\nDry run. Re-run with --write to record them.');
    return;
  }
  let written = 0;
  let upgraded = 0;
  for (let i = 0; i < rows.length; i += 200) {
    const chunk = rows.slice(i, i + 200);
    const { data, error } = await supabaseAdmin
      .from('solana_rent_paid')
      .upsert(chunk, { onConflict: 'token_account', ignoreDuplicates: true })
      .select('token_account');
    if (error) throw new Error(error.message);
    written += data?.length ?? 0;
    // A row made since 069 went live (reserved or released) is still an account we paid for.
    const inserted = new Set((data ?? []).map((r) => r.token_account));
    for (const r of chunk.filter((c) => !inserted.has(c.token_account))) {
      const { data: up, error: upError } = await supabaseAdmin
        .from('solana_rent_paid')
        .update({ status: 'paid', signature: r.signature, paid_at: r.paid_at })
        .eq('token_account', r.token_account)
        .neq('status', 'paid')
        .select('token_account');
      if (upError) throw new Error(upError.message);
      upgraded += up?.length ?? 0;
    }
  }
  console.log(`Recorded ${written}, marked ${upgraded} existing rows paid, ${rows.length - written - upgraded} were already paid.`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
