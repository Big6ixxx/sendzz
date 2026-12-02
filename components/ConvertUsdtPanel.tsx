'use client';

import { ConnectedWallet } from '@privy-io/react-auth';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useState } from 'react';
import { formatUnits } from 'viem';
import { toast } from 'sonner';
import { IS_TESTNET } from '@/lib/network';
import { CHAIN_NAMES, type SupportedChain } from '@/lib/circle/gateway';
import { isUserCancelled, parseAppError } from '@/lib/errors/appErrors';
import {
  MIN_USDT_TO_CONVERT,
  USDT_DETECT_ONLY_CHAINS,
  USDT_SWAP_CHAINS,
  convertUsdtToUsdc,
  unconvertibleUsdtBalance,
  quoteUsdtToUsdc,
  usdtBalance,
  type UsdtQuote,
} from '@/lib/web3/usdt-convert';

/**
 * A conversion sent but not yet seen landing, kept per wallet and network in this browser so a
 * reload or a slow network does not offer it again. Cleared when it lands or fails; after 30
 * minutes it is assumed lost and Convert is offered again (a second swap cannot double spend:
 * whichever lands second finds no USDT and reverts whole).
 */
type PendingConversion = { amountIn: string; at: number; userOpHash: string };
const PENDING_TTL_MS = 30 * 60_000;
const pendingKey = (wallet: string, chain: string) => `usdt-convert:${wallet.toLowerCase()}:${chain}`;
function readPending(wallet: string, chain: string): PendingConversion | null {
  try {
    const raw = localStorage.getItem(pendingKey(wallet, chain));
    const p = raw ? (JSON.parse(raw) as PendingConversion) : null;
    return p && Date.now() - p.at < PENDING_TTL_MS ? p : null;
  } catch {
    return null;
  }
}
function writePending(wallet: string, chain: string, p: PendingConversion | null) {
  try {
    if (p) localStorage.setItem(pendingKey(wallet, chain), JSON.stringify(p));
    else localStorage.removeItem(pendingKey(wallet, chain));
  } catch {
    // Storage blocked: the lock then lasts only while this page is open.
  }
}

const fmt = (v: bigint) =>
  Number(formatUnits(v, 6)).toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 });

/**
 * USDT sent to the user's wallet instead of USDC, on any chain it can be swapped on. Shown only
 * while there is some, with a swap to USDC in the same wallet. Renders nothing otherwise.
 */
export function ConvertUsdtPanel({
  smartAddress,
  embeddedProvider,
}: {
  smartAddress: string;
  embeddedProvider?: ConnectedWallet;
}) {
  const { data: held } = useQuery({
    queryKey: ['wallet-usdt', smartAddress],
    queryFn: async () => {
      const balances = await Promise.all(
        USDT_SWAP_CHAINS.map((chain) =>
          usdtBalance(chain, smartAddress).catch((e) => {
            // One unreachable network must not hide the others; it is retried on the next load.
            console.warn(`[ConvertUsdt] ${chain} USDT balance unavailable:`, e instanceof Error ? e.message : e);
            return 0n;
          }),
        ),
      );
      const stuck = await Promise.all(
        USDT_DETECT_ONLY_CHAINS.map((chain) =>
          unconvertibleUsdtBalance(chain, smartAddress).catch((e) => {
            console.warn(`[ConvertUsdt] ${chain} USDT0 balance unavailable:`, e instanceof Error ? e.message : e);
            return 0n;
          }),
        ),
      );
      return [
        ...USDT_SWAP_CHAINS.map((chain, i) => ({ chain, amount: balances[i], convertible: true })),
        ...USDT_DETECT_ONLY_CHAINS.map((chain, i) => ({ chain, amount: stuck[i], convertible: false })),
      ].filter((b) => b.amount >= MIN_USDT_TO_CONVERT);
    },
    enabled: !!smartAddress && !IS_TESTNET,
    staleTime: 5 * 60_000,
  });

  if (!held?.length) return null;

  return (
    <section
      className="rounded-3xl overflow-hidden"
      style={{ background: 'rgba(255,184,0,0.04)', border: '1px solid rgba(255,184,0,0.18)' }}
    >
      <p className="px-6 pt-5 text-xs font-bold uppercase tracking-widest" style={{ color: '#ffb800' }}>
        USDT received
      </p>
      <div className="divide-y divide-white/5">
        {held.map((h) =>
          h.convertible ? (
            <ConvertRow
              key={h.chain}
              chain={h.chain}
              amount={h.amount}
              smartAddress={smartAddress}
              embeddedProvider={embeddedProvider}
            />
          ) : (
            <p key={`${h.chain}-usdt0`} className="px-6 py-4 text-sm text-brand-secondary/70 leading-relaxed max-w-md">
              {fmt(h.amount)} USDT arrived on {CHAIN_NAMES[h.chain] ?? h.chain}. This kind of USDT cannot be
              converted in the app yet. Contact support and we will help.
            </p>
          ),
        )}
      </div>
    </section>
  );
}

