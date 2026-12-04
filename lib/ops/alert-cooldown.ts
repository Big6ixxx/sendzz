/**
 * Stopping a standing condition from becoming an hourly email.
 *
 * An alert about something that stays wrong — a treasury running low, a queue backing up —
 * fires on every run of the job that notices it. Sent every time, admins learn within a day
 * that the alert can be ignored, and then it is worse than nothing: it looks like coverage
 * while being filtered into a folder nobody opens.
 *
 * `claimAlertSlot` is the gate. It returns true at most once per cooldown per key, and the
 * decision is made in the database so it survives across serverless invocations — a
 * module-level timestamp would reset on every cold start and gate nothing at all.
 */

import { supabaseAdmin } from '@/lib/supabase/adminClient';

/**
 * May this alert be sent right now?
 *
 * Claims the slot as a side effect, so two concurrent runs cannot both be told yes. Returns
 * false on any error: failing to send one alert about a condition that is still true — and
 * will therefore be noticed again next run — beats sending a burst of them.
 */
export async function claimAlertSlot(key: string, cooldownMs: number): Promise<boolean> {
  const cutoff = new Date(Date.now() - cooldownMs).toISOString();
  const now = new Date().toISOString();

  try {
    // Take the slot only if the last send is older than the cooldown. Conditional inside the
    // UPDATE, not checked first and written after, so simultaneous runs produce one winner.
    const { data: refreshed, error: updateError } = await supabaseAdmin
      .from('ops_alert_log')
      .update({ last_sent_at: now })
      .eq('key', key)
      .lt('last_sent_at', cutoff)
      .select('key');

    if (updateError) {
      console.error('[OpsAlert] cooldown check failed:', updateError.message);
      return false;
    }
    if (refreshed && refreshed.length > 0) return true;

    // No row updated: either the key is new, or it was sent recently. Inserting tells the two
    // apart without a read — a row that already exists, given the UPDATE above did not match,
    // can only be one still inside its cooldown.
    //
    // ON CONFLICT DO NOTHING rather than a plain INSERT caught on its unique violation: same
    // atomic claim, but a refused claim returns no row instead of raising an error, and Postgres
    // logs every raised error. With this checked on every cron run, the plain INSERT filled the
    // project's Postgres log with "duplicate key value violates unique constraint" lines.
    const { data: claimed, error: insertError } = await supabaseAdmin
      .from('ops_alert_log')
      .upsert({ key, last_sent_at: now }, { onConflict: 'key', ignoreDuplicates: true })
      .select('key');

    if (insertError) {
      console.error('[OpsAlert] cooldown claim failed:', insertError.message);
      return false;
    }
    return (claimed?.length ?? 0) > 0;
  } catch (err) {
    console.error('[OpsAlert] cooldown claim threw:', (err as Error).message);
    return false;
  }
}
