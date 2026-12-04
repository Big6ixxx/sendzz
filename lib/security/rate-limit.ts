/**
 * How often one caller may do one thing.
 *
 * Requiring a session ended the anonymous case on every route. It does not bound a patient
 * signed-in caller, and the things worth bounding are things a legitimate account can do:
 * guess a six-digit code, ask us to mail another one, probe whether an address has a wallet,
 * or spend our gas. See migration 060 for the shape of the counter and why it lives in
 * Postgres rather than memory.
 *
 * --- Failing open, deliberately ----------------------------------------------
 *
 * If the limiter itself cannot be reached, the request is ALLOWED. That is the opposite of how
 * the rest of this codebase fails, and the reasoning is specific rather than lazy: a limiter
 * that fails closed turns one unreachable table into a total outage — nobody can sign a
 * transaction, nobody can withdraw — in response to a problem that is not a security incident.
 * The endpoints behind it are all authenticated in their own right, so a brief window without
 * throttling is a degradation, where a brief window without the product is not.
 *
 * It is logged loudly, because a limiter quietly not limiting looks identical to a healthy one.
 */

import { headers } from 'next/headers';

import { supabaseAdmin } from '@/lib/supabase/adminClient';

export interface RateLimitResult {
  allowed: boolean;
  /** Attempts used in the current window, including this one. */
  used: number;
  /** When the window resets. */
  resetAt: Date | null;
  /** Seconds to wait, for a Retry-After header. */
  retryAfterSeconds: number;
}

export interface RateLimitRule {
  /** Distinguishes what is being limited: '2fa:verify', 'read', 'wallet:create'. */
  name: string;
  limit: number;
  windowMs: number;
}

/**
 * Sensible limits per kind of thing, in one place.
 *
 * Numbers chosen so a real person never meets them. Somebody mistyping a code four times in a
 * row is ordinary; somebody trying it twenty times in ten minutes is not a person.
 */
export const RATE_LIMITS = {
  /** Verifying a code. The brute-force surface: 6 digits is 10^6, so attempts must cost. */
  codeVerify: { name: '2fa:verify', limit: 10, windowMs: 15 * 60 * 1000 },

  /** Asking us to email a code. Low, because each one lands in somebody's inbox. */
  codeSend: { name: '2fa:send', limit: 5, windowMs: 60 * 60 * 1000 },

  /** Creating a wallet for a recipient. Each one costs a Privy user and an address. */
  walletCreate: { name: 'wallet:create', limit: 20, windowMs: 60 * 60 * 1000 },

  /** Looking up whether an email has a wallet. The enumeration surface. */
  recipientLookup: { name: 'recipient:lookup', limit: 60, windowMs: 60 * 60 * 1000 },

  /**
   * Saving the caller's own wallet addresses. Each call can ask Privy afresh and derive smart
   * accounts on chain. A dashboard load plus its retries is a handful; this leaves wide room.
   */
  addressRegister: { name: 'address:register', limit: 60, windowMs: 60 * 60 * 1000 },

  /** Chain reads and quotes. Generous — the UI polls some of these legitimately. */
  read: { name: 'read', limit: 120, windowMs: 5 * 60 * 1000 },

  /** Signing with our fee payer. Every call spends real money. */
  sponsor: { name: 'sponsor', limit: 30, windowMs: 10 * 60 * 1000 },

  /**
   * A sponsored claim that also creates the user's USDC token account, rent on us.
   *
   * A legitimate user needs this once. Unlimited, it is a rent farm: claim into a fresh account,
   * close it to collect the rent, repeat. A few per month leaves room for a wallet that was
   * genuinely closed and recreated.
   */
  solanaAtaRent: { name: 'solana-ata-rent', limit: 3, windowMs: 30 * 24 * 60 * 60 * 1000 },

  /**
   * A sponsored Solana send that opens a token account for its recipient (or our treasury),
   * rent on us.
   *
   * Unlike the claim case this one is legitimately repeated — every first send to a new address
   * opens an account — but it is the same rent farm if unbounded: send 1 USDC to a wallet you
   * own, close the account, keep the rent. Spent only when the send lands (see
   * lib/solana/sponsor), so a failed or abandoned send costs the user nothing.
   */
  solanaSendAtaRent: { name: 'solana-send-ata-rent', limit: 10, windowMs: 30 * 24 * 60 * 60 * 1000 },
} as const satisfies Record<string, RateLimitRule>;

/**
 * The caller's IP, as far as the platform will say.
 *
 * Only ever a fallback for unauthenticated callers, and treated as a weak signal: a forwarded
 * header can be spoofed and NAT puts whole offices behind one address. Where an account id is
 * available it is the better key, because it is the thing an attacker cannot cheaply change.
 */
