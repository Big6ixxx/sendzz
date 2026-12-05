'use client';

import { ADMIN_QUERY_CACHE } from '@/lib/admin/query-cache';
import { blockEmailOrDomain, getBlocklist, unblockEntry, type AdminBlockEntry } from '@/lib/supabase/admin';
import { usePrivy } from '@privy-io/react-auth';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { format } from 'date-fns';
import { Dialog, DialogContent, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { AlertTriangle, Ban, Loader2, RefreshCw, ShieldOff } from 'lucide-react';
import { useState } from 'react';
import { toast } from 'sonner';

const muted = { color: 'rgba(248,248,246,0.4)' };
const border = { border: '1px solid rgba(255,255,255,0.08)' };

export default function AdminBlocklist() {
  const { user, getAccessToken } = usePrivy();
  const queryClient = useQueryClient();
  const [value, setValue] = useState('');
  const [reason, setReason] = useState('');
  const [confirming, setConfirming] = useState<AdminBlockEntry | null>(null);

  const { data, isLoading, isError, refetch, isRefetching } = useQuery({
    queryKey: ['admin-blocklist', user?.email?.address],
    queryFn: async () => getBlocklist((await getAccessToken()) ?? undefined),
    enabled: !!user?.email?.address,
    ...ADMIN_QUERY_CACHE,
  });
  const entries = data ?? [];
  const active = entries.filter((e) => !e.unblockedAt);
  const lifted = entries.filter((e) => e.unblockedAt);

  const block = useMutation({
    mutationFn: async () => blockEmailOrDomain(value, reason, (await getAccessToken()) ?? undefined),
    onSuccess: (res) => {
      if (!res.ok) {
        toast.error(res.reason ?? 'Could not save the block.');
        return;
      }
      toast.success(`Blocked ${value.trim().toLowerCase().replace(/^@/, '')}`);
      setValue('');
      setReason('');
      queryClient.invalidateQueries({ queryKey: ['admin-blocklist'] });
    },
    onError: () => toast.error('Could not save the block.'),
  });

  const unblock = useMutation({
    mutationFn: async (id: string) => unblockEntry(id, (await getAccessToken()) ?? undefined),
    onSuccess: (res) => {
      if (!res.ok) {
        toast.error(res.reason ?? 'Could not lift the block.');
        return;
      }
      toast.success('Block lifted');
      setConfirming(null);
      queryClient.invalidateQueries({ queryKey: ['admin-blocklist'] });
    },
    onError: () => toast.error('Could not lift the block.'),
  });

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-end justify-between gap-4">
        <div>
          <h1 className="text-2xl font-black tracking-tight">Blocklist</h1>
          <p className="text-[12px] mt-1 max-w-2xl" style={muted}>
            Block one email, or every account on a domain. A blocked account is refused by our
            servers and shown that it is suspended, and nobody can send to it from the app. Sends
            on EVM networks are signed in the browser, so a script with an open session can still
            make them until it expires. History is kept, and changes reach every server within a
            minute.
          </p>
        </div>
        <button
          type="button"
          onClick={() => refetch()}
          disabled={isRefetching}
          className="flex items-center gap-2 px-3 py-2 rounded-xl text-[11px] font-bold uppercase tracking-widest transition-colors hover:bg-white/5"
          style={{ ...border, color: 'rgba(248,248,246,0.6)' }}
        >
          <RefreshCw className={`w-3.5 h-3.5 ${isRefetching ? 'animate-spin' : ''}`} />
          Refresh
        </button>
      </div>

      <form
        onSubmit={(e) => {
          e.preventDefault();
          if (value.trim()) block.mutate();
        }}
        className="flex flex-col md:flex-row gap-3 p-4 rounded-2xl"
        style={border}
      >
        <input
          value={value}
          onChange={(e) => setValue(e.target.value)}
          placeholder="someone@site.com or site.com"
          className="flex-1 min-w-0 bg-transparent px-3 py-2.5 rounded-xl text-[13px] outline-none"
          style={border}
        />
        <input
          value={reason}
          onChange={(e) => setReason(e.target.value)}
          placeholder="Reason (optional)"
          className="flex-1 min-w-0 bg-transparent px-3 py-2.5 rounded-xl text-[13px] outline-none"
          style={border}
        />
        <button
          type="submit"
          disabled={!value.trim() || block.isPending}
          className="flex items-center justify-center gap-2 px-4 py-2.5 rounded-xl text-[12px] font-bold bg-red-500/90 text-white disabled:opacity-40"
        >
          {block.isPending ? <Loader2 className="w-4 h-4 animate-spin" /> : <Ban className="w-4 h-4" />}
          Block
        </button>
      </form>

      {isError ? (
        <p className="text-[12.5px] text-amber-400">Could not load the blocklist. Refresh to try again.</p>
      ) : isLoading ? (
        <div className="flex justify-center py-16">
          <Loader2 className="w-6 h-6 animate-spin" style={muted} />
        </div>
      ) : (
        <>
          <Section title={`Blocked (${active.length})`} empty="Nothing is blocked.">
            {active.map((e) => (
              <Row key={e.id} entry={e}>
                <button
                  type="button"
                  onClick={() => setConfirming(e)}
                  className="px-3 py-1.5 rounded-lg text-[11px] font-bold uppercase tracking-widest hover:bg-white/5 disabled:opacity-40"
                  style={{ ...border, color: 'rgba(248,248,246,0.7)' }}
                >
                  Unblock
                </button>
              </Row>
            ))}
          </Section>
          {lifted.length > 0 && (
            <Section title={`Lifted (${lifted.length})`} empty="">
              {lifted.map((e) => (
                <Row key={e.id} entry={e}>
                  <span className="text-[11px]" style={muted}>
                    lifted {format(new Date(e.unblockedAt!), 'd MMM yyyy, HH:mm')} by {e.unblockedBy}
                  </span>
                </Row>
              ))}
            </Section>
          )}
        </>
      )}

      <UnblockDialog
        key={confirming?.id ?? 'closed'}
        entry={confirming}
        busy={unblock.isPending}
        onCancel={() => setConfirming(null)}
        onConfirm={(id) => unblock.mutate(id)}
      />
    </div>
  );
}

