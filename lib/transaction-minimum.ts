/**
 * Smallest amount, in USDC, any one recipient may be sent (transfers, each person in a batch,
 * withdrawals). Every send is gas we sponsor. Bridges are not limited. Shared with the browser.
 */
export const MIN_TRANSACTION_USDC = 1;

export const MIN_TRANSACTION_MESSAGE = 'The minimum is 1 USDC per recipient.';

/** Tolerant of rounding, so 1 USDC typed in a local currency still counts as 1. */
export function belowTransactionMinimum(amountUsdc: number): boolean {
  return !(Number.isFinite(amountUsdc) && amountUsdc >= MIN_TRANSACTION_USDC - 1e-6);
}
