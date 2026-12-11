'use client';

import { useEffect, useState } from 'react';

import { feePercentFor } from '@/lib/actions/fees';
import type { PlatformFeeKind } from '@/lib/fees/platform-fees';

const MAX_RETRIES = 6;

/**
 * The bridge or transfer fee rate, fetched from the server.
 *
 * `BRIDGE_FEE_PERCENT` / `TRANSFER_FEE_PERCENT` are server-only, and there is deliberately no
 * client-side default: a displayed rate that the server might not charge is worse than one
 * that's briefly absent. Null until it arrives — render a placeholder, and don't show a fee
 * summary built on a guess. A blip retries for about a minute; past that it asks once more
 * whenever the page is looked at again, rather than polling forever.
 */
export function usePlatformFeePercent(kind: PlatformFeeKind): number | null {
  const [percent, setPercent] = useState<number | null>(null);

  useEffect(() => {
    let active = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let loaded = false;
    let gaveUp = false;
    const load = (attempt: number) => {
      feePercentFor(kind)
        .then((p) => {
          // Not a rate is a failed read: retried like one.
          if (typeof p !== 'number' || !Number.isFinite(p)) throw new Error('not a fee rate');
          if (!active) return;
          loaded = true;
          setPercent(p);
        })
        .catch(() => {
          if (!active) return;
          if (attempt < MAX_RETRIES) timer = setTimeout(() => load(attempt + 1), Math.min(30_000, 1000 * 2 ** attempt));
          else gaveUp = true;
        });
    };
    load(0);
    const retryOnFocus = () => {
      if (loaded || !gaveUp || document.visibilityState !== 'visible') return;
      gaveUp = false;
      load(MAX_RETRIES);
    };
    window.addEventListener('focus', retryOnFocus);
    document.addEventListener('visibilitychange', retryOnFocus);
    return () => {
      active = false;
      clearTimeout(timer);
      window.removeEventListener('focus', retryOnFocus);
      document.removeEventListener('visibilitychange', retryOnFocus);
    };
  }, [kind]);

  return percent;
}
