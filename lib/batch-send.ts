import { notifyTransferSent } from '@/lib/email/notify';
import { friendlyErrorMessage } from '@/lib/errors/appErrors';
import { redactEmail } from '@/lib/log';
import { lookupRecipientAddress } from '@/lib/supabase/users';
import { MIN_TRANSACTION_MESSAGE, belowTransactionMinimum } from '@/lib/transaction-minimum';
import { recordTransfer } from '@/lib/supabase/transactions';
import { recordSendIntent } from '@/lib/actions/pendingSend';
import { feeTreasuries, treasuryOn } from '@/lib/fees/fee-treasury';
import { feeSubunits, fromSubunits, totalWithFee } from '@/lib/fees/split-legs';
import { executeCircleGaslessBatchTransfer } from '@/lib/web3/circle-actions';
import { consolidateFundsToChain } from '@/lib/web3/bridge-actions';
import { planBatchRoute, type ChainBalances, type SolanaSource, type StellarSource } from '@/lib/web3/routing';
import { EIP1193Provider, type ConnectedWallet } from '@privy-io/react-auth';

export interface SendResult {
  email: string;
  status: 'success' | 'failed' | 'claim_required';
  txHash?: string;
  /** What the user is shown. Always safe to display. */
  error?: string;
  /** The raw failure, for the server log only — never rendered. */
  detail?: string;
}

const rawMessage = (err: unknown) => (err instanceof Error ? err.message : String(err));

