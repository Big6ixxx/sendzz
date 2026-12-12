/**
 * Supabase Database Types
 *
 * Generated types for the Sendzz database schema.
 * Update this file when the schema changes.
 */

export type Json =
  | string
  | number
  | boolean
  | null
  | { [key: string]: Json | undefined }
  | Json[];

export type AssetType = "USDC";

export type TransferStatus =
  | "pending_claim"
  | "claimed"
  | "completed"
  | "cancelled"
  | "expired";

export type DepositStatus =
  | "pending"
  | "confirmed"
  | "failed"
  | "reversed"
  | "expired";

export type WithdrawalStatus =
  | "awaiting_verification"
  | "processing"
  | "completed"
  | "failed"
  | "reversed";

export type WithdrawalVerificationStatus = "pending" | "verified" | "expired";

export type OtpPurpose = "login" | "withdrawal_verification";

export type WebhookProvider = "paycrest" | "bitnob" | "alchemy" | "brails";

export type KycStatus =
  | "not_started"
  | "pending"
  | "in_review"
  | "approved"
  | "declined";

export interface Database {
  public: {
    Tables: {
      users: {
        Row: {
          id: string;
          email: string;
          smart_account_address: string | null;
          solana_address: string | null;
          stellar_address: string | null;
          stellar_wallet_id: string | null;
          stellar_signer_granted: boolean;
          last_deposit_scan_at: string | null;
          referral_code: string | null;
          referral_program: "retail" | "merchant";
          referred_by: string | null;
          referred_at: string | null;
          created_at: string;
          updated_at: string;
        };
        Insert: {
          id?: string;
          email: string;
          smart_account_address?: string | null;
          solana_address?: string | null;
          stellar_address?: string | null;
          stellar_wallet_id?: string | null;
          stellar_signer_granted?: boolean;
          last_deposit_scan_at?: string | null;
          referral_code?: string | null;
          referral_program?: "retail" | "merchant";
          referred_by?: string | null;
          referred_at?: string | null;
          created_at?: string;
          updated_at?: string;
        };
        Update: {
          id?: string;
          email?: string;
          smart_account_address?: string | null;
          solana_address?: string | null;
          stellar_address?: string | null;
          stellar_wallet_id?: string | null;
          stellar_signer_granted?: boolean;
          last_deposit_scan_at?: string | null;
          referral_code?: string | null;
          referral_program?: "retail" | "merchant";
          referred_by?: string | null;
          referred_at?: string | null;
          created_at?: string;
          updated_at?: string;
        };
        Relationships: [];
      };
      rate_limits: {
        Row: { key: string; window_start: string; count: number };
        Insert: { key: string; window_start?: string; count?: number };
        Update: { key?: string; window_start?: string; count?: number };
        Relationships: [];
      };
      solana_rent_paid: {
        Row: {
          token_account: string;
          owner: string | null;
          status: "reserved" | "paid" | "released";
          signature: string | null;
          paid_for: string | null;
          reserved_at: string;
          paid_at: string | null;
          created_at: string;
        };
        Insert: {
          token_account: string;
          owner?: string | null;
          status?: "reserved" | "paid" | "released";
          signature?: string | null;
          paid_for?: string | null;
          reserved_at?: string;
          paid_at?: string | null;
          created_at?: string;
        };
        Update: {
          token_account?: string;
          owner?: string | null;
          status?: "reserved" | "paid" | "released";
          signature?: string | null;
          paid_for?: string | null;
          reserved_at?: string;
          paid_at?: string | null;
          created_at?: string;
        };
        Relationships: [];
      };
      blocklist: {
        Row: {
          id: string;
          kind: "email" | "domain";
          value: string;
          reason: string | null;
          blocked_by: string;
          created_at: string;
          unblocked_at: string | null;
          unblocked_by: string | null;
        };
        Insert: {
          id?: string;
          kind: "email" | "domain";
          value: string;
          reason?: string | null;
          blocked_by: string;
          created_at?: string;
          unblocked_at?: string | null;
          unblocked_by?: string | null;
        };
        Update: {
          id?: string;
          kind?: "email" | "domain";
          value?: string;
          reason?: string | null;
          blocked_by?: string;
          created_at?: string;
          unblocked_at?: string | null;
          unblocked_by?: string | null;
        };
        Relationships: [];
      };
      ops_alert_log: {
        Row: {
          key: string;
          last_sent_at: string;
        };
        Insert: {
          key: string;
          last_sent_at?: string;
        };
        Update: {
          key?: string;
          last_sent_at?: string;
        };
        Relationships: [];
      };
      merchant_applications: {
        Row: {
          id: string;
          user_id: string;
          organisation: string | null;
          audience: string | null;
          expected_monthly_volume_usdc: number | null;
          notes: string | null;
          status: "pending" | "approved" | "rejected";
          decision_note: string | null;
          decided_by: string | null;
          decided_at: string | null;
          created_at: string;
          updated_at: string;
        };
        Insert: {
          id?: string;
          user_id: string;
          organisation?: string | null;
          audience?: string | null;
          expected_monthly_volume_usdc?: number | null;
          notes?: string | null;
          status?: "pending" | "approved" | "rejected";
          decision_note?: string | null;
          decided_by?: string | null;
          decided_at?: string | null;
          created_at?: string;
          updated_at?: string;
        };
        Update: {
          id?: string;
          user_id?: string;
          organisation?: string | null;
          audience?: string | null;
          expected_monthly_volume_usdc?: number | null;
          notes?: string | null;
          status?: "pending" | "approved" | "rejected";
          decision_note?: string | null;
          decided_by?: string | null;
          decided_at?: string | null;
          created_at?: string;
          updated_at?: string;
        };
        Relationships: [];
      };
      referral_benefits: {
        Row: {
          id: string;
          user_id: string;
          kind: "waiver_volume" | "fee_credit";
          delta_usdc: number;
          withdrawal_id: string | null;
          referee_id: string | null;
          source: string;
          dedupe_key: string | null;
          status: "active" | "void";
          created_at: string;
        };
        Insert: {
          id?: string;
          user_id: string;
          kind: "waiver_volume" | "fee_credit";
          delta_usdc: number;
          withdrawal_id?: string | null;
          referee_id?: string | null;
          source: string;
          dedupe_key?: string | null;
          status?: "active" | "void";
          created_at?: string;
        };
        Update: {
          id?: string;
          user_id?: string;
          kind?: "waiver_volume" | "fee_credit";
          delta_usdc?: number;
          withdrawal_id?: string | null;
          referee_id?: string | null;
          source?: string;
          dedupe_key?: string | null;
          status?: "active" | "void";
          created_at?: string;
        };
        Relationships: [];
      };
      referral_earnings: {
        Row: {
          id: string;
          referrer_id: string;
          referee_id: string;
          withdrawal_id: string;
          volume_usdc: number;
          tier: "bronze" | "silver" | "gold";
          tier_rate_percent: number;
          gross_fee_usdc: number;
          corridor_cost_usdc: number;
          net_fee_usdc: number;
          uncapped_usdc: number;
          capped: boolean;
          amount_usdc: number;
          status: "accrued" | "paid" | "void";
          payout_id: string | null;
          created_at: string;
          updated_at: string;
        };
        Insert: {
          id?: string;
          referrer_id: string;
          referee_id: string;
          withdrawal_id: string;
          volume_usdc: number;
          tier: "bronze" | "silver" | "gold";
          tier_rate_percent: number;
          gross_fee_usdc: number;
          corridor_cost_usdc?: number;
          net_fee_usdc: number;
          uncapped_usdc: number;
          capped?: boolean;
          amount_usdc: number;
          status?: "accrued" | "paid" | "void";
          payout_id?: string | null;
          created_at?: string;
          updated_at?: string;
        };
        Update: {
          id?: string;
          referrer_id?: string;
          referee_id?: string;
          withdrawal_id?: string;
          volume_usdc?: number;
          tier?: "bronze" | "silver" | "gold";
          tier_rate_percent?: number;
          gross_fee_usdc?: number;
          corridor_cost_usdc?: number;
          net_fee_usdc?: number;
          uncapped_usdc?: number;
          capped?: boolean;
          amount_usdc?: number;
          status?: "accrued" | "paid" | "void";
          payout_id?: string | null;
          created_at?: string;
          updated_at?: string;
        };
        Relationships: [];
      };
      referral_payouts: {
        Row: {
          id: string;
          referrer_id: string;
          amount_usdc: number;
          destination: string;
          chain: string;
          status: "pending" | "paid" | "failed";
          provider_tx_id: string | null;
          tx_hash: string | null;
          error: string | null;
          created_at: string;
          updated_at: string;
        };
        Insert: {
          id?: string;
          referrer_id: string;
          amount_usdc: number;
          destination: string;
          chain: string;
          status?: "pending" | "paid" | "failed";
          provider_tx_id?: string | null;
          tx_hash?: string | null;
          error?: string | null;
          created_at?: string;
          updated_at?: string;
        };
        Update: {
          id?: string;
          referrer_id?: string;
          amount_usdc?: number;
          destination?: string;
          chain?: string;
          status?: "pending" | "paid" | "failed";
          provider_tx_id?: string | null;
          tx_hash?: string | null;
          error?: string | null;
          created_at?: string;
          updated_at?: string;
        };
        Relationships: [];
      };
      deposit_sync_state: {
        Row: {
          user_id: string;
          chain: string;
          cursor: string | null;
          updated_at: string;
        };
        Insert: {
          user_id: string;
          chain: string;
          cursor?: string | null;
          updated_at?: string;
        };
        Update: {
          user_id?: string;
          chain?: string;
          cursor?: string | null;
          updated_at?: string;
        };
        Relationships: [];
      };
      user_sessions: {
        Row: {
          id: string;
          user_id: string;
          session_id: string;
          created_at: string;
          last_active_at: string;
          revoked_at: string | null;
          user_agent: string | null;
          ip: string | null;
        };
        Insert: {
          id?: string;
          user_id: string;
          session_id: string;
          created_at?: string;
          last_active_at?: string;
          revoked_at?: string | null;
          user_agent?: string | null;
          ip?: string | null;
        };
        Update: {
          id?: string;
          user_id?: string;
          session_id?: string;
          created_at?: string;
          last_active_at?: string;
          revoked_at?: string | null;
          user_agent?: string | null;
          ip?: string | null;
        };
        Relationships: [];
      };
      pending_sends: {
        Row: {
          id: string;
          tx_hash: string;
          user_id: string;
          chain: string;
          sender_email: string;
          recipient: string;
          amount: number;
          note: string | null;
          created_at: string;
          expires_at: string;
        };
        Insert: {
          id?: string;
          tx_hash: string;
          user_id: string;
          chain: string;
          sender_email: string;
          recipient: string;
          amount: number;
          note?: string | null;
          created_at?: string;
          expires_at: string;
        };
        Update: {
          id?: string;
          tx_hash?: string;
          user_id?: string;
          chain?: string;
          sender_email?: string;
          recipient?: string;
          amount?: number;
          note?: string | null;
          created_at?: string;
          expires_at?: string;
        };
        Relationships: [];
      };
      transaction_authorizations: {
        Row: {
          id: string;
          user_id: string;
          session_id: string;
          purpose: string;
          payload_hash: string;
          token_hash: string;
          created_at: string;
          expires_at: string;
          consumed_at: string | null;
        };
        Insert: {
          id?: string;
          user_id: string;
          session_id: string;
          purpose: string;
          payload_hash: string;
          token_hash: string;
          created_at?: string;
          expires_at: string;
          consumed_at?: string | null;
        };
        Update: {
          id?: string;
          user_id?: string;
          session_id?: string;
          purpose?: string;
          payload_hash?: string;
          token_hash?: string;
          created_at?: string;
          expires_at?: string;
          consumed_at?: string | null;
        };
        Relationships: [];
      };
      user_profiles: {
        Row: {
          id: string;
          email: string;
          paycrest_customer_id: string | null;
          paycrest_wallet_id: string | null;
          onboarding_completed: boolean;
          two_fa_enabled: boolean;
          two_fa_threshold: number;
          two_fa_nudge_dismissed_at: string | null;
          totp_secret: string | null;
          totp_enabled: boolean;
          totp_verified_at: string | null;
          webauthn_credentials: Json;
          pin_hash: string | null;
          pin_set_at: string | null;
          pin_failed_attempts: number;
          pin_locked_until: string | null;
          email_notif_transfer: boolean;
          email_notif_deposit: boolean;
          email_notif_withdrawal: boolean;
          email_notif_bridge: boolean;
          email_notif_security: boolean;
          push_notif_transfer: boolean;
          push_notif_deposit: boolean;
          push_notif_withdrawal: boolean;
          push_notif_bridge: boolean;
          push_notif_security: boolean;
          created_at: string;
          updated_at: string;
        };
        Insert: {
          id: string;
          email: string;
          paycrest_customer_id?: string | null;
          paycrest_wallet_id?: string | null;
          onboarding_completed?: boolean;
          two_fa_enabled?: boolean;
          two_fa_threshold?: number;
          two_fa_nudge_dismissed_at?: string | null;
          totp_secret?: string | null;
          totp_enabled?: boolean;
          totp_verified_at?: string | null;
          webauthn_credentials?: Json;
          pin_hash?: string | null;
          pin_set_at?: string | null;
          pin_failed_attempts?: number;
          pin_locked_until?: string | null;
          email_notif_transfer?: boolean;
          email_notif_deposit?: boolean;
          email_notif_withdrawal?: boolean;
          email_notif_bridge?: boolean;
          email_notif_security?: boolean;
          push_notif_transfer?: boolean;
          push_notif_deposit?: boolean;
          push_notif_withdrawal?: boolean;
          push_notif_bridge?: boolean;
          push_notif_security?: boolean;
          created_at?: string;
          updated_at?: string;
        };
        Update: {
          id?: string;
          email?: string;
          paycrest_customer_id?: string | null;
          paycrest_wallet_id?: string | null;
          onboarding_completed?: boolean;
          two_fa_enabled?: boolean;
          two_fa_threshold?: number;
          two_fa_nudge_dismissed_at?: string | null;
          totp_secret?: string | null;
          totp_enabled?: boolean;
          totp_verified_at?: string | null;
          webauthn_credentials?: Json;
          pin_hash?: string | null;
          pin_set_at?: string | null;
          pin_failed_attempts?: number;
          pin_locked_until?: string | null;
          email_notif_transfer?: boolean;
          email_notif_deposit?: boolean;
          email_notif_withdrawal?: boolean;
          email_notif_bridge?: boolean;
          email_notif_security?: boolean;
          push_notif_transfer?: boolean;
          push_notif_deposit?: boolean;
          push_notif_withdrawal?: boolean;
          push_notif_bridge?: boolean;
          push_notif_security?: boolean;
          created_at?: string;
          updated_at?: string;
        };
        Relationships: [];
      };
      balances: {
        Row: {
          user_id: string;
          asset: AssetType;
          available_balance: number;
          locked_balance: number;
          updated_at: string;
        };
        Insert: {
          user_id: string;
          asset?: AssetType;
          available_balance?: number;
          locked_balance?: number;
          updated_at?: string;
        };
        Update: {
          user_id?: string;
          asset?: AssetType;
          available_balance?: number;
          locked_balance?: number;
          updated_at?: string;
        };
        Relationships: [];
      };
      transfers: {
        Row: {
          id: string;
          sender_id: string;
          sender_email: string | null;
          recipient_id: string | null;
          recipient_email: string;
          amount: number;
          asset: AssetType;
          status: TransferStatus;
          note: string | null;
          tx_hash: string | null;
          source_chain: string | null;
          leg_tx_hashes: string[];
          recorded_by: 'app' | 'recovery';
          claim_token_hash: string | null;
          expires_at: string | null;
          created_at: string;
          updated_at: string;
        };
        Insert: {
          id?: string;
          sender_id: string;
          sender_email?: string | null;
          recipient_id?: string | null;
          recipient_email: string;
          amount: number;
          asset?: AssetType;
          status?: TransferStatus;
          note?: string | null;
          tx_hash?: string | null;
          source_chain?: string | null;
          leg_tx_hashes?: string[];
          recorded_by?: 'app' | 'recovery';
          claim_token_hash?: string | null;
          expires_at?: string | null;
          created_at?: string;
          updated_at?: string;
        };
        Update: {
          id?: string;
          sender_id?: string;
          sender_email?: string | null;
          recipient_id?: string | null;
          recipient_email?: string;
          amount?: number;
          asset?: AssetType;
          status?: TransferStatus;
          note?: string | null;
          tx_hash?: string | null;
          source_chain?: string | null;
          leg_tx_hashes?: string[];
          recorded_by?: 'app' | 'recovery';
          claim_token_hash?: string | null;
          expires_at?: string | null;
          created_at?: string;
          updated_at?: string;
        };
        Relationships: [];
      };
      deposits: {
        Row: {
          id: string;
          user_id: string;
          paycrest_tx_id: string | null;
          tx_hash: string | null;
          amount_fiat: number | null;
          currency_fiat: string | null;
          amount_usdc: number | null;
          status: DepositStatus;
          network: string | null;
          provider: string | null;
          provider_order_id: string | null;
          provider_metadata: Json;
          created_at: string;
          updated_at: string;
        };
        Insert: {
          id?: string;
          user_id: string;
          paycrest_tx_id?: string | null;
          tx_hash?: string | null;
          amount_fiat?: number | null;
          currency_fiat?: string | null;
          amount_usdc?: number | null;
          status?: DepositStatus;
          network?: string | null;
          provider?: string | null;
          provider_order_id?: string | null;
          provider_metadata?: Json;
          created_at?: string;
          updated_at?: string;
        };
        Update: {
          id?: string;
          user_id?: string;
          paycrest_tx_id?: string | null;
          tx_hash?: string | null;
          amount_fiat?: number | null;
          currency_fiat?: string | null;
          amount_usdc?: number | null;
          status?: DepositStatus;
          network?: string | null;
          provider?: string | null;
          provider_order_id?: string | null;
          provider_metadata?: Json;
          created_at?: string;
          updated_at?: string;
        };
        Relationships: [];
      };
      consolidation_claims: {
        Row: {
          id: string;
          user_id: string;
          burn_tx_hash: string;
          source_chain: string;
          dest_chain: string;
          amount: number;
          created_at: string;
        };
        Insert: {
          id?: string;
          user_id: string;
          burn_tx_hash: string;
          source_chain: string;
          dest_chain: string;
          amount: number;
          created_at?: string;
        };
        Update: {
          id?: string;
          user_id?: string;
          burn_tx_hash?: string;
          source_chain?: string;
          dest_chain?: string;
          amount?: number;
          created_at?: string;
        };
        Relationships: [];
      };
      withdrawals: {
        Row: {
          id: string;
          user_id: string;
          paycrest_order_id: string | null;
          tx_hash: string | null;
          pending_beneficiary: string | null;
          amount_usdc: number;
          fiat_amount: number | null;
          exchange_rate: number | null;
          fiat_currency: string;
          institution_code: string;
          bank_account_masked: string;
          status: WithdrawalStatus;
          verification_status: WithdrawalVerificationStatus;
          verification_token_hash: string | null;
          verification_expires_at: string | null;
          source_chain: string | null;
          consolidated: boolean;
          provider: string | null;
          provider_order_id: string | null;
          provider_metadata: Json;
          platform_fee_usdc: number | null;
          corridor_fee_usdc: number | null;
          refund_owed_usdc: number | null;
          refund_tx_hash: string | null;
          refunded_at: string | null;
          created_at: string;
          updated_at: string;
        };
        Insert: {
          id?: string;
          user_id: string;
          paycrest_order_id?: string | null;
          tx_hash?: string | null;
          pending_beneficiary?: string | null;
          amount_usdc: number;
          fiat_amount?: number | null;
          exchange_rate?: number | null;
          fiat_currency: string;
          institution_code: string;
          bank_account_masked: string;
          status?: WithdrawalStatus;
          verification_status?: WithdrawalVerificationStatus;
          verification_token_hash?: string | null;
          verification_expires_at?: string | null;
          source_chain?: string | null;
          consolidated?: boolean;
          provider?: string | null;
          provider_order_id?: string | null;
          provider_metadata?: Json;
          platform_fee_usdc?: number | null;
          corridor_fee_usdc?: number | null;
          created_at?: string;
          updated_at?: string;
        };
        Update: {
          id?: string;
          user_id?: string;
          paycrest_order_id?: string | null;
          tx_hash?: string | null;
          pending_beneficiary?: string | null;
          amount_usdc?: number;
          fiat_amount?: number | null;
          exchange_rate?: number | null;
          fiat_currency?: string;
          institution_code?: string;
          bank_account_masked?: string;
          status?: WithdrawalStatus;
          verification_status?: WithdrawalVerificationStatus;
          verification_token_hash?: string | null;
          verification_expires_at?: string | null;
          source_chain?: string | null;
          consolidated?: boolean;
          provider?: string | null;
          provider_order_id?: string | null;
          provider_metadata?: Json;
          platform_fee_usdc?: number | null;
          corridor_fee_usdc?: number | null;
          refund_tx_hash?: string | null;
          created_at?: string;
          updated_at?: string;
        };
        Relationships: [];
      };
      otp_logs: {
        Row: {
          id: string;
          user_id: string | null;
          email: string;
          purpose: OtpPurpose;
          success: boolean;
          ip: string | null;
          user_agent: string | null;
          created_at: string;
        };
        Insert: {
          id?: string;
          user_id?: string | null;
          email: string;
          purpose: OtpPurpose;
          success?: boolean;
          ip?: string | null;
          user_agent?: string | null;
          created_at?: string;
        };
        Update: {
          id?: string;
          user_id?: string | null;
          email?: string;
          purpose?: OtpPurpose;
          success?: boolean;
          ip?: string | null;
          user_agent?: string | null;
          created_at?: string;
        };
        Relationships: [];
      };
      audit_logs: {
        Row: {
          id: string;
          user_id: string | null;
          action: string;
          metadata_json: Json;
          ip: string | null;
          user_agent: string | null;
          created_at: string;
        };
        Insert: {
          id?: string;
          user_id?: string | null;
          action: string;
          metadata_json?: Json;
          ip?: string | null;
          user_agent?: string | null;
          created_at?: string;
        };
        Update: {
          id?: string;
          user_id?: string | null;
          action?: string;
          metadata_json?: Json;
          ip?: string | null;
          user_agent?: string | null;
          created_at?: string;
        };
        Relationships: [];
      };
      webhook_events: {
        Row: {
          id: string;
          provider: WebhookProvider;
          event_id: string;
          event_type: string | null;
          payload_json: Json;
          processed: boolean;
          created_at: string;
        };
        Insert: {
          id?: string;
          provider?: WebhookProvider;
          event_id: string;
          event_type?: string | null;
          payload_json: Json;
          processed?: boolean;
          created_at?: string;
        };
        Update: {
          id?: string;
          provider?: WebhookProvider;
          event_id?: string;
          event_type?: string | null;
          payload_json?: Json;
          processed?: boolean;
          created_at?: string;
        };
        Relationships: [];
      };
      auth_otp: {
        Row: {
          id: string;
          email: string;
          otp_hash: string;
          expires_at: string;
          attempts: number;
          used: boolean;
          created_at: string;
        };
        Insert: {
          id?: string;
          email: string;
          otp_hash: string;
          expires_at: string;
          attempts?: number;
          used?: boolean;
          created_at?: string;
        };
        Update: {
          id?: string;
          email?: string;
          otp_hash?: string;
          expires_at?: string;
          attempts?: number;
          used?: boolean;
          created_at?: string;
        };
        Relationships: [];
      };
      contacts: {
        Row: {
          id: string;
          user_id: string;
          name: string;
          email: string;
          avatar_url: string | null;
          created_at: string;
        };
        Insert: {
          id?: string;
          user_id: string;
          name: string;
          email: string;
          avatar_url?: string | null;
          created_at?: string;
        };
        Update: {
          id?: string;
          user_id?: string;
          name?: string;
          email?: string;
          avatar_url?: string | null;
          created_at?: string;
        };
        Relationships: [];
      };
      bridge_transactions: {
        Row: {
          id: string;
          user_id: string;
          source_chain: string;
          dest_chain: string;
          amount: number;
          burn_tx_hash: string;
          attestation_status: "pending" | "complete" | "failed" | "pending_confirmations";
          mint_tx_hash: string | null;
          notifications_sent: boolean;
          created_at: string;
          updated_at: string;
        };
        Insert: {
          id?: string;
          user_id: string;
          source_chain: string;
          dest_chain: string;
          amount: number;
          burn_tx_hash: string;
          attestation_status?: "pending" | "complete" | "failed" | "pending_confirmations";
          mint_tx_hash?: string | null;
          notifications_sent?: boolean;
          created_at?: string;
          updated_at?: string;
        };
        Update: {
          id?: string;
          user_id?: string;
          source_chain?: string;
          dest_chain?: string;
          amount?: number;
          burn_tx_hash?: string;
          attestation_status?: "pending" | "complete" | "failed" | "pending_confirmations";
          mint_tx_hash?: string | null;
          notifications_sent?: boolean;
          created_at?: string;
          updated_at?: string;
        };
        Relationships: [];
      };
      platform_admins: {
        Row: {
          id: string;
          email: string;
          role: "super_admin" | "admin" | "moderator";
          created_at: string;
          updated_at: string;
        };
        Insert: {
          id?: string;
          email: string;
          role?: "super_admin" | "admin" | "moderator";
          created_at?: string;
          updated_at?: string;
        };
        Update: {
          id?: string;
          email?: string;
          role?: "super_admin" | "admin" | "moderator";
          created_at?: string;
          updated_at?: string;
        };
        Relationships: [];
      };
      bank_contacts: {
        Row: {
          id: string;
          user_id: string;
          bank_name: string;
          bank_code: string;
          account_number: string;
          account_name: string;
          created_at: string;
        };
        Insert: {
          id?: string;
          user_id: string;
          bank_name: string;
          bank_code: string;
          account_number: string;
          account_name: string;
          created_at?: string;
        };
        Update: {
          id?: string;
          user_id?: string;
          bank_name?: string;
          bank_code?: string;
          account_number?: string;
          account_name?: string;
          created_at?: string;
        };
        Relationships: [
          {
            foreignKeyName: "bank_contacts_user_id_fkey";
            columns: ["user_id"];
            isOneToOne: false;
            referencedRelation: "users";
            referencedColumns: ["id"];
          },
        ];
      };
      transaction_otps: {
        Row: {
          id: string;
          user_email: string;
          otp_code: string;
          action_type: Database["public"]["Enums"]["transaction_otp_action"];
          payload: Json;
          expires_at: string;
          created_at: string;
        };
        Insert: {
          id?: string;
          user_email: string;
          otp_code: string;
          action_type: Database["public"]["Enums"]["transaction_otp_action"];
          payload: Json;
          expires_at: string;
          created_at?: string;
        };
        Update: {
          id?: string;
          user_email?: string;
          otp_code?: string;
          action_type?: Database["public"]["Enums"]["transaction_otp_action"];
          payload?: Json;
          expires_at?: string;
          created_at?: string;
        };
        Relationships: [];
      };
      kyc_verifications: {
        Row: {
          id: string;
          user_id: string;
          didit_session_id: string | null;
          vendor_data: string | null;
          status: KycStatus;
          last_webhook_payload: Json | null;
          created_at: string;
          updated_at: string;
        };
        Insert: {
          id?: string;
          user_id: string;
          didit_session_id?: string | null;
          vendor_data?: string | null;
          status?: KycStatus;
          last_webhook_payload?: Json | null;
          created_at?: string;
          updated_at?: string;
        };
        Update: {
          id?: string;
          user_id?: string;
          didit_session_id?: string | null;
          vendor_data?: string | null;
          status?: KycStatus;
          last_webhook_payload?: Json | null;
          created_at?: string;
          updated_at?: string;
        };
        Relationships: [];
      };
      notifications: {
        Row: {
          id: string;
          user_id: string | null;
          title: string;
          body: string;
          type: string;
          read: boolean;
          data: Json | null;
          created_at: string;
        };
        Insert: {
          id?: string;
          user_id?: string | null;
          title: string;
          body: string;
          type: string;
          read?: boolean;
          data?: Json | null;
          created_at?: string;
        };
        Update: {
          id?: string;
          user_id?: string | null;
          title?: string;
          body?: string;
          type?: string;
          read?: boolean;
          data?: Json | null;
          created_at?: string;
        };
        Relationships: [];
      };
      push_subscriptions: {
        Row: {
          id: string;
          user_id: string;
          subscription: Json;
          created_at: string;
        };
        Insert: {
          id?: string;
          user_id: string;
          subscription: Json;
          created_at?: string;
        };
        Update: {
          id?: string;
          user_id?: string;
          subscription?: Json;
          created_at?: string;
        };
        Relationships: [];
      };
      webauthn_challenges: {
        Row: {
          id: string;
          challenge: string;
          email: string;
          type: "registration" | "authentication";
          used: boolean;
          expires_at: string;
          created_at: string;
        };
        Insert: {
          id?: string;
          challenge: string;
          email: string;
          type: "registration" | "authentication";
          used?: boolean;
          expires_at?: string;
          created_at?: string;
        };
        Update: {
          id?: string;
          challenge?: string;
          email?: string;
          type?: "registration" | "authentication";
          used?: boolean;
          expires_at?: string;
          created_at?: string;
        };
        Relationships: [];
      };
    };
    Views: {
      // Device sessions with idle time measured by Postgres (migration 048), so expiry is
      // decided against one clock rather than the app server's.
      user_sessions_state: {
        Row: {
          id: string;
          user_id: string;
          session_id: string;
          created_at: string;
          last_active_at: string;
          revoked_at: string | null;
          user_agent: string | null;
          idle_seconds: number | null;
        };
        Relationships: [];
      };
      // Anonymized, PII-free union of all transaction tables (migration 031).
      // Read-only source for the public /explore dashboard.
      public_transaction_feed: {
        Row: {
          id: string;
          tx_type: "transfer" | "deposit" | "withdrawal" | "bridge";
          amount: number;
          asset: string;
          status: string;
          is_settled: boolean;
          source_chain: string | null;
          dest_chain: string | null;
          consolidated: boolean;
          tx_hash: string | null;
          secondary_tx_hash: string | null;
          fiat_currency: string | null;
          created_at: string;
        };
        Relationships: [];
      };
    };
    Functions: {
      // One transfer row per payment, whichever writer gets there first (migration 066).
      record_transfer: {
        Args: {
          p_sender_id: string;
          p_sender_email: string;
          p_recipient_id: string | null;
          p_recipient_email: string;
          p_amount: number;
          p_status: TransferStatus;
          p_note: string | null;
          p_tx_hash: string | null;
          p_source_chain: string | null;
          p_leg_hashes: string[];
          p_recorded_by: 'app' | 'recovery';
        };
        Returns: {
          transfer_id: string;
          outcome: 'existing' | 'inserted' | 'merged';
        }[];
      };
      // Extends a device session using Postgres `now()` (migration 048).
      consume_rate_limit: {
        Args: {
          p_key: string;
          p_limit: number;
          p_window_ms: number;
        };
        Returns: {
          allowed: boolean;
          used: number;
          reset_at: string;
        }[];
      };
      touch_user_session: {
        Args: { p_session_id: string };
        Returns: undefined;
      };
      // Reconcile cron sweep batch (migration 067).
      reconcile_sweep_batch: {
        Args: { p_chain: string; p_limit: number };
        Returns: { id: string; address: string }[];
      };
      // Public dashboard aggregates (migration 031). Return JSON blobs.
      get_public_stats: {
        Args: Record<string, never>;
        Returns: Json;
      };
      get_public_feed_totals: {
        Args: {
          p_type?: string | null;
          p_chain?: string | null;
          p_start?: string | null;
          p_end?: string | null;
          p_search?: string | null;
        };
        Returns: Json;
      };
      create_transfer_and_lock_balance: {
        Args: {
          p_sender_id: string;
          p_recipient_email: string;
          p_amount: number;
          p_note?: string | null;
          p_claim_token_hash?: string | null;
          p_expires_at?: string | null;
        };
        Returns: string;
      };
      finalize_withdrawal_success: {
        Args: { p_paycrest_order_id: string };
        Returns: boolean;
      };
      finalize_withdrawal_failed: {
        Args: { p_paycrest_order_id: string; p_reason?: string | null };
        Returns: boolean;
      };
      /** Settles a refund debt. Returns false when it was already paid — the double-spend guard. */
      finalize_withdrawal_refunded: {
        Args: {
          p_withdrawal_id: string;
          p_refund_tx_hash: string;
          p_amount_usdc?: number | null;
        };
        Returns: boolean;
      };
      finalize_withdrawal_fiat_payout: {
        Args: {
          p_withdrawal_id: string;
          p_admin_email?: string | null;
          p_note?: string | null;
        };
        Returns: boolean;
      };
      claim_transfer: {
        Args: {
          p_recipient_id: string;
          p_claim_token_hash: string;
        };
        Returns: string;
      };
      reclaim_transfer: {
        Args: {
          p_transfer_id: string;
          p_sender_id: string;
        };
        Returns: void;
      };
      accept_transfer: {
        Args: {
          p_transfer_id: string;
          p_recipient_id: string;
        };
        Returns: void;
      };
      get_kyc_status_and_totals: {
        Args: {
          p_user_id: string;
        };
        Returns: Json;
      };
      get_unverified_withdrawal_total: {
        Args: {
          p_user_id: string;
          p_since: string;
        };
        Returns: number;
      };
    };
    Enums: {
      asset_type: AssetType;
      transfer_status: TransferStatus;
      deposit_status: DepositStatus;
      withdrawal_status: WithdrawalStatus;
      withdrawal_verification_status: WithdrawalVerificationStatus;
      otp_purpose: OtpPurpose;
      webhook_provider: WebhookProvider;
      transaction_otp_action:
        | "transfer"
        | "withdrawal"
        | "pin_reset"
        | "security_change";
    };
    CompositeTypes: {
      [_ in never]: never;
    };
  };
}

