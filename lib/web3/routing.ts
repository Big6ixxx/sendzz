/**
 * Smart Routing engine (Phase 2).
 *
 * Pure functions that decide which chain(s) a payment should be sourced from, given
 * the sender's per-chain USDC balances. The guiding rules (see docs/multichain-plan.md
 * §4.3):
 *
 *   1. No-bridge first — if a single chain covers the whole amount, use it.
 *   2. Prefer the home chain, then low-fee chains (gas is sponsored, so this is about
 *      keeping funds on fast/cheap rails and avoiding fragmentation).
 *   3. Multi-source before bridging — if the balance is split, pay from several chains.
 *   4. Consolidation (CCTP) is out of scope here; callers surface "needs consolidation".
 *
 * All math is done in integer micro-USDC (6 decimals) to avoid floating-point dust.
 */

import { type SupportedChain } from '../circle/gateway';

/**
 * The EVM chains a Circle smart account can transact on (shared CREATE2 address).
 * Ethereum L1 is commented out — see BRIDGE_DISABLED_CHAINS in lib/circle/gateway.
 */
export const EVM_CHAINS: SupportedChain[] = [
  'base',
  'polygon',
  'arbitrum',
  'optimism',
  'avalanche',
  'arc',
  // 'ethereum',
];

/**
 * Spend preference, cheapest/fastest first. The home chain is hoisted to the front by
 * the planner. Ethereum L1 sat last here (highest real cost even when gas is sponsored,
 * and slowest finality) before it was switched off.
 */
const SPEND_PRIORITY: SupportedChain[] = [
  'base',
  'polygon',
  'arbitrum',
  'optimism',
  'avalanche',
  // Last despite being the fastest rail: a spend lands the recipient on whichever chain we
  // sourced from, and Arc is too new to route strangers onto. Ordering only — Arc funds stay
  // fully spendable and withdrawable.
  'arc',
  // 'ethereum',
];

export type ChainBalances = Partial<Record<SupportedChain, number>>;

/**
 * How the user wants funds sourced for a money movement.
 *  - `auto`        — let the router decide (default; "money, not chains").
 *  - `single`      — spend entirely from one chosen chain (must hold enough).
 *  - `consolidate` — gather from exactly these chains (CCTP → settlement chain) first.
 * `solana` is allowed in the `consolidate` list; the executor bridges it via Base.
 */
export type SourceChainKey = SupportedChain | 'solana' | 'stellar';
export type SourcePreference =
  | { mode: 'auto' }
  | { mode: 'single'; chain: SourceChainKey }
  | { mode: 'consolidate'; from: SourceChainKey[] };

export const AUTO_SOURCE: SourcePreference = { mode: 'auto' };

/**
 * A chain's balance, whichever rail it is on.
 *
 * EVM balances arrive as a map; Solana and Stellar arrive as their own numbers. Every caller
 * that reasons about "how much is on chain X" needs the same three-way lookup, so it lives
 * here rather than being rewritten beside each one.
 */
export function balanceOfChain(
  chain: SourceChainKey,
  balances: ChainBalances,
  solanaBalance = 0,
  stellarBalance = 0,
): number {
  if (chain === 'solana') return solanaBalance;
  if (chain === 'stellar') return stellarBalance;
  return balances[chain] ?? 0;
}

/**
 * Bridge routes we cannot complete, in either direction.
 *
 * Solana ↔ Stellar is the one. A Solana burn to Stellar would have to go through the CctpForwarder
 * with a hook (`deposit_for_burn_with_hook`), which the Solana side does not build — a plain burn
 * mints to an address no Stellar claim can deliver from. Stellar → Solana is refused by
 * /api/stellar/bridge, which only takes an EVM recipient. Either way the burn would strand the
 * USDC, so the pair is not offered and consolidation never routes through it.
 */
export function isUnsupportedBridgePair(source: SourceChainKey, dest: SourceChainKey): boolean {
  return (
    (source === 'solana' && dest === 'stellar') || (source === 'stellar' && dest === 'solana')
  );
}

/** A Stellar balance that can be bridged to an EVM chain on demand. Build with `stellarSourceFor`. */
export interface StellarSource {
  walletId: string;
  address: string;
  balance: number;
  bridgeToBase: (
    amount: string,
    recipient: string,
    onStatus?: (status: string) => void,
    destChain?: SupportedChain,
  ) => Promise<void>;
}

