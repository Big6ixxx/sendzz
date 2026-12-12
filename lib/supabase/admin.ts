'use server';

import type {
  AdminDateRange,
  AdminPendingRefund,
  AdminStuckWithdrawal,
  AdminTransaction,
  AdminUserDetail,
} from '@/types/admin';
import { getAdminSession, requireAdmin } from '@/lib/admin/auth';
import { diditConsoleSessionUrl } from '@/lib/kyc/didit-client';
import { refundDestination } from '@/lib/ramp/refund';
import { markRefundDeposit, normalizeTxHash, REFUNDED_WITHDRAWAL_COLUMNS, type RefundedWithdrawal } from '@/lib/ramp/refund-deposits';
import {
  isPayable,
  resolvePayoutDestination,
  type SavedContact,
} from '@/lib/ramp/payout-destination';
import { supabaseAdmin } from './adminClient';

/**
 * Every export below is a Server Action — a POST endpoint anyone can invoke. So each one opens
 * with `requireAdmin()`, which derives the caller's identity from their session cookie. None of
 * them accept an email to authorise against: a caller-supplied identity is not an identity.
 */

/** Is the *current session* an approved admin? Takes no argument, by design. */
export async function checkIsAdmin(accessToken?: string): Promise<boolean> {
  return (await getAdminSession(accessToken)) !== null;
}

/**
 * Every row of a query, read a page at a time.
 *
 * The database API returns at most 1000 rows per request, silently. The admin reads below load
 * whole tables and add them up in code, so past 1000 rows they were quietly dropping the rest:
 * withdrawals passed 1000 and the dashboard's volume fell short of the explore page's by the
 * missing rows.
 *
 * Paged by id, each page starting after the last id seen (`afterId`), never by offset: a row
 * inserted mid-read shifts every later offset, which showed a row twice and counted it twice.
 * The query must select `id`. Any order the caller wants is applied in code afterwards.
 *
 * A failed page throws. Returning the pages read so far gave totals that looked right and were
 * short, with nothing on the dashboard to say so.
 */
const PAGE_SIZE = 1000;
async function readAll<T extends { id: string | number }>(
  page: (after: string | null) => PromiseLike<{ data: T[] | null; error: { message: string } | null }>,
): Promise<{ data: T[]; error: null }> {
  const rows: T[] = [];
  let after: string | null = null;
  for (;;) {
    const { data, error } = await page(after);
    if (error) throw new Error(`Admin read failed: ${error.message}`);
    // Only an empty page ends the read. A short one is not proof of the end: the server may cap
    // pages below PAGE_SIZE, and stopping there would drop the rest without a word.
    if (!data?.length) return { data: rows, error: null };
    rows.push(...data);
    after = String(data[data.length - 1]!.id);
  }
}

type KeysetQuery = { gt(column: string, value: string): KeysetQuery; order(column: string): KeysetQuery; limit(n: number): KeysetQuery };
/** One page of `query` for `readAll`: ordered by id, starting after `after`. */
function afterId<Q>(query: Q, after: string | null): Q {
  let q = query as unknown as KeysetQuery;
  if (after !== null) q = q.gt('id', after);
  return q.order('id').limit(PAGE_SIZE) as unknown as Q;
}