// Helper types
type PublicSchema = Database[Extract<keyof Database, "public">];

export type Tables<
  PublicTableNameOrOptions extends
    | keyof (PublicSchema["Tables"] & PublicSchema["Views"])
    | { schema: keyof Database },
  TableName extends PublicTableNameOrOptions extends { schema: keyof Database }
    ? keyof (Database[PublicTableNameOrOptions["schema"]]["Tables"] &
        Database[PublicTableNameOrOptions["schema"]]["Views"])
    : never = never,
> = PublicTableNameOrOptions extends { schema: keyof Database }
  ? (Database[PublicTableNameOrOptions["schema"]]["Tables"] &
      Database[PublicTableNameOrOptions["schema"]]["Views"])[TableName] extends {
      Row: infer R;
    }
    ? R
    : never
  : PublicTableNameOrOptions extends keyof (PublicSchema["Tables"] &
        PublicSchema["Views"])
    ? (PublicSchema["Tables"] &
        PublicSchema["Views"])[PublicTableNameOrOptions] extends {
        Row: infer R;
      }
      ? R
      : never
    : never;

export type TablesInsert<
  PublicTableNameOrOptions extends
    | keyof PublicSchema["Tables"]
    | { schema: keyof Database },
  TableName extends PublicTableNameOrOptions extends { schema: keyof Database }
    ? keyof Database[PublicTableNameOrOptions["schema"]]["Tables"]
    : never = never,
