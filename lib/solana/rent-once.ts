/**
 * Our fee payer opens any one Solana USDC account at most once, ever (migration 069). The owner
 * keeps the rent when they close it, so paying twice is how a wallet farms us.
 *
 * A row is reserved before we sign, marked paid when the transaction lands, released when it
 * cannot. A reservation left by a crash goes stale and is settled by its signature. Every update
 * is scoped to the reservation that made it, so a late callback cannot touch a newer one.
 */
import type { Connection } from '@solana/web3.js';
import { after } from 'next/server';
import { supabaseAdmin } from '@/lib/supabase/adminClient';

export const RENT_RESERVATION_STALE_MS = 10 * 60 * 1000;
/**
 * How long a stale reservation's empty lookup is trusted. Its signature was noted just before a
 * broadcast on a fresh blockhash, long expired by the time it is stale, and any RPC still holds
 * the history of a transaction this recent. Older empty lookups could be pruned history.
 */
export const RENT_HISTORY_TRUSTED_MS = 6 * 60 * 60 * 1000;

/**
 * `absent`: no record of it anywhere, which only a recent reservation can read as never landed.
 * `unknown`: not answerable right now (an RPC error, or only `processed`): ask again later.
 */
export type Landing = 'landed' | 'missing' | 'absent' | 'unknown';
type Landed = (signature: string) => Promise<Landing>;

export interface RentRecord {
  status: 'reserved' | 'paid' | 'released';
  signature: string | null;
  reserved_at: string;
}

/** The accounts one request reserved, and the `reserved_at` that identifies its reservation. */
export interface RentHold {
  accounts: string[];
  reservedAt: string;
}

export const NO_RENT_HOLD: RentHold = { accounts: [], reservedAt: '' };

const isFresh = (reservedAt: string, now: number) =>
  now - new Date(reservedAt).getTime() < RENT_RESERVATION_STALE_MS;

/**
 * `paid` settles a reservation whose transaction did land; `busy` is one still in flight.
 * `retry` could not be told right now. `unknown` can never be told (no record, past the trusted
 * window) and needs a person. Neither is taken: that could pay twice.
 */
export async function rentVerdict(
  record: RentRecord,
  now: number,
  landed: Landed,
): Promise<'take' | 'used' | 'busy' | 'paid' | 'retry' | 'unknown'> {
  if (record.status === 'released') return 'take';
  if (record.status === 'paid') return 'used';
  if (isFresh(record.reserved_at, now)) {
    // A fresh one whose transaction already landed or failed is done, not in flight.
    const landing = record.signature ? await landed(record.signature) : 'unknown';
    return landing === 'landed' ? 'paid' : landing === 'missing' ? 'take' : 'busy';
  }
  if (!record.signature) return 'take';
  const landing = await landed(record.signature);
  if (landing === 'landed') return 'paid';
  if (landing === 'missing') return 'take';
  if (landing === 'unknown') return 'retry';
  return now - new Date(record.reserved_at).getTime() < RENT_HISTORY_TRUSTED_MS ? 'take' : 'unknown';
}

/** `unknown` when it could not be told: callers refuse, but not as `used`. */
export type RentCheck = 'free' | 'used' | 'busy' | 'unknown';

const worst = (checks: RentCheck[]): RentCheck =>
  (['unknown', 'used', 'busy'] as const).find((c) => checks.includes(c)) ?? 'free';

const asCheck = (verdict: Awaited<ReturnType<typeof rentVerdict>>): RentCheck =>
  verdict === 'take' ? 'free' : verdict === 'paid' ? 'used' : verdict === 'retry' ? 'unknown' : verdict;

export async function rentCheck(accounts: string[], landed: Landed): Promise<RentCheck> {
  if (!accounts.length) return 'free';
  const { data, error } = await supabaseAdmin
    .from('solana_rent_paid')
    .select('token_account, status, signature, reserved_at')
    .in('token_account', accounts);
  if (error) {
    console.error('[rent-once] could not read rent records:', error.message);
    return 'unknown';
  }
  const now = Date.now();
  const checks: RentCheck[] = [];
  for (const record of data ?? []) {
    const verdict = await rentVerdict(record, now, landed);
    if (verdict === 'paid') await settlePaid(record.token_account, record.reserved_at);
    if (verdict === 'unknown') after(() => flagUnsettled(record.token_account, record.signature));
    checks.push(asCheck(verdict));
  }
  return worst(checks);
}

/** All or nothing: `free` means every account is now reserved for this send, under `hold`. */
export async function reserveRentOnce(
  items: { account: string; owner: string | null }[],
  paidFor: string,
  landed: Landed,
): Promise<{ check: RentCheck; hold: RentHold }> {
  const hold: RentHold = { accounts: [], reservedAt: new Date().toISOString() };
  for (const { account, owner } of items) {
    const check = await reserveOne(account, owner, paidFor, hold.reservedAt, landed);
    if (check !== 'free') {
      await releaseRent(hold);
      return { check, hold: NO_RENT_HOLD };
    }
    hold.accounts.push(account);
  }
  return { check: 'free', hold };
}