export async function getAdminStats(accessToken?: string) {
  await requireAdmin(accessToken);

  const last24h = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();

  const [
    { data: d },
    { data: w },
    { data: t },
    { count: u },
    { data: activeD },
    { data: activeW },
    { data: activeT },
    { data: activeB },
    { data: b },
  ] = await Promise.all([
    readAll((after) => afterId(supabaseAdmin.from('deposits').select('id, amount_usdc, status'), after)),
    readAll((after) => afterId(supabaseAdmin.from('withdrawals').select('id, amount_usdc, status'), after)),
    readAll((after) => afterId(supabaseAdmin.from('transfers').select('id, amount, status'), after)),
    supabaseAdmin.from('users').select('*', { count: 'exact', head: true }),
    readAll((after) => afterId(supabaseAdmin.from('deposits').select('id, user_id').gte('created_at', last24h), after)),
    readAll((after) => afterId(supabaseAdmin.from('withdrawals').select('id, user_id').gte('created_at', last24h), after)),
    readAll((after) => afterId(supabaseAdmin.from('transfers').select('id, sender_id, recipient_id').gte('created_at', last24h), after)),
    readAll((after) => afterId(supabaseAdmin.from('bridge_transactions').select('id, user_id').gte('created_at', last24h), after)),
    readAll((after) => afterId(supabaseAdmin.from('bridge_transactions').select('id, amount, attestation_status'), after)),
  ]);

  const activeUserIds = new Set([
    ...(activeD || []).map((x) => x.user_id),
    ...(activeW || []).map((x) => x.user_id),
    ...(activeT || []).map((x) => x.sender_id),
    ...(activeT || []).map((x) => x.recipient_id).filter(Boolean),
    ...(activeB || []).map((x) => x.user_id),
  ]);

  const confirmedDeposits = d?.filter((x) => x.status === 'confirmed') || [];
  // Only 'completed' withdrawals count — 'processing' means the USDC transfer was sent
  // but Paycrest hasn't settled yet, so it must NOT be counted as confirmed volume.
  const confirmedWithdrawals = w?.filter((x) => x.status === 'completed') || [];
  const confirmedTransfers = t?.filter((x) => x.status === 'completed') || [];
  const confirmedBridges = b?.filter((x) => x.attestation_status === 'complete') || [];

  const totalDeposits = confirmedDeposits.reduce((acc, curr) => acc + (Number(curr.amount_usdc) || 0), 0);
  const totalWithdrawals = confirmedWithdrawals.reduce((acc, curr) => acc + (Number(curr.amount_usdc) || 0), 0);
  const totalTransfers = confirmedTransfers.reduce((acc, curr) => acc + (Number(curr.amount) || 0), 0);
  const totalBridges = confirmedBridges.reduce((acc, curr) => acc + (Number(curr.amount) || 0), 0);

  const pendingDepositsCount = d?.filter((x) => x.status === 'pending').length || 0;
  const pendingWithdrawalsCount = w?.filter((x) => x.status === 'processing' || x.status === 'awaiting_verification').length || 0;
  const pendingBridgesCount = b?.filter((x) => x.attestation_status === 'pending').length || 0;

  return {
    totalUsers: u || 0,
    totalVolume: totalDeposits + totalWithdrawals + totalTransfers + totalBridges,
    totalDeposits,
    totalWithdrawals,
    totalTransfers,
    totalBridges,
    activeUsers24h: activeUserIds.size,
    pendingActions: pendingDepositsCount + pendingWithdrawalsCount + pendingBridgesCount,
  };
}

/** Start of a reporting window, or undefined for 'all' (no lower bound). */
function dateRangeStart(range: AdminDateRange | undefined): string | undefined {
  if (!range || range === 'all') return undefined;
  const now = new Date();
  if (range === '7d') now.setDate(now.getDate() - 7);
  else if (range === '30d') now.setDate(now.getDate() - 30);
  else if (range === '6m') now.setMonth(now.getMonth() - 6);
  else if (range === '1y') now.setFullYear(now.getFullYear() - 1);
  return now.toISOString();
}

export async function getAdminTransactions(
  filterType?: string,
  dateRange?: AdminDateRange,
  accessToken?: string,
): Promise<AdminTransaction[]> {
  await requireAdmin(accessToken);

  const startDate = dateRangeStart(dateRange);

  const applyDateFilter = <T extends { gte: (col: string, val: string) => T }>(
    query: T,
  ): T => (startDate ? query.gte('created_at', startDate) : query);

  const [{ data: transfers }, { data: deposits }, { data: withdrawals }, { data: bridges }] =
    await Promise.all([
      readAll((after) => afterId(applyDateFilter(supabaseAdmin.from('transfers').select('*')), after)),
      readAll((after) => afterId(applyDateFilter(supabaseAdmin.from('deposits').select('*')), after)),
      readAll((after) => afterId(applyDateFilter(supabaseAdmin.from('withdrawals').select('*')), after)),
      readAll((after) => afterId(applyDateFilter(supabaseAdmin.from('bridge_transactions').select('*')), after)),
    ]);

  const all: AdminTransaction[] = [
    ...(transfers || []).map((t) => ({ ...t, tx_type: 'transfer' as const })),
    ...(deposits || []).map((d) => ({ ...d, tx_type: 'deposit' as const, amount: d.amount_usdc || 0 })),
    ...(withdrawals || []).map((w) => ({ ...w, tx_type: 'withdrawal' as const, amount: w.amount_usdc || 0 })),
    ...(bridges || []).map((b) => ({ ...b, tx_type: 'bridge' as const, status: b.attestation_status })),
  ].sort((a, b) => new Date(b.created_at).getTime() - new Date(a.created_at).getTime());

  return filterType ? all.filter((t) => t.tx_type === filterType) : all;
}