/** Two steps: see what the block covers, then type its value to confirm. */
function UnblockDialog({
  entry,
  busy,
  onCancel,
  onConfirm,
}: {
  entry: AdminBlockEntry | null;
  busy: boolean;
  onCancel: () => void;
  onConfirm: (id: string) => void;
}) {
  const [step, setStep] = useState<1 | 2>(1);
  const [typed, setTyped] = useState('');
  const matches = !!entry && typed.trim().toLowerCase() === entry.value;
  const accounts = entry ? `${entry.accounts ?? 0} account${entry.accounts === 1 ? '' : 's'}` : '';
  const dangerButton =
    'inline-flex items-center justify-center gap-2 h-14 px-8 rounded-full font-semibold whitespace-nowrap ' +
    'bg-red-500 text-white transition-colors hover:bg-red-600 disabled:opacity-40 disabled:cursor-not-allowed ' +
    'w-full sm:w-auto sm:flex-1';

  return (
    <Dialog open={!!entry} onOpenChange={(open) => !open && !busy && onCancel()}>
      <DialogContent className="card-glass border-white/10 max-w-md">
        <DialogHeader>
          <div className="w-11 h-11 rounded-2xl flex items-center justify-center bg-red-500/10 border border-red-500/20 mb-2">
            <ShieldOff className="w-5 h-5 text-red-400" />
          </div>
          <DialogTitle className="text-xl text-brand-secondary">
            {step === 1 ? 'Lift this block?' : 'Confirm to unblock'}
          </DialogTitle>
        </DialogHeader>

        {step === 1 ? (
          <div className="space-y-4 py-1">
            <div className="rounded-2xl border border-white/10 bg-white/[0.03] px-4 py-3">
              <p className="text-[11px] font-bold uppercase tracking-[0.15em] text-brand-secondary/35">
                Blocked {entry?.kind}
              </p>
              <p className="text-[13px] font-semibold text-brand-secondary mt-1 break-all">{entry?.value}</p>
              {entry?.reason && (
                <p className="text-[12px] text-brand-secondary/50 mt-2">Reason: {entry.reason}</p>
              )}
            </div>
            <div className="rounded-2xl border border-red-500/20 bg-red-500/[0.06] px-4 py-3 flex gap-3">
              <AlertTriangle className="w-4 h-4 text-red-400 shrink-0 mt-0.5" />
              <p className="text-[12.5px] text-brand-secondary/80 leading-relaxed">
                {accounts} will be able to sign in, send and withdraw again
                {entry?.kind === 'domain' ? ', and anyone can sign up with this domain' : ''}.
              </p>
            </div>

            <div className="flex flex-col-reverse sm:flex-row gap-3 pt-1">
              <button type="button" onClick={onCancel} className="btn-secondary w-full sm:w-auto">
                Cancel
              </button>
              <button type="button" onClick={() => setStep(2)} className={dangerButton}>
                Continue
              </button>
            </div>
          </div>
        ) : (
          <div className="space-y-5 py-1">
            <label className="block">
              <span className="block mb-2 text-[10px] font-bold uppercase tracking-[0.2em] text-brand-secondary/30">
                Type <span className="normal-case tracking-normal text-brand-secondary/70">{entry?.value}</span> to confirm
              </span>
              <input
                autoFocus
                value={typed}
                onChange={(e) => setTyped(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && matches && entry && !busy) onConfirm(entry.id);
                }}
                disabled={busy}
                autoComplete="off"
                spellCheck={false}
                className="w-full h-13 rounded-xl border border-white/10 bg-white/[0.03] px-4 text-[15px] font-semibold text-brand-secondary focus:outline-none focus:border-red-500/60"
              />
            </label>

            <div className="flex flex-col-reverse sm:flex-row gap-3 pt-1">
              <button
                type="button"
                onClick={() => setStep(1)}
                disabled={busy}
                className="btn-secondary w-full sm:w-auto"
              >
                Back
              </button>
              <button
                type="button"
                onClick={() => entry && onConfirm(entry.id)}
                disabled={!matches || busy}
                className={dangerButton}
              >
                {busy && <Loader2 className="w-4 h-4 animate-spin" />}
                {busy ? 'Unblocking…' : 'Unblock'}
              </button>
            </div>
          </div>
        )}
      </DialogContent>
    </Dialog>
  );
}