/**
 * Solana as a spendable source. Solana can't be transacted on directly by the EVM
 * routing, so it's pulled in by bridging to Base; `bridgeToBase` performs that hop.
 */
export interface SolanaSource {
  balance: number;
  bridgeToBase: (
    amount: string,
    recipient: string,
    onStatus?: (status: string) => void,
    destChain?: SupportedChain,
  ) => Promise<void>;
  /**
   * Settle an off-ramp directly on Solana: send the payout USDC to the provider's Solana
   * deposit address and (optionally) the platform fee to a treasury address, in one sponsored
   * SPL transaction. Returns the transaction signature. Present only when a Solana wallet is
   * connected.
   */
  settleOffRamp?: (params: {
    payoutAddress: string;
    payoutAmount: string;
    feeAddress?: string;
    feeAmount?: string;
    /** Lets the server record the signature on the withdrawal as soon as it broadcasts. */
    withdrawalOrderId?: string;
    onStatus?: (status: string) => void;
  }) => Promise<string>;
}

/**
 * Chains the fiat on/off-ramp can settle USDC on (source + destination).
 * Ethereum L1 commented out — see BRIDGE_DISABLED_CHAINS in lib/circle/gateway.
 */
export const RAMP_NETWORKS: SupportedChain[] = ['base', 'polygon' /* , 'ethereum' */];

/**
 * Chains a FIAT DEPOSIT may settle on, in preference order.
 *
 * Deliberately separate from `RAMP_NETWORKS`, which governs withdrawals: a withdrawal has to
 * settle somewhere we can also consolidate TO, which is a narrower question than "who is quoting
 * right now". Which one a deposit lands on never reaches the user.
 *
 * Picked per order rather than assumed — see `Ramp.pickDepositNetwork`.
 */
export const DEPOSIT_NETWORKS: SupportedChain[] = ['base', 'polygon', 'arbitrum'];

export interface RouteLeg {
  chain: SupportedChain;
  /** Decimal USDC string, e.g. "12.5". */
  amount: string;
}

export interface RoutePlan {
  feasible: boolean;
  legs: RouteLeg[];
  /** Sum of all EVM balances considered, in USDC. */
  totalAvailable: number;
  requested: number;
  /** True when funds must be pulled from more than one chain. */
  multiSource: boolean;
}

// ── micro-USDC helpers ────────────────────────────────────────────────────────

const MICRO = 1_000_000;
/** Below this a settlement chain's balance is dust and does not decide where a bridge lands. */
const MIN_TARGET_BALANCE = 0.01;
const toMicro = (usdc: number): bigint => BigInt(Math.round((usdc || 0) * MICRO));

/** Format integer micro-USDC back to a trimmed decimal string. */
function microToStr(micro: bigint): string {
  const neg = micro < 0n;
  const abs = neg ? -micro : micro;
  const whole = abs / BigInt(MICRO);
  const frac = (abs % BigInt(MICRO)).toString().padStart(6, '0').replace(/0+$/, '');
  return `${neg ? '-' : ''}${whole}${frac ? '.' + frac : ''}`;
}

/** Build the spend order with the home chain first. */
function spendOrder(homeChain: SupportedChain): SupportedChain[] {
  return [homeChain, ...SPEND_PRIORITY.filter((c) => c !== homeChain)];
}

// ── single-transfer routing ─────────────────────────────────────────────────

/**
 * Plan how to source `amountUsdc` for a single transfer from the sender's per-chain
 * balances. Because intra-platform recipients share one address across all EVM chains,
 * each leg is just a same-chain transfer — no bridge.
 */
