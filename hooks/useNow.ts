'use client';

import { useEffect, useState } from 'react';

/**
 * The current time, refreshed every `intervalMs`.
 *
 * For anything rendered relative to now ("5m ago", "still within ten minutes"). Calling
 * `Date.now()` during render gives a different answer on every render, which the React Compiler
 * refuses to memoise around; this reads the clock once, then again on a timer, so the label
 * also moves on while the page sits open instead of only when something else re-renders it.
 */
export function useNow(intervalMs = 30_000): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const id = setInterval(() => setNow(Date.now()), intervalMs);
    return () => clearInterval(id);
  }, [intervalMs]);
  return now;
}