> = PublicTableNameOrOptions extends { schema: keyof Database }
  ? Database[PublicTableNameOrOptions["schema"]]["Tables"][TableName] extends {
      Insert: infer I;
    }
    ? I
    : never
  : PublicTableNameOrOptions extends keyof PublicSchema["Tables"]
    ? PublicSchema["Tables"][PublicTableNameOrOptions] extends {
        Insert: infer I;
      }
      ? I
      : never
    : never;

export type TablesUpdate<
  PublicTableNameOrOptions extends
    | keyof PublicSchema["Tables"]
    | { schema: keyof Database },
  TableName extends PublicTableNameOrOptions extends { schema: keyof Database }
    ? keyof Database[PublicTableNameOrOptions["schema"]]["Tables"]
    : never = never,
> = PublicTableNameOrOptions extends { schema: keyof Database }
  ? Database[PublicTableNameOrOptions["schema"]]["Tables"][TableName] extends {
      Update: infer U;
    }
    ? U
    : never
  : PublicTableNameOrOptions extends keyof PublicSchema["Tables"]
    ? PublicSchema["Tables"][PublicTableNameOrOptions] extends {
        Update: infer U;
      }
      ? U
      : never
    : never;

export type Enums<
  PublicEnumNameOrOptions extends
    | keyof PublicSchema["Enums"]
    | { schema: keyof Database },
  EnumName extends PublicEnumNameOrOptions extends { schema: keyof Database }
    ? keyof Database[PublicEnumNameOrOptions["schema"]]["Enums"]
    : never = never,
> = PublicEnumNameOrOptions extends { schema: keyof Database }
  ? Database[PublicEnumNameOrOptions["schema"]]["Enums"][EnumName]
  : PublicEnumNameOrOptions extends keyof PublicSchema["Enums"]
    ? PublicSchema["Enums"][PublicEnumNameOrOptions]
    : never;