function Section({ title, empty, children }: { title: string; empty: string; children: React.ReactNode[] }) {
  return (
    <section className="space-y-2">
      <h2 className="text-[15px] font-black tracking-tight">{title}</h2>
      {children.length === 0 ? (
        <p className="text-[12px]" style={muted}>{empty}</p>
      ) : (
        <div className="rounded-2xl divide-y divide-white/5" style={border}>{children}</div>
      )}
    </section>
  );
}

function Row({ entry, children }: { entry: AdminBlockEntry; children: React.ReactNode }) {
  return (
    <div className="flex flex-wrap items-center justify-between gap-3 px-4 py-3">
      <div className="min-w-0">
        <div className="flex items-center gap-2">
          <span className="text-[10px] font-bold uppercase tracking-widest px-1.5 py-0.5 rounded" style={border}>
            {entry.kind}
          </span>
          <span className="text-[13px] font-bold break-all">{entry.value}</span>
          {entry.accounts !== null && (
            <span className="text-[11px] tabular-nums" style={muted}>
              {entry.accounts} account{entry.accounts === 1 ? '' : 's'}
            </span>
          )}
        </div>
        <p className="text-[11px] mt-1" style={muted}>
          {format(new Date(entry.createdAt), 'd MMM yyyy, HH:mm')} by {entry.blockedBy}
          {entry.reason ? ` · ${entry.reason}` : ''}
        </p>
      </div>
      {children}
    </div>
  );
}
