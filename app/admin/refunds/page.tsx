'use client';

/**
 * Refunds owed.
 *
 * Every row here is a person whose USDC left their wallet and never reached their bank. They
 * are not history — they are debts, and until now nothing surfaced them: the withdrawal read as
 * "failed", which looks identical to one where nothing was ever sent and nobody is owed a thing.
 * The only reason the first was found is that the user complained.
 *
 * Recording a refund needs the hash of the transfer that paid it, because a refund with no
 * evidence is not a refund. The database rejects a hash already used elsewhere and the RPC
 * refuses a debt that is already settled, so nobody can be paid twice from here.
 */

import { explorerTxUrl } from '@/lib/explorers';
import {
  failStuckWithdrawalAction,
  getPendingRefunds,
  getStuckWithdrawals,
  markFiatPayoutSent,
  markRefundPaid,
  markStuckWithdrawalPaid,
} from '@/lib/supabase/admin';
import type { AdminPendingRefund, AdminStuckWithdrawal } from '@/types/admin';
import { usePrivy } from '@privy-io/react-auth';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { format } from 'date-fns';
import { AlertTriangle, Check, Copy, ExternalLink, Loader2, RefreshCw } from 'lucide-react';
import { useState } from 'react';
import { toast } from 'sonner';

export default function AdminRefunds() {
  const { user, getAccessToken } = usePrivy();
  const queryClient = useQueryClient();
  const [openFor, setOpenFor] = useState<string | null>(null);
  const [hashInput, setHashInput] = useState('');

  const { data, isLoading, refetch, isRefetching } = useQuery({
    queryKey: ['admin-refunds', user?.email?.address],
    queryFn: async () => getPendingRefunds((await getAccessToken()) ?? undefined),
    enabled: !!user?.email?.address,
  });

  const refunds = data ?? [];

  const stuckQuery = useQuery({
    queryKey: ['admin-stuck', user?.email?.address],
    queryFn: async () => getStuckWithdrawals((await getAccessToken()) ?? undefined),
    enabled: !!user?.email?.address,
  });
  const stuck = stuckQuery.data ?? [];
  const settleStuck = useMutation({
    mutationFn: async ({ id, as }: { id: string; as: 'paid' | 'failed' }) => {
      const token = (await getAccessToken()) ?? undefined;
      return as === 'paid' ? markStuckWithdrawalPaid(id, token) : failStuckWithdrawalAction(id, token);
    },
    onSuccess: (res, { as }) => {
      if (!res.ok) {
        toast.error(res.reason ?? 'Could not update it.');
        return;
      }
      toast.success(
        as === 'paid'
          ? 'Marked completed. The user has their receipt.'
          : 'Failed. It is now in the refunds owed below.',
      );
      queryClient.invalidateQueries({ queryKey: ['admin-stuck'] });
      queryClient.invalidateQueries({ queryKey: ['admin-refunds'] });
    },
    onError: () => toast.error('Could not update it.'),
  });
  const totalOwed = refunds.reduce((t, r) => t + r.owedUsdc, 0);

  const record = useMutation({
    mutationFn: async ({ id, hash, amount }: { id: string; hash: string; amount: number }) =>
      markRefundPaid(id, hash, amount, (await getAccessToken()) ?? undefined),
    onSuccess: (res) => {
      if (!res.ok) {
        toast.error(res.reason ?? 'Could not record the refund.');
        return;
      }
      toast.success('Refund recorded — the withdrawal now shows as reversed.');
      setOpenFor(null);
      setHashInput('');
      queryClient.invalidateQueries({ queryKey: ['admin-refunds'] });
    },
    onError: () => toast.error('Could not record the refund.'),
  });

  /**
   * Settling by paying the bank instead of reversing.
   *
   * Confirmed separately from the reversal because the two are not interchangeable and cannot
   * both be undone: one returns USDC, the other declares the withdrawal delivered.
   */
  const payFiat = useMutation({
    mutationFn: async ({ id }: { id: string }) =>
      markFiatPayoutSent(id, undefined, (await getAccessToken()) ?? undefined),
    onSuccess: (res) => {
      if (!res.ok) {
        toast.error(res.reason ?? 'Could not record the payout.');
        return;
      }
      toast.success('Payout recorded — the withdrawal now shows as completed and the user has been notified.');
      queryClient.invalidateQueries({ queryKey: ['admin-refunds'] });
    },
    onError: () => toast.error('Could not record the payout.'),
  });

  const copy = (text: string, label: string) => {
    navigator.clipboard.writeText(text);
    toast.success(`${label} copied`);
  };

  return (
    <div className="space-y-6">
      {/* ── Header ─────────────────────────────────────────────── */}
      <div className="flex flex-wrap items-end justify-between gap-4">
        <div>
          <h1 className="text-2xl font-black tracking-tight">Refunds Owed</h1>
          <p className="text-[12px] mt-1" style={{ color: 'rgba(248,248,246,0.4)' }}>
            Withdrawals where the deposit landed but no payout was made. The user is out of
            pocket until each of these is sent back.
          </p>
        </div>
        <button
          type="button"
          onClick={() => {
            refetch();
            stuckQuery.refetch();
          }}
          disabled={isRefetching || stuckQuery.isRefetching}
          className="flex items-center gap-2 px-3 py-2 rounded-xl text-[11px] font-bold uppercase tracking-widest transition-colors hover:bg-white/5"
          style={{
            border: '1px solid rgba(255,255,255,0.08)',
            color: 'rgba(248,248,246,0.6)',
          }}
        >
          <RefreshCw className={`w-3.5 h-3.5 ${isRefetching ? 'animate-spin' : ''}`} />
          Refresh
        </button>
      </div>

      {/* ── Stuck at provider ────────────────────────────────────── */}
      {stuckQuery.isError && (
        <div
          className="flex items-center gap-3 px-4 py-3 rounded-xl text-[12.5px]"
          style={{ background: 'rgba(251,191,36,0.08)', border: '1px solid rgba(251,191,36,0.2)' }}
        >
          <AlertTriangle className="w-4 h-4 text-amber-400 shrink-0" />
          <span>Could not load the withdrawals stuck at a provider. Refresh to try again.</span>
        </div>
      )}
      {stuck.length > 0 && (
        <section className="space-y-3">
          <div>
            <h2 className="text-[15px] font-black tracking-tight">Stuck at provider</h2>
            <p className="text-[12px] mt-1" style={{ color: 'rgba(248,248,246,0.4)' }}>
              The user sent their USDC to the provider but no payout was made, so the withdrawal is
              still processing. Pay it on the provider&apos;s dashboard and mark it paid, or fail it
              to move it to the refunds owed below.
            </p>
          </div>
          {stuck.map((w) => (
            <StuckCard
              key={w.withdrawalId}
              stuck={w}
              onCopy={copy}
              busy={settleStuck.isPending && settleStuck.variables?.id === w.withdrawalId}
              onSettle={(as) => settleStuck.mutate({ id: w.withdrawalId, as })}
            />
          ))}
        </section>
      )}

      {/* ── Total outstanding ───────────────────────────────────── */}
      {refunds.length > 0 && (
        <div
          className="flex items-center gap-3 px-4 py-3 rounded-xl"
          style={{
            background: 'rgba(239,68,68,0.08)',
            border: '1px solid rgba(239,68,68,0.2)',
          }}
        >
          <AlertTriangle className="w-4 h-4 text-red-400 shrink-0" />
          <span className="text-[12.5px]">
            <span className="font-bold text-red-400">
              {totalOwed.toFixed(6)} USDC
            </span>{' '}
            <span style={{ color: 'rgba(248,248,246,0.6)' }}>
              owed across {refunds.length} withdrawal{refunds.length === 1 ? '' : 's'}
            </span>
          </span>
        </div>
      )}

      {/* ── List ────────────────────────────────────────────────── */}
      {isLoading ? (
        <div className="flex items-center justify-center py-20">
          <Loader2 className="w-6 h-6 animate-spin" style={{ color: 'rgba(248,248,246,0.3)' }} />
        </div>
      ) : refunds.length === 0 ? (
        <div
          className="flex flex-col items-center justify-center py-20 rounded-2xl"
          style={{ border: '1px solid rgba(255,255,255,0.06)' }}
        >
          <Check className="w-8 h-8 mb-3" style={{ color: '#00e87a' }} />
          <p className="text-[13px] font-bold">Nothing owed</p>
          <p className="text-[11.5px] mt-1" style={{ color: 'rgba(248,248,246,0.35)' }}>
            Every funded withdrawal either paid out or has been refunded.
          </p>
        </div>
      ) : (
        <div className="space-y-3">
          {refunds.map((r) => (
            <RefundCard
              key={r.withdrawalId}
              refund={r}
              open={openFor === r.withdrawalId}
              onToggle={() => {
                setOpenFor(openFor === r.withdrawalId ? null : r.withdrawalId);
                setHashInput('');
              }}
              hashInput={hashInput}
              setHashInput={setHashInput}
              onCopy={copy}
              onRecord={() =>
                record.mutate({
                  id: r.withdrawalId,
                  hash: hashInput,
                  amount: r.owedUsdc,
                })
              }
              recording={record.isPending}
              onPayFiat={() => payFiat.mutate({ id: r.withdrawalId })}
              payingFiat={payFiat.isPending}
            />
          ))}
        </div>
      )}
    </div>
  );
}