export async function getAdminUsers(accessToken?: string) {
  await requireAdmin(accessToken);

  const { data: users } = await readAll((after) =>
    afterId(supabaseAdmin.from('users').select('*'), after),
  );

  // Newest account first, as the list has always shown.
  users.sort((a, b) => String(b.created_at).localeCompare(String(a.created_at)));

  const [{ data: d }, { data: w }, { data: t }, { data: b }] = await Promise.all([
    readAll((after) => afterId(supabaseAdmin.from('deposits').select('id, user_id, amount_usdc, status'), after)),
    readAll((after) => afterId(supabaseAdmin.from('withdrawals').select('id, user_id, amount_usdc, status'), after)),
    readAll((after) => afterId(supabaseAdmin.from('transfers').select('id, sender_id, sender_email, recipient_id, recipient_email, amount, status'), after)),
    readAll((after) => afterId(supabaseAdmin.from('bridge_transactions').select('id, user_id, amount, attestation_status'), after)),
  ]);

  return users.map((user) => {
    const userEmail = user.email.toLowerCase();
    const userDeposits = d?.filter((x) => x.user_id === user.id && x.status === 'confirmed') || [];
    const total_deposits = userDeposits.reduce((a, b) => a + (Number(b.amount_usdc) || 0), 0);
    const userWithdrawals = w?.filter((x) => x.user_id === user.id && x.status === 'completed') || [];
    const total_withdrawals = userWithdrawals.reduce((a, b) => a + (Number(b.amount_usdc) || 0), 0);
    const userTransfersSent = t?.filter((x) => (x.sender_id === user.id || x.sender_email?.toLowerCase() === userEmail) && x.status === 'completed') || [];
    const total_sent = userTransfersSent.reduce((a, b) => a + (Number(b.amount) || 0), 0);
    const userTransfersReceived = t?.filter((x) => (x.recipient_id === user.id || x.recipient_email?.toLowerCase() === userEmail) && x.status === 'completed') || [];
    const total_received = userTransfersReceived.reduce((a, b) => a + (Number(b.amount) || 0), 0);
    const userBridges = b?.filter((x) => x.user_id === user.id && x.attestation_status === 'complete') || [];
    const total_bridge = userBridges.reduce((a, b) => a + (Number(b.amount) || 0), 0);
    return { ...user, total_volume: total_deposits + total_withdrawals + total_sent + total_received + total_bridge, total_deposits, total_withdrawals, total_sent, total_received, total_bridge };
  });
}

/**
 * Everything the admin user-detail view needs for one account, in a single round-trip:
 * profile, wallets, KYC state, lifetime totals, and the transactions inside `dateRange`.
 *
 * Totals are deliberately LIFETIME and independent of `dateRange` — they describe the account,
 * so re-filtering the table shouldn't appear to change how much the user has ever moved. Only
 * `transactions` narrows, and that's what the table and the export both read.
 *
 * Transfers are matched on id OR email because a transfer can predate the recipient having an
 * account: `recipient_id` is null until they sign up, and the email is the only link back. The
 * same rule is used by the user's own history, so admin and user see the same set.
 */
export async function getAdminUserDetail(
  userId: string,
  dateRange: AdminDateRange = '30d',
  accessToken?: string,
): Promise<AdminUserDetail> {
  await requireAdmin(accessToken);

  const { data: user, error: userError } = await supabaseAdmin
    .from('users')
    .select('*')
    .eq('id', userId)
    .single();

  if (userError || !user) throw new Error('User not found');
  const email = user.email.toLowerCase();

  const startDate = dateRangeStart(dateRange);
  const inRange = <T extends { gte: (col: string, val: string) => T }>(q: T): T =>
    startDate ? q.gte('created_at', startDate) : q;

  const [{ data: kyc }, { data: deposits }, { data: withdrawals }, { data: transfers }, { data: bridges }] =
    await Promise.all([
      supabaseAdmin
        .from('kyc_verifications')
        .select('status, didit_session_id, updated_at')
        .eq('user_id', userId)
        .maybeSingle(),
      inRange(supabaseAdmin.from('deposits').select('*').eq('user_id', userId)),
      inRange(supabaseAdmin.from('withdrawals').select('*').eq('user_id', userId)),
      inRange(
        supabaseAdmin
          .from('transfers')
          .select('*')
          .or(
            `sender_id.eq.${userId},recipient_id.eq.${userId},` +
              `sender_email.eq.${email},recipient_email.eq.${email}`,
          ),
      ),
      inRange(supabaseAdmin.from('bridge_transactions').select('*').eq('user_id', userId)),
    ]);

  const transactions: AdminTransaction[] = [
    ...(transfers ?? []).map((t) => ({ ...t, tx_type: 'transfer' as const })),
    ...(deposits ?? []).map((d) => ({ ...d, tx_type: 'deposit' as const, amount: d.amount_usdc || 0 })),
    ...(withdrawals ?? []).map((w) => ({ ...w, tx_type: 'withdrawal' as const, amount: w.amount_usdc || 0 })),
    ...(bridges ?? []).map((b) => ({ ...b, tx_type: 'bridge' as const, status: b.attestation_status })),
  ].sort((a, b) => new Date(b.created_at).getTime() - new Date(a.created_at).getTime());

  // Lifetime totals — a separate, unfiltered pass. Only settled rows count, matching the
  // definitions used by the directory and the platform stats so the numbers reconcile.
  const [{ data: allD }, { data: allW }, { data: allT }, { data: allB }] = await Promise.all([
    supabaseAdmin.from('deposits').select('amount_usdc, status').eq('user_id', userId),
    supabaseAdmin.from('withdrawals').select('amount_usdc, status').eq('user_id', userId),
    supabaseAdmin
      .from('transfers')
      .select('sender_id, sender_email, recipient_id, recipient_email, amount, status')
      .or(
        `sender_id.eq.${userId},recipient_id.eq.${userId},` +
          `sender_email.eq.${email},recipient_email.eq.${email}`,
      ),
    supabaseAdmin.from('bridge_transactions').select('amount, attestation_status').eq('user_id', userId),
  ]);

  const sum = (rows: { amount?: unknown; amount_usdc?: unknown }[]) =>
    rows.reduce((acc, r) => acc + (Number(r.amount ?? r.amount_usdc) || 0), 0);

  const isSender = (t: { sender_id?: string | null; sender_email?: string | null }) =>
    t.sender_id === userId || t.sender_email?.toLowerCase() === email;

  const totalDeposits = sum((allD ?? []).filter((x) => x.status === 'confirmed'));
  const totalWithdrawals = sum((allW ?? []).filter((x) => x.status === 'completed'));
  const settledTransfers = (allT ?? []).filter((x) => x.status === 'completed');
  const totalSent = sum(settledTransfers.filter(isSender));
  const totalReceived = sum(settledTransfers.filter((t) => !isSender(t)));
  const totalBridged = sum((allB ?? []).filter((x) => x.attestation_status === 'complete'));

  return {
    user,
    kyc: {
      status: kyc?.status ?? 'not_started',
      diditSessionId: kyc?.didit_session_id ?? null,
      updatedAt: kyc?.updated_at ?? null,
      // Built server-side so the console template never has to reach the browser.
      consoleUrl: kyc?.didit_session_id ? diditConsoleSessionUrl(kyc.didit_session_id) : null,
    },
    totals: {
      deposits: totalDeposits,
      withdrawals: totalWithdrawals,
      sent: totalSent,
      received: totalReceived,
      bridged: totalBridged,
      volume: totalDeposits + totalWithdrawals + totalSent + totalReceived + totalBridged,
    },
    transactions,
  };
}

