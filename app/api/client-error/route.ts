import { requireUser } from '@/lib/auth/session';
import { redactEmail } from '@/lib/log';
import { NextResponse, after } from 'next/server';
import { GAS_POLICY_LIMIT } from '@/lib/errors/appErrors';

/** One gas-policy email per hour at most, however many users hit the limit. */
const GAS_POLICY_ALERT_EVERY_MS = 60 * 60 * 1000;

/**
 * POST /api/client-error
 *
 * Transfers, withdrawals and bridge claims run in the browser, so their failures used to land
 * only in the user's own console and never in the server log. The error toast reports here
 * (lib/errors/report.ts) and this writes one line — who, which page, what failed — that sits
 * next to the server's own lines for the same request.
 */
const clean = (v: unknown, max: number) =>
  typeof v === 'string' ? v.replace(/\s+/g, ' ').trim().slice(0, max) : '';

export async function POST(req: Request) {
  let email: string;
  try {
    ({ email } = await requireUser());
  } catch {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  const body = await req.json().catch(() => ({}));
  const message = clean(body.message, 600);
  if (!message) return new NextResponse(null, { status: 204 });

  const shown = clean(body.shown, 200);
  const at = clean(body.at, 300);
  console.error(
    `[Client] ${redactEmail(email)} on ${clean(body.page, 100) || '?'}: ${message}` +
      (shown && shown !== message ? ` (user saw: "${shown}")` : '') +
      (at ? ` [at ${at}]` : ''),
  );

  // Sponsored sends fail in the browser, so this report is the only way the server learns of it.
  // Matched on the full report: the sponsor's phrase can follow a long request body.
  const policyLimit = typeof body.message === 'string' ? body.message.slice(0, 8000).match(GAS_POLICY_LIMIT)?.[0] : undefined;
  if (policyLimit) {
    console.error(`[GasPolicy] LIMIT REACHED (reported by ${redactEmail(email)}): ${message}`);
    after(async () => {
      try {
        const { claimAlertSlot } = await import('@/lib/ops/alert-cooldown');
        if (!(await claimAlertSlot('gas-policy-limit', GAS_POLICY_ALERT_EVERY_MS))) return;
        const { sendGasPolicyLimitAlert } = await import('@/lib/email/admin-alerts');
        // Only the matched phrase goes in the email, never other text the client sent.
        if (!(await sendGasPolicyLimitAlert({ detail: policyLimit }))) {
          // Not sent, so the next report may try again.
          const { supabaseAdmin } = await import('@/lib/supabase/adminClient');
          await supabaseAdmin.from('ops_alert_log').delete().eq('key', 'gas-policy-limit');
        }
      } catch (err) {
        console.error('[GasPolicy] alert failed:', err);
      }
    });
  }
  return new NextResponse(null, { status: 204 });
}
