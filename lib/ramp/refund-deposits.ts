import "server-only";
import { supabaseAdmin } from "@/lib/supabase/adminClient";
import { depositHashForms } from "@/lib/supabase/deposit-dedup";
import { getPaycrestClient } from "@/lib/paycrest/client";
import { paycrestRefundHash } from "./provider-refund";

/**
 * A Paycrest refund lands in the user's own wallet, and the chain watchers cannot tell it from
 * an outside payment. Recorded as an `onchain` deposit it says money came in that never did:
 * the withdrawal already shows as reversed, and the deposit inflates volume.
 *
 * The row is marked, never deleted (history is append-only, migration 043): `reversed` takes it
 * out of every volume and balance figure, which count only `confirmed`, and
 * `refund_of_withdrawal` hides it from the user's activity.
 */

/**
 * EVM hashes are hex and stored lowercased, so a refund hash pasted or returned in another case
 * still matches its arrival. Anything else (a Solana signature) is case-sensitive and kept.
 */
export function normalizeTxHash(hash: string): string {
  const h = hash.trim();
  return /^0x[0-9a-f]+$/i.test(h) ? h.toLowerCase() : h;
}

export interface RefundedWithdrawal {
  id: string;
  user_id: string;
  refund_owed_usdc: number | null;
  refund_tx_hash: string | null;
  provider_order_id: string | null;
}

export const REFUNDED_WITHDRAWAL_COLUMNS = "id, user_id, refund_owed_usdc, refund_tx_hash, provider_order_id";

const PAYCREST_PLACEHOLDER = "paycrest-refund:";

/** True for a deposit row already marked as a withdrawal's refund. */
export function isRefundDeposit(row: { provider_metadata?: unknown }): boolean {
  const meta = row.provider_metadata as { refund_of_withdrawal?: unknown } | null | undefined;
  return typeof meta?.refund_of_withdrawal === "string";
}

/**
 * The refund's own transaction. When Paycrest settled it without one (polling, or a webhook
 * whose log had none) the order is asked again: its log carries the refund once it is on chain.
 * The hash found replaces the placeholder, so the chain watchers skip the arrival from then on.
 */
async function refundHash(w: RefundedWithdrawal): Promise<string | null> {
  const stored = w.refund_tx_hash;
  if (!stored) return null;
  if (!stored.startsWith(PAYCREST_PLACEHOLDER)) return stored;
  if (!w.provider_order_id) return null;

  const found = paycrestRefundHash(await getPaycrestClient().getOrder(w.provider_order_id));
  if (!found) return null;
  const hash = normalizeTxHash(found);
  const { error } = await supabaseAdmin
    .from("withdrawals")
    .update({ refund_tx_hash: hash })
    .eq("id", w.id)
    .eq("refund_tx_hash", stored);
  if (error) console.error(`[Refund] could not store refund hash for withdrawal ${w.id}:`, error.message);
  return hash;
}

/**
 * Mark the deposit that recorded this withdrawal's refund. Returns whether one was marked;
 * never throws.
 *
 * Matched by the refund's transaction hash only. Guessing by amount could hide a real deposit
 * of the same size, so a refund whose hash cannot be had yet is left for a later pass.
 */
export async function markRefundDeposit(w: RefundedWithdrawal): Promise<boolean> {
  try {
    const hash = await refundHash(w);
    if (!hash) return false;

    const { data: rows, error } = await supabaseAdmin
      .from("deposits")
      .select("id, amount_usdc, provider_metadata")
      .eq("user_id", w.user_id)
      .eq("provider", "onchain")
      .eq("status", "confirmed")
      .in("tx_hash", depositHashForms(hash));
    if (error) throw error;

    let marked = 0;
    for (const d of rows ?? []) {
      const meta = (d.provider_metadata ?? {}) as Record<string, unknown>;
      const { data, error: markError } = await supabaseAdmin
        .from("deposits")
        .update({ status: "reversed", provider_metadata: { ...meta, refund_of_withdrawal: w.id } })
        .eq("id", d.id)
        .eq("status", "confirmed")
        .select("id");
      if (markError) throw markError;
      if (!data?.length) continue;
      marked++;
      console.log(
        `[Refund] deposit ${d.id} (${d.amount_usdc} USDC) was withdrawal ${w.id}'s refund coming ` +
          `back, not a deposit. Marked reversed.`,
      );
    }
    return marked > 0;
  } catch (err) {
    console.error(`[Refund] could not mark the refund deposit for withdrawal ${w.id}:`, err);
    return false;
  }
}

/**
 * Reconcile pass over the last two days of refunds, Paycrest's and operators' alike: an
 * arrival recorded after its refund was settled, or a Paycrest refund whose hash has only now
 * appeared, is caught here. Returns how many withdrawals had their refund deposit marked.
 */
export async function markRecentRefundDeposits(): Promise<number> {
  const since = new Date(Date.now() - 2 * 24 * 60 * 60 * 1000).toISOString();
  const { data, error } = await supabaseAdmin
    .from("withdrawals")
    .select(REFUNDED_WITHDRAWAL_COLUMNS)
    .not("refund_tx_hash", "is", null)
    .gte("refunded_at", since);
  if (error) {
    console.error("[Refund] could not list recent refunds:", error.message);
    return 0;
  }
  let marked = 0;
  for (const w of (data ?? []) as RefundedWithdrawal[]) if (await markRefundDeposit(w)) marked++;
  return marked;
}
