import { MIN_TRANSACTION_MESSAGE, belowTransactionMinimum } from "@/lib/transaction-minimum";
import { useState, useEffect, useRef } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { usePinAuthorization } from "@/components/security/PinAuthorizationProvider";
import { noteTransactionAuthorization } from "@/lib/actions/transactionAuth";
import { describeTransfer } from "@/lib/signing/describe";
import { type SigningPlan } from "@/lib/signing/plan";
import { useUserContacts } from "@/components/contacts/useContacts";
import { useExchangeRate } from "@/lib/hooks/useExchangeRate";
import { ConnectedWallet, usePrivy } from "@privy-io/react-auth";
import { executeRoutedTransfer, type FeeRouteLeg } from "@/lib/web3/circle-actions";
import { feePercentFor } from "@/lib/actions/fees";
import { feeTreasuries, feeTreasuryGap, treasuryOn } from "@/lib/fees/fee-treasury";
import { feeSubunits, splitLegsForFee, toSubunits, totalWithFee } from "@/lib/fees/split-legs";
import { formatFeeSummary } from "@/lib/format-usdc";
import { usePlatformFeePercent } from "@/lib/hooks/usePlatformFeePercent";
import { recordSendIntent } from "@/lib/actions/pendingSend";
import {
  consolidateFundsToChain,
  selectConsolidationSources,
} from "@/lib/web3/bridge-actions";
import {
  planTransferRoute,
  AUTO_SOURCE,
  type ChainBalances,
  type SolanaSource,
  type SourcePreference,
} from "@/lib/web3/routing";
import { CHAIN_NAMES, type SupportedChain } from "@/lib/circle/gateway";
import { notifyTransferSent } from "@/lib/email/notify";
import { type FiatCurrencyCode } from "@/lib/currency-config";
import { ReceiptData } from "@/lib/receipt/types";
import { toast } from "sonner";
import { stellarSourceFor } from "@/lib/web3/stellar-bridge";

import { parseAppError, isUserCancelled } from '@/lib/errors/appErrors';

// Custom 2FA limit will be fetched from user preferences
/**
 * Convert raw errors into short user-readable strings.
 * Delegates to the centralized app error classifier in lib/errors/appErrors.ts.
 */
export function parseFriendlyError(err: unknown): string {
  return parseAppError(err);
}

/** Re-export for convenience in transfer hooks */
export { isUserCancelled };

function isValidEmail(email: string): boolean {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email);
}

export interface RecipientCheckState {
  status: "idle" | "loading" | "done";
  exists: boolean;
  priorTransactionCount: number;
  /** Set when the recipient is blocked: the message to show. */
  blocked?: string;
}

interface UseTransferProps {
  smartAddress: string;
  embeddedProvider?: ConnectedWallet;
  balance: string;
  /** Per-chain EVM balances used by the routing engine to source funds. */
  chainBalances?: ChainBalances;
  /** Solana source — bridged to Base on demand when EVM funds are short. */
  solanaSource?: SolanaSource;
  senderEmail: string;
  initialRecipientEmail?: string;
  onClearInitialRecipient?: () => void;
  stellarAddress?: string;
  stellarWalletId?: string;
  stellarBalance?: number;
}

