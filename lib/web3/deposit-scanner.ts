/**
 * On-chain USDC deposit scanner (EVM + Solana + Stellar).
 *
 * The portfolio scanner reads live balances, so USDC sent to a user's wallet shows up in their
 * balance — but nothing recorded it, so it never appeared in transaction history. This closes
 * that gap: it finds incoming USDC transfers to the user's address and inserts previously-unseen
 * ones as confirmed `deposits` rows (provider `onchain`).
 *
 * Efficiency: a per-(user, chain) cursor is persisted in `deposit_sync_state`. The first scan of
 * a chain deep-backfills from the beginning; subsequent scans only look at transfers AFTER the
 * cursor, so we never re-read the whole history. Work per scan is capped (paged) so the backfill
 * chunks across a few scans instead of blocking one history load.
 *
 * Dedupe is done in code against hashes we already track — existing deposits, P2P receives
 * (`transfers`), and bridge mints (`bridge_transactions`) — so fiat-ramp settlements and P2P
 * transfers are never double-counted (the cursor and dedupe overlap by a block/signature on
 * purpose, so nothing slips through the boundary).
 *
 * Bridge deliveries need more than a hash match, because USDC arriving from another chain is
 * the user's own money moving, not income, and must not appear twice in history. Matching
 * `bridge_transactions.mint_tx_hash` alone misses them: the row may not be reconciled when the
 * scan runs, the hash may still be the unresolved placeholder, or it may be a userOperation
 * hash rather than the transaction hash the chain reports. So we test the arrival itself —
 * a bridge *mints* (EVM `Transfer` from the zero address, Solana `mintTo` into the token
 * account), and nobody else can mint USDC to a user. Minted in, not paid in: skip it.
 *
 * Stellar needs one extra rule. CCTP doesn't mint straight to the user there: the Soroban
 * forwarder mints to itself and then *transfers* on (see /api/stellar/claim), so the arrival
 * looks like an ordinary incoming payment. Deliveries are recognised by their sender instead —
 * the USDC issuer (an issuer-sourced payment *is* a mint on Stellar) or a CCTP contract.
 */
import { supabaseAdmin } from '@/lib/supabase/adminClient';
import type { Json } from '@/types/database';
import { DEPOSIT_CHAINS, USDC_ADDRESSES, type SupportedChain } from '@/lib/circle/gateway';
import { Connection, PublicKey } from '@solana/web3.js';
import { STELLAR_CCTP_FORWARDER, STELLAR_HORIZON_URL, STELLAR_USDC_ISSUER } from '@/lib/stellar/config';
import { NETWORK } from '@/lib/network';
import { solanaRpcUrl } from '@/lib/solana/rpc';
import { transferAmountUsdc, type AlchemyTransfer } from './deposit-amount';
import { VIEM_CHAINS } from './multichain';
import { scanSolana, type KnownLookup } from './solana-deposit-scan';

/** Alchemy Transfers API subdomain per chain — mainnet or testnet per lib/network. */
const ALCHEMY_SUBDOMAIN: Record<SupportedChain, string> = NETWORK.alchemySubdomain;

const SOLANA_USDC_MINT = new PublicKey(NETWORK.solana.usdcMint);
const SOLANA_RPC = solanaRpcUrl();

/**
 * Soroban contracts that hand USDC to a user as part of a CCTP delivery, not a payment.
 * The forwarder is what `/api/stellar/claim` invokes; the token messenger covers a direct mint.
 */
const STELLAR_BRIDGE_SENDERS = new Set(
  [
    STELLAR_CCTP_FORWARDER,
    process.env.NEXT_PUBLIC_STELLAR_TOKEN_MESSENGER_CONTRACT,
  ].filter((c): c is string => Boolean(c)),
);

// Per-scan work caps so a deep backfill chunks across scans instead of blocking a history load.
const EVM_MAX_PAGES = 5; // × 1000 transfers per chain per scan
const STELLAR_MAX_PAGES = 5; // × 200 payment records per scan

/**
 * Newest transactions a webhook-triggered scan reads. It never moves the cursor, so it reads the
 * latest activity instead of forward from a cursor that may be far behind the event.
 */
const WEBHOOK_RECENT = 25;

