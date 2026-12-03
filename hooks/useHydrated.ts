'use client';

import { useSyncExternalStore } from 'react';

const subscribe = () => () => {};

/**
 * False during server rendering and hydration, true after.
 *
 * Replaces the `const [mounted, setMounted] = useState(false); useEffect(() => setMounted(true))`
 * pattern: same result, without a second render forced from inside an effect.
 */
export function useHydrated(): boolean {
  return useSyncExternalStore(
    subscribe,
    () => true,
    () => false,
  );
}
