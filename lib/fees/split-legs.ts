/**
 * A routed send is planned on amount + fee, so each leg carries part of both. Shares are split
 * proportionally in USDC subunits, and the rounding remainder goes to legs with room for it, so
 * the recipient always gets exactly `amount`.
 */
import type { RouteLeg } from '@/lib/web3/routing';

export function toSubunits(usdc: string | number): bigint {
  return BigInt(Math.round(Number(usdc) * 1_000_000));
}

export function fromSubunits(subunits: bigint): string {
  const sign = subunits < 0n ? '-' : '';
  const abs = subunits < 0n ? -subunits : subunits;
  return `${sign}${abs / 1_000_000n}.${(abs % 1_000_000n).toString().padStart(6, '0')}`;
}

export function feeSubunits(amount: string | number, percent: number): bigint {
  return BigInt(Math.round(Number(amount) * (percent / 100) * 1_000_000));
}

export function totalWithFee(amount: string | number, percent: number): string {
  return fromSubunits(toSubunits(amount) + feeSubunits(amount, percent));
}

/** The largest amount whose total with the fee, rounded as it is charged, fits in `balance`. */
export function maxBeforeFee(balance: string | number, percent: number): string {
  const cap = toSubunits(balance);
  let amount = (cap * 1_000_000n) / BigInt(Math.round((1 + percent / 100) * 1_000_000));
  while (amount > 0n && toSubunits(totalWithFee(fromSubunits(amount), percent)) > cap) amount -= 1n;
  return fromSubunits(amount < 0n ? 0n : amount);
}

export interface SplitLeg {
  chain: RouteLeg['chain'];
  /** What the recipient gets on this leg. */
  amount: string;
  fee: string;
}

export function splitLegsForFee(legs: RouteLeg[], amount: string | number): SplitLeg[] {
  const amountSub = toSubunits(amount);
  const totals = legs.map((l) => toSubunits(l.amount));
  const totalSub = totals.reduce((a, b) => a + b, 0n);
  if (totalSub <= 0n || amountSub > totalSub) {
    throw new Error('The route does not cover this transfer and its fee.');
  }
  const shares = totals.map((t) => (t * amountSub) / totalSub);
  let rest = amountSub - shares.reduce((a, b) => a + b, 0n);
  for (let i = shares.length - 1; i >= 0 && rest > 0n; i--) {
    const add = totals[i]! - shares[i]! < rest ? totals[i]! - shares[i]! : rest;
    shares[i]! += add;
    rest -= add;
  }
  // A leg that rounded to nothing would send the recipient 0: give it one subunit from the largest.
  for (let i = 0; i < shares.length; i++) {
    if (shares[i]! > 0n || totals[i]! === 0n) continue;
    const j = shares.reduce((best, s, k) => (s > shares[best]! ? k : best), 0);
    if (shares[j]! <= 1n) break;
    shares[j]! -= 1n;
    shares[i]! += 1n;
  }
  return legs.map((leg, i) => ({
    chain: leg.chain,
    amount: fromSubunits(shares[i]!),
    fee: fromSubunits(totals[i]! - shares[i]!),
  }));
}