async function callerIp(): Promise<string> {
  try {
    const h = await headers();
    const forwarded = h.get('x-forwarded-for');
    if (forwarded) return forwarded.split(',')[0]!.trim();
    return h.get('x-real-ip') ?? 'unknown';
  } catch {
    return 'unknown';
  }
}

/**
 * Spend one attempt. Returns whether it is allowed.
 *
 * `subject` should be an account id wherever one is known. Without it the caller's IP is used,
 * which is weaker but better than nothing on a route that runs before identity is resolved.
 */
export async function checkRateLimit(
  rule: RateLimitRule,
  subject?: string | null,
): Promise<RateLimitResult> {
  const who = subject ? `user:${subject}` : `ip:${await callerIp()}`;
  const key = `${rule.name}:${who}`;

  try {
    const { data, error } = await supabaseAdmin.rpc('consume_rate_limit', {
      p_key: key,
      p_limit: rule.limit,
      p_window_ms: rule.windowMs,
    });

    if (error) throw new Error(error.message);

    const row = Array.isArray(data) ? data[0] : data;
    if (!row) throw new Error('consume_rate_limit returned nothing');

    const resetAt = row.reset_at ? new Date(row.reset_at) : null;
    return {
      allowed: !!row.allowed,
      used: Number(row.used ?? 0),
      resetAt,
      retryAfterSeconds: resetAt
        ? Math.max(1, Math.ceil((resetAt.getTime() - Date.now()) / 1000))
        : 60,
    };
  } catch (err) {
    // See the module header: allowed, but loudly. A limiter that is quietly not limiting looks
    // exactly like a healthy one, and that is the failure worth being able to find in a log.
    console.error(
      `[RateLimit] NOT ENFORCING ${key} — the limiter is unreachable:`,
      (err as Error).message,
    );
    return { allowed: true, used: 0, resetAt: null, retryAfterSeconds: 0 };
  }
}

/**
 * Whether one more attempt WOULD be allowed, without spending it. `used` says how much of the
 * window is gone, for callers about to spend more than one.
 *
 * For limits on an outcome rather than an attempt — "we paid this rent" — where spending on a
 * try that then fails would charge the user for our failure. Read-then-act is racy by nature
 * (see consume_rate_limit), so callers still spend with `checkRateLimit` once the outcome lands;
 * a concurrent burst can overshoot by the size of the burst, and the caller must already be
 * bounded by an attempt limit for that to be acceptable.
 *
 * Fails open like `checkRateLimit`, for the same reasons.
 */
export async function peekRateLimit(
  rule: RateLimitRule,
  subject?: string | null,
): Promise<RateLimitResult> {
  const who = subject ? `user:${subject}` : `ip:${await callerIp()}`;
  const key = `${rule.name}:${who}`;

  try {
    const { data, error } = await supabaseAdmin
      .from('rate_limits')
      .select('window_start, count')
      .eq('key', key)
      .maybeSingle();
    if (error) throw new Error(error.message);
    return peekVerdict(rule, data, Date.now());
  } catch (err) {
    console.error(
      `[RateLimit] NOT ENFORCING ${key} (peek) — the limiter is unreachable:`,
      (err as Error).message,
    );
    return { allowed: true, used: 0, resetAt: null, retryAfterSeconds: 0 };
  }
}

/** The pure half of `peekRateLimit`: the same window arithmetic as consume_rate_limit. */
export function peekVerdict(
  rule: RateLimitRule,
  row: { window_start: string; count: number } | null,
  now: number,
): RateLimitResult {
  if (!row) return { allowed: true, used: 0, resetAt: null, retryAfterSeconds: 0 };
  const resetMs = new Date(row.window_start).getTime() + rule.windowMs;
  if (resetMs <= now) return { allowed: true, used: 0, resetAt: null, retryAfterSeconds: 0 };
  const used = Number(row.count ?? 0);
  return {
    allowed: used < rule.limit,
    used,
    resetAt: new Date(resetMs),
    retryAfterSeconds: Math.max(1, Math.ceil((resetMs - now) / 1000)),
  };
}

/** The 429 to return when a limit is hit, with the header a well-behaved client reads. */
export function rateLimitResponse(result: RateLimitResult): Response {
  return new Response(
    JSON.stringify({
      error: 'Too many attempts. Please wait a moment and try again.',
      retryAfterSeconds: result.retryAfterSeconds,
    }),
    {
      status: 429,
      headers: {
        'Content-Type': 'application/json',
        'Retry-After': String(result.retryAfterSeconds),
      },
    },
  );
}