export function planTransferRoute(
  amountUsdc: string,
  balances: ChainBalances,
  opts: { homeChain?: SupportedChain; source?: SourcePreference } = {},
): RoutePlan {
  const home = opts.homeChain ?? 'base';
  const order = spendOrder(home);

  const requestedMicro = toMicro(parseFloat(amountUsdc));
  const totalMicro = order.reduce((s, c) => s + toMicro(balances[c] ?? 0), 0n);
  const totalAvailable = Number(totalMicro) / MICRO;
  const requested = Number(requestedMicro) / MICRO;

  const infeasible = (): RoutePlan => ({
    feasible: false,
    legs: [],
    totalAvailable,
    requested,
    multiSource: false,
  });

  if (requestedMicro <= 0n) return infeasible();

  // User override: pay entirely from one chosen chain (only valid if it holds enough).
  if (opts.source?.mode === 'single') {
    const c = opts.source.chain;
    // Solana/Stellar settlement isn't an EVM route — handled directly by the caller.
    if (c === 'solana' || c === 'stellar') return infeasible();
    if (toMicro(balances[c] ?? 0) >= requestedMicro) {
      return {
        feasible: true,
        legs: [{ chain: c, amount: microToStr(requestedMicro) }],
        totalAvailable,
        requested,
        multiSource: false,
      };
    }
    return infeasible();
  }

  if (requestedMicro > totalMicro) return infeasible();

  // 1) Single chain that fully covers the amount (earliest in preference order).
  const single = order.find((c) => toMicro(balances[c] ?? 0) >= requestedMicro);
  if (single) {
    return {
      feasible: true,
      legs: [{ chain: single, amount: microToStr(requestedMicro) }],
      totalAvailable,
      requested,
      multiSource: false,
    };
  }

  // 2) Greedy multi-source across chains in preference order.
  const legs: RouteLeg[] = [];
  let remaining = requestedMicro;
  for (const c of order) {
    if (remaining <= 0n) break;
    const bal = toMicro(balances[c] ?? 0);
    if (bal <= 0n) continue;
    const take = bal < remaining ? bal : remaining;
    legs.push({ chain: c, amount: microToStr(take) });
    remaining -= take;
  }

  return {
    feasible: remaining <= 0n,
    legs,
    totalAvailable,
    requested,
    multiSource: legs.length > 1,
  };
}

// ── batch routing ─────────────────────────────────────────────────────────────

export interface BatchChainGroup {
  chain: SupportedChain;
  /** Number of recipients (each paid `amountEach`) assigned to this chain. */
  count: number;
}

export interface BatchRoutePlan {
  feasible: boolean;
  /**
   * True when total balance covers the payroll but it's fragmented such that no
   * single chain can fully pay a recipient with its leftover — needs consolidation
   * (Phase 4) before the batch can run.
   */
  needsConsolidation: boolean;
  groups: BatchChainGroup[];
  totalAvailable: number;
  requested: number;
}

/**
 * Plan a batch payout where every recipient receives `amountEach`. Each recipient is
 * paid wholly on one chain (so one batched UserOp per chain). Greedy bin-packing in
 * preference order; recipients are assigned in their original order so the caller can
 * slice the list directly.
 */
export function planBatchRoute(
  amountEach: string,
  recipientCount: number,
  balances: ChainBalances,
  opts: { homeChain?: SupportedChain } = {},
): BatchRoutePlan {
  const home = opts.homeChain ?? 'base';
  const order = spendOrder(home);

  const eachMicro = toMicro(parseFloat(amountEach));
  const totalMicro = order.reduce((s, c) => s + toMicro(balances[c] ?? 0), 0n);
  const totalAvailable = Number(totalMicro) / MICRO;
  const requested = (Number(eachMicro) / MICRO) * recipientCount;

  const base = { groups: [] as BatchChainGroup[], totalAvailable, requested };

  if (eachMicro <= 0n || recipientCount <= 0) {
    return { feasible: false, needsConsolidation: false, ...base };
  }
  if (eachMicro * BigInt(recipientCount) > totalMicro) {
    return { feasible: false, needsConsolidation: false, ...base };
  }

  // Greedy: each chain pays as many whole recipients as its balance allows.
  const groups: BatchChainGroup[] = [];
  let remaining = recipientCount;
  for (const c of order) {
    if (remaining <= 0) break;
    const capacity = Number(toMicro(balances[c] ?? 0) / eachMicro); // whole recipients
    if (capacity <= 0) continue;
    const count = Math.min(capacity, remaining);
    groups.push({ chain: c, count });
    remaining -= count;
  }

  if (remaining > 0) {
    // Total funds suffice, but per-chain leftovers are each smaller than one recipient.
    return { feasible: false, needsConsolidation: true, ...base, groups };
  }

  return { feasible: true, needsConsolidation: false, groups, totalAvailable, requested };
}

// ── external crypto-address send routing ───────────────────────────────────────

export interface ExternalSendPlan {
  /** 'direct' = same-chain transfer; 'bridge' = CCTP from sourceChain → destChain. */
  mode: 'direct' | 'bridge' | 'infeasible';
  destChain: SupportedChain;
  /** Set when mode === 'bridge': the chain to bridge the funds from. */
  sourceChain?: SupportedChain;
  needsConsolidation: boolean;
  totalAvailable: number;
  requested: number;
}

