/**
 * Caching for the admin console's whole-table reads (lib/supabase/admin).
 *
 * Those reads load every row of the transaction tables, so refetching them each time the tab
 * regains focus (the app-wide default) costs database egress for figures that barely move. They
 * stay fresh for five minutes; the pages' refresh buttons still fetch on demand.
 */
export const ADMIN_QUERY_CACHE = {
  staleTime: 5 * 60 * 1000,
  refetchOnWindowFocus: false,
} as const;