export async function getAdminAnalytics(
  period: '7d' | '30d' | 'all' = '7d',
  accessToken?: string,
) {
  await requireAdmin(accessToken);

  const days = period === 'all' ? 90 : period === '30d' ? 30 : 7;
  const startDate = new Date();
  startDate.setDate(startDate.getDate() - days);
  const startDateIso = startDate.toISOString();

  const [{ data: transfers }, { data: deposits }, { data: withdrawals }, { data: bridges }, { data: newUsers }] =
    await Promise.all([
      readAll((after) => afterId(supabaseAdmin.from('transfers').select('id, amount, status, created_at').gte('created_at', startDateIso), after)),
      readAll((after) => afterId(supabaseAdmin.from('deposits').select('id, amount_usdc, status, created_at').gte('created_at', startDateIso), after)),
      readAll((after) => afterId(supabaseAdmin.from('withdrawals').select('id, amount_usdc, status, created_at').gte('created_at', startDateIso), after)),
      readAll((after) => afterId(supabaseAdmin.from('bridge_transactions').select('id, amount, attestation_status, created_at').gte('created_at', startDateIso), after)),
      readAll((after) => afterId(supabaseAdmin.from('users').select('id, created_at').gte('created_at', startDateIso), after)),
    ]);

  const chartData: Record<string, { date: string; volume: number; users: number }> = {};
  for (let i = 0; i < days; i++) {
    const d = new Date();
    d.setDate(d.getDate() - i);
    const dateStr = d.toISOString().split('T')[0];
    chartData[dateStr] = { date: dateStr, volume: 0, users: 0 };
  }

  const txEvents = [
    ...(transfers || []).filter((x) => x.status === 'completed' && x.created_at).map((x) => ({ a: Number(x.amount), d: x.created_at })),
    ...(deposits || []).filter((x) => x.status === 'confirmed' && x.created_at).map((x) => ({ a: Number(x.amount_usdc), d: x.created_at })),
    ...(withdrawals || []).filter((x) => x.status === 'completed' && x.created_at).map((x) => ({ a: Number(x.amount_usdc), d: x.created_at })),
    ...(bridges || []).filter((x) => x.attestation_status === 'complete' && x.created_at).map((x) => ({ a: Number(x.amount), d: x.created_at })),
  ];

  txEvents.forEach((tx) => {
    if (!tx.d) return;
    const dateStr = tx.d.split('T')[0];
    if (chartData[dateStr]) chartData[dateStr].volume += tx.a;
  });

  (newUsers || []).forEach((u) => {
    if (!u.created_at) return;
    const dateStr = u.created_at.split('T')[0];
    if (chartData[dateStr]) chartData[dateStr].users += 1;
  });

  return Object.values(chartData).sort((a, b) => a.date.localeCompare(b.date));
}