// Warm-instance throttle so rapid history refetches don't hammer the RPCs. Keyed by address.
const lastScan = new Map<string, number>();
const THROTTLE_MS = 30_000;

export type DepositRow = {
  user_id: string;
  tx_hash: string;
  amount_usdc: number;
  network: string;
  provider: 'onchain';
  status: 'confirmed';
  created_at?: string;
  provider_metadata: Json;
};

// ─── Shared helpers ──────────────────────────────────────────────────────────

/** Sender on a mint — see the note on minted-vs-transferred in the module header. */
export const ZERO_ADDRESS = '0x0000000000000000000000000000000000000000';

/** Hashes per `.in()` request: keeps a deep backfill's URL well inside PostgREST's limits. */
const KNOWN_LOOKUP_CHUNK = 100;

/**
 * Which of `candidates` we already account for, so we never double-count deposits, receives
 * or bridge mints. Returns the known ones lowercased.
 *
 * Asks only about the hashes a scan actually found on chain. It used to read every hash the
 * user had ever been part of, across four tables, at the start of every scan — seven requests
 * and most of the scanner's Supabase egress, almost always to learn that nothing was new. A
 * scan that finds nothing on chain (the normal case) now makes no request here at all.
 *
 * Each hash is asked for as the chain wrote it and lowercased, since EVM and Stellar hashes are
 * stored lowercased but a Solana signature is stored as written (base58 is case-sensitive).
 */
async function knownHashes(userId: string, candidates: string[]): Promise<Set<string>> {
  const known = new Set<string>();
  const forms = [...new Set(candidates.flatMap((h) => [h, h.toLowerCase()]))];
  if (forms.length === 0) return known;

  const { data: me } = await supabaseAdmin.from('users').select('email').eq('id', userId).maybeSingle();
  const email = me?.email?.toLowerCase();

  for (let i = 0; i < forms.length; i += KNOWN_LOOKUP_CHUNK) {
    const chunk = forms.slice(i, i + KNOWN_LOOKUP_CHUNK);
    const [{ data: deps }, { data: recv }, { data: recvByEmail }, { data: bridges }, { data: refunds }] = await Promise.all([
      supabaseAdmin.from('deposits').select('tx_hash').eq('user_id', userId).in('tx_hash', chunk),
      supabaseAdmin.from('transfers').select('tx_hash').eq('recipient_id', userId).in('tx_hash', chunk),
      // A transfer sent to someone before they signed up has no `recipient_id` until they claim
      // it — only the email links it to them. Without this, their first scan after signing up
      // records that payment as a deposit and emails them about it.
      email
        ? supabaseAdmin.from('transfers').select('tx_hash').eq('recipient_email', email).in('tx_hash', chunk)
        : Promise.resolve({ data: [] as { tx_hash: string | null }[] }),
      supabaseAdmin.from('bridge_transactions').select('mint_tx_hash').eq('user_id', userId).in('mint_tx_hash', chunk),
      // A failed withdrawal's refund coming back to the wallet: money returned, not deposited.
      supabaseAdmin.from('withdrawals').select('refund_tx_hash').eq('user_id', userId).in('refund_tx_hash', chunk),
    ]);
    // A send paid from several networks is one transfer row, but every network's transaction
    // lands here as its own arrival; only the first is the row's `tx_hash`. The rest are on
    // `leg_tx_hashes` (migration 066). Asked for separately so that, before the migration, the
    // missing column costs only this extra knowledge and not the lookups above.
    const legRows = await Promise.all([
      supabaseAdmin.from('transfers').select('leg_tx_hashes').eq('recipient_id', userId).overlaps('leg_tx_hashes', chunk),
      email
        ? supabaseAdmin.from('transfers').select('leg_tx_hashes').eq('recipient_email', email).overlaps('leg_tx_hashes', chunk)
        : Promise.resolve({ data: [] as { leg_tx_hashes: string[] }[], error: null }),
    ]);
    for (const { data, error } of legRows) {
      if (error) continue;
      for (const r of data ?? []) for (const h of r.leg_tx_hashes ?? []) known.add(h.toLowerCase());
    }
    for (const r of deps ?? []) if (r.tx_hash) known.add(r.tx_hash.toLowerCase());
    for (const r of [...(recv ?? []), ...(recvByEmail ?? [])]) if (r.tx_hash) known.add(r.tx_hash.toLowerCase());
    for (const r of bridges ?? []) if (r.mint_tx_hash) known.add(r.mint_tx_hash.toLowerCase());
    for (const r of refunds ?? []) if (r.refund_tx_hash) known.add(r.refund_tx_hash.toLowerCase());
  }
  return known;
}