function RefundCard({
  refund: r,
  open,
  onToggle,
  hashInput,
  setHashInput,
  onCopy,
  onRecord,
  recording,
  onPayFiat,
  payingFiat,
}: {
  refund: AdminPendingRefund;
  open: boolean;
  onToggle: () => void;
  hashInput: string;
  setHashInput: (v: string) => void;
  onCopy: (text: string, label: string) => void;
  onRecord: () => void;
  recording: boolean;
  onPayFiat: () => void;
  payingFiat: boolean;
}) {
  const original = explorerTxUrl(r.chain, r.txHash);

  return (
    <div
      className="rounded-2xl overflow-hidden"
      style={{
        background: 'rgba(255,255,255,0.02)',
        border: '1px solid rgba(255,255,255,0.07)',
      }}
    >
      <div className="p-4 space-y-3">
        {/* Who + how much */}
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="min-w-0">
            <div className="flex items-center gap-2">
              <span className="text-[13px] font-bold truncate">
                {r.email ?? 'unknown account'}
              </span>
              {r.email && (
                <button
                  type="button"
                  onClick={() => onCopy(r.email!, 'Email')}
                  className="opacity-40 hover:opacity-100 transition-opacity"
                  aria-label="Copy email"
                >
                  <Copy className="w-3 h-3" />
                </button>
              )}
            </div>
            <p className="text-[11px] mt-0.5" style={{ color: 'rgba(248,248,246,0.35)' }}>
              {format(new Date(r.createdAt), 'd MMM yyyy, HH:mm')} · {r.provider ?? '—'} ·{' '}
              {r.chain ?? '—'}
            </p>
          </div>

          <div className="text-right shrink-0">
            <p className="text-[15px] font-black tabular-nums text-red-400">
              {r.owedUsdc.toFixed(6)} USDC
            </p>
            <p className="text-[10.5px]" style={{ color: 'rgba(248,248,246,0.35)' }}>
              {r.amountUsdc.toFixed(6)} payout + {r.feeUsdc.toFixed(6)} fee
            </p>
          </div>
        </div>

        {/* What they were expecting */}
        <div className="flex flex-wrap gap-x-6 gap-y-1.5 text-[11px]">
          <Field label="Was to receive">
            {r.fiatAmount != null
              ? `${r.fiatAmount.toLocaleString(undefined, { maximumFractionDigits: 2 })} ${r.fiatCurrency}`
              : '—'}
          </Field>
          <Field label="Order">{r.orderId ?? '—'}</Field>
        </div>

        {/* Refund destination — the wallet the deposit came from */}
        <div className="flex flex-wrap items-center gap-2 text-[11px]">
          <span style={{ color: 'rgba(248,248,246,0.35)' }}>Send back to</span>
          {r.refundAddress ? (
            <>
              <code
                className="px-2 py-1 rounded-lg font-mono text-[10.5px] break-all"
                style={{ background: 'rgba(255,255,255,0.05)' }}
              >
                {r.refundAddress}
              </code>
              <button
                type="button"
                onClick={() => onCopy(r.refundAddress!, 'Address')}
                className="opacity-40 hover:opacity-100 transition-opacity"
                aria-label="Copy address"
              >
                <Copy className="w-3 h-3" />
              </button>
            </>
          ) : (
            <span className="text-amber-400">
              no {r.chain ?? ''} wallet on file — ask the user where to send it
            </span>
          )}
        </div>

        {/* Proof their money left */}
        {r.txHash && (
          <div className="flex items-center gap-2 text-[11px]">
            <span style={{ color: 'rgba(248,248,246,0.35)' }}>Their deposit</span>
            <code className="font-mono text-[10.5px] truncate max-w-[280px]">{r.txHash}</code>
            {original && (
              <a
                href={original}
                target="_blank"
                rel="noopener noreferrer"
                className="opacity-40 hover:opacity-100 transition-opacity"
                aria-label="View on explorer"
              >
                <ExternalLink className="w-3 h-3" />
              </a>
            )}
          </div>
        )}

        {/* Where the fiat was headed — the other way to settle this */}
        <div className="flex flex-wrap items-center gap-2 text-[11px]">
          <span style={{ color: 'rgba(248,248,246,0.35)' }}>Pay bank</span>
          {r.payout.payable ? (
            <>
              <code
                className="px-2 py-1 rounded-lg font-mono text-[10.5px] break-all"
                style={{ background: 'rgba(255,255,255,0.05)' }}
              >
                {r.payout.accountNumber}
              </code>
              <button
                type="button"
                onClick={() => onCopy(r.payout.accountNumber!, 'Account number')}
                className="opacity-40 hover:opacity-100 transition-opacity"
                aria-label="Copy account number"
              >
                <Copy className="w-3 h-3" />
              </button>
              <span style={{ color: 'rgba(248,248,246,0.45)' }}>
                {r.payout.bankName ?? 'bank unknown'}
                {r.payout.accountName ? ` · ${r.payout.accountName}` : ''}
              </span>
              {r.payout.source === 'contact' && (
                <span className="text-amber-400/80 text-[10px]">
                  from a saved contact — check it matches
                </span>
              )}
            </>
          ) : (
            <span className="text-amber-400">
              not recoverable{r.payout.masked ? ` (only ${r.payout.masked} on file)` : ''} — reverse the USDC instead
            </span>
          )}
        </div>

        {/* Settle by paying the bank. Separate from the reversal below: they are different
            outcomes, and neither can be undone. */}
        {r.payout.payable && !open && (
          <button
            type="button"
            onClick={onPayFiat}
            disabled={payingFiat}
            className="w-full py-2.5 rounded-xl text-[11.5px] font-bold transition-transform hover:scale-[1.01] disabled:opacity-40"
            style={{ background: 'rgba(96,165,250,0.14)', color: '#60a5fa' }}
          >
            {payingFiat ? (
              <Loader2 className="w-4 h-4 animate-spin mx-auto" />
            ) : (
              `I paid ${r.fiatAmount ?? ''} ${r.fiatCurrency} to this account`
            )}
          </button>
        )}

        {/* Record the payment */}
        {!open ? (
          <button
            type="button"
            onClick={onToggle}
            className="w-full mt-1 py-2.5 rounded-xl text-[11.5px] font-bold transition-transform hover:scale-[1.01]"
            style={{ background: 'rgba(0,232,122,0.13)', color: '#00e87a' }}
          >
            Reverse in USDC
          </button>
        ) : (
          <div className="space-y-2 pt-1">
            <p className="text-[10.5px]" style={{ color: 'rgba(248,248,246,0.4)' }}>
              Send {r.owedUsdc.toFixed(6)} USDC on {r.chain ?? 'the original chain'}, then paste
              the transaction hash below. This marks the withdrawal reversed and cannot be
              undone.
            </p>
            <div className="flex flex-wrap gap-2">
              <input
                value={hashInput}
                onChange={(e) => setHashInput(e.target.value)}
                placeholder="Refund transaction hash"
                className="flex-1 min-w-[220px] text-base md:text-[11.5px] px-3 py-2.5 rounded-xl outline-none font-mono"
                style={{
                  background: 'rgba(255,255,255,0.05)',
                  border: '1px solid rgba(255,255,255,0.08)',
                  color: '#f8f8f6',
                }}
              />
              <button
                type="button"
                onClick={onRecord}
                disabled={!hashInput.trim() || recording}
                className="px-4 py-2.5 rounded-xl text-[11.5px] font-bold disabled:opacity-30 transition-opacity"
                style={{ background: 'rgba(0,232,122,0.15)', color: '#00e87a' }}
              >
                {recording ? <Loader2 className="w-4 h-4 animate-spin" /> : 'Confirm'}
              </button>
              <button
                type="button"
                onClick={onToggle}
                className="px-3 py-2.5 rounded-xl text-[11.5px] font-medium hover:bg-white/5 transition-colors"
                style={{ color: 'rgba(248,248,246,0.4)' }}
              >
                Cancel
              </button>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}

/** What the uncredited alert found, as the admin needs to read it. */
const FINDING_TEXT: Record<string, string> = {
  credited: 'The provider credited the deposit but made no payout.',
  settling: 'The provider still shows the deposit settling.',
  memo_ok: 'It reached the provider with the right memo, but was never credited.',
  wrong_memo: 'It reached the provider with the wrong memo, so the provider cannot match it to this order.',
  no_memo: 'It reached the provider with no memo, so the provider cannot match it to this order.',
  not_on_ledger: 'The transfer is not on the ledger: the USDC never left the user\'s wallet. Failing it owes nothing.',
  unchecked: 'Sent to the provider\'s deposit address; the provider never credited it.',
  parked: 'The provider credited the deposit, but its payout was stopped for review. The alert email says why; check the provider, then settle it here.',
};

function StuckCard({
  stuck: w,
  onCopy,
  busy,
  onSettle,
}: {
  stuck: AdminStuckWithdrawal;
  onCopy: (text: string, label: string) => void;
  busy: boolean;
  onSettle: (as: 'paid' | 'failed') => void;
}) {
  // Neither outcome can be undone, so each asks once more in place before it runs.
  const [confirming, setConfirming] = useState<'paid' | 'failed' | null>(null);
  const deposit = explorerTxUrl(w.chain, w.txHash);
  const neverLeft = w.finding === 'not_on_ledger';
  const fiat =
    w.fiatAmount != null
      ? `${w.fiatAmount.toLocaleString(undefined, { maximumFractionDigits: 2 })} ${w.fiatCurrency}`
      : w.fiatCurrency;

  return (
    <div
      className="rounded-2xl p-4 space-y-3"
      style={{ background: 'rgba(251,191,36,0.04)', border: '1px solid rgba(251,191,36,0.2)' }}
    >
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <div className="flex items-center gap-2">
            <span className="text-[13px] font-bold truncate">{w.email ?? 'unknown account'}</span>
            {w.email && (
              <button
                type="button"
                onClick={() => onCopy(w.email!, 'Email')}
                className="opacity-40 hover:opacity-100 transition-opacity"
                aria-label="Copy email"
              >
                <Copy className="w-3 h-3" />
              </button>
            )}
          </div>
          <p className="text-[11px] mt-0.5" style={{ color: 'rgba(248,248,246,0.35)' }}>
            {format(new Date(w.createdAt), 'd MMM yyyy, HH:mm')} · {w.provider ?? 'unknown provider'} ·{' '}
            {w.chain ?? 'unknown chain'} · alerted {format(new Date(w.alertedAt), 'd MMM, HH:mm')}
          </p>
        </div>
        <div className="text-right shrink-0">
          <p className="text-[15px] font-black tabular-nums text-amber-400">{fiat}</p>
          <p className="text-[10.5px]" style={{ color: 'rgba(248,248,246,0.35)' }}>
            {w.amountUsdc.toFixed(6)} USDC sent
          </p>
        </div>
      </div>

      <p className={`text-[11.5px] ${neverLeft ? 'text-amber-400' : ''}`} style={neverLeft ? undefined : { color: 'rgba(248,248,246,0.6)' }}>
        {w.finding
          ? FINDING_TEXT[w.finding] ?? `Alert finding: ${w.finding}.`
          : 'Alerted before findings were saved: check the deposit on the provider\'s dashboard.'}
      </p>

      <div className="flex flex-wrap gap-x-6 gap-y-1.5 text-[11px]">
        <Field label="Order">{w.orderId ?? 'none'}</Field>
        {w.txHash && (
          <span className="flex items-center gap-2">
            <span style={{ color: 'rgba(248,248,246,0.35)' }}>Their deposit</span>
            <code className="font-mono text-[10.5px] truncate max-w-[220px]">{w.txHash}</code>
            {deposit && (
              <a
                href={deposit}
                target="_blank"
                rel="noopener noreferrer"
                className="opacity-40 hover:opacity-100 transition-opacity"
                aria-label="View on explorer"
              >
                <ExternalLink className="w-3 h-3" />
              </a>
            )}
          </span>
        )}
      </div>

      <div className="flex flex-wrap items-center gap-2 text-[11px]">
        <span style={{ color: 'rgba(248,248,246,0.35)' }}>Pay to</span>
        {w.payout.payable ? (
          <>
            <code
              className="px-2 py-1 rounded-lg font-mono text-[10.5px] break-all"
              style={{ background: 'rgba(255,255,255,0.05)' }}
            >
              {w.payout.accountNumber}
            </code>
            <button
              type="button"
              onClick={() => onCopy(w.payout.accountNumber!, 'Account number')}
              className="opacity-40 hover:opacity-100 transition-opacity"
              aria-label="Copy account number"
            >
              <Copy className="w-3 h-3" />
            </button>
            <span style={{ color: 'rgba(248,248,246,0.45)' }}>
              {w.payout.bankName ?? 'bank unknown'}
              {w.payout.accountName ? ` · ${w.payout.accountName}` : ''}
            </span>
          </>
        ) : (
          <span className="text-amber-400">
            account not recoverable{w.payout.masked ? ` (only ${w.payout.masked} on file)` : ''}. Fail it and
            refund the USDC instead.
          </span>
        )}
      </div>

      {confirming ? (
        <div className="space-y-2 pt-1">
          <p className="text-[10.5px]" style={{ color: 'rgba(248,248,246,0.5)' }}>
            {confirming === 'paid'
              ? `Only if ${fiat} has reached the recipient. The withdrawal is marked completed and the user gets their receipt. This cannot be undone.`
              : neverLeft
                ? 'The withdrawal is marked failed and the user is told. Nothing is owed: their USDC never left. This cannot be undone.'
                : `The withdrawal is marked failed, the user is told, and ${w.amountUsdc.toFixed(6)} USDC plus fee moves to the refunds owed below. This cannot be undone.`}
          </p>
          <div className="flex gap-2">
            <button
              type="button"
              onClick={() => onSettle(confirming)}
              disabled={busy}
              className="flex-1 py-2.5 rounded-xl text-[11.5px] font-bold disabled:opacity-40"
              style={
                confirming === 'paid'
                  ? { background: 'rgba(0,232,122,0.15)', color: '#00e87a' }
                  : { background: 'rgba(239,68,68,0.14)', color: '#f87171' }
              }
            >
              {busy ? <Loader2 className="w-4 h-4 animate-spin mx-auto" /> : 'Confirm'}
            </button>
            <button
              type="button"
              onClick={() => setConfirming(null)}
              disabled={busy}
              className="px-4 py-2.5 rounded-xl text-[11.5px] font-medium hover:bg-white/5 transition-colors"
              style={{ color: 'rgba(248,248,246,0.4)' }}
            >
              Cancel
            </button>
          </div>
        </div>
      ) : (
        <div className="flex flex-wrap gap-2">
          <button
            type="button"
            onClick={() => setConfirming('paid')}
            className="flex-1 min-w-[200px] py-2.5 rounded-xl text-[11.5px] font-bold transition-transform hover:scale-[1.01]"
            style={{ background: 'rgba(0,232,122,0.13)', color: '#00e87a' }}
          >
            I paid it on the provider&apos;s dashboard
          </button>
          <button
            type="button"
            onClick={() => setConfirming('failed')}
            className="flex-1 min-w-[200px] py-2.5 rounded-xl text-[11.5px] font-bold transition-transform hover:scale-[1.01]"
            style={{ background: 'rgba(239,68,68,0.1)', color: '#f87171' }}
          >
            {neverLeft ? 'Fail it: nothing is owed' : 'It won\'t be paid: move to refunds owed'}
          </button>
        </div>
      )}
    </div>
  );
}

function Field({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <span>
      <span style={{ color: 'rgba(248,248,246,0.35)' }}>{label} </span>
      <span className="font-medium">{children}</span>
    </span>
  );
}
