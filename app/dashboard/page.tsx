"use client";

import { BatchSendDialog } from "@/components/batch-send/BatchSendDialog";
import { DepositWithdrawDialog } from "@/components/deposit-withdraw/DepositWithdrawDialog";
import { HistoryModule, type Activity } from "@/components/HistoryModule";
import { ActivityDetailModal } from "@/components/ActivityDetailModal";
import { PendingIncomingPanel } from "@/components/PendingIncomingPanel";
import { ConvertUsdtPanel } from "@/components/ConvertUsdtPanel";
import { TransferModule } from "@/components/TransferModule";
import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import { registerMyAddresses } from "@/lib/supabase/users";
import { clearReferral, readReferral } from "@/lib/referrals/client";
import { cn } from "@/lib/utils";
import { getCircleAddress } from "@/lib/web3/circle-client";
import { usePortfolio } from "@/hooks/usePortfolio";
import { useSolanaBridge } from "@/hooks/useSolanaBridge";
import { ChainLogo } from "@/components/deposit-withdraw/ChainLogo";
import { CHAIN_NAMES } from "@/lib/circle/gateway";
import { usePrivy, useWallets } from "@privy-io/react-auth";
import { stellarSourceFor } from "@/lib/web3/stellar-bridge";
import { useStellarWallet } from "@/hooks/useStellarWallet";
import { PendingBridgeClaims } from "@/components/bridge/PendingBridgeClaims";
import { SupportWidget } from "@/components/support/SupportWidget";
import {
  ArrowDown,
  ArrowUp,
  Info,
  Loader2,
  RefreshCw,
  ShieldCheck,
  Users,
  Eye,
  EyeOff,
  ShieldAlert,
  ChevronDown,
} from "lucide-react";
import { useRouter } from "next/navigation";
import { useEffect, useMemo, useRef, useState } from "react";
import { readCache, writeCache } from "@/lib/client-cache";
import { type ChainBalances } from "@/lib/web3/routing";
import { useBalanceVisibility } from "@/components/providers/BalanceVisibilityProvider";
import { AnimatedBalance } from "@/components/ui/AnimatedBalance";
import { privySolanaAddress } from '@/lib/solana/privy-address';

/**
 * Retries at deriving the smart account, 2s, 4s, 8s, 16s and 32s apart. Without them one failed
 * chain call left `smartAddress` empty for the visit: the balance showed, every send failed.
 */
const INIT_RETRIES = 5;

/**
 * When to ask the server again to save a wallet Privy had not confirmed yet (EVM or Solana).
 * Spread over about ten minutes; past that the reconcile cron fills it in from Privy.
 */
const REGISTRATION_RETRY_MS = [3_000, 10_000, 30_000, 60_000, 120_000, 300_000];