/** The senders a scan recorded on a row: one address on Stellar, a list on Solana. */
function rowSenders(row: DepositRow): string[] {
  const from = (row.provider_metadata as { from?: unknown } | null)?.from;
  if (typeof from === 'string') return [from];
  return Array.isArray(from) ? from.filter((f): f is string => typeof f === 'string') : [];
}

/** Drop arrivals paid by another Sendzz account; see `trigger` on scanUsdcDeposits. */
async function withoutSendzzSenders(rows: DepositRow[]): Promise<DepositRow[]> {
  // Base58 and Stellar keys are alphanumeric; anything else is not an address and must not
  // reach the filter string below.
  const senders = [...new Set(rows.flatMap(rowSenders))].filter((s) => /^[A-Za-z0-9]+$/.test(s));
  if (senders.length === 0) return rows;
  const { data, error } = await supabaseAdmin
    .from('users')
    .select('solana_address, stellar_address')
    .or(`solana_address.in.(${senders.join(',')}),stellar_address.in.(${senders.join(',')})`);
  if (error) {
    // Unsure who paid, so record nothing now; the sweep decides once the transfer has landed.
    console.error('[DepositScan] sender lookup failed, leaving arrivals to the sweep:', error.message);
    return [];
  }
  const ours = new Set(data.flatMap((u) => [u.solana_address, u.stellar_address]).filter(Boolean));
  return rows.filter((r) => !rowSenders(r).some((s) => ours.has(s)));
}

/**
 * Insert new deposits, letting the `deposits_user_tx_hash_uniq` index settle races.
 *
 * `knownHashes` is read before the insert, so a concurrent scan (the reconcile cron and a
 * user's history load run in different invocations — the in-memory throttle can't see across
 * them) can insert the same arrival in between. Upserting on the unique index turns that into a
 * no-op for the loser instead of an error that would drop the whole batch, including the rows
 * the other scan never found.
 */
/** Arrivals older than this when recorded get no deposit email. */
const DEPOSIT_EMAIL_MAX_AGE_MS = 24 * 60 * 60 * 1000;

export async function insertDeposits(rows: DepositRow[]): Promise<number> {
  if (rows.length === 0) return 0;
  const { data, error } = await supabaseAdmin
    .from('deposits')
    .upsert(rows, { onConflict: 'user_id,tx_hash', ignoreDuplicates: true })
    .select('id, user_id, amount_usdc, tx_hash, network, created_at');

  // THROWS rather than returning 0: the caller must be able to tell a failure from "nothing
  // new", because it withholds the cursor on failure. Returning 0 for both is what let the
  // cursor advance past deposits that were never stored.
  if (error) throw new Error(error.message);

  // Trigger deposit notification email for each newly inserted deposit
  if (data && data.length > 0) {
    for (const dep of data) {
      // An arrival found long after it landed (a first scan of an old wallet, a backfilled
      // address) is recorded quietly: an email now would announce money the user had days ago.
      if (Date.now() - Date.parse(dep.created_at) > DEPOSIT_EMAIL_MAX_AGE_MS) continue;
      try {
        const { data: user } = await supabaseAdmin
          .from('users')
          .select('email')
          .eq('id', dep.user_id)
          .single();

        if (user?.email) {
          const { sendDepositEmail } = await import('@/lib/email/sendEmail');
          await sendDepositEmail(
            user.email,
            Number(dep.amount_usdc).toFixed(2),
            dep.id,
            dep.tx_hash ?? undefined,
            dep.network ?? undefined,
          );
        }
      } catch (err) {
        console.error('[DepositScan] Failed to send deposit email:', err);
      }
    }
  }

  // Ignored duplicates aren't returned, so this counts rows that actually landed.
  return data?.length ?? 0;
}

