import { MIN_TRANSACTION_USDC, belowTransactionMinimum } from '@/lib/transaction-minimum';
import { ChainLogo } from '@/components/deposit-withdraw/ChainLogo';
import { formatFeeSummary } from '@/lib/format-usdc';
import { usePlatformFeePercent } from '@/lib/hooks/usePlatformFeePercent';
import React from 'react';
import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from '@/components/ui/tooltip';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { AlertCircle, Info, Loader2, ShieldCheck, Wallet } from 'lucide-react';
import { SOLANA_RECIPIENT_NEEDS_ACCOUNT } from '@/lib/solana/recipient-messages';
import { SupportedChain } from '@/lib/circle/gateway';
import { SourceSelector } from '@/components/SourceSelector';
import type { ChainBalances, SourcePreference } from '@/lib/web3/routing';

interface CryptoTransferFormProps {
  recipientAddress: string;
  setRecipientAddress: (address: string) => void;
  amount: string;
  setAmount: (amount: string) => void;
  selectedChain: SupportedChain | 'stellar' | 'solana';
  setSelectedChain: (chain: SupportedChain | 'stellar' | 'solana') => void;
  memo: string;
  setMemo: (memo: string) => void;
  loading: boolean;
  status: string;
  balance: string;
  isFetchingBalance: boolean;
  isOverBalance: boolean;
  spendable: number;
  isZeroBalance: boolean;
  /** Stellar is opt-in: it is only listed once the user has activated it. */
  stellarReady: boolean;
  /** Only ever true on Solana: an address needing a USDC account we will not open. */
  solanaRecipientNeedsAccount: boolean;
  handleTransfer: (e: React.FormEvent) => void;
  sourcePref: SourcePreference;
  setSourcePref: (p: SourcePreference) => void;
  chainBalances: ChainBalances;
  solanaBalance: number;
}

// Ethereum L1 commented out — see BRIDGE_DISABLED_CHAINS in lib/circle/gateway.
const AVAILABLE_CHAINS: (SupportedChain | 'stellar' | 'solana')[] = [
  'base',
  // 'ethereum',
  'arbitrum',
  'optimism',
  'polygon',
  'avalanche',
  'arc',
  'stellar',
  'solana',
];

const ALL_CHAIN_NAMES: Record<SupportedChain | 'stellar' | 'solana', string> = {
  base: 'Base',
  ethereum: 'Ethereum',
  arbitrum: 'Arbitrum',
  optimism: 'Optimism',
  polygon: 'Polygon',
  avalanche: 'Avalanche',
  arc: 'Arc',
  stellar: 'Stellar',
  solana: 'Solana',
};