export async function getAdminLogs(type: 'webhooks' | 'audit', accessToken?: string) {
  await requireAdmin(accessToken);

  if (type === 'webhooks') {
    const { data, error } = await supabaseAdmin.from('webhook_events').select('*').order('created_at', { ascending: false }).limit(100);
    if (error) throw error;
    return data || [];
  } else {
    const { data, error } = await supabaseAdmin.from('audit_logs').select('*').order('created_at', { ascending: false }).limit(100);
    if (error) throw error;
    return data || [];
  }
}

/**
 * Withdrawals that owe the user their USDC back.
 *
 * `refund_owed_usdc` is set only when a withdrawal failed AFTER the deposit landed — the user's
 * money left their wallet and no payout was made. A null `refund_tx_hash` means we still owe it.
 *
 * These do not surface anywhere else. The one that prompted this was found because the user
 * complained; the withdrawal itself read as "failed", which looks identical to a withdrawal
 * where nothing was ever sent and nobody is owed anything.
 */
export async function getPendingRefunds(
  accessToken?: string,
): Promise<AdminPendingRefund[]> {
  await requireAdmin(accessToken);

  const { data: rows, error } = await supabaseAdmin
    .from('withdrawals')
    .select(
      'id, user_id, provider_order_id, provider, provider_metadata, status, amount_usdc, refund_owed_usdc, refund_tx_hash, refunded_at, fiat_amount, fiat_currency, source_chain, tx_hash, created_at, bank_account_masked, pending_beneficiary, institution_code',
    )
    .not('refund_owed_usdc', 'is', null)
    .is('refund_tx_hash', null)
    .order('created_at', { ascending: false });

  if (error) {
    console.error('[Admin] getPendingRefunds failed:', error.message);
    return [];
  }
  if (!rows || rows.length === 0) return [];

  // Emails and refund destinations in one lookup rather than per row.
  const userIds = Array.from(new Set(rows.map((r) => r.user_id)));
  const { data: users } = await supabaseAdmin
    .from('users')
    .select('id, email, smart_account_address, solana_address, stellar_address')
    .in('id', userIds);

  const byId = new Map((users ?? []).map((u) => [u.id, u]));

  // Tier-2 input for resolvePayoutDestination — fetched once for every user on the list
  // rather than per row.
  const { data: contactRows } = await supabaseAdmin
    .from('bank_contacts')
    .select('user_id, bank_name, bank_code, account_number, account_name')
    .in('user_id', userIds);

  const contactsByUser = new Map<string, SavedContact[]>();
  for (const c of contactRows ?? []) {
    const list = contactsByUser.get(c.user_id) ?? [];
    list.push(c);
    contactsByUser.set(c.user_id, list);
  }

  return rows.map((r) => {
    const u = byId.get(r.user_id);
    const meta = (r.provider_metadata ?? null) as { fee_usdc?: number | string } | null;
    const chain = r.source_chain;
    const refundAddress = refundDestination(chain, u);

    const amountUsdc = Number(r.amount_usdc ?? 0);
    const owedUsdc = Number(r.refund_owed_usdc ?? 0);

    const destination = resolvePayoutDestination({
      sealedBeneficiary: r.pending_beneficiary,
      bankAccountMasked: r.bank_account_masked,
      contacts: contactsByUser.get(r.user_id) ?? [],
    });

    return {
      withdrawalId: r.id,
      orderId: r.provider_order_id,
      userId: r.user_id,
      email: u?.email ?? null,
      refundAddress,
      owedUsdc,
      amountUsdc,
      // Derived rather than stored, so it always agrees with what was actually charged.
      feeUsdc: Math.max(0, owedUsdc - amountUsdc) || Number(meta?.fee_usdc ?? 0),
      fiatAmount: r.fiat_amount,
      fiatCurrency: r.fiat_currency,
      chain,
      txHash: r.tx_hash,
      provider: r.provider,
      status: r.status,
      createdAt: r.created_at,
      payout: {
        accountNumber: destination.accountNumber,
        accountName: destination.accountName,
        bankName: destination.bankName,
        masked: destination.masked,
        source: destination.source,
        payable: isPayable(destination),
      },
      refundTxHash: r.refund_tx_hash,
      refundedAt: r.refunded_at,
    } satisfies AdminPendingRefund;
  });
}

/**
 * Withdrawals stuck at the provider (lib/ramp/stuck-withdrawals): the USDC arrived, no payout
 * followed, the admins were emailed. Still processing, so not on the refunds list above.
 */