async function readCursors(userId: string): Promise<Map<string, string | null>> {
  const { data } = await supabaseAdmin
    .from('deposit_sync_state')
    .select('chain, cursor')
    .eq('user_id', userId);
  const map = new Map<string, string | null>();
  for (const r of data ?? []) map.set(r.chain, r.cursor);
  return map;
}

/**
 * What a chain scan produced: the rows to insert, and the cursor position those rows justify.
 *
 * `nextCursor` is DELIBERATELY not written by the scanner. It is handed back so the orchestrator
 * can persist it only after the rows are safely in the database — see scanUsdcDeposits.
 */
export interface ChainScan {
  chain: string;
  rows: DepositRow[];
  nextCursor: string | null;
}

async function writeCursor(userId: string, chain: string, cursor: string): Promise<void> {
  const { error } = await supabaseAdmin
    .from('deposit_sync_state')
    .upsert({ user_id: userId, chain, cursor, updated_at: new Date().toISOString() }, { onConflict: 'user_id,chain' });
  if (error) console.error(`[DepositScan] cursor upsert (${chain}) failed:`, error.message);
}

// ─── EVM ─────────────────────────────────────────────────────────────────────

/**
 * Which transfer categories carry USDC on this chain.
 *
 * Almost everywhere USDC is only an ERC-20, and asking for `external` too would count incoming
 * ETH or MATIC as a deposit. On Arc it IS the gas token, so an ordinary send is a native
 * transfer that emits no ERC-20 event — asking only for `erc20` made real deposits invisible
 * while the balance still rose, because that is read straight from the chain.
 *
 * Keyed off the chain's native-currency symbol, so a future USDC-gas chain works unchanged.
 */
function transferCategories(chain: SupportedChain): string[] {
  const nativeIsUsdc = VIEM_CHAINS[chain]?.nativeCurrency?.symbol?.toUpperCase() === 'USDC';
  return nativeIsUsdc ? ['erc20', 'external'] : ['erc20'];
}

/** Fetch incoming USDC transfers to `address` on `chain` from `fromBlockHex`, paging up to a cap. */
async function fetchIncomingUsdc(
  chain: SupportedChain,
  address: string,
  fromBlockHex: string,
  apiKey: string,
  order: 'asc' | 'desc' = 'asc',
): Promise<AlchemyTransfer[]> {
  const url = `https://${ALCHEMY_SUBDOMAIN[chain]}.g.alchemy.com/v2/${apiKey}`;
  const out: AlchemyTransfer[] = [];
  let pageKey: string | undefined;

  for (let page = 0; page < EVM_MAX_PAGES; page++) {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      signal: AbortSignal.timeout(20_000),
      body: JSON.stringify({
        id: 1,
        jsonrpc: '2.0',
        method: 'alchemy_getAssetTransfers',
        params: [
          {
            fromBlock: fromBlockHex,
            toBlock: 'latest',
            toAddress: address,
            contractAddresses: [USDC_ADDRESSES[chain]],
            category: transferCategories(chain),
            withMetadata: true,
            excludeZeroValue: true,
            order,
            maxCount: '0x3e8', // 1000
            ...(pageKey ? { pageKey } : {}),
          },
        ],
      }),
    });
    if (res.status === 401 || res.status === 403) {
      // The Transfers API has no public equivalent, so this chain simply can't be
      // scanned until the network is enabled. Say which knob to turn.
      throw new Error(
        `Alchemy returned ${res.status} for ${chain}. Enable ${chain} on the Alchemy app ` +
          `(dashboard.alchemy.com → your app → Networks) — deposits on this chain are not being recorded.`,
      );
    }
    if (!res.ok) throw new Error(`Alchemy ${chain} transfers ${res.status}`);
    const json = (await res.json()) as {
      result?: { transfers?: AlchemyTransfer[]; pageKey?: string };
      error?: { message: string };
    };
    if (json.error) throw new Error(`Alchemy ${chain}: ${json.error.message}`);
    out.push(...(json.result?.transfers ?? []));
    pageKey = json.result?.pageKey;
    if (!pageKey) break;
  }
  return out;
}