/**
 * Plan a send to an external address on `destChain`.
 *  - If the user already holds enough on `destChain` → a direct same-chain transfer.
 *  - Otherwise pick a single other chain that holds the full amount and bridge from it
 *    (CCTP delivers straight to the recipient on `destChain`).
 *  - If no single chain holds enough, it's infeasible (needsConsolidation when the
 *    overall balance would cover it but is fragmented).
 *
 * A bridge sources from one chain only — CCTP delivers to one recipient per burn, so we
 * don't split an external send across chains.
 */
export function planExternalSend(
  amountUsdc: string,
  destChain: SupportedChain,
  balances: ChainBalances,
  opts: { homeChain?: SupportedChain } = {},
): ExternalSendPlan {
  const home = opts.homeChain ?? 'base';
  const requestedMicro = toMicro(parseFloat(amountUsdc));
  const totalMicro = (Object.values(balances) as number[]).reduce(
    (s, n) => s + toMicro(n ?? 0),
    0n,
  );
  const totalAvailable = Number(totalMicro) / MICRO;
  const requested = Number(requestedMicro) / MICRO;

  if (requestedMicro <= 0n) {
    return { mode: 'infeasible', destChain, needsConsolidation: false, totalAvailable, requested };
  }

  // 1) Direct send if the destination chain already holds enough.
  if (toMicro(balances[destChain] ?? 0) >= requestedMicro) {
    return { mode: 'direct', destChain, needsConsolidation: false, totalAvailable, requested };
  }

  // 2) Bridge from a single other chain that holds the full amount (cheapest first).
  const sourceChain = spendOrder(home)
    .filter((c) => c !== destChain)
    .find((c) => toMicro(balances[c] ?? 0) >= requestedMicro);

  if (sourceChain) {
    return { mode: 'bridge', destChain, sourceChain, needsConsolidation: false, totalAvailable, requested };
  }

  // 3) No single chain covers it.
  return {
    mode: 'infeasible',
    destChain,
    needsConsolidation: requestedMicro <= totalMicro,
    totalAvailable,
    requested,
  };
}

/**
 * Which networks a consolidation will pull from, and how much from each.
 *
 * Pure, and exported, for one reason: the confirmation screen has to tell the user how many
 * times they will be asked to confirm BEFORE they agree to anything, and each source here
 * costs exactly one confirmation. Re-deriving that count next to the UI would mean two
 * implementations of the same greedy walk, and the first time this one changed the promise
 * shown to the user would quietly become wrong — while still looking right.
 *
 * Largest balance first, so the fewest sources are touched: every extra source is another
 * bridge, another wait, and another thing the user has to confirm.
 */
export interface ConsolidationSource {
  type: 'evm' | 'solana' | 'stellar';
  chain: SourceChainKey;
  balance: number;
  /** How much this source contributes. */
  take: number;
}

export function selectConsolidationSources(params: {
  targetChain: SupportedChain | 'stellar' | 'solana';
  requiredAmount: string;
  balances: ChainBalances;
  solanaBalance?: number;
  stellarBalance?: number;
}): ConsolidationSource[] {
  const { targetChain, requiredAmount, balances, solanaBalance, stellarBalance } = params;

  const required = parseFloat(requiredAmount) || 0;
  const have = balances[targetChain as keyof typeof balances] ?? 0;
  // 1% buffer for CCTP fees — the same padding the transfer itself uses, so the preview and
  // the execution agree about whether one more source is needed.
  let remaining = (required - have) * 1.01;
  if (remaining <= 0) return [];

  const candidates: Omit<ConsolidationSource, 'take'>[] = [];

  for (const c of EVM_CHAINS) {
    if (c !== targetChain && (balances[c] ?? 0) > 0) {
      candidates.push({ type: 'evm', chain: c, balance: balances[c]! });
    }
  }
  if (targetChain !== 'solana' && (solanaBalance ?? 0) > 0) {
    candidates.push({ type: 'solana', chain: 'solana', balance: solanaBalance! });
  }
  if (targetChain !== 'stellar' && (stellarBalance ?? 0) > 0) {
    candidates.push({ type: 'stellar', chain: 'stellar', balance: stellarBalance! });
  }

  // A route we cannot complete is not a source at all — bridging over it would strand the USDC.
  const usable = candidates.filter((c) => !isUnsupportedBridgePair(c.chain, targetChain));
  usable.sort((a, b) => b.balance - a.balance);

  const picked: ConsolidationSource[] = [];
  for (const candidate of usable) {
    if (remaining <= 0) break;
    const take = Math.min(candidate.balance, remaining);
    if (take <= 0) continue;
    picked.push({ ...candidate, take });
    remaining -= take;
  }

  return picked;
}

