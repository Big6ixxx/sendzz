"use client";

import { MotionConfig } from "framer-motion";
import { useRouter } from "next/navigation";
import { useEffect, useRef } from "react";
import { usePrivy } from "@privy-io/react-auth";
import { InstallAppPrompt } from "@/components/pwa/InstallAppPrompt";
import { redactEmail } from "@/lib/log";
import { captureReferralFromUrl } from "@/lib/referrals/client";
import { LandingFooter, LandingHeader } from "./Chrome";
import { DotField } from "./DotField";
import { LandingSupport } from "./LandingSupport";
import { Hero } from "./Hero";
import { Compare, Cta, Faq, HowItWorks, Safety } from "./Interactive";
import { CurrencyStrip, Features, Stories } from "./Sections";
import "./landing.css";

const faqs = [
  {
    q: "Is Sendzz non-custodial?",
    a: "On EVM chains and Solana, yes. Only you can sign and move your funds. Opt-in Stellar wallets are also owned by you and kept in secure key infrastructure, but they need a one-time permission that adds Sendzz as a delegated signer, so we can cover reserves, fees and multi-step USDC operations for you. That means Stellar is not strictly non-custodial. Every Stellar payment still needs your signed-in session and your transaction PIN.",
  },
  {
    q: "What are the verification limits?",
    a: "You can start without verification. Sending, receiving and depositing are unlimited. Cashing out to a bank is capped at $100 in total until you complete a quick identity check. It takes about two minutes and removes the limit.",
  },
  {
    q: "Are there any fees?",
    a: "Sending money carries a small fee, added on top so the recipient gets the full amount, and we cover the network gas on every chain we support. Withdrawing to a local bank account also carries a small fee, which can vary by country. You always see the exact amount before you confirm.",
  },
  {
    q: "What if my recipient doesn’t have Sendzz?",
    a: "Send to any email address. The funds are held safely on chain and your recipient gets a claim link by email. One sign-in creates their account and the money is theirs.",
  },
  {
    q: "How do bank deposits and withdrawals work?",
    a: "Deposit local currency such as NGN from your bank to receive USDC, or withdraw USDC straight to a local bank or mobile money account. Payouts usually land within two minutes.",
  },
];

// Where to go once a sign-in started from this page completes. Session-scoped, and only ever
// a dashboard path, since nothing else writes it.
const AFTER_SIGN_IN = "sendzz:after-sign-in";

function takeAfterSignIn(): string | null {
  try {
    const next = sessionStorage.getItem(AFTER_SIGN_IN);
    sessionStorage.removeItem(AFTER_SIGN_IN);
    return next?.startsWith("/dashboard") ? next : null;
  } catch {
    return null;
  }
}

function setAfterSignIn(path: string | null) {
  try {
    if (path) sessionStorage.setItem(AFTER_SIGN_IN, path);
    else sessionStorage.removeItem(AFTER_SIGN_IN);
  } catch {
    /* storage blocked: sign-in still lands on the dashboard */
  }
}

export function LandingPage() {
  const { ready, authenticated, login } = usePrivy();
  const router = useRouter();

  // Grab `?ref=` before anything else can navigate away from it — see lib/referrals/client.ts.
  useEffect(() => {
    captureReferralFromUrl();
  }, []);

  // Signing in from this page lands on the dashboard, or on the transfer it was started for.
  const wasAuthenticated = useRef(authenticated);
  useEffect(() => {
    if (authenticated && !wasAuthenticated.current) router.push(takeAfterSignIn() ?? "/dashboard");
    wasAuthenticated.current = authenticated;
  }, [authenticated, router]);

  // `?email=` opens sign-in pre-filled — once, so closing the modal does not reopen it.
  const autoLoginTried = useRef(false);
  useEffect(() => {
    if (!ready || autoLoginTried.current) return;
    const email = new URLSearchParams(window.location.search).get("email");
    if (!email) return;
    autoLoginTried.current = true;
    setAfterSignIn(null);
    if (authenticated) {
      router.push("/dashboard");
    } else {
      console.log(`[Auto-Login] Pre-filling email in Privy: ${redactEmail(email)}`);
      login({ prefill: { type: "email", value: email } });
    }
  }, [ready, authenticated, login, router]);

  const handleAction = () => {
    if (authenticated) return router.push("/dashboard");
    setAfterSignIn(null);
    login();
  };

  // "Who will you send to first?": straight to a transfer to that email, signing up first if needed.
  const sendTo = (email: string | null) => {
    if (!email) return handleAction();
    const target = `/dashboard/transfer?to=${encodeURIComponent(email)}`;
    if (authenticated) return router.push(target);
    setAfterSignIn(target);
    login();
  };

  return (
    <MotionConfig reducedMotion="user">
      <div className="lp-root relative min-h-screen overflow-x-clip">
        <DotField />

        <div className="relative">
          <LandingHeader onGetStarted={handleAction} />
          <main>
            <Hero onAction={handleAction} />
            <CurrencyStrip />
            <Features />
            <Stories />
            <Compare />
            <HowItWorks />
            <Safety />
            <Cta signedIn={authenticated} onSend={sendTo} />
            <Faq items={faqs} />
          </main>
          <LandingFooter />
        </div>

        <InstallAppPrompt />
        <LandingSupport />
      </div>
    </MotionConfig>
  );
}
