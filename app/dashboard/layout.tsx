"use client";

import { Sidebar } from "@/components/layout/Sidebar";
import { NotificationCenter } from "@/components/NotificationCenter";
import { KycBanner } from "@/components/kyc/KycBanner";
import { PinAuthorizationProvider } from "@/components/security/PinAuthorizationProvider";
import { PinRequiredGate, usePinStatus } from "@/components/security/PinRequiredGate";
import { usePrivy } from "@privy-io/react-auth";
import { clearClientCache, clearLocalStorageByPrefix } from "@/lib/client-cache";
import { useEnsureSolanaWallet } from "@/hooks/useEnsureSolanaWallet";
import { Menu } from "lucide-react";
import Image from "next/image";
import Link from "next/link";
import { useRouter, usePathname } from "next/navigation";
import { useEffect, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { myAccountBlocked } from "@/lib/actions/account-status";
import { TELEGRAM_URL } from "@/lib/social";

import { motion } from "framer-motion";

/** How long the sign-in restore may take before the user is offered a way out. */
const SLOW_START_MS = 12_000;

/**
 * Drop this device's stored sign-in and start again. Privy cannot sign out while it is stuck
 * restoring, so its saved session is removed directly: the same end state as signing out.
 * Cookies are expired by the server, which can also reach the HttpOnly ones.
 */
async function startOver() {
  clearClientCache();
  clearLocalStorageByPrefix('privy:');
  try {
    const res = await fetch('/api/session/clear', {
      method: 'POST',
      cache: 'no-store',
      headers: { 'x-sendzz-clear': '1' },
    });
    if (!res.ok) console.error('[Dashboard] could not clear sign-in cookies:', res.status);
  } catch {
    // Offline: what could be cleared here is cleared; the reload still happens.
  }
  window.location.replace('/');
}

export default function DashboardLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  const { ready, authenticated, logout, user, getAccessToken } = usePrivy();
  const pathname = usePathname();
  const router = useRouter();
  const [isSidebarOpen, setIsSidebarOpen] = useState(false);

  // Privy restores the session before anything renders, and on a phone it can hang there for
  // ever. After a while, offer the two things that clear it.
  const [slowStart, setSlowStart] = useState(false);
  useEffect(() => {
    if (ready) return;
    const t = setTimeout(() => setSlowStart(true), SLOW_START_MS);
    return () => clearTimeout(t);
  }, [ready]);

  const blockedQuery = useQuery({
    queryKey: ["account-blocked", user?.id],
    queryFn: async () => myAccountBlocked((await getAccessToken()) ?? undefined),
    enabled: ready && authenticated,
    // Rechecked so a block or unblock made mid-session shows up. Cheap: the list is cached
    // in memory on the server.
    staleTime: 60_000,
    refetchInterval: 2 * 60_000,
  });
  const blocked = blockedQuery.data;
  // Nothing account-specific starts until the block check has answered (or failed open).
  const accessChecked = blocked === false || blockedQuery.isError;

  // Asked for once, here, rather than per screen: the PIN gates every outgoing path, so the
  // dashboard as a whole is what requires one. `hasPin` stays null until the answer is known,
  // and the gate only opens on a definite "no" — a failed check must not throw a blocking,
  // undismissable dialog at somebody who already has a PIN.
  const { hasPin, setHasPin } = usePinStatus(ready && authenticated && accessChecked);

  // Users who signed in before Solana wallets were created at login never got one, which left
  // any Solana USDC they hold with no signer. Created here, once, for every dashboard screen.
  useEnsureSolanaWallet();

  useEffect(() => {
    if (ready && !authenticated) {
      router.push("/");
    }
  }, [ready, authenticated, router]);

  useEffect(() => {
    const items = [
      { name: 'Dashboard', href: '/dashboard' },
      { name: 'Transfer', href: '/dashboard/transfer' },
      { name: 'History', href: '/dashboard/history' },
      { name: 'Settings', href: '/dashboard/settings' },
    ];
    const section = items.find(item => item.href === pathname)?.name || 'Dashboard';
    document.title = `${section} | Sendzz`;
  }, [pathname]);

  if (!ready || (authenticated && blockedQuery.isLoading)) {
    return (
      <div className="min-h-screen w-screen flex flex-col items-center justify-center relative overflow-hidden" style={{ background: "#07070a" }}>
        {/* Ambient background blobs */}
        <div className="fixed inset-0 pointer-events-none overflow-hidden" aria-hidden>
          <div
            className="absolute top-1/2 left-1/2 -translate-x-1/2 -translate-y-1/2 w-150 h-150 rounded-full opacity-20 blur-[120px]"
            style={{
              background: 'radial-gradient(circle, #00e87a 0%, transparent 70%)',
            }}
          />
        </div>

        <div className="relative z-10 flex flex-col items-center gap-12">
          <motion.div
            initial={{ opacity: 0, scale: 0.8 }}
            animate={{ opacity: 1, scale: 1 }}
            transition={{ type: 'spring', duration: 0.8 }}
            className="relative"
          >
            <div className="absolute inset-0 rounded-full blur-2xl bg-accent/20 scale-150 animate-pulse" />
            <div className="relative w-24 h-24 rounded-3xl flex items-center justify-center bg-white/5 backdrop-blur-xl p-0 overflow-hidden border border-accent/20">
              <Image src="/logo.svg" alt="Sendzz" width={48} height={48} className="animate-pulse" priority />
              <div className="absolute inset-0 border-2 border-transparent border-t-accent rounded-3xl animate-spin" style={{ animationDuration: '2s' }} />
            </div>
          </motion.div>
          <div className="flex flex-col items-center gap-4">
            <motion.h2
              initial={{ opacity: 0, y: 10 }}
              animate={{ opacity: 1, y: 0 }}
              transition={{ delay: 0.2 }}
              className="font-display text-2xl font-bold tracking-tight text-white"
            >
              Syncing <span className="text-accent">Sendzz</span>
            </motion.h2>
            <div className="flex items-center gap-2">
              {[0, 1, 2].map((i) => (
                <motion.span
                  key={i}
                  initial={{ opacity: 0 }}
                  animate={{ opacity: [0.2, 1, 0.2] }}
                  transition={{ repeat: Infinity, duration: 1.5, delay: i * 0.2 }}
                  className="w-2 h-2 rounded-full bg-accent"
                />
              ))}
            </div>
          </div>
        </div>
        {slowStart && (
          <motion.div
            initial={{ opacity: 0, y: 8 }}
            animate={{ opacity: 1, y: 0 }}
            className="relative z-10 mt-10 flex flex-col items-center gap-4 px-6 text-center"
          >
            <p className="text-sm text-white/60 max-w-xs">
              This is taking longer than usual. Reload, or sign in again if it keeps happening.
            </p>
            <div className="flex gap-3">
              <button
                onClick={() => window.location.reload()}
                className="px-5 py-2.5 rounded-xl text-sm font-semibold bg-accent text-black"
              >
                Reload
              </button>
              <button
                onClick={() => void startOver()}
                className="px-5 py-2.5 rounded-xl text-sm font-semibold border border-white/15 text-white/80"
              >
                Sign in again
              </button>
            </div>
          </motion.div>
        )}
        <motion.p
          initial={{ opacity: 0 }}
          animate={{ opacity: 1 }}
          transition={{ delay: 1 }}
          className="fixed bottom-12 left-1/2 -translate-x-1/2 text-[10px] font-bold uppercase tracking-[0.4em] text-white/20"
        >
          Authorizing Secure Access
        </motion.p>
      </div>
    );
  }

  if (!authenticated) {
    return null;
  }

  if (blocked) {
    return (
      <div className="min-h-screen w-screen flex flex-col items-center justify-center gap-6 px-6 text-center" style={{ background: "#07070a" }}>
        <Image src="/logo.svg" alt="Sendzz" width={40} height={40} />
        <h2 className="font-display text-2xl font-bold text-white">This account is suspended</h2>
        <p className="text-sm text-white/60 max-w-sm">
          You can&apos;t use Sendzz with this account. If you think this is a mistake, message our
          support team on Telegram and we&apos;ll look into it.
        </p>
        <div className="flex flex-wrap justify-center gap-3">
          <a
            href={TELEGRAM_URL}
            target="_blank"
            rel="noopener noreferrer"
            className="px-5 py-2.5 rounded-xl text-sm font-semibold bg-accent text-black"
          >
            Contact support
          </a>
          <button
            onClick={() => void logout().finally(() => router.push("/"))}
            className="px-5 py-2.5 rounded-xl text-sm font-semibold border border-white/15 text-white/80"
          >
            Sign out
          </button>
        </div>
      </div>
    );
  }

  return (
    <PinAuthorizationProvider>
    <div className="flex h-dvh overflow-hidden" style={{ background: "#07070a" }}>
      <PinRequiredGate open={hasPin === false} onComplete={() => setHasPin(true)} />
      {/* Ambient glow — subtle, dashboard version */}
      <div
        className="fixed inset-0 pointer-events-none overflow-hidden"
        aria-hidden
      >
        <div
          className="absolute top-[-10%] left-[20%] w-125 h-125 rounded-full opacity-[0.06] blur-[100px]"
          style={{
            background: "radial-gradient(circle, #00e87a, transparent 70%)",
          }}
        />
        <div
          className="absolute bottom-[5%] right-[10%] w-100 h-100 rounded-full opacity-[0.04] blur-[80px]"
          style={{
            background: "radial-gradient(circle, #3b82f6, transparent 70%)",
          }}
        />
      </div>

      <Sidebar
        userEmail={user?.email?.address || ""}
        pathname={pathname}
        isOpen={isSidebarOpen}
        onClose={() => setIsSidebarOpen(false)}
        onLogout={() => logout()}
        notificationSlot={
          <NotificationCenter userEmail={user?.email?.address || ""} />
        }
      />

      {/* Main Content */}
      <main className="flex-1 flex flex-col min-w-0 overflow-hidden relative">
        {/* Mobile/Tablet header — hidden on desktop */}
        <header
          className="lg:hidden flex items-center justify-between py-4 px-4 md:px-6 sticky top-0 z-30 shrink-0"
          style={{
            background: "rgba(7, 7, 10, 0.4)",
            backdropFilter: "blur(24px) saturate(180%)",
            borderBottom: "1px solid rgba(255,255,255,0.05)",
          }}
        >
          <Link href="/">
            <Image
              src="/logo.svg"
              alt="Sendzz"
              width={100}
              height={30}
              priority
            />
          </Link>

          <div className="flex items-center gap-4">
            <NotificationCenter userEmail={user?.email?.address || ""} />
            <button
              onClick={() => setIsSidebarOpen(true)}
              className="p-2 rounded-xl transition-colors"
              style={{ color: "rgba(248,248,246,0.5)" }}
            >
              <Menu className="w-5 h-5" />
            </button>
          </div>
        </header>

        <div className="flex-1 overflow-y-auto overflow-x-hidden">
          <KycBanner userEmail={user?.email?.address || ""} />
          <div className="p-4 md:p-6 lg:p-8">
            {children}
          </div>
        </div>
      </main>
    </div>
    </PinAuthorizationProvider>
  );
}