// ── withdrawal (fiat off-ramp) routing ─────────────────────────────────────────

export interface WithdrawalRoutePlan {
  feasible: boolean;
  /** The single ramp-supported chain to send the USDC from. */
  chain?: SupportedChain;
  /**
   * True when the full balance covers the amount but it's spread across chains such
   * that no single ramp-supported chain holds enough — consolidation (Phase 4)
   * is required before the off-ramp can run.
   */
  needsConsolidation: boolean;
  /** When consolidating, the chains to pull from (honours a user override; else all). */
  consolidateFrom?: SourceChainKey[];
  totalAvailable: number;
  requested: number;
}

/**
 * Pick the single chain to source a fiat off-ramp from. A ramp order settles on
 * exactly one network, so (unlike p2p) we cannot multi-source — we choose one supported
 * chain that holds the full amount, preferring the home chain then cheaper rails.
 *
 * Honours a user `source` override: `single` forces a chosen supported chain (if it holds
 * enough), `consolidate` gathers the chosen chains onto the settlement chain first.
 */
export type AllSupportedChain = SupportedChain | 'solana' | 'stellar';

export function planWithdrawalRoute(
  amountUsdc: string,
  balances: ChainBalances & { solana?: number; stellar?: number },
  opts: {
    supportedChains?: (SupportedChain | 'solana' | 'stellar')[];
    homeChain?: SupportedChain;
    source?: SourcePreference;
  } = {},
): WithdrawalRoutePlan {
  // Withdrawals never settle on Stellar, even when a provider lists it: a Stellar balance is
  // always bridged out, and nothing is bridged onto Stellar.
  const supported: AllSupportedChain[] = ((opts.supportedChains ?? RAMP_NETWORKS) as AllSupportedChain[]).filter(
    (c) => c !== 'stellar',
  );
  const home = opts.homeChain ?? 'base';

  const requestedMicro = toMicro(parseFloat(amountUsdc));
  const totalMicro = (Object.values(balances) as number[]).reduce(
    (s, n) => s + toMicro(n ?? 0),
    0n,
  );
  const totalAvailable = Number(totalMicro) / MICRO;
  const requested = Number(requestedMicro) / MICRO;

  if (requestedMicro <= 0n) {
    return { feasible: false, needsConsolidation: false, totalAvailable, requested };
  }

  // Rank the provider-supported chains (Solana included, Stellar never) by user balance, highest first.
  const rankedSupportedChains = [...supported].sort((a, b) => {
    const balA = balances[a as keyof typeof balances] ?? 0;
    const balB = balances[b as keyof typeof balances] ?? 0;
    if (balA !== balB) return balB - balA; // highest balance first
    const evmA = EVM_CHAINS.includes(a as SupportedChain) ? spendOrder(home).indexOf(a as SupportedChain) : 99;
    const evmB = EVM_CHAINS.includes(b as SupportedChain) ? spendOrder(home).indexOf(b as SupportedChain) : 99;
    return evmA - evmB;
  });

  // Pick the highest-balance supported chain to act as consolidation target. Never Solana:
  // consolidation has no Solana wallet to deliver into, and a Stellar leg cannot reach it (see
  // isUnsupportedBridgePair), so bridging there would burn funds no claim can deliver.
  // Prefer a chain the user already holds USDC on (dust aside), so the money ends up in one
  // place. With nothing on any settlement chain, money moving off Stellar goes to Arbitrum.
  const balanceOf = (c: SourceChainKey) => balances[c as keyof typeof balances] ?? 0;
  const candidates = rankedSupportedChains.filter((c) => c !== 'solana');
  const fundedTarget = candidates.find((c) => balanceOf(c) >= MIN_TARGET_BALANCE);
  const movingStellar =
    opts.source?.mode === 'single'
      ? opts.source.chain === 'stellar'
      : opts.source?.mode === 'consolidate'
        ? opts.source.from.includes('stellar')
        : autoDrawsStellar();

  // Would auto consolidation onto Arbitrum move Stellar? Asked of the same draw the bridge runs.
  function autoDrawsStellar(): boolean {
    return selectConsolidationSources({
      targetChain: 'arbitrum',
      requiredAmount: String(requested),
      balances,
      solanaBalance: balances.solana,
      stellarBalance: balances.stellar,
    }).some((s) => s.type === 'stellar');
  }
  const stellarFallback = movingStellar && supported.includes('arbitrum') ? 'arbitrum' : undefined;
  const targetChain = (fundedTarget ??
    stellarFallback ??
    candidates[0] ??
    (supported.includes(home) ? home : 'base')) as SupportedChain;

  // User override: pay from one chosen chain.
  if (opts.source?.mode === 'single') {
    const c = opts.source.chain;
    const holdsEnough =
      toMicro(balances[c as keyof typeof balances] ?? 0) >= requestedMicro;

    if (!holdsEnough) {
      return { feasible: false, needsConsolidation: false, totalAvailable, requested };
    }
    if (supported.includes(c)) {
      return { feasible: true, chain: c as SupportedChain, needsConsolidation: false, totalAvailable, requested };
    }

    // Holds enough, but no provider settles fiat on it — Arc is the case this exists for.
    // That is a bridge, not a refusal: move the funds to a chain that can settle and pay out
    // there. Refusing instead told the user their funded chain "doesn't hold enough", which
    // was both wrong and a dead end, since the money was there all along.
    return {
      feasible: false,
      needsConsolidation: true,
      consolidateFrom: [c],
      chain: targetChain,
      totalAvailable,
      requested,
    };
  }

  // User override: consolidate the chosen chains onto the highest-balance supported chain.
  if (opts.source?.mode === 'consolidate') {
    return {
      feasible: false,
      needsConsolidation: true,
      consolidateFrom: opts.source.from,
      chain: targetChain,
      totalAvailable,
      requested,
    };
  }

  // 1) SCENARIO 1: Single provider-supported chain that fully covers the amount (highest balance chain first).
  const directChain = rankedSupportedChains.find((c) => {
    const balMicro = toMicro(balances[c as keyof typeof balances] ?? 0);
    return balMicro >= requestedMicro;
  });
  if (directChain) {
    return { feasible: true, chain: directChain as SupportedChain, needsConsolidation: false, totalAvailable, requested };
  }

  // 2) SCENARIO 2: No single supported chain covers it. Consolidate funds into the HIGHEST-BALANCE supported chain!
  return {
    feasible: false,
    needsConsolidation: requestedMicro <= totalMicro,
    chain: targetChain,
    totalAvailable,
    requested,
  };
}