export async function getStuckWithdrawals(accessToken?: string): Promise<AdminStuckWithdrawal[]> {
  await requireAdmin(accessToken);
  const { stuckWithdrawalIds } = await import('@/lib/ramp/stuck-withdrawals');
  // Thrown, not emptied: a list that silently shows nothing reads as "nothing stuck".
  const stuck = await stuckWithdrawalIds().catch((e) => {
    console.error('[Admin] getStuckWithdrawals failed:', e instanceof Error ? e.message : e);
    throw new Error('Could not load the stuck withdrawals.');
  });
  if (!stuck.size) return [];

  // Fifty ids per request, as the alert lookup does: one `in` list of every stuck id could
  // overrun the URL just when many are stuck.
  const ids = [...stuck.keys()];
  const rows = [];
  for (let i = 0; i < ids.length; i += 50) {
    const { data, error } = await supabaseAdmin
      .from('withdrawals')
      .select(
        'id, user_id, provider_order_id, provider, amount_usdc, fiat_amount, fiat_currency, source_chain, tx_hash, created_at, bank_account_masked, pending_beneficiary',
      )
      .in('id', ids.slice(i, i + 50));
    if (error) {
      console.error('[Admin] getStuckWithdrawals failed:', error.message);
      throw new Error('Could not load the stuck withdrawals.');
    }
    rows.push(...(data ?? []));
  }
  if (!rows.length) return [];
  rows.sort((a, b) => b.created_at.localeCompare(a.created_at));

  const userIds = Array.from(new Set(rows.map((r) => r.user_id)));
  const [{ data: users }, { data: contactRows }] = await Promise.all([
    // Emails are only labels here. If they cannot be read the list still shows, without them:
    // an admin needs the stuck withdrawals most when the database is struggling.
    readAll((after) => afterId(supabaseAdmin.from('users').select('id, email').in('id', userIds), after)).catch(
      (e: Error) => {
        console.error('[Admin] getStuckWithdrawals: user emails unreadable:', e.message);
        return { data: [] as { id: string; email: string }[], error: null };
      },
    ),
    supabaseAdmin
      .from('bank_contacts')
      .select('user_id, bank_name, bank_code, account_number, account_name')
      .in('user_id', userIds),
  ]);
  const emailById = new Map((users ?? []).map((u) => [u.id, u.email]));

  return rows.map((r) => {
    const destination = resolvePayoutDestination({
      sealedBeneficiary: r.pending_beneficiary,
      bankAccountMasked: r.bank_account_masked,
      contacts: (contactRows ?? []).filter((c) => c.user_id === r.user_id),
    });
    return {
      withdrawalId: r.id,
      orderId: r.provider_order_id,
      email: emailById.get(r.user_id) ?? null,
      amountUsdc: Number(r.amount_usdc ?? 0),
      fiatAmount: r.fiat_amount,
      fiatCurrency: r.fiat_currency,
      chain: r.source_chain,
      txHash: r.tx_hash,
      provider: r.provider,
      createdAt: r.created_at,
      alertedAt: stuck.get(r.id)!.alertedAt,
      finding: stuck.get(r.id)!.finding,
      payout: {
        accountNumber: destination.accountNumber,
        accountName: destination.accountName,
        bankName: destination.bankName,
        masked: destination.masked,
        payable: isPayable(destination),
      },
    } satisfies AdminStuckWithdrawal;
  });
}

/** A stuck withdrawal was paid on the provider's dashboard: mark it completed, send the receipt. */
export async function markStuckWithdrawalPaid(
  withdrawalId: string,
  accessToken?: string,
): Promise<{ ok: boolean; reason?: string }> {
  const session = await requireAdmin(accessToken);
  const { completeStuckWithdrawal } = await import('@/lib/ramp/stuck-withdrawals');
  try {
    return await completeStuckWithdrawal(withdrawalId, session?.email ?? 'admin');
  } catch (e) {
    console.error('[Admin] markStuckWithdrawalPaid failed:', e);
    return { ok: false, reason: 'Could not mark it paid. Nothing was changed.' };
  }
}

/** A stuck withdrawal will not be paid: fail it, which moves it to the refunds owed. */
export async function failStuckWithdrawalAction(
  withdrawalId: string,
  accessToken?: string,
): Promise<{ ok: boolean; reason?: string }> {
  const session = await requireAdmin(accessToken);
  const { failStuckWithdrawal } = await import('@/lib/ramp/stuck-withdrawals');
  try {
    return await failStuckWithdrawal(withdrawalId, session?.email ?? 'admin');
  } catch (e) {
    console.error('[Admin] failStuckWithdrawalAction failed:', e);
    return { ok: false, reason: 'Could not fail it. Nothing was changed.' };
  }
}

/**
 * Settle a withdrawal debt by paying the fiat instead of reversing the USDC.
 *
 * The operator has already sent the money from their own bank — this records that, it does not
 * move anything. What it must get right is the AFTER state: a manual payout delivered exactly
 * what an automatic one delivers, so the row becomes `completed` and the user gets the same
 * notification and receipt they would have got had it never failed.
 *
 * `triggerWithdrawalNotifications` is reused rather than reimplemented for that reason — it is
 * the same call the automatic path makes, so preferences, the in-app notification, the email
 * template and the receipt cannot drift between the two routes.
 */