async function reserveOne(
  account: string,
  owner: string | null,
  paidFor: string,
  reservedAt: string,
  landed: Landed,
): Promise<RentCheck> {
  const fresh = { status: 'reserved' as const, signature: null, paid_for: paidFor, owner, reserved_at: reservedAt };
  const inserted = await supabaseAdmin
    .from('solana_rent_paid')
    .upsert({ token_account: account, ...fresh }, { onConflict: 'token_account', ignoreDuplicates: true })
    .select('token_account');
  if (inserted.error) {
    console.error('[rent-once] could not reserve rent:', inserted.error.message);
    return 'unknown';
  }
  if (inserted.data?.length) return 'free';

  const { data: record, error } = await supabaseAdmin
    .from('solana_rent_paid')
    .select('status, signature, reserved_at')
    .eq('token_account', account)
    .maybeSingle();
  if (error || !record) {
    console.error('[rent-once] could not read rent record:', error?.message ?? 'missing');
    return 'unknown';
  }

  const verdict = await rentVerdict(record, Date.now(), landed);
  if (verdict === 'paid') await settlePaid(account, record.reserved_at);
  if (verdict === 'unknown') after(() => flagUnsettled(account, record.signature));
  if (verdict !== 'take') return asCheck(verdict);

  // Conditional on the row as read, so two requests cannot both take it.
  const { data: updated, error: updateError } = await supabaseAdmin
    .from('solana_rent_paid')
    .update(fresh)
    .eq('token_account', account)
    .eq('status', record.status)
    .eq('reserved_at', record.reserved_at)
    .select('token_account');
  if (updateError) {
    console.error('[rent-once] could not take rent record:', updateError.message);
    return 'unknown';
  }
  return updated?.length ? 'free' : 'busy';
}

async function updateReserved(
  hold: RentHold,
  patch: { status?: 'paid' | 'released'; signature?: string; paid_at?: string },
): Promise<boolean> {
  if (!hold.accounts.length) return true;
  const { data, error } = await supabaseAdmin
    .from('solana_rent_paid')
    .update(patch)
    .in('token_account', hold.accounts)
    .eq('status', 'reserved')
    .eq('reserved_at', hold.reservedAt)
    .select('token_account');
  if (error) {
    console.error('[rent-once] could not update rent records:', error.message);
    return false;
  }
  // Fewer rows means another request took one: this hold no longer owns it.
  if ((data?.length ?? 0) < hold.accounts.length) {
    console.error('[rent-once] a rent reservation was no longer held:', hold.accounts.join(','));
    return false;
  }
  return true;
}

/** A stale reservation the chain cannot settle needs a person: tell the admins, once a day. */
async function flagUnsettled(account: string, signature: string | null): Promise<void> {
  try {
    const { claimAlertSlot } = await import('@/lib/ops/alert-cooldown');
    if (!(await claimAlertSlot(`solana-rent-unsettled:${account}`, 24 * 60 * 60 * 1000))) return;
    const { sendSolanaRentUnsettledAlert } = await import('@/lib/email/admin-alerts');
    await sendSolanaRentUnsettledAlert({ tokenAccount: account, signature });
  } catch (err) {
    console.error('[rent-once] could not flag an unsettled reservation:', err);
  }
}

/**
 * Settles stale reservations a request never came back for (a killed function, a lost `after()`),
 * while their landing can still be read. Run well inside RENT_HISTORY_TRUSTED_MS so nothing
 * reaches `unknown` just because nobody touched it in time. Returns how many it settled.
 */
export async function settleStaleRentReservations(landed: Landed): Promise<number> {
  const staleBefore = new Date(Date.now() - RENT_RESERVATION_STALE_MS).toISOString();
  const trustedSince = new Date(Date.now() - RENT_HISTORY_TRUSTED_MS).toISOString();
  const stale = () =>
    supabaseAdmin
      .from('solana_rent_paid')
      .select('token_account, status, signature, reserved_at')
      .eq('status', 'reserved')
      .order('reserved_at', { ascending: true });
  // Read apart, so rows waiting on a person never crowd out ones that can still settle themselves.
  const [recent, old] = await Promise.all([
    stale().lt('reserved_at', staleBefore).gte('reserved_at', trustedSince).limit(50),
    stale().lt('reserved_at', trustedSince).limit(20),
  ]);
  if (recent.error || old.error) {
    console.error('[rent-once] could not read stale reservations:', (recent.error ?? old.error)!.message);
  }
  let settled = 0;
  for (const record of [...(recent.data ?? []), ...(old.data ?? [])]) {
    const verdict = await rentVerdict(record, Date.now(), landed);
    if (verdict === 'paid' && (await settlePaid(record.token_account, record.reserved_at))) settled++;
    else if (verdict === 'take' && (await releaseRent({ accounts: [record.token_account], reservedAt: record.reserved_at }))) settled++;
    else if (verdict === 'unknown') await flagUnsettled(record.token_account, record.signature);
  }
  return settled;
}

const settlePaid = (account: string, reservedAt: string) =>
  updateReserved({ accounts: [account], reservedAt }, { status: 'paid', paid_at: new Date().toISOString() });

/** False when it could not be written or is no longer held: do not broadcast. */
export const noteRentSignature = (hold: RentHold, signature: string) => updateReserved(hold, { signature });

export const markRentPaid = (hold: RentHold, signature: string) =>
  updateReserved(hold, { status: 'paid', signature, paid_at: new Date().toISOString() });

/** For a transaction that will never land. */
export const releaseRent = (hold: RentHold) => updateReserved(hold, { status: 'released' });

/**
 * `missing` for a transaction the chain shows failed, which rolls its rent back. No record at all
 * is `absent`: never landed, or history this RPC no longer holds; `rentVerdict` decides by age.
 */
export async function signatureLanded(connection: Connection, signature: string): Promise<Landing> {
  try {
    const { value } = await connection.getSignatureStatus(signature, { searchTransactionHistory: true });
    if (!value) {
      const tx = await connection.getTransaction(signature, { commitment: 'confirmed', maxSupportedTransactionVersion: 0 });
      if (!tx) return 'absent';
      return tx.meta?.err ? 'missing' : 'landed';
    }
    if (value.err) return 'missing';
    return value.confirmationStatus === 'confirmed' || value.confirmationStatus === 'finalized' ? 'landed' : 'unknown';
  } catch {
    return 'unknown';
  }
}