// ── Solana-destination sends ─────────────────────────────────────────────────

export type SolanaSendPlan =
  | { mode: 'direct' }
  /** Bridge `amount` from `sourceChain` to the sender's own Solana wallet, then send from it. */
  | { mode: 'top_up'; sourceChain: SupportedChain; amount: string }
  | { mode: 'infeasible' };

/**
 * How to fund a send that must leave from the sender's Solana wallet.
 *
 * When Solana alone falls short, the gap is bridged in from one EVM chain — to the SENDER's own
 * Solana wallet, not the recipient's. A sponsored claim may only mint to the caller's own
 * account (lib/solana/sponsor-policy), and topping up first means the final hop is an ordinary
 * sponsored Solana send: same recipient-account handling, same history row.
 *
 * The bridged amount carries a margin for CCTP's fee, which is taken out of the mint — without
 * it the top-up lands a few cents short of the send it was for.
 */
export function planSolanaSend(
  totalNeededUsdc: number,
  solanaBalance: number,
  evmBalances: ChainBalances,
  opts: { homeChain?: SupportedChain } = {},
): SolanaSendPlan {
  const needed = toMicro(totalNeededUsdc);
  const have = toMicro(solanaBalance);
  if (needed <= 0n) return { mode: 'infeasible' };
  if (have >= needed) return { mode: 'direct' };

  const shortfall = needed - have;
  const margin = shortfall / 200n > 10_000n ? shortfall / 200n : 10_000n; // 0.5%, at least 0.01
  const topUp = shortfall + margin;

  const sourceChain = spendOrder(opts.homeChain ?? 'base').find(
    (c) => toMicro(evmBalances[c] ?? 0) >= topUp,
  );
  if (!sourceChain) return { mode: 'infeasible' };
  return { mode: 'top_up', sourceChain, amount: microToStr(topUp) };
}