export async function markFiatPayoutSent(
  withdrawalId: string,
  note?: string,
  accessToken?: string,
): Promise<{ ok: boolean; reason?: string }> {
  const session = await requireAdmin(accessToken);

  const { data, error } = await supabaseAdmin.rpc('finalize_withdrawal_fiat_payout', {
    p_withdrawal_id: withdrawalId,
    p_admin_email: session?.email ?? null,
    p_note: (note || '').trim() || null,
  });

  if (error) {
    console.error('[Admin] markFiatPayoutSent failed:', error.message);
    return {
      ok: false,
      reason: /owes nothing/i.test(error.message)
        ? 'This withdrawal does not owe anything — nothing to pay out.'
        : 'Could not record the payout.',
    };
  }

  if (data === false) {
    return { ok: false, reason: 'This withdrawal is already settled.' };
  }

  // The user's side of it: identical to an automatic payout, by construction.
  try {
    const { data: row } = await supabaseAdmin
      .from('withdrawals')
      .select('provider_order_id, paycrest_order_id')
      .eq('id', withdrawalId)
      .maybeSingle();

    const orderId = row?.provider_order_id ?? row?.paycrest_order_id ?? null;
    if (orderId) {
      const { triggerWithdrawalNotifications } = await import('./transactions');
      await triggerWithdrawalNotifications(orderId, 'completed');
    } else {
      console.error(`[Admin] fiat payout ${withdrawalId} recorded but has no order id — user not notified.`);
    }
  } catch (e) {
    // The money is paid and the row says so. A failed notification must not undo that, but it
    // does mean someone was not told, so it is logged loudly rather than swallowed.
    console.error('[Admin] fiat payout recorded but notification failed:', e);
  }

  console.log(
    `[Admin] fiat payout recorded for withdrawal ${withdrawalId} by ${session?.email ?? 'admin'}`,
  );
  return { ok: true };
}

/**
 * Record that a refund has been paid.
 *
 * Takes the on-chain hash of the transfer that paid it — a refund with no evidence is not a
 * refund. The database refuses a duplicate hash outright, and the RPC returns false rather than
 * paying twice if the debt is already settled, so two operators acting at once cannot both
 * succeed. Sets the withdrawal to `reversed`, the same state Paycrest reports for a refund.
 */
export async function markRefundPaid(
  withdrawalId: string,
  refundTxHash: string,
  amountUsdc?: number,
  accessToken?: string,
): Promise<{ ok: boolean; reason?: string }> {
  const session = await requireAdmin(accessToken);

  const hash = normalizeTxHash(refundTxHash || '');
  if (!hash) return { ok: false, reason: 'Enter the transaction hash of the refund.' };

  const { data, error } = await supabaseAdmin.rpc('finalize_withdrawal_refunded', {
    p_withdrawal_id: withdrawalId,
    p_refund_tx_hash: hash,
    p_amount_usdc: amountUsdc ?? null,
  });

  if (error) {
    // The unique index on refund_tx_hash rejects a hash already used for another refund.
    const duplicate = /duplicate key|unique constraint/i.test(error.message);
    console.error('[Admin] markRefundPaid failed:', error.message);
    return {
      ok: false,
      reason: duplicate
        ? 'That transaction has already been recorded as a refund for another withdrawal.'
        : 'Could not record the refund.',
    };
  }

  if (data === false) {
    return { ok: false, reason: 'This refund was already recorded.' };
  }

  console.log(
    `[Admin] refund recorded for withdrawal ${withdrawalId} (tx ${hash}) by ${session?.email ?? 'admin'}`,
  );

  // The refund reached the user's wallet like any payment; don't let it stand as a deposit.
  const { data: refunded } = await supabaseAdmin
    .from('withdrawals')
    .select(REFUNDED_WITHDRAWAL_COLUMNS)
    .eq('id', withdrawalId)
    .maybeSingle<RefundedWithdrawal>();
  if (refunded) await markRefundDeposit(refunded);
  return { ok: true };
}

// ── Blocklist ────────────────────────────────────────────────────────────────

export interface AdminBlockEntry {
  id: string;
  kind: 'email' | 'domain';
  value: string;
  reason: string | null;
  blockedBy: string;
  createdAt: string;
  unblockedAt: string | null;
  unblockedBy: string | null;
  accounts: number | null;
}

