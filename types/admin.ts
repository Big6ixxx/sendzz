import { Database } from './database';

export type TransactionType = 'transfer' | 'deposit' | 'withdrawal' | 'bridge';

export type AdminTransfer = Database['public']['Tables']['transfers']['Row'] & {
  tx_type: 'transfer';
};

export type AdminDeposit = Database['public']['Tables']['deposits']['Row'] & {
  tx_type: 'deposit';
  amount: number | string;
};

export type AdminWithdrawal = Database['public']['Tables']['withdrawals']['Row'] & {
  tx_type: 'withdrawal';
  amount: number | string;
};

export type AdminBridge = Database['public']['Tables']['bridge_transactions']['Row'] & {
  tx_type: 'bridge';
  status: string;
};

export type AdminTransaction = AdminTransfer | AdminDeposit | AdminWithdrawal | AdminBridge;

/** Reporting windows offered across the admin surface. */
export type AdminDateRange = '7d' | '30d' | '6m' | '1y' | 'all';

export const ADMIN_DATE_RANGE_LABELS: Record<AdminDateRange, string> = {
  '7d': '7 Days',
  '30d': '1 Month',
  '6m': '6 Months',
  '1y': '1 Year',
  all: 'All Time',
};

/** One account's full admin view — profile, KYC, lifetime totals, filtered transactions. */
export interface AdminUserDetail {
  user: Database['public']['Tables']['users']['Row'];
  kyc: {
    status: string;
    diditSessionId: string | null;
    updatedAt: string | null;
    /** Deep link into the Didit console for this session, when there is one. */
    consoleUrl: string | null;
  };
  /** Lifetime, settled-only — independent of the transaction date filter. */
  totals: {
    deposits: number;
    withdrawals: number;
    sent: number;
    received: number;
    bridged: number;
    volume: number;
  };
  transactions: AdminTransaction[];
}

export type WebhookLog = Database['public']['Tables']['webhook_events']['Row'];
export type AuditLog = Database['public']['Tables']['audit_logs']['Row'];

export type AdminLog = WebhookLog | AuditLog;

/**
 * A withdrawal whose money left the user's wallet but never reached their bank.
 *
 * These are debts, not history: each one is a real person who is out of pocket. The user's
 * email rides along because the first thing an operator needs is to tell them what happened,
 * and the destination address because the second thing is to send the USDC back.
 */
export interface AdminPendingRefund {
  withdrawalId: string;
  orderId: string | null;
  userId: string;
  /** Who to contact. Null only if the account was deleted. */
  email: string | null;
  /** Where to send it back — the wallet the deposit came from, per chain. */
  refundAddress: string | null;
  owedUsdc: number;
  amountUsdc: number;
  feeUsdc: number;
  fiatAmount: number | null;
  fiatCurrency: string;
  chain: string | null;
  /** The user's original transfer in — proof their money left. */
  txHash: string | null;
  provider: string | null;
  status: string;
  createdAt: string;
  /**
   * Where the fiat was headed, so an operator can pay it by hand instead of reversing.
   *
   * `payable` is false when only the masked number survived — the row then offers reversal
   * only, rather than a button that cannot be honoured.
   */
  payout: {
    accountNumber: string | null;
    accountName: string | null;
    bankName: string | null;
    masked: string | null;
    source: 'sealed' | 'contact' | 'masked';
    payable: boolean;
  };
  /** Set once paid; these drop out of the pending list. */
  refundTxHash: string | null;
  refundedAt: string | null;
}

/**
 * A withdrawal whose USDC reached the provider but never became a payout: still `processing`,
 * flagged by the uncredited-deposit alert. Closed from the refunds page, as paid or as owed.
 */
export interface AdminStuckWithdrawal {
  withdrawalId: string;
  orderId: string | null;
  email: string | null;
  amountUsdc: number;
  fiatAmount: number | null;
  fiatCurrency: string;
  chain: string | null;
  txHash: string | null;
  provider: string | null;
  createdAt: string;
  /** When the admins were emailed about it. */
  alertedAt: string;
  /**
   * What the alert found (lib/email/admin-alerts `UncreditedFinding`); null for alerts sent
   * before it was saved. `not_on_ledger` means the USDC never left the user's wallet.
   */
  finding: string | null;
  /** Where the fiat was headed, for paying it on the provider's dashboard. */
  payout: {
    accountNumber: string | null;
    accountName: string | null;
    bankName: string | null;
    masked: string | null;
    payable: boolean;
  };
}