/**
 * USDC transfers to `address` on an EVM `chain`, newest first (the newest few thousand on a
 * busy address), or `null` when the chain cannot be asked here (not an Alchemy chain, or no API
 * key). Throws when Alchemy fails, so a caller never mistakes "could not look" for "nothing
 * arrived".
 */
export async function usdcTransfersTo(chain: string, address: string): Promise<AlchemyTransfer[] | null> {
  const apiKey = process.env.NEXT_PUBLIC_ALCHEMY_API_KEY || '';
  if (!apiKey || !(chain in ALCHEMY_SUBDOMAIN) || !(chain in USDC_ADDRESSES)) return null;
  return fetchIncomingUsdc(chain as SupportedChain, address, '0x0', apiKey, 'desc');
}

async function scanEvmChain(
  userId: string,
  chain: SupportedChain,
  address: string,
  apiKey: string,
  cursor: string | null,
  known: Set<string>,
): Promise<ChainScan> {
  // First scan of this chain → deep-backfill from genesis; otherwise resume at the cursor block.
  const fromBlockHex = cursor ? `0x${BigInt(cursor).toString(16)}` : '0x0';
  const transfers = await fetchIncomingUsdc(chain, address, fromBlockHex, apiKey);

  const rows: DepositRow[] = [];
  let maxBlock = cursor ? BigInt(cursor) : 0n;
  const seen = new Set<string>();

  for (const t of transfers) {
    const block = t.blockNum ? BigInt(t.blockNum) : 0n;
    if (block > maxBlock) maxBlock = block;
    if (!t.hash) continue;
    const amount = transferAmountUsdc(t);
    if (amount === null) {
      // Recording a deposit whose amount we cannot establish would credit a wrong number.
      // Skipping loses nothing recoverable — but it is silent, so say so.
      console.error(
        `[deposit-scan] ${chain} ${t.hash}: no usable amount (value=${t.value}, ` +
          `raw=${t.rawContract?.value ?? 'none'}). Deposit NOT recorded.`,
      );
      continue;
    }
    if (amount <= 0) continue;
    // Minted in, not paid in — a bridge delivery. Recorded as a bridge, not a deposit.
    if (t.from?.toLowerCase() === ZERO_ADDRESS) continue;
    const hash = t.hash.toLowerCase();
    if (known.has(hash) || seen.has(hash)) continue;
    seen.add(hash);
    rows.push({
      user_id: userId,
      tx_hash: hash,
      amount_usdc: amount,
      network: chain,
      provider: 'onchain',
      status: 'confirmed',
      ...(t.metadata?.blockTimestamp ? { created_at: t.metadata.blockTimestamp } : {}),
      provider_metadata: { source: 'deposit-scan', from: t.from, block: t.blockNum },
    });
  }

  // The cursor is RETURNED, not written. Writing it here — before the rows were inserted — is
  // how deposits were silently lost: the insert could fail, the caller only logged it, and the
  // next scan started past blocks that had never been recorded. Re-reading the newest block on
  // the following scan is harmless; dedupe handles the overlap.
  return {
    chain,
    rows,
    nextCursor: transfers.length > 0 ? maxBlock.toString() : null,
  };
}

// ─── Solana ──────────────────────────────────────────────────────────────────

/**
 * Scan the Solana rail, best-effort like every other chain.
 *
 * The scan itself lives in ./solana-deposit-scan, so it can be tested without this module's
 * Supabase client.
 */
async function scanSolanaRail(
  userId: string,
  ownerAddress: string,
  cursor: string | null,
  known: KnownLookup,
  recent?: number,
): Promise<ChainScan> {
  try {
    return await scanSolana(new Connection(SOLANA_RPC, 'confirmed'), {
      userId,
      ownerAddress,
      usdcMint: SOLANA_USDC_MINT,
      cursor,
      known,
      recent,
    });
  } catch (e) {
    console.error('[DepositScan] solana:', e instanceof Error ? e.message : e);
    return { chain: 'solana', rows: [], nextCursor: null };
  }
}

// ─── Stellar ─────────────────────────────────────────────────────────────────

/**
 * A Horizon payment record. Classic payments carry the asset inline; Soroban token calls
 * arrive as `invoke_host_function` and describe what moved in `asset_balance_changes`.
 */