/** Sends USDC to multiple recipients, one batched user operation per chain, fee included. */
export async function batchSend({
  recipients,
  amount,
  feePercent,
  note,
  provider,
  chainBalances,
  wallet,
  smartAddress,
  solanaSource,
  stellarSource,
  onStatus,
  onProgress,
  accessToken,
}: {
  recipients: string[];
  amount: string;
  feePercent: number;
  note?: string;
  provider: EIP1193Provider;
  /** Per-chain EVM balances; the batch is routed across chains accordingly. */
  chainBalances?: ChainBalances;
  /** Connected wallet + smart address — required to auto-consolidate fragmented funds. */
  wallet?: ConnectedWallet;
  smartAddress?: string;
  /** Solana source, pulled in (via Base) when EVM funds are short. */
  solanaSource?: SolanaSource;
  /** Stellar source, pulled in (via Base) the same way. */
  stellarSource?: StellarSource;
  onStatus?: (status: string) => void;
  onProgress?: (done: number, total: number, result: SendResult) => void;
  /** Sent with the fee reads, so a stale session cookie does not refuse the batch. */
  accessToken?: string;
}): Promise<SendResult[]> {
  const results: SendResult[] = [];
  const total = recipients.length;

  if (belowTransactionMinimum(parseFloat(amount))) {
    return recipients.map((email) => ({ email, status: 'failed', error: MIN_TRANSACTION_MESSAGE }));
  }

  try {
    // 1. Pre-resolve all identities and JIT wallets
    const transferParams: {
      recipientAddress: string;
      amountUSDC: string;
      email: string;
      isNewUser: boolean;
    }[] = [];

    for (let i = 0; i < recipients.length; i++) {
      const email = recipients[i];
      const lookup = await lookupRecipientAddress(email);
      if (lookup && typeof lookup === 'object') {
        results.push({ email, status: 'failed', error: lookup.blocked });
        continue;
      }
      let recipientAddress = lookup;
      let isNewUser = false;

      if (!recipientAddress) {
        isNewUser = true;
        const res = await fetch('/api/wallets/pre-generate', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ email }),
        });
        const data = await res.json();
        if (!res.ok) {
          results.push({
            email,
            status: 'failed',
            error: data.code === 'recipient_blocked' && data.error ? data.error : "We couldn't set up this recipient. Please try again.",
            detail: data.error || `pre-generate HTTP ${res.status}`,
          });
          continue;
        }
        recipientAddress = data.address;
      }

      transferParams.push({
        recipientAddress: recipientAddress as string,
        amountUSDC: amount,
        email,
        isNewUser,
      });
    }

    if (transferParams.length === 0) return results;

    const eachWithFee = totalWithFee(amount, feePercent);
    // Every recipient still to pay fails the same way, each reported as it would be when sent.
    const failAll = (error: string, detail?: string): SendResult[] => {
      for (const p of transferParams) {
        const result: SendResult = { email: p.email, status: 'failed', error, ...(detail ? { detail } : {}) };
        results.push(result);
        onProgress?.(results.length, total, result);
      }
      return results;
    };
    const feeEach = feeSubunits(amount, feePercent);

    // 2. Route the payout across chains. Each recipient is paid wholly on one chain,
    //    so we send one batched UserOp per chain (recipients share an address across
    //    EVM chains, so the chosen chain doesn't matter to them).
    const balancesForRoute: ChainBalances =
      chainBalances && Object.keys(chainBalances).length > 0
        ? chainBalances
        : { base: parseFloat(eachWithFee) * transferParams.length };

    let plan = planBatchRoute(eachWithFee, transferParams.length, balancesForRoute, {
      homeChain: 'base',
    });

    // Before anything is bridged, and only once the funds are known to cover it: a chain with no
    // treasury refuses rather than sending fee-free.
    let treasuries: Record<string, string> = {};
    const treasuryRefusal = async (chains: string[]): Promise<SendResult[] | null> => {
      if (feeEach <= 0n) return null;
      const read = await feeTreasuries(chains, accessToken);
      if ('error' in read) return failAll(read.error);
      treasuries = read.treasuries;
      return null;
    };

    if (plan.feasible) {
      const refused = await treasuryRefusal(plan.groups.map((g) => g.chain));
      if (refused) return refused;
    } else {
      // Funds too fragmented (or partly on Solana or Stellar) to pay everyone on a single chain.
      // If the combined balance covers it, bridge everything onto Base and run one batch
      // there; otherwise fail with a clear reason.
      const requiredTotal = parseFloat(eachWithFee) * transferParams.length;
      const solBal = solanaSource?.balance ?? 0;
      const stelBal = stellarSource?.balance ?? 0;
      const fundsSuffice =
        plan.needsConsolidation ||
        plan.totalAvailable + solBal + stelBal + 1e-9 >= requiredTotal;
      if (fundsSuffice && wallet && smartAddress) {
        const refused = await treasuryRefusal(['base']);
        if (refused) return refused;
        try {
          onStatus?.('Preparing your transfer…');
          await consolidateFundsToChain(wallet, {
            targetChain: 'base',
            requiredAmount: (requiredTotal * 1.001).toFixed(6),
            balances: balancesForRoute,
            recipient: smartAddress,
            solana: solanaSource,
            stellar: stellarSource,
            onStatus,
          });
        } catch (err) {
          console.error('[BatchSend] Consolidation failed:', err);
          return failAll(friendlyErrorMessage(err), rawMessage(err));
        }
        // All funds are on Base now — pay everyone in one batch there.
        plan = {
          feasible: true,
          needsConsolidation: false,
          groups: [{ chain: 'base', count: transferParams.length }],
          totalAvailable: 0,
          requested: 0,
        };
      } else {
        const msg = plan.needsConsolidation
          ? 'Your balance is split across networks. Move funds onto one network (via Bridge) and retry.'
          : 'Insufficient balance for this batch.';
        return failAll(msg);
      }
    }

    // 3. Execute one batched UserOp per chain, slicing recipients in order.
    let offset = 0;
    for (const group of plan.groups) {
      const slice = transferParams.slice(offset, offset + group.count);
      offset += group.count;
      if (slice.length === 0) continue;

      let txHash: string;
      try {
        const transfers = slice.map((p) => ({ recipientAddress: p.recipientAddress, amountUSDC: p.amountUSDC }));
        if (feeEach > 0n) {
          transfers.push({ recipientAddress: treasuryOn(treasuries, group.chain), amountUSDC: fromSubunits(feeEach * BigInt(slice.length)) });
        }
        txHash = await executeCircleGaslessBatchTransfer(
          provider,
          transfers,
          group.chain,
          // File an intent per recipient the moment the bundler accepts, so a batch whose
          // confirmation times out is still recoverable. One intent each rather than one for the
          // batch: `transfers` records a row per person, and the reconciler has to be able to
          // write every one of them.
          async (userOpHash) => {
            for (const p of slice) {
              await recordSendIntent({
                userOpHash,
                chain: group.chain,
                recipient: p.email,
                amount: parseFloat(p.amountUSDC),
                note,
              });
            }
          },
        );
      } catch (err) {
        console.error(`[BatchSend] Batch on ${group.chain} failed:`, err);
        for (const p of slice) {
          const result: SendResult = {
            email: p.email,
            status: 'failed',
            error: friendlyErrorMessage(err),
            detail: rawMessage(err),
          };
          results.push(result);
          onProgress?.(results.length, total, result);
        }
        continue;
      }

      // Record + notify each recipient settled in this chain's batch.
      for (const p of slice) {
        await recordTransfer({
          recipientEmail: p.email,
          amount: parseFloat(p.amountUSDC),
          // Completed even for a recipient still to sign up: see recordTransfer.
          status: 'completed',
          note,
          txHash,
          chain: group.chain,
        }).catch((err) =>
          console.error(`[BatchSend] Ledger failed for ${redactEmail(p.email)}:`, err),
        );

        notifyTransferSent({ recipientEmail: p.email, amountUsdc: p.amountUSDC }).catch((err) =>
          console.error(`[BatchSend] Email failed for ${redactEmail(p.email)}:`, err),
        );

        const result: SendResult = {
          email: p.email,
          status: p.isNewUser ? 'claim_required' : 'success',
          txHash,
        };
        results.push(result);
        onProgress?.(results.length, total, result);
      }
    }

    return results;
  } catch (err) {
    console.error(`[BatchSend] Atomic batch failed:`, err);

    // If it failed at the batch level, mark all as failed
    return recipients.map((email) => ({
      email,
      status: 'failed',
      error: friendlyErrorMessage(err),
      detail: rawMessage(err),
    }));
  }
}