export function CryptoTransferForm({
  recipientAddress,
  setRecipientAddress,
  amount,
  setAmount,
  selectedChain,
  setSelectedChain,
  memo,
  setMemo,
  loading,
  status,
  balance,
  isFetchingBalance,
  isOverBalance,
  spendable,
  isZeroBalance,
  stellarReady,
  solanaRecipientNeedsAccount,
  handleTransfer,
  sourcePref,
  setSourcePref,
  chainBalances,
  solanaBalance,
}: CryptoTransferFormProps) {
  const typedUsdc = parseFloat(amount || '0');
  const belowMinimum = typedUsdc > 0 && belowTransactionMinimum(typedUsdc);
  const transferFeePercent = usePlatformFeePercent("transfer");
  const fundedSources =
    Object.values(chainBalances).filter((b) => (b ?? 0) > 0).length +
    (solanaBalance > 0 ? 1 : 0);
  return (
    <form
      onSubmit={handleTransfer}
      className="flex flex-col gap-6 relative z-10 animate-in fade-in slide-in-from-right-4 duration-300"
    >
      <div className="space-y-3">
        <div className="flex items-center justify-between">
          <div className="flex items-center gap-2">
            <label className="text-xs font-bold uppercase tracking-widest text-muted-foreground">
              Network
            </label>
            <TooltipProvider>
              <Tooltip>
                <TooltipTrigger type="button">
                  <Info className="w-3 h-3 text-muted-foreground/50 hover:text-muted-foreground" />
                </TooltipTrigger>
                <TooltipContent>
                  Select the blockchain network to send USDC to.
                </TooltipContent>
              </Tooltip>
            </TooltipProvider>
          </div>
        </div>
        
        <Select
          value={selectedChain}
          onValueChange={(val) => setSelectedChain(val as SupportedChain | 'stellar' | 'solana')}
        >
          <SelectTrigger className="w-full h-14 bg-white/5 border border-white/10 text-sm">
            <SelectValue placeholder="Select network" />
          </SelectTrigger>
          <SelectContent>
            {AVAILABLE_CHAINS.filter((c) => c !== 'stellar' || stellarReady).map((chain) => (
              <SelectItem key={chain} value={chain}>
                <div className="flex items-center gap-3">
                  <ChainLogo chain={chain} size={20} />
                  <span className="text-xs font-bold">{ALL_CHAIN_NAMES[chain]}</span>
                </div>
              </SelectItem>
            ))}
          </SelectContent>
        </Select>

        <div className="flex justify-end items-center gap-2 px-1 pt-1">
            <span className="text-[10px] font-bold uppercase tracking-widest text-muted-foreground">
              Available Balance:
            </span>
            {isFetchingBalance ? (
                <Loader2 className="w-3 h-3 animate-spin text-accent" />
            ) : (
                <span className="text-[11px] font-black tracking-wider text-foreground">
                    {parseFloat(balance).toFixed(2)} USDC
                </span>
            )}
        </div>
      </div>

      <div className="space-y-2">
        <div className="flex items-center gap-2 mb-1">
          <label className="text-xs font-bold uppercase tracking-widest text-muted-foreground">
            Recipient Wallet Address
          </label>
        </div>
        <div className="relative">
          <input
            type="text"
            value={recipientAddress}
            onChange={(e) => setRecipientAddress(e.target.value)}
            className="input-elegant h-14 text-sm font-mono w-full pr-10"
            placeholder={selectedChain === "stellar" ? "G..." : selectedChain === "solana" ? "Solana address..." : "0x..."}
            required
            autoComplete="off"
            spellCheck="false"
          />
          <div className="absolute inset-y-0 right-0 flex items-center px-4 pointer-events-none">
            <Wallet className="w-4 h-4 text-muted-foreground/50" />
          </div>
        </div>
        {solanaRecipientNeedsAccount && (
          <p className="flex gap-2 items-start text-xs text-red-600">
            <AlertCircle className="w-3.5 h-3.5 mt-0.5 shrink-0" />
            {SOLANA_RECIPIENT_NEEDS_ACCOUNT}
          </p>
        )}
      </div>

      {selectedChain === 'stellar' && (
        <div className="space-y-2 animate-in fade-in slide-in-from-top-2 duration-200">
          <div className="flex items-center gap-2 mb-1">
            <label className="text-xs font-bold uppercase tracking-widest text-muted-foreground">
              Memo (optional)
            </label>
          </div>
          <div className="relative">
            <input
              type="text"
              value={memo}
              onChange={(e) => setMemo(e.target.value)}
              className="input-elegant h-14 text-sm w-full pr-10"
              placeholder="Memo text (max 28 chars)"
              maxLength={28}
              autoComplete="off"
            />
          </div>
        </div>
      )}

      <div className="space-y-3">
        <div className="flex items-center justify-between">
          <div className="flex items-center gap-2">
            <label className="text-xs font-bold uppercase tracking-widest text-muted-foreground">
              Amount (USDC)
            </label>
          </div>
          <div className="flex flex-row gap-2 items-center">
            {spendable > 0 && (
              <button
                type="button"
                disabled={transferFeePercent === null}
                // Everything the router can reach, less the fee — matching the balance check.
                // Previously this filled in the selected chain's balance, which with a fee on
                // top immediately exceeded that chain and forced a pointless consolidation.
                onClick={() => {
                  if (transferFeePercent === null) return;
                  const max = spendable / (1 + transferFeePercent / 100);
                  setAmount((Math.floor(max * 1e6) / 1e6).toString());
                }}
                className="px-3 py-1 rounded-lg bg-accent/10 text-accent text-[10px] font-black uppercase tracking-widest hover:bg-accent/20 transition-colors"
              >
                MAX
              </button>
            )}
          </div>
        </div>
        <div className="relative">
          <span className="absolute left-4 top-1/2 -translate-y-1/2 text-xl font-black opacity-40">
            $
          </span>
          <input
            type="number"
            step="0.01"
            value={amount}
            onChange={(e) => setAmount(e.target.value)}
            className="input-elegant h-16 pl-10 text-3xl font-black tracking-tight text-right pr-4"
            placeholder="0.00"
            required
          />
        </div>
      </div>

      {/* What actually leaves the wallet. The fee is charged on-chain in the same transaction,
          so showing it here is the only place the user learns about it before it's taken. */}
      {parseFloat(amount || '0') > 0 && transferFeePercent !== null && (() => {
        const amt = parseFloat(amount);
        const s = formatFeeSummary(
          amt,
          (amt * transferFeePercent) / 100,
          amt * (1 + transferFeePercent / 100),
        );
        return (
        <div className="rounded-2xl bg-white/3 border border-white/8 px-4 py-3 space-y-2">
          <div className="flex justify-between text-[11px] text-white/40">
            <span>Sending</span>
            <span className="tabular-nums">{s.amount} USDC</span>
          </div>
          <div className="flex justify-between text-[11px] text-white/40">
            <span>Platform Fee ({transferFeePercent}%)</span>
            <span className="tabular-nums">
              {s.fee} USDC
            </span>
          </div>
          <div className="flex justify-between text-xs font-bold text-white pt-2 border-t border-white/8">
            <span>Total Deducted</span>
            <span className="tabular-nums">
              {s.total} USDC
            </span>
          </div>
        </div>
        );
      })()}

      {parseFloat(amount || '0') > 0 && fundedSources > 1 && (
        <SourceSelector
          balances={chainBalances}
          solanaBalance={solanaBalance}
          requiredAmount={parseFloat(amount || '0')}
          allowConsolidate
          value={sourcePref}
          onChange={setSourcePref}
        />
      )}

      <div className="space-y-4 pt-4">
        <button
          type="submit"
          disabled={loading || isZeroBalance || isOverBalance || belowMinimum || !recipientAddress || isFetchingBalance || solanaRecipientNeedsAccount}
          className="btn-primary w-full h-14 text-lg gap-3 shadow-xl hover:shadow-2xl transition-all disabled:opacity-50"
        >
          {loading ? (
            <Loader2 className="animate-spin" />
          ) : isZeroBalance ? (
            'Insufficient Funds'
          ) : isOverBalance ? (
            // Now means "more than you hold anywhere", not "more than this one chain" — the
            // router gathers from other networks when a single chain doesn't cover it.
            'Exceeds Total Balance'
          ) : belowMinimum ? (
            `Minimum ${MIN_TRANSACTION_USDC} USDC`
          ) : (
            <>
              Send Crypto Now
              <ShieldCheck className="w-5 h-5 opacity-60" />
            </>
          )}
        </button>

        {status && (
          <div className="p-4 rounded-xl text-xs font-bold uppercase tracking-tight text-center break-words animate-in fade-in slide-in-from-top-2 duration-300 bg-muted/50 text-muted-foreground">
            {status}
          </div>
        )}
      </div>
    </form>
  );
}