function ConvertRow({
  chain,
  amount,
  smartAddress,
  embeddedProvider,
}: {
  chain: SupportedChain;
  amount: bigint;
  smartAddress: string;
  embeddedProvider?: ConnectedWallet;
}) {
  const queryClient = useQueryClient();
  const [quote, setQuote] = useState<UsdtQuote | null>(null);
  const [busy, setBusy] = useState(false);
  /** Submitted but not yet seen landing: no new attempt is offered until the balance drops. */
  const [pending, setPending] = useState<PendingConversion | null>(() => readPending(smartAddress, chain));
  const inFlight = !!pending && amount >= BigInt(pending.amountIn);
  const network = CHAIN_NAMES[chain] ?? chain;

  // While one is in flight, re-read the balance every 30s; the row goes once the USDT is gone.
  // The lock lifts on its own after PENDING_TTL_MS.
  useEffect(() => {
    if (!inFlight || !pending) return;
    const poll = setInterval(() => queryClient.invalidateQueries({ queryKey: ['wallet-usdt', smartAddress] }), 30_000);
    const expire = setTimeout(() => setPending(null), Math.max(0, pending.at + PENDING_TTL_MS - Date.now()));
    return () => {
      clearInterval(poll);
      clearTimeout(expire);
    };
  }, [inFlight, pending, queryClient, smartAddress]);

  function refresh() {
    queryClient.invalidateQueries({ queryKey: ['wallet-usdt', smartAddress] });
    queryClient.invalidateQueries({ queryKey: ['portfolio'] });
    queryClient.invalidateQueries({ queryKey: ['cross-chain-balances'] });
    queryClient.invalidateQueries({ queryKey: ['history'] });
  }

  /**
   * Always from the wallet's balance now, so a retry never reuses an old amount or rate. Null
   * when nothing is left to convert (done meanwhile, in another tab for instance).
   */
  async function freshQuote(): Promise<UsdtQuote | null> {
    const balance = await usdtBalance(chain, smartAddress);
    if (balance < MIN_USDT_TO_CONVERT) {
      setQuote(null);
      toast.message('There is no USDT left to convert.');
      refresh();
      return null;
    }
    return quoteUsdtToUsdc(chain, balance);
  }

  async function getQuote() {
    setBusy(true);
    try {
      const q = await freshQuote();
      if (q) setQuote(q);
    } catch (err) {
      if (!isUserCancelled(err)) toast.error(parseAppError(err));
    } finally {
      setBusy(false);
    }
  }

  async function convert() {
    if (!quote) return;
    if (!embeddedProvider) {
      toast.error('Wallet not connected yet. Try again in a moment.');
      return;
    }
    setBusy(true);
    let submitted: PendingConversion | null = null;
    try {
      const now = await freshQuote();
      if (!now) return;
      // The user agreed to what is on screen; anything different is shown first. An unfair one
      // is shown as such (contact support) rather than tried and failed.
      if (now.amountIn !== quote.amountIn) {
        setQuote(now);
        if (now.fair) toast.message('Your USDT balance changed. Check the new amount and confirm again.');
        return;
      }
      if (!now.fair || now.amountOut * 1000n < quote.amountOut * 995n) {
        setQuote(now);
        if (now.fair) toast.message('The rate changed. Check the new amount and confirm again.');
        return;
      }
      const provider = await embeddedProvider.getEthereumProvider();
      await convertUsdtToUsdc(provider, chain, smartAddress, now, (userOpHash) => {
        // Kept before the wait, so a reload while it confirms still shows it as in progress.
        submitted = { amountIn: now.amountIn.toString(), at: Date.now(), userOpHash };
        writePending(smartAddress, chain, submitted);
        console.log(`[ConvertUsdt] ${chain} conversion submitted: ${userOpHash}`);
      });
      writePending(smartAddress, chain, null);
      toast.success(`Converted. About ${fmt(now.amountOut)} USDC added to your balance`);
      setQuote(null);
      refresh();
    } catch (err) {
      setQuote(null);
      const reverted = err instanceof Error && err.message === 'UserOperation reverted on-chain';
      if (submitted && !reverted) {
        // Sent, only not seen landing yet. Offering it again could send it twice.
        setPending(submitted);
        toast.message('Your conversion is on its way. Your balance updates when it lands.');
      } else {
        // Never sent, or reverted (approve and swap undo together): nothing moved.
        writePending(smartAddress, chain, null);
        if (!isUserCancelled(err)) toast.error(parseAppError(err));
      }
    } finally {
      setBusy(false);
    }
  }

  if (inFlight) {
    return (
      <p className="px-6 py-4 text-sm text-brand-secondary/70 leading-relaxed max-w-md">
        Converting {fmt(amount)} USDT on {network}. This can take a few minutes.
      </p>
    );
  }

  let text = `${fmt(amount)} USDT arrived on ${network}. Your balance only counts USDC, so convert it to use it.`;
  if (quote && !quote.fair) {
    text = `${fmt(quote.amountIn)} USDT on ${network} is too much to convert at a fair rate here. Contact support and we will help.`;
  } else if (quote) {
    text = `You give ${fmt(quote.amountIn)} USDT and get about ${fmt(quote.amountOut)} USDC. Network fee is on us.`;
  }

  return (
    <div className="px-6 py-4 flex flex-col sm:flex-row sm:items-center justify-between gap-4">
      <p className="text-sm text-brand-secondary/70 leading-relaxed max-w-md">{text}</p>
      <div className="flex gap-2 shrink-0">
        {quote && (
          <button
            onClick={() => setQuote(null)}
            disabled={busy}
            className="px-4 py-2 rounded-xl text-[11px] font-bold uppercase tracking-widest disabled:opacity-50"
            style={{ color: 'rgba(248,248,246,0.6)', border: '1px solid rgba(255,255,255,0.1)' }}
          >
            {quote.fair ? 'Cancel' : 'Close'}
          </button>
        )}
        {(!quote || quote.fair) && (
          <button
            onClick={quote ? convert : getQuote}
            disabled={busy}
            className="px-4 py-2 rounded-xl text-[11px] font-bold uppercase tracking-widest transition-all disabled:opacity-50"
            style={{ background: 'rgba(255,184,0,0.12)', color: '#ffb800', border: '1px solid rgba(255,184,0,0.3)' }}
          >
            {busy ? 'Working…' : quote ? 'Confirm' : 'Convert to USDC'}
          </button>
        )}
      </div>
    </div>
  );
}