export default function Dashboard() {
  const { ready, authenticated, user } = usePrivy();
  const { wallets } = useWallets();
  const router = useRouter();

  // The primary embedded Solana wallet, from linkedAccounts (see lib/solana/privy-address).
  const primarySolAddress = privySolanaAddress(user);
  const embeddedSolWallet = primarySolAddress ? { address: primarySolAddress } : null;

  const [smartAddress, setSmartAddress] = useState<string>("");
  const embeddedEvmAddress = wallets.find((w) => w.walletClientType === "privy")?.address;
  // Deriving the smart account address waits for the embedded wallet and a chain call, and the
  // balance waited behind it on every visit. The address never changes for a wallet, so the one
  // this device derived last time starts the balance loading at once. Display only: anything
  // that signs or sends still uses the freshly derived `smartAddress`.
  const rememberedSmartAddress = useMemo(
    () => readCache<string>(user?.id, "smart-address", 90 * 24 * 60 * 60 * 1000) ?? "",
    [user?.id],
  );
  const portfolioAddress = smartAddress || rememberedSmartAddress;
  /** The addresses registered (or being registered) with the server, so it happens once. */
  const registeredRef = useRef("");
  // Which run of the registration effect holds that claim, so only its owner ever releases it.
  const claimRef = useRef<object | null>(null);
  /** Bumped to derive the smart account again after a failure (see INIT_RETRIES). */
  const [initAttempt, setInitAttempt] = useState(0);
  // Lookup only (Stellar is opt-in) — see hooks/useStellarWallet.
  const { data: stellarWallet } = useStellarWallet();
  const stellarAddress = stellarWallet?.address ?? "";
  const stellarWalletId = stellarWallet?.walletId ?? "";
  const stellarTrustlineReady = !!stellarWallet?.trustlineReady;
  const [rampModalOpen, setRampModalOpen] = useState(false);
  const [batchSendDialogOpen, setBatchSendDialogOpen] = useState(false);
  const [rampType, setRampType] = useState<"deposit" | "withdraw">("deposit");
  const { hideBalance, toggleBalanceVisibility } = useBalanceVisibility();
  const [showBreakdown, setShowBreakdown] = useState(false);
  const [selectedActivity, setSelectedActivity] = useState<Activity | null>(null);
  const [showSecurityNudge, setShowSecurityNudge] = useState(false);
  const [twoFaThreshold, setTwoFaThreshold] = useState(500);
  const [totpEnabled, setTotpEnabled] = useState(false);
  const [passkeyEnabled, setPasskeyEnabled] = useState(false);

  // Unified portfolio across every supported chain. Drives both the headline balance
  // and the per-chain spendable amounts routed to transfers / batch / withdraw.
  const {
    data: portfolio,
    isLoading: isPortfolioLoading,
    isFetching: isPortfolioFetching,
    isRemembered: isPortfolioRemembered,
    isError: isPortfolioError,
    refetch: refetchPortfolio,
  } = usePortfolio(portfolioAddress, embeddedSolWallet?.address, stellarAddress || undefined, user?.id);

  const portfolioTotal = portfolio?.total ?? "0.00";
  const fundedChains = portfolio?.byChain.filter((c) => c.hasBalance) ?? [];
  // What may be spent comes from the live balance only. The remembered one is for showing while
  // it loads: it can be days old, and MAX or a route built on it offers money that has gone.
  const livePortfolio = isPortfolioRemembered ? undefined : portfolio;

  // EVM per-chain balances + their sum — the amount currently spendable via routing
  // (transfers + batch). Excludes Solana, which routing doesn't source from yet.
  const evmChainBalances: ChainBalances = useMemo(() => {
    const map: ChainBalances = {};
    for (const c of livePortfolio?.byChain ?? []) {
      if (c.chain === "solana" || c.chain === "stellar") continue;
      map[c.chain] = parseFloat(c.balance) || 0;
    }
    return map;
  }, [livePortfolio]);
  const evmSpendable = Object.values(evmChainBalances).reduce(
    (s, n) => s + (n ?? 0),
    0,
  );

  // Solana is spendable too — auto-bridged to Base on demand by the routing/consolidation,
  // and can also settle an off-ramp directly on Solana (settleOffRamp).
  const { bridgeToBase, settleOffRamp } = useSolanaBridge();
  const solanaBalance =
    parseFloat(
      livePortfolio?.byChain.find((c) => c.chain === "solana")?.balance ?? "0",
    ) || 0;
  const solanaSource =
    bridgeToBase && solanaBalance > 0
      ? { balance: solanaBalance, bridgeToBase, settleOffRamp: settleOffRamp ?? undefined }
      : undefined;

  // Solana counts only while something can spend it. Without a signer (no Solana wallet in this
  // session yet) `solanaSource` is undefined, and the balance is shown but not offered — adding
  // it here let MAX and the withdrawal check promise money no route could move.
  const solanaSpendable = solanaSource ? solanaBalance : 0;
  const stellarBalance =
    parseFloat(
      livePortfolio?.byChain.find((c) => c.chain === "stellar")?.balance ?? "0",
    ) || 0;

  /**
   * The spendable total, rounded DOWN.
   *
   * `toFixed` rounds to nearest, so a real balance of 1.476738 became "1.48" — a figure the
   * wallet cannot actually cover. This value is what the withdrawal screen validates against
   * and what MAX fills in, so rounding up hands the user a couple of thousandths that do not
   * exist and the transfer fails later against the true balance. Down is the only safe
   * direction for a number that says "this much is available".
   */
  const totalSpendable = (
    Math.floor((evmSpendable + solanaSpendable + stellarBalance) * 100) / 100
  ).toFixed(2);

  useEffect(() => {
    if (ready && !authenticated) router.push("/");
  }, [ready, authenticated, router]);

  useEffect(() => {
    // Set when this run of the effect is replaced or the page unmounts, to stop its retries.
    let cancelled = false;
    // This run's claim on the registration, and whether it is still unconfirmed. An unconfirmed
    // claim is released when the run ends, so the next run registers (and retries) for itself;
    // a confirmed one is kept, so the same registration is not sent again.
    const myClaim = {};
    let unconfirmed = false;
    const release = () => {
      if (claimRef.current !== myClaim) return;
      registeredRef.current = "";
      claimRef.current = null;
    };

    async function initAccount() {
      try {
        const embeddedWallet = wallets.find(
          (w) => w.walletClientType === "privy",
        );
        if (!embeddedWallet) return;
        const provider = await embeddedWallet.getEthereumProvider();
        const address = await getCircleAddress(provider);
        setSmartAddress(address);
        writeCache(user?.id, "smart-address", address);
        const registration = `${user?.email?.address ?? ""}|${address}|${embeddedSolWallet?.address ?? ""}`;
        if (registeredRef.current === registration) return;
        if (user?.email?.address) {
          // Claimed before the call, so a re-render while it is in flight does not send it
          // again, and released if it fails, so the next render retries.
          registeredRef.current = registration;
          claimRef.current = myClaim;
          unconfirmed = true;
          // The referral code this browser picked up from a `?ref=` link, handed over at the
          // first moment there is an account to attribute it to. Cleared either way: if it
          // was not honoured now it never will be, and retrying the same decision on every
          // future sign-in achieves nothing.
          const referralCode = readReferral();
          // No email argument: the server takes it from the session. Passing one used to be
          // the whole vulnerability — see the header of lib/supabase/users.ts.
          registerMyAddresses({
            address,
            solanaAddress: embeddedSolWallet?.address,
            referralCode,
          })
            .then(({ solanaPending, evmPending }) => {
              if (referralCode) clearReferral();
              // This run ended while the call was out; the claim is already released and the
              // run that replaced it registers for itself.
              if (cancelled) return;
              // Privy had not confirmed a new wallet yet; ask again shortly.
              if (evmPending || (solanaPending && embeddedSolWallet?.address)) {
                void retryRegistration(address, embeddedSolWallet?.address);
              } else {
                unconfirmed = false;
              }
            })
            .catch((err) => {
              unconfirmed = false;
              release();
              console.error(err);
            });
        }
      } catch (err) {
        console.error("[Dashboard] INIT ACCOUNT FATAL ERROR:", err);
        if (initAttempt < INIT_RETRIES) {
          setTimeout(() => setInitAttempt((n) => n + 1), 2_000 * 2 ** initAttempt);
        }
      }
    }

    /** Re-sends the registration until both wallets are confirmed, a few times at most. */
    async function retryRegistration(address: string, solanaAddress: string | undefined) {
      for (const delayMs of REGISTRATION_RETRY_MS) {
        await new Promise((r) => setTimeout(r, delayMs));
        // A newer run of this effect took over (or the page closed): it registers for itself.
        if (cancelled) return;
        try {
          const { solanaPending, evmPending } = await registerMyAddresses({ address, solanaAddress });
          if (!evmPending && (!solanaPending || !solanaAddress)) {
            unconfirmed = false;
            return;
          }
        } catch (err) {
          console.error("[Dashboard] Wallet registration retry failed:", err);
        }
      }
      // Still unconfirmed: the reconcile cron fills both in from Privy
      // (lib/supabase/solana-address, lib/supabase/smart-account-address). The claim is released
      // too, so the next time this effect runs it registers again instead of assuming it is done.
      unconfirmed = false;
      release();
    }

    async function fetchSecurityPrefs() {
      if (!user?.email?.address) return;
      try {
        const res = await fetch(
          "/api/user/preferences",
        );
        if (res.ok) {
          const data = await res.json();
          // Set 2FA preferences
          setTwoFaThreshold(data.two_fa_threshold || 500);
          setTotpEnabled(data.totp_enabled || false);
          const credentials = data.webauthn_credentials || [];
          setPasskeyEnabled(
            Array.isArray(credentials) && credentials.length > 0,
          );
        }
      } catch (e) {
        console.error("Failed to load security prefs", e);
      }
    }

    if (ready && authenticated && embeddedEvmAddress) {
      initAccount();
      fetchSecurityPrefs();
    }
    return () => {
      cancelled = true;
      // Unfinished work, the first call or its retries, is handed to the next run: releasing the
      // claim makes it register again even when its registration is the same one.
      if (unconfirmed) release();
    };
    // Keyed on the addresses and email, not on the `wallets` and `user` objects: those are new
    // objects on many renders, and each one re-derived the smart account (a chain call),
    // re-registered it and refetched the security settings.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ready, authenticated, embeddedEvmAddress, user?.email?.address, embeddedSolWallet?.address, initAttempt]);

  if (!ready || !authenticated || !user) {
    return (
      <div className="h-[60vh] flex items-center justify-center">
        <Loader2
          className="animate-spin w-8 h-8"
          style={{ color: "rgba(248,248,246,0.2)" }}
        />
      </div>
    );
  }

  const openRamp = (type: "deposit" | "withdraw") => {
    setRampType(type);
    setRampModalOpen(true);
  };

  const dismissSecurityNudge = async () => {
    setShowSecurityNudge(false);
    if (!user?.email?.address) return;
    try {
      await fetch("/api/user/preferences", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          two_fa_nudge_dismissed_at: new Date().toISOString(),
        }),
      });
    } catch (e) {
      console.error("Failed to dismiss nudge", e);
    }
  };

  return (
    <TooltipProvider>
      <div className="max-w-5xl mx-auto space-y-8">
        {/* Burns still awaiting a claim — surfaced here too, since the dashboard is
            where a user looks when funds appear to be missing. */}
        <PendingBridgeClaims
          userEmail={user?.email?.address || ""}
          solanaAddress={embeddedSolWallet?.address}
          stellarWallet={
            stellarWalletId && stellarAddress
              ? { walletId: stellarWalletId, address: stellarAddress }
              : null
          }
        />

        {/* Balance Header */}
        <section>
          <div className="card-glass p-5 sm:p-8 md:p-10 rounded-3xl">
            <div className="flex flex-col xl:flex-row xl:items-end justify-between gap-8 flex-wrap">
              <div className="space-y-4 min-w-0">
                {/* Header row: label + eye toggle on the same line */}
                <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
                  <p
                    className="text-[10px] font-bold uppercase tracking-[0.25em]"
                    style={{ color: "rgba(248,248,246,0.35)" }}
                  >
                    Global Portfolio
                  </p>
                  <button
                    onClick={() => setShowBreakdown((v) => !v)}
                    className="flex items-center gap-1 px-2 py-0.5 rounded text-[10px] font-bold uppercase tracking-widest transition-all hover:brightness-125"
                    style={{
                      background: "rgba(0, 232, 122, 0.1)",
                      color: "#00e87a",
                      border: "1px solid rgba(0,232,122,0.2)",
                    }}
                    title="View balance by network"
                  >
                    <span>
                      {fundedChains.length > 1
                        ? `Across ${fundedChains.length} networks`
                        : CHAIN_NAMES[
                            (fundedChains[0]?.chain as keyof typeof CHAIN_NAMES) ??
                              "base"
                          ] ??
                          (fundedChains[0]?.chain === "solana"
                            ? "Solana"
                            : "Base")}
                    </span>
                    <ChevronDown
                      className={cn(
                        "w-3 h-3 transition-transform",
                        showBreakdown && "rotate-180",
                      )}
                    />
                  </button>
                  <button
                    onClick={toggleBalanceVisibility}
                    className="p-1.5 rounded-full transition-all hover:bg-white/5 ml-1"
                    style={{ color: "rgba(248,248,246,0.3)" }}
                    title={
                      hideBalance
                        ? "Show sensitive data"
                        : "Hide sensitive data"
                    }
                  >
                    {hideBalance ? (
                      <EyeOff className="w-4 h-4" />
                    ) : (
                      <Eye className="w-4 h-4" />
                    )}
                  </button>
                </div>
                {/* Balance + USDC label + refresh — all on one baseline */}
                <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1 min-w-0">
                  <h2
                    className="font-display text-[clamp(2.25rem,11vw,4.5rem)] font-bold tracking-tighter leading-none tabular-nums"
                    style={{ color: "#f8f8f6" }}
                  >
                    $
                    <AnimatedBalance
                      balance={portfolioTotal}
                      isLoading={isPortfolioLoading}
                    />
                  </h2>
                  {isPortfolioRemembered && (
                    // Last visit's figure: sending uses the live one, which is still loading.
                    <span className="pb-2 text-xs" style={{ color: "rgba(248,248,246,0.4)" }}>
                      {isPortfolioError
                        ? "Couldn't update your balance. Tap refresh to try again."
                        : "Updating balance…"}
                    </span>
                  )}
                  <div className="flex items-center gap-1.5 pb-1">
                    <span
                      className="text-base sm:text-xl font-bold uppercase tracking-tighter shrink-0"
                      style={{ color: "rgba(248,248,246,0.2)" }}
                    >
                      USDC
                    </span>
                    <button
                      onClick={() => refetchPortfolio()}
                      disabled={isPortfolioLoading || !portfolioAddress}
                      className="p-1.5 rounded-full transition-all disabled:opacity-50 hover:bg-white/5 shrink-0"
                      style={{ color: "rgba(248,248,246,0.25)" }}
                    >
                      <RefreshCw
                        className={cn(
                          "w-4 h-4",
                          (isPortfolioLoading || isPortfolioFetching) &&
                            "animate-spin",
                        )}
                      />
                    </button>
                  </div>
                </div>

                {/* Per-network breakdown — collapsed by default. Display only;
                    spendable balance per flow is still chain-specific. */}
                {showBreakdown && (
                  <div
                    className="rounded-2xl p-1.5 mt-1 space-y-0.5 max-w-sm"
                    style={{
                      background: "rgba(255,255,255,0.03)",
                      border: "1px solid rgba(255,255,255,0.06)",
                    }}
                  >
                    {fundedChains.length === 0 ? (
                      <p
                        className="text-xs px-3 py-3 text-center"
                        style={{ color: "rgba(248,248,246,0.35)" }}
                      >
                        No funds yet — deposit to get started.
                      </p>
                    ) : (
                      fundedChains.map((c) => (
                        <div
                          key={c.chain}
                          className="flex items-center justify-between px-3 py-2.5 rounded-xl hover:bg-white/[0.03] transition-colors"
                        >
                          <div className="flex items-center gap-2.5">
                            <ChainLogo chain={c.chain} size={20} />
                            <span
                              className="text-sm font-medium"
                              style={{ color: "rgba(248,248,246,0.8)" }}
                            >
                              {CHAIN_NAMES[
                                c.chain as keyof typeof CHAIN_NAMES
                              ] ?? (c.chain === "solana" ? "Solana" : c.chain === "stellar" ? "Stellar" : c.chain)}
                            </span>
                          </div>
                          <span
                            className="text-sm font-mono font-bold"
                            style={{ color: "#f8f8f6" }}
                          >
                            {hideBalance
                              ? "••••"
                              : `$${parseFloat(c.balance).toFixed(2)}`}
                          </span>
                        </div>
                      ))
                    )}
                  </div>
                )}

                <div className="flex flex-wrap items-center gap-x-6 gap-y-3 pt-2">
                  <div className="flex items-center gap-2">
                    <ShieldCheck
                      className="w-3.5 h-3.5"
                      style={{ color: "rgba(248,248,246,0.25)" }}
                    />
                    <span
                      className="text-[10px] font-bold uppercase tracking-widest"
                      style={{ color: "rgba(248,248,246,0.3)" }}
                    >
                      User-Owned
                    </span>
                    <Tooltip>
                      <TooltipTrigger>
                        <Info className="w-3 h-3 opacity-30 hover:opacity-100 cursor-help" />
                      </TooltipTrigger>
                      <TooltipContent className="max-w-[280px] text-xs leading-relaxed p-4">
                        <p className="font-bold mb-1 text-accent">
                          Your wallets, your keys
                        </p>
                        Your wallets are created in secure key infrastructure
                        and Sendzz never sees your private key. EVM and Solana
                        wallets are non-custodial. Opt-in Stellar wallets use a
                        delegated signer you authorize, and every Stellar
                        payment needs your transaction PIN.
                      </TooltipContent>
                    </Tooltip>
                  </div>
                </div>
              </div>

              <div className="flex items-center gap-3 w-full xl:w-auto">
                <button
                  onClick={() => openRamp("deposit")}
                  className="btn-accent flex-1 sm:flex-none h-14 md:h-16 px-6 md:px-10 gap-3 rounded-2xl text-sm md:text-base transition-all"
                >
                  <ArrowDown className="w-4 h-4 md:w-5 md:h-5" />
                  <span className="uppercase tracking-tight font-bold">
                    Deposit
                  </span>
                </button>
                <button
                  onClick={() => openRamp("withdraw")}
                  className="flex-1 sm:flex-none h-14 md:h-16 px-6 md:px-10 gap-3 rounded-2xl flex items-center justify-center text-sm md:text-base font-semibold transition-all"
                  style={{
                    background: "rgba(255,255,255,0.06)",
                    border: "1px solid rgba(255,255,255,0.08)",
                    color: "rgba(248,248,246,0.7)",
                  }}
                  onMouseEnter={(e) => {
                    e.currentTarget.style.background = "rgba(255,255,255,0.1)";
                  }}
                  onMouseLeave={(e) => {
                    e.currentTarget.style.background = "rgba(255,255,255,0.06)";
                  }}
                >
                  <ArrowUp className="w-4 h-4 md:w-5 md:h-5" />
                  <span className="uppercase tracking-tight">To Bank</span>
                </button>
              </div>
            </div>
          </div>
        </section>

        {/* Pending Incoming Payments — shown only when there are payments awaiting acceptance */}
        <PendingIncomingPanel
          userId={user.id}
          userEmail={user.email?.address || ""}
        />

        <ConvertUsdtPanel
          smartAddress={smartAddress}
          embeddedProvider={wallets.find((w) => w.walletClientType === "privy")}
        />

        {showSecurityNudge && (
          <div className="card-glass p-4 sm:p-6 rounded-2xl border-orange-500/20 bg-orange-500/5 flex flex-col sm:flex-row items-start sm:items-center justify-between gap-4 relative overflow-hidden">
            <div className="absolute top-0 right-0 w-32 h-32 bg-orange-500/10 blur-3xl -z-10 rounded-full" />
            <div className="flex items-start sm:items-center gap-4">
              <div className="w-10 h-10 bg-orange-500/10 rounded-xl flex items-center justify-center shrink-0 border border-orange-500/20">
                <ShieldAlert className="w-5 h-5 text-orange-400" />
              </div>
              <div className="space-y-1">
                <h4 className="font-bold text-sm text-orange-400">
                  Enhance Your Security
                </h4>
                <p className="text-xs text-orange-400/70 max-w-md leading-relaxed">
                  Two-Factor Authentication is currently disabled. Protect your
                  funds by requiring an OTP for large transactions.
                </p>
              </div>
            </div>
            <div className="flex items-center gap-3 w-full sm:w-auto">
              <button
                onClick={dismissSecurityNudge}
                className="text-[10px] font-bold uppercase tracking-widest text-orange-400/50 hover:text-orange-400 transition-colors p-2"
              >
                Dismiss
              </button>
              <button
                onClick={() => router.push("/dashboard/settings")}
                className="flex-1 sm:flex-none text-[10px] font-bold uppercase tracking-widest bg-orange-500/10 text-orange-400 border border-orange-500/20 px-5 py-2.5 rounded-xl hover:bg-orange-500/20 transition-all"
              >
                Setup 2FA
              </button>
            </div>
          </div>
        )}

        {/* Main Grid: Clean & Segmented */}
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-8 lg:gap-12 items-start">
          <div className="lg:col-span-7 space-y-8 lg:space-y-10 min-w-0">
            <div className="space-y-4">
              <div className="flex items-center gap-2 px-1">
                <h3 className="text-xs font-bold uppercase tracking-[0.2em] text-muted-foreground">
                  Quick Transfer
                </h3>
                <Tooltip>
                  <TooltipTrigger>
                    <Info className="w-3 h-3 opacity-30 hover:opacity-100" />
                  </TooltipTrigger>
                  <TooltipContent>
                    Send funds instantly to any email address on the network.
                  </TooltipContent>
                </Tooltip>
              </div>
              <TransferModule
                smartAddress={smartAddress}
                embeddedProvider={wallets.find(
                  (w) => w.walletClientType === "privy",
                )}
                balance={totalSpendable}
                chainBalances={evmChainBalances}
                solanaSource={solanaSource}
                senderEmail={user?.email?.address || ""}
                stellarAddress={stellarAddress || undefined}
                stellarWalletId={stellarWalletId || undefined}
                stellarBalance={stellarBalance}
              />
            </div>

            <div
              className="card-glass p-5 sm:p-8 rounded-3xl space-y-6 group overflow-hidden relative"
              style={{ border: "1px solid rgba(255,255,255,0.08)" }}
            >
              <Users
                className="absolute -right-4 -top-4 w-32 h-32 opacity-5 -rotate-12 transition-transform group-hover:scale-110 group-hover:rotate-0 duration-700"
                style={{ color: "#00e87a" }}
              />
              <div className="space-y-2 relative z-10">
                <h3
                  className="text-xl sm:text-2xl font-display font-bold tracking-tight"
                  style={{ color: "#f8f8f6" }}
                >
                  Batch Payroll
                </h3>
                <p
                  className="text-sm font-medium leading-relaxed max-w-sm"
                  style={{ color: "rgba(248,248,246,0.4)" }}
                >
                  Distribute payments to your entire network simultaneously.
                  Perfect for payroll or global payouts.
                </p>
              </div>
              <button
                onClick={() => setBatchSendDialogOpen(true)}
                className="w-full h-12 rounded-xl flex items-center justify-center gap-2 relative z-10 font-bold text-xs uppercase tracking-widest transition-all"
                style={{
                  background: "rgba(0,232,122,0.1)",
                  color: "#00e87a",
                  border: "1px solid rgba(0,232,122,0.2)",
                }}
                onMouseEnter={(e) => {
                  e.currentTarget.style.background = "rgba(0,232,122,0.18)";
                }}
                onMouseLeave={(e) => {
                  e.currentTarget.style.background = "rgba(0,232,122,0.1)";
                }}
              >
                Launch Batch Engine
              </button>
            </div>
          </div>

          <div className="lg:col-span-5 space-y-4 min-w-0 w-full max-w-full">
            <div className="flex items-center justify-between px-1">
              <h3
                className="text-xs font-bold uppercase tracking-[0.2em]"
                style={{ color: "rgba(248,248,246,0.35)" }}
              >
                Recent Activity
              </h3>
              <button
                onClick={() => router.push("/dashboard/history")}
                className="text-[10px] font-bold uppercase tracking-widest transition-colors"
                style={{ color: "rgba(0,232,122,0.7)" }}
              >
                View All
              </button>
            </div>
            <div className="card-glass p-1 rounded-3xl overflow-hidden relative w-full">
              <div className="w-full">
                <HistoryModule
                  userId={user.id}
                  userEmail={user.email?.address || ""}
                  limit={5}
                  hideHeader={true}
                  onTxClick={(a) => setSelectedActivity(a)}
                />
              </div>
            </div>
          </div>
        </div>

        <ActivityDetailModal
          activity={selectedActivity}
          isOpen={!!selectedActivity}
          onClose={() => setSelectedActivity(null)}
        />

        <DepositWithdrawDialog
          isOpen={rampModalOpen}
          onClose={() => setRampModalOpen(false)}
          type={rampType}
          userId={user?.id || ""}
          userAddress={smartAddress}
          solanaAddress={embeddedSolWallet?.address}
          stellarAddress={stellarAddress || undefined}
          stellarWalletId={stellarWalletId || undefined}
          stellarTrustlineReady={stellarTrustlineReady}
          balance={totalSpendable}
          chainBalances={evmChainBalances}
          solanaSource={solanaSource}
          stellarBalance={stellarBalance}
          userEmail={user?.email?.address || ""}
          embeddedProvider={wallets.find((w) => w.walletClientType === "privy")}
        />

        <BatchSendDialog
          open={batchSendDialogOpen}
          onOpenChange={setBatchSendDialogOpen}
          maxAmount={parseFloat(totalSpendable)}
          smartAddress={smartAddress}
          embeddedProvider={wallets.find((w) => w.walletClientType === "privy")}
          senderEmail={user?.email?.address || ""}
          twoFaThreshold={twoFaThreshold}
          totpEnabled={totpEnabled}
          passkeyEnabled={passkeyEnabled}
          chainBalances={evmChainBalances}
          solanaSource={solanaSource}
          stellarSource={stellarSourceFor(
            stellarWallet,
            stellarBalance,
            wallets.find((w) => w.walletClientType === "privy"),
          )}
        />

        {/* FAQ bot with a Telegram handoff — reachable from anywhere in the app. */}
        <SupportWidget />
      </div>
    </TooltipProvider>
  );
}