interface HorizonPayment {
  type: string;
  paging_token: string;
  transaction_hash: string;
  transaction_successful?: boolean;
  created_at?: string;
  from?: string;
  to?: string;
  amount?: string;
  asset_code?: string;
  asset_issuer?: string;
  asset_balance_changes?: {
    type?: string; // 'transfer' | 'mint' | 'burn' | 'clawback'
    from?: string;
    to?: string;
    amount?: string;
    asset_code?: string;
    asset_issuer?: string;
  }[];
}

/** Is this USDC (Circle's classic asset), rather than some other Stellar token? */
function isStellarUsdc(assetCode?: string, assetIssuer?: string): boolean {
  return assetCode === 'USDC' && assetIssuer === STELLAR_USDC_ISSUER;
}

/** Minted in, not paid in — see the note on bridge deliveries in the module header. */
function isStellarBridgeSender(from?: string): boolean {
  return !!from && (from === STELLAR_USDC_ISSUER || STELLAR_BRIDGE_SENDERS.has(from));
}

/**
 * Incoming USDC credited to `address` by one payment record, ignoring bridge deliveries.
 * A single Soroban call can credit the account more than once, so changes are summed.
 */
function stellarCredit(rec: HorizonPayment, address: string): number {
  if (rec.type === 'invoke_host_function') {
    let total = 0;
    for (const c of rec.asset_balance_changes ?? []) {
      if (c.to !== address) continue;
      if (!isStellarUsdc(c.asset_code, c.asset_issuer)) continue;
      if (c.type === 'mint' || isStellarBridgeSender(c.from)) continue;
      total += parseFloat(c.amount ?? '0') || 0;
    }
    return total;
  }

  // Classic payment / path payment.
  if (rec.to !== address) return 0;
  if (!isStellarUsdc(rec.asset_code, rec.asset_issuer)) return 0;
  if (rec.from === address || isStellarBridgeSender(rec.from)) return 0;
  return parseFloat(rec.amount ?? '0') || 0;
}

/**
 * Scan incoming USDC payments to the user's G-address since the cursor paging token.
 *
 * Horizon's cursor is exclusive, so — unlike the EVM/Solana rails — the boundary record isn't
 * re-read. Dedupe still guards, because a payment can also reach us as a transfer or bridge row.
 */
async function scanStellar(
  userId: string,
  address: string,
  cursor: string | null,
  known: Set<string>,
  /** Read only the newest this-many payments, in one page; see WEBHOOK_RECENT. */
  recent?: number,
): Promise<ChainScan> {
  // Sum per transaction: several payment operations can share one hash, and `tx_hash` is
  // what history dedupes on, so they have to land as a single deposit rather than the first.
  const byHash = new Map<string, DepositRow>();
  let pageCursor = cursor;

  for (let page = 0; page < (recent ? 1 : STELLAR_MAX_PAGES); page++) {
    const url = recent
      ? `${STELLAR_HORIZON_URL}/accounts/${address}/payments?order=desc&limit=${recent}&include_failed=false`
      : `${STELLAR_HORIZON_URL}/accounts/${address}/payments` +
        `?order=asc&limit=200&include_failed=false${pageCursor ? `&cursor=${pageCursor}` : ''}`;
    const res = await fetch(url);
    // account not funded yet — nothing to scan
    if (res.status === 404) return { chain: 'stellar', rows: [], nextCursor: null };
    // 429 named explicitly: it is the one Horizon failure that means "slow down" rather than
    // "something is wrong", and it is what a sweep of every Stellar address would hit first.
    // The scan aborts without advancing its cursor, so the next run re-reads the same window.
    if (res.status === 429) {
      throw new Error('Horizon rate limit (429) — Stellar sweep backing off, will retry next run');
    }
    if (!res.ok) throw new Error(`Horizon payments ${res.status}`);

    const json = (await res.json()) as { _embedded?: { records?: HorizonPayment[] } };
    const records = json._embedded?.records ?? [];
    if (records.length === 0) break;

    for (const rec of records) {
      pageCursor = rec.paging_token;
      if (rec.transaction_successful === false) continue;
      const amount = stellarCredit(rec, address);
      if (amount <= 0) continue;

      const hash = rec.transaction_hash?.toLowerCase();
      if (!hash || known.has(hash)) continue;

      const existing = byHash.get(hash);
      if (existing) {
        existing.amount_usdc += amount;
        continue;
      }
      byHash.set(hash, {
        user_id: userId,
        tx_hash: hash,
        amount_usdc: amount,
        network: 'stellar',
        provider: 'onchain',
        status: 'confirmed',
        ...(rec.created_at ? { created_at: rec.created_at } : {}),
        provider_metadata: { source: 'deposit-scan', from: rec.from ?? null, op_type: rec.type },
      });
    }

    if (records.length < 200) break; // caught up
  }

  // Returned, not written — persisted by the orchestrator once the rows are safely inserted.
  return {
    chain: 'stellar',
    rows: [...byHash.values()],
    nextCursor: pageCursor && pageCursor !== cursor ? pageCursor : null,
  };
}