/** The latest block for each email or domain, active first, with how many accounts each covers. */
export async function getBlocklist(accessToken?: string): Promise<AdminBlockEntry[]> {
  await requireAdmin(accessToken);
  // Active blocks are read in full, so none can fall off the page; lifted ones only recently.
  const [active, lifted] = await Promise.all([
    readAll((after) => afterId(supabaseAdmin.from('blocklist').select('*').is('unblocked_at', null), after)),
    supabaseAdmin
      .from('blocklist')
      .select('*')
      .not('unblocked_at', 'is', null)
      .order('unblocked_at', { ascending: false })
      .limit(100),
  ]);
  const error = active.error ?? lifted.error;
  if (error) throw new Error(`Could not load the blocklist: ${error.message}`);

  // Latest row per value only; older rows stay in the table as the record.
  const seen = new Set<string>();
  const newestFirst = [...active.data].sort((a, b) => b.created_at.localeCompare(a.created_at));
  const rows = [...newestFirst, ...(lifted.data ?? [])].filter((r) => {
    const key = `${r.kind}|${r.value}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
  const { entryCovers } = await import('@/lib/security/blocklist');
  const like = (v: string) => v.replace(/[\\%_]/g, (c) => `\\${c}`);
  // Counted for active blocks only, with the same matching the block uses: candidates by
  // pattern, then checked exactly.
  const counts = await Promise.all(
    rows.map(async (r) => {
      if (r.unblocked_at) return null;
      if (r.kind === 'domain') {
        const v = like(r.value);
        const { count } = await supabaseAdmin
          .from('users')
          .select('id', { count: 'exact', head: true })
          .or(`email.ilike.%@${v},email.ilike.%.${v}`);
        return count ?? 0;
      }
      const [local, domain] = r.value.split('@') as [string, string];
      const gmail = domain === 'gmail.com' || domain === 'googlemail.com';
      let base = local.replace(/\+.*$/, '');
      if (gmail) base = base.replace(/\./g, '');
      // Gmail ignores dots, so allow anything between the letters; anything may follow for +tags.
      const pattern = (gmail ? [...base].map(like).join('%') : like(base)) + '%';
      const domains = gmail ? ['gmail.com', 'googlemail.com'] : [domain];
      const { data } = await supabaseAdmin
        .from('users')
        .select('email')
        .or(domains.map((d) => `email.ilike.${pattern}@${like(d)}`).join(','))
        .limit(1000);
      return (data ?? []).filter((u) => entryCovers(r, String(u.email).toLowerCase())).length;
    }),
  );
  return rows
    .map((r, i) => ({
      id: r.id,
      kind: r.kind,
      value: r.value,
      reason: r.reason,
      blockedBy: r.blocked_by,
      createdAt: r.created_at,
      unblockedAt: r.unblocked_at,
      unblockedBy: r.unblocked_by,
      accounts: counts[i]!,
    }));
}

/** Null when the admin table cannot be read, so a block is never checked against half a list. */
async function adminEmails(): Promise<string[] | null> {
  const { data, error } = await supabaseAdmin.from('platform_admins').select('email');
  if (error) {
    console.error('[Admin] could not read platform_admins:', error.message);
    return null;
  }
  const env = process.env.ADMIN_EMAILS?.split(',').map((e) => e.trim().toLowerCase()).filter(Boolean) ?? [];
  return [...new Set([...(data ?? []).map((a) => String(a.email).toLowerCase()), ...env])];
}

/** Block an email ("someone@site.com") or a whole domain ("site.com"). */
export async function blockEmailOrDomain(
  input: string,
  reason: string,
  accessToken?: string,
): Promise<{ ok: boolean; reason?: string }> {
  const session = await requireAdmin(accessToken);
  const { parseBlockValue, entryCovers, forgetBlocklist } = await import('@/lib/security/blocklist');
  const entry = parseBlockValue(input);
  if (!entry) return { ok: false, reason: 'Enter an email address or a domain such as example.com.' };

  // An admin could not undo a block on themselves.
  const admins = await adminEmails();
  if (!admins) return { ok: false, reason: 'Could not check the admin list. Try again.' };
  if (admins.some((a) => entryCovers(entry, a))) {
    return { ok: false, reason: 'That would block an admin account.' };
  }

  const { error } = await supabaseAdmin.from('blocklist').insert({
    kind: entry.kind,
    value: entry.value,
    reason: reason.trim() || null,
    blocked_by: session.email,
  });
  if (error) {
    if (/duplicate key|unique constraint/i.test(error.message)) return { ok: false, reason: 'That is already blocked.' };
    console.error('[Admin] block failed:', error.message);
    return { ok: false, reason: 'Could not save the block.' };
  }
  forgetBlocklist();
  console.warn(`[Admin] ${session.email} blocked ${entry.kind} ${entry.value}`);
  return { ok: true };
}

/** Stamps the row as lifted; it is never deleted. */
export async function unblockEntry(id: string, accessToken?: string): Promise<{ ok: boolean; reason?: string }> {
  const session = await requireAdmin(accessToken);
  const { forgetBlocklist } = await import('@/lib/security/blocklist');
  const { data, error } = await supabaseAdmin
    .from('blocklist')
    .update({ unblocked_at: new Date().toISOString(), unblocked_by: session.email })
    .eq('id', id)
    .is('unblocked_at', null)
    .select('kind, value');
  if (error) {
    console.error('[Admin] unblock failed:', error.message);
    return { ok: false, reason: 'Could not lift the block.' };
  }
  if (!data?.length) return { ok: false, reason: 'That block was already lifted.' };
  forgetBlocklist();
  console.warn(`[Admin] ${session.email} unblocked ${data[0]!.kind} ${data[0]!.value}`);
  return { ok: true };
}