export function useTransfer({
  smartAddress,
  embeddedProvider,
  balance,
  chainBalances,
  solanaSource,
  senderEmail,
  initialRecipientEmail,
  onClearInitialRecipient,
  stellarAddress,
  stellarWalletId,
  stellarBalance,
}: UseTransferProps) {
  const [recipientEmail, setRecipientEmail] = useState(
    initialRecipientEmail || "",
  );
  const [amount, setAmount] = useState("");
  const [currency, setCurrency] = useState<"USD" | FiatCurrencyCode>("USD");
  const [memo, setMemo] = useState("");
  // User source override (default smart auto). p2p only offers auto + single chain.
  const [sourcePref, setSourcePref] = useState<SourcePreference>(AUTO_SOURCE);
  const [loading, setLoading] = useState(false);
  const [status, setStatus] = useState<string>("");
  const [isPendingClaim, setIsPendingClaim] = useState(false);
  const [showSuggestions, setShowSuggestions] = useState(false);
  const [isAddingContact, setIsAddingContact] = useState(false);
  const [showSavePrompt, setShowSavePrompt] = useState(false);
  const [lastRecipient, setLastRecipient] = useState("");
  const [lastCompletedTransfer, setLastCompletedTransfer] =
    useState<ReceiptData | null>(null);
  // The last check, with the address it was for: a result only shows against that address, so
  // a previous recipient's status never sits under a new one while the next check is pending.
  const [checked, setChecked] = useState<{ email: string; check: RecipientCheckState } | null>(null);
  const recipientEmailLower = recipientEmail.toLowerCase().trim();
  // Nothing to check for an incomplete address, or for yourself.
  const recipientCheckable =
    !!recipientEmailLower &&
    isValidEmail(recipientEmailLower) &&
    recipientEmailLower !== senderEmail.toLowerCase();
  const recipientCheck =
    recipientCheckable && checked?.email === recipientEmailLower ? checked.check : null;
  const [twoFaModalOpen, setTwoFaModalOpen] = useState(false);
  const [twoFaOtpId, setTwoFaOtpId] = useState<string | null>(null);
  const [twoFaLoading, setTwoFaLoading] = useState(false);
  const [twoFaError, setTwoFaError] = useState<string | null>(null);
  const [twoFaEnabled, setTwoFaEnabled] = useState(false);
  const [twoFaThreshold, setTwoFaThreshold] = useState(500);
  const [totpEnabled, setTotpEnabled] = useState(false);
  const [passkeyEnabled, setPasskeyEnabled] = useState(false);
  const [warningModalOpen, setWarningModalOpen] = useState(false);
  // The plan the user agreed to, and where we are in it. Kept so the screen can show progress
  // through a multi-step send instead of one spinner that never explains itself.
  const [activePlan, setActivePlan] = useState<SigningPlan | null>(null);
  const [activeStep, setActiveStep] = useState(0);

  // Cache recipient check results for 30s to avoid hammering on keystrokes
  const checkCacheRef = useRef<
    Map<
      string,
      { data: { exists: boolean; priorTransactionCount: number }; ts: number }
    >
  >(new Map());

  const isFiat = currency !== "USD";
  const { data: exchangeRate = 1 } = useExchangeRate(isFiat ? currency : "USD");
  const queryClient = useQueryClient();
  const { authorize } = usePinAuthorization();
  const { getAccessToken } = usePrivy();
  const freshToken = async () => (await getAccessToken().catch(() => null)) ?? undefined;

  const { data: contacts = [] } = useUserContacts(senderEmail);
  const transferFeePercent = usePlatformFeePercent("transfer");

  // A recipient handed in from outside (a contact's "send" button) fills the field, while
  // rendering; the parent is then told it has been taken, after commit.
  const [seenInitialRecipient, setSeenInitialRecipient] = useState<string | undefined>(undefined);
  if (initialRecipientEmail !== seenInitialRecipient) {
    setSeenInitialRecipient(initialRecipientEmail);
    if (initialRecipientEmail) setRecipientEmail(initialRecipientEmail);
  }

  useEffect(() => {
    if (initialRecipientEmail && onClearInitialRecipient) onClearInitialRecipient();
  }, [initialRecipientEmail, onClearInitialRecipient]);

  useEffect(() => {
    // Fetch security preferences
    if (senderEmail) {
      fetch("/api/user/preferences")
        .then((res) => res.json())
        .then((data) => {
          if (data && typeof data.two_fa_enabled === "boolean") {
            setTwoFaEnabled(data.two_fa_enabled);
            setTwoFaThreshold(data.two_fa_threshold);
            setTotpEnabled(data.totp_enabled || false);
            const credentials = data.webauthn_credentials || [];
            setPasskeyEnabled(
              Array.isArray(credentials) && credentials.length > 0,
            );
          }
        })
        .catch(console.error);
    }
  }, [senderEmail]);

  // Debounced recipient check — fires 500ms after the email field settles
  useEffect(() => {
    if (!recipientCheckable) return;
    const emailLower = recipientEmailLower;

    const timer = setTimeout(async () => {
      // Check 30-second cache first
      const cached = checkCacheRef.current.get(emailLower);
      if (cached && Date.now() - cached.ts < 30_000) {
        setChecked({ email: emailLower, check: { status: "done", ...cached.data } });
        return;
      }

      setChecked({
        email: emailLower,
        check: { status: "loading", exists: false, priorTransactionCount: 0 },
      });
      try {
        const res = await fetch(
          `/api/transfer/check-recipient?email=${encodeURIComponent(emailLower)}&senderEmail=${encodeURIComponent(senderEmail)}`,
        );
        if (res.ok) {
          const data = await res.json();
          checkCacheRef.current.set(emailLower, { data, ts: Date.now() });
          setChecked({ email: emailLower, check: { status: "done", ...data } });
        } else {
          setChecked(null);
        }
      } catch {
        setChecked(null);
      }
    }, 500);

    return () => clearTimeout(timer);
  }, [recipientCheckable, recipientEmailLower, senderEmail]);

  const amountUsdc = isFiat
    ? (parseFloat(amount || "0") / exchangeRate).toFixed(2)
    : amount;

  const handleTransfer = async (e?: React.FormEvent) => {
    if (e) e.preventDefault();
    if (!amount || !recipientEmail || !embeddedProvider) return;

    setLoading(true);
    // No KYC limit check — see the note in useCryptoTransfer. Limits live on the fiat edges.
    setStatus("Checking this recipient…");

    try {
      const emailLower = recipientEmail.toLowerCase().trim();
      const res = await fetch(
        `/api/transfer/check-recipient?email=${encodeURIComponent(emailLower)}&senderEmail=${encodeURIComponent(senderEmail)}`,
      );
      if (res.ok) {
        const checkData = await res.json();
        setChecked({ email: emailLower, check: { status: "done", ...checkData } });

        if (checkData.blocked) {
          toast.error(checkData.blocked);
          setLoading(false);
          setStatus("");
          return;
        }
        if (checkData.priorTransactionCount === 0) {
          setWarningModalOpen(true);
          setLoading(false);
          setStatus("");
          return;
        }
      }
    } catch (err) {
      console.error("[Transfer] Check recipient error:", err);
    }

    await executeTransferFlow();
  };

  const handleWarningConfirm = async () => {
    setWarningModalOpen(false);
    await executeTransferFlow();
  };

  const handleTwoFaClose = () => {
    setTwoFaModalOpen(false);
    setLoading(false);
    setStatus("");
    setTwoFaError(null);
  };

  const executeTransferFlow = async () => {
    const valUsdc = parseFloat(amountUsdc);
    if (belowTransactionMinimum(valUsdc)) {
      toast.error(MIN_TRANSACTION_MESSAGE);
      setLoading(false);
      setStatus("");
      return;
    }
    await authorizeAndSend();
  };

  const pinnedLabel = () => {
    const chain = sourcePref.mode === "single" ? sourcePref.chain : "base";
    return chain === "solana"
      ? "Solana"
      : chain === "stellar"
        ? "Stellar"
        : CHAIN_NAMES[chain as SupportedChain] ?? chain;
  };

  // The chains the send will pay on, planned the way executeTransferActual plans it. Null when
  // the pinned chain cannot cover it, which executeTransferActual would refuse anyway.
  const feeChainsFor = (totalUsdc: string): string[] | null => {
    if (sourcePref.mode !== "single") return ["base"];
    const balances: ChainBalances =
      chainBalances && Object.keys(chainBalances).length > 0 ? chainBalances : { base: parseFloat(balance) || 0 };
    const plan = planTransferRoute(totalUsdc, balances, {
      homeChain: sourcePref.chain as SupportedChain,
      source: sourcePref,
    });
    return plan.feasible ? plan.legs.map((l) => l.chain) : null;
  };

  /**
   * Take the PIN, then send.
   *
   * This is the LAST thing before money moves, and deliberately so. The email or authenticator
   * check above can take a minute of hunting through an inbox, and the authorisation the PIN
   * mints is only valid for a few minutes — putting the PIN first would mean the slow step
   * routinely outliving the token it was supposed to protect. Asking last also matches what
   * the user is doing: the PIN is the moment they commit, not a hurdle on the way to deciding.
   */
  const authorizeAndSend = async (afterTwoFa = false) => {
    const accessToken = await freshToken();
    let feePercent: number;
    try {
      feePercent = await feePercentFor("transfer", accessToken);
    } catch (err) {
      console.error("[Transfer] Could not read the transfer fee:", err);
      toast.error("Transfers are unavailable right now. Please try again shortly.");
      setLoading(false);
      setStatus("");
      return;
    }
    const totalUsdc = totalWithFee(amountUsdc, feePercent);
    const feeChains = feeChainsFor(totalUsdc);
    const refusal =
      parseFloat(totalUsdc) > parseFloat(balance)
        ? "Your balance doesn't cover this amount and the fee."
        : !feeChains
          ? `${pinnedLabel()} doesn't hold enough for this transfer.`
          : feePercent > 0
            ? await feeTreasuryGap(feeChains, accessToken)
            : null;
    if (refusal) {
      toast.error(refusal);
      setLoading(false);
      setStatus("");
      return;
    }
    // On what leaves the wallet, fee as read now. The modal opens without sending an OTP; the
    // PIN comes after it, for the reason above.
    if (!afterTwoFa && parseFloat(totalUsdc) >= twoFaThreshold) {
      if (!twoFaEnabled) {
        toast.error(`Transfers over ${twoFaThreshold} USDC require 2FA. Please enable it in Settings.`);
        setLoading(false);
        setStatus("");
        return;
      }
      setTwoFaModalOpen(true);
      return;
    }
    const fee = formatFeeSummary(
      Number(toSubunits(amountUsdc)) / 1e6,
      Number(feeSubunits(amountUsdc, feePercent)) / 1e6,
      parseFloat(totalUsdc),
    );

    // The step list comes from the SAME selection the transfer will run, not from a guess
    // made beside the UI. A balance spread over three networks means three extra
    // confirmations, and the user is told that before they agree — not when the second
    // unexpected prompt appears.
    const balancesForRoute: ChainBalances =
      chainBalances && Object.keys(chainBalances).length > 0
        ? chainBalances
        : { base: parseFloat(balance) || 0 };

    const gatherFrom = selectConsolidationSources({
      targetChain: "base",
      requiredAmount: totalUsdc,
      balances: balancesForRoute,
      solanaBalance: solanaSource?.balance,
      stellarBalance,
    }).map((source) => source.chain as string);

    const plan = describeTransfer({
      amount: amountUsdc,
      recipient: recipientEmail,
      gatherFrom,
    });

    const authorization = await authorize({
      purpose: "transfer",
      payload: {
        destination: recipientEmail,
        amount: amountUsdc,
      },
      amount: `$${parseFloat(amountUsdc || "0").toFixed(2)}`,
      destination: recipientEmail,
      warning: "Once it is sent it cannot be reversed.",
      details: [
        ...(feePercent > 0
          ? [
              { label: `Platform fee (${feePercent}%)`, value: `${fee.fee} USDC` },
              { label: "Total deducted", value: `${fee.total} USDC` },
            ]
          : []),
        ...(memo ? [{ label: "Note", value: memo }] : []),
      ],
      plan,
      confirmLabel: "Send",
    });

    // Cancelling is an ordinary decision, not an error. The form goes back to how it was.
    if (!authorization) {
      setLoading(false);
      setStatus("");
      return;
    }

    setActivePlan(plan);
    setActiveStep(0);
    await executeTransferActual(authorization, feePercent);
  };

  const handleTwoFaSubmit = async (
    code: string,
    method?: "email" | "totp" | "passkey",
  ) => {
    setTwoFaLoading(true);
    setTwoFaError(null);
    try {
      let res;

      if (method === "passkey") {
        // Passkey is already verified; the PIN is still required before anything moves.
        setTwoFaModalOpen(false);
        await authorizeAndSend(true);
        return;
      }

      if (method === "totp") {
        // Use TOTP verification endpoint
        res = await fetch("/api/2fa/totp/verify", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            token: code,
            method: "totp",
          }),
        });
      } else {
        // Use email OTP verification endpoint
        if (!twoFaOtpId) return;
        res = await fetch("/api/2fa/verify", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            otp_id: twoFaOtpId,
            otp_code: code,
          }),
        });
      }

      const data = await res.json();
      if (!res.ok) throw new Error(data.error || "Invalid code");

      setTwoFaModalOpen(false);
      setTwoFaOtpId(null);
      await authorizeAndSend(true);
    } catch (err: unknown) {
      const errorMessage = err instanceof Error ? err.message : "Invalid code";
      setTwoFaError(errorMessage);
    } finally {
      setTwoFaLoading(false);
    }
  };

  const handleTwoFaResend = async () => {
    setTwoFaLoading(true);
    setTwoFaError(null);
    try {
      const res = await fetch("/api/2fa/send", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          actionType: "transfer",
          payload: { amount: parseFloat(totalWithFee(amountUsdc, transferFeePercent ?? 0)), recipientEmail, note: memo },
        }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || "Failed to resend code");
      setTwoFaOtpId(data.otp_id);
    } catch (err: unknown) {
      const errorMessage =
        err instanceof Error ? err.message : "Failed to resend code";
      setTwoFaError(errorMessage);
    } finally {
      setTwoFaLoading(false);
    }
  };

  const executeTransferActual = async (authorization: string, feePercent: number) => {
    if (!amount || !recipientEmail || !embeddedProvider) return;
    setLoading(true);
    setLastCompletedTransfer(null);
    setStatus("Looking up recipient…");
    setIsPendingClaim(false);
    // Read below, in this same call — state set here is not visible until the next render, so
    // the closure's `isPendingClaim` would still say false and a brand-new recipient would get
    // the wrong email and the wrong confirmation screen.
    let pendingClaim = false;

    try {
      const { lookupRecipientAddress } = await import("@/lib/supabase/users");
      const lookup = await lookupRecipientAddress(recipientEmail);
      if (lookup && typeof lookup === "object") throw new Error(lookup.blocked);
      let recipientAddress = lookup;

      if (!recipientAddress) {
        pendingClaim = true;
        setIsPendingClaim(true);
        setStatus("New to Sendzz — setting up a secure wallet for them…");

        const res = await fetch("/api/wallets/pre-generate", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ email: recipientEmail }),
        });

        const data = await res.json();

        if (!res.ok) {
          throw new Error(data.error || "Failed to pre-generate wallet");
        }

        recipientAddress = data.address as string;
        setStatus("Ready to send…");
      } else {
        setStatus("Recipient confirmed. Sending…");
      }

      // Spend the PIN authorisation before signing. This cannot stop the signature that
      // follows — the browser talks to the bundler directly — but it records that the PIN was
      // entered for these parameters, and spends the token so it cannot cover a second send.
      void noteTransactionAuthorization({
        token: authorization,
        purpose: "transfer",
        payload: { destination: recipientEmail, amount: amountUsdc },
      }).catch(() => undefined);

      const provider = await embeddedProvider.getEthereumProvider();

      const totalUsdc = totalWithFee(amountUsdc, feePercent);

      // Source funds from wherever the sender holds them. The recipient owns the same
      // address on every EVM chain, so each leg is a plain same-chain transfer — no bridge.
      const balancesForRoute: ChainBalances =
        chainBalances && Object.keys(chainBalances).length > 0
          ? chainBalances
          : { base: parseFloat(balance) || 0 };

      let plan;
      if (sourcePref.mode === "single") {
        plan = planTransferRoute(totalUsdc, balancesForRoute, {
          homeChain: sourcePref.chain as SupportedChain,
          source: sourcePref,
        });
        if (!plan.feasible) {
          toast.error(`${pinnedLabel()} doesn't hold enough for this transfer.`);
          setLoading(false);
          setStatus("");
          return;
        }
      } else {
        // Default (AUTO) mode: Always send on a single chain (Base).
        // Direct single-chain send if Base holds enough; consolidate to Base first if split across networks.
        const baseBal = balancesForRoute.base ?? 0;
        if (baseBal >= parseFloat(totalUsdc)) {
          plan = {
            feasible: true,
            legs: [{ chain: "base" as SupportedChain, amount: totalUsdc }],
            totalAvailable: baseBal,
            requested: parseFloat(totalUsdc),
            multiSource: false,
          };
        } else {
          const evmTotal = Object.values(balancesForRoute).reduce((a, b) => a + (b || 0), 0);
          plan = {
            feasible: false,
            legs: [],
            totalAvailable: evmTotal,
            requested: parseFloat(totalUsdc),
            multiSource: false,
          };
        }
      }

      const covered =
        plan.feasible ||
        plan.totalAvailable + (solanaSource?.balance ?? 0) + (stellarBalance ?? 0) + 1e-9 >= parseFloat(totalUsdc);
      if (!covered) throw new Error("Insufficient balance to complete this transfer.");

      // Before anything is bridged: a chain with no treasury refuses rather than sending fee-free.
      let treasuries: Record<string, string> = {};
      if (feePercent > 0) {
        const read = await feeTreasuries(
          plan.feasible ? plan.legs.map((l) => l.chain) : ["base"],
          await freshToken(),
        );
        if ("error" in read) throw new Error(read.error);
        treasuries = read.treasuries;
      }

      if (!plan.feasible) {
        // EVM alone can't cover it — pull in Solana or Stellar (bridged to Base) if that closes
        // the gap, then send everything from Base.
        const stelBal = stellarBalance ?? 0;
        setStatus("Preparing your transfer…");

        const stellarSource = stellarSourceFor(
          { walletId: stellarWalletId, address: stellarAddress },
          stelBal,
          embeddedProvider,
        );

        await consolidateFundsToChain(embeddedProvider, {
          targetChain: "base",
          requiredAmount: totalUsdc,
          balances: balancesForRoute,
          recipient: smartAddress,
          solana: solanaSource,
          stellar: stellarSource,
          // Not forwarded: the bridge engine narrates its own legs ("Bridging from base…",
          // "Delivering on Arbitrum…") and that is not the transaction the user started. The
          // step INDEX is still surfaced, which is what advances the tracker they were shown.
          onStatus: undefined,
          // Pinned, not advanced per source: `onSourceStart` emits the source index, and every
          // source now belongs to the same single gather step. Forwarding it would march the
          // tracker on while the gathering was still running.
          onSourceStart: () => setActiveStep(0),
        });
        plan = {
          feasible: true,
          legs: [{ chain: "base", amount: totalUsdc }],
          totalAvailable: parseFloat(totalUsdc),
          requested: parseFloat(totalUsdc),
          multiSource: false,
        };
      }

      const legs: FeeRouteLeg[] = [];
      for (const leg of splitLegsForFee(plan.legs as { chain: SupportedChain; amount: string }[], amountUsdc)) {
        const fee = parseFloat(leg.fee) > 0 ? { usdc: leg.fee, treasury: treasuryOn(treasuries, leg.chain) } : null;
        legs.push({ chain: leg.chain, amount: leg.amount, fee });
      }

      // Whatever gathering was needed is done; the last step is the send itself.
      setActiveStep((current) => Math.max(current + 1, 0));

      setStatus(
        plan.multiSource
          ? `Sending across ${plan.legs.length} networks...`
          : `Sending on ${CHAIN_NAMES[plan.legs[0].chain as SupportedChain] ?? plan.legs[0].chain}...`,
      );

      const txHashes = await executeRoutedTransfer(
        provider,
        recipientAddress as string,
        legs,
        // One intent per leg, filed as each is accepted. Legs settle independently, so a route
        // that dies halfway still leaves a record of the parts that went through.
        (userOpHash, leg) =>
          recordSendIntent({
            userOpHash,
            chain: leg.chain,
            recipient: recipientEmail,
            amount: parseFloat(leg.amount),
            note: memo || undefined,
          }),
      );
      const txHash = txHashes[0];

      toast.success("Transfer completed!");
      setStatus("");

      setLastCompletedTransfer({
        id: (txHash as string) || `txn-${Date.now().toString(36)}`,
        type: "sent",
        status: "completed",
        timestamp: new Date().toISOString(),
        amountUsdc: parseFloat(amountUsdc),
        senderEmail,
        recipientEmail,
        note: memo || undefined,
        txHash: txHash as string,
      });

      const { recordTransfer } = await import("@/lib/supabase/transactions");
      await recordTransfer({
        recipientEmail,
        amount: parseFloat(amountUsdc),
        // Completed even for a recipient still to sign up: see recordTransfer.
        status: "completed",
        note: memo,
        txHash,
        chain: plan.legs[0]?.chain,
        // A send gathered from several networks is one transaction per network, each moving its
        // own share. The ledger checks every one; the first alone never covers the full amount.
        legs: legs.map((leg, i) => ({
          chain: leg.chain,
          txHash: txHashes[i],
          amount: parseFloat(leg.amount),
        })),
      });

      // Notify recipient — fire-and-forget so a failed email never blocks the transfer
      // No sender argument — the server reads it from the session, so nobody can send mail
      // over somebody else's name. See lib/email/notify.ts.
      notifyTransferSent({
        recipientEmail,
        amountUsdc,
        isPendingClaim: pendingClaim,
        note: memo || undefined,
      }).catch((err) =>
        console.error("[Transfer] Email notification failed:", err),
      );

      const isExisting = contacts.some(
        (c) => c.email.toLowerCase() === recipientEmail.toLowerCase(),
      );
      if (!isExisting) {
        setLastRecipient(recipientEmail);
        setShowSavePrompt(true);
      }

      queryClient.invalidateQueries({ queryKey: ["balance", smartAddress] });
      queryClient.invalidateQueries({ queryKey: ["history", senderEmail] });

      setAmount("");
      setRecipientEmail("");
      setMemo("");
      setIsPendingClaim(false);
      setSourcePref(AUTO_SOURCE);
    } catch (err) {
      console.error("[Transfer] Fatal Error:", err);
      toast.error(parseFriendlyError(err));
      setStatus("");
    }
    setActivePlan(null);
    setActiveStep(0);
    setLoading(false);
  };

  const feeUsdc =
    transferFeePercent !== null && parseFloat(amountUsdc || "0") > 0
      ? Number(feeSubunits(amountUsdc, transferFeePercent)) / 1e6
      : 0;
  const isOverBalance =
    parseFloat(amountUsdc || "0") > 0 &&
    toSubunits(totalWithFee(amountUsdc, transferFeePercent ?? 0)) > toSubunits(balance || "0");
  const isZeroBalance = parseFloat(balance) === 0;

  return {
    recipientEmail,
    setRecipientEmail,
    amount,
    setAmount,
    currency,
    setCurrency,
    memo,
    setMemo,
    sourcePref,
    setSourcePref,
    chainBalances: chainBalances ?? {},
    solanaBalance: solanaSource?.balance ?? 0,
    loading,
    status,
    setStatus,
    isPendingClaim,
    showSuggestions,
    setShowSuggestions,
    isAddingContact,
    setIsAddingContact,
    showSavePrompt,
    setShowSavePrompt,
    lastRecipient,
    lastCompletedTransfer,
    contacts,
    amountUsdc,
    isFiat,
    exchangeRate,
    isOverBalance,
    isZeroBalance,
    transferFeePercent,
    feeUsdc,
    handleTransfer,
    recipientCheck,
    twoFaModalOpen,
    setTwoFaModalOpen,
    twoFaLoading,
    twoFaError,
    handleTwoFaSubmit,
    handleTwoFaResend,
    totpEnabled,
    passkeyEnabled,
    warningModalOpen,
    setWarningModalOpen,
    handleWarningConfirm,
    handleTwoFaClose,
    activePlan,
    activeStep,
  };
}