// ─── Orchestrator ─────────────────────────────────────────────────────────────

/**
 * Scan every chain for incoming USDC to the user's addresses and record new external deposits.
 * Returns the number of deposit rows inserted. Best-effort: per-chain errors are swallowed so
 * one bad RPC doesn't fail the whole scan (or the caller's history load). Throttled per address.
 */
export async function scanUsdcDeposits(params: {
  userId: string;
  address: string;
  solanaAddress?: string;
  stellarAddress?: string;
  /**
   * Which rails to sweep.
   *
   * 'all' is the daily backstop. 'stellar' scans only Stellar: the frequent sweep, and the
   * immediate scan an Alchemy Stellar event triggers (see lib/web3/rail-webhook). Those events
   * carry no deposit we can trust on their own, so this scan is still what records a Stellar
   * payment. The EVM chains are left out deliberately: their webhook credits directly, and every
   * EVM chain in a sweep costs one billed `alchemy_getAssetTransfers` call.
   *
   * 'solana' is the same idea for Solana. It reads through lib/solana/rpc.
   */
  rails?: 'all' | 'stellar' | 'solana';
  /**
   * 'webhook' when an Alchemy event says this address just moved money, so the scan runs now
   * instead of waiting its turn in the sweep. Three differences from a sweep:
   *
   *   - the throttle is skipped, since two payments a few seconds apart are two real events;
   *   - an arrival paid by another Sendzz account is left alone: the sender's app records it as
   *     a transfer with its own emails, and the webhook usually lands before that record does
   *     (the same rule the EVM webhook applies, see app/api/webhook/alchemy);
   *   - it reads the newest transactions rather than forward from the cursor, and does not move
   *     the cursor, so whatever this skips the next sweep still reads. Rows it does insert are
   *     not inserted twice: the sweep's upsert ignores (user_id, tx_hash) duplicates.
   */
  trigger?: 'webhook';
}): Promise<number> {
  const rails = params.rails ?? 'all';
  const { userId } = params;
  const address = params.address?.toLowerCase();
  const apiKey = process.env.NEXT_PUBLIC_ALCHEMY_API_KEY || '';
  if (!address && !params.solanaAddress && !params.stellarAddress) return 0;
  if (rails === 'stellar' && !params.stellarAddress) return 0;
  if (rails === 'solana' && !params.solanaAddress) return 0;

  // Keyed per rail, so a Stellar pass and a Solana pass for the same user don't throttle each other.
  const throttleKey =
    rails === 'stellar'
      ? `stellar:${params.stellarAddress}`
      : rails === 'solana'
        ? `solana:${params.solanaAddress}`
        : address || params.solanaAddress || params.stellarAddress!;
  const fromWebhook = params.trigger === 'webhook';
  const now = Date.now();
  if (!fromWebhook && now - (lastScan.get(throttleKey) ?? 0) < THROTTLE_MS) return 0;
  lastScan.set(throttleKey, now);

  const cursors = await readCursors(userId);
  // The EVM and Stellar scans only use `known` to leave rows out, so they run against an empty
  // set and their rows are checked below, in one lookup. Solana is handed the lookup itself,
  // because there a known signature also saves a transaction fetch.
  const known = new Set<string>();
  const lookupKnown: KnownLookup = (hashes) => knownHashes(userId, hashes);

  const EMPTY = (chain: string): ChainScan => ({ chain, rows: [], nextCursor: null });

  const scans = await Promise.all([
    // EVM chains (parallel, per-chain best-effort)
    ...(rails === 'all' && apiKey && address
      ? DEPOSIT_CHAINS.map(async (chain) => {
          try {
            return await scanEvmChain(userId, chain, address, apiKey, cursors.get(chain) ?? null, known);
          } catch (e) {
            console.error('[DepositScan]', e instanceof Error ? e.message : e);
            return EMPTY(chain);
          }
        })
      : []),
    // Solana
    (rails === 'all' || rails === 'solana') && params.solanaAddress
      ? scanSolanaRail(userId, params.solanaAddress, cursors.get('solana') ?? null, lookupKnown, fromWebhook ? WEBHOOK_RECENT : undefined)
      : Promise.resolve(EMPTY('solana')),
    // Stellar
    (rails === 'all' || rails === 'stellar') && params.stellarAddress
      ? (async () => {
          try {
            return await scanStellar(userId, params.stellarAddress!, cursors.get('stellar') ?? null, known, fromWebhook ? WEBHOOK_RECENT : undefined);
          } catch (e) {
            console.error('[DepositScan] stellar:', e instanceof Error ? e.message : e);
            return EMPTY('stellar');
          }
        })()
      : Promise.resolve(EMPTY('stellar')),
  ]);

  // Dedupe across chains (same hash shouldn't appear twice) and insert.
  const seen = new Set<string>();
  let rows = scans.flatMap((b) => b.rows).filter((r) => {
    if (seen.has(r.tx_hash)) return false;
    seen.add(r.tx_hash);
    return true;
  });
  // Only now, and only for what the chain returned, ask which of these are already ours.
  if (rows.length > 0) {
    const alreadyKnown = await knownHashes(userId, rows.map((r) => r.tx_hash));
    rows = rows.filter((r) => !alreadyKnown.has(r.tx_hash.toLowerCase()));
  }

  if (fromWebhook) {
    rows = await withoutSendzzSenders(rows);
    try {
      return await insertDeposits(rows);
    } catch (e) {
      // The sweep reads the same window again, since this mode never moves a cursor.
      console.error(`[DepositScan] webhook insert failed for ${userId}, left to the sweep:`, e instanceof Error ? e.message : e);
      return 0;
    }
  }

  // ── Insert FIRST, advance cursors only after ────────────────────────────────
  //
  // The cursor used to be written inside each chain scan, before these rows existed in the
  // database. When the insert then failed the caller only logged it, and the next scan resumed
  // past blocks that had never been recorded — the deposit was lost permanently and silently.
  //
  // Now a cursor is persisted only once its rows are durably stored. A failed insert leaves the
  // cursor where it was, so the next scan re-reads the same window and tries again; the unique
  // index on (user_id, tx_hash) makes that retry harmless.
  let inserted = 0;
  try {
    inserted = await insertDeposits(rows);
  } catch (e) {
    console.error(
      `[DepositScan] insert failed for ${userId} — cursors NOT advanced, ` +
        `${rows.length} deposit(s) will be retried next scan:`,
      e instanceof Error ? e.message : e,
    );
    return 0;
  }

  await Promise.all(
    scans
      .filter((b) => b.nextCursor)
      .map((b) => writeCursor(userId, b.chain, b.nextCursor!)),
  );

  // Mark this user scanned so the daily sweep rotates fairly (least-recently-scanned first).
  //
  // Only the full sweep claims that slot. A Stellar- or Solana-only pass deliberately stamps NOTHING: it
  // visits every Stellar address on every run rather than a rotating batch, so it needs no
  // rotation key of its own — and stamping this one would make the user look freshly scanned,
  // so their EVM chains would never come due and six chains would go dark at once.
  if (rails === 'all') {
    await supabaseAdmin
      .from('users')
      .update({ last_deposit_scan_at: new Date().toISOString() })
      .eq('id', userId);
  }

  if (inserted > 0) console.log(`[DepositScan] recorded ${inserted} new deposit(s) for ${userId}`);
  return inserted;
}
