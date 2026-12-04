-- 067: Pick the reconcile cron's sweep batch in the database.
--
-- The Stellar and Solana sweeps in /api/cron/reconcile-transactions chose 20 addresses per run
-- by reading EVERY user with an address on that rail, and EVERY deposit_sync_state row for it,
-- then sorting in the app. That was two full-table reads per rail per run, every two minutes,
-- to keep 20 rows. This returns just those 20: never swept first, then longest ago.
--
-- Not SECURITY DEFINER: only service_role calls it, and service_role already bypasses RLS.

CREATE OR REPLACE FUNCTION public.reconcile_sweep_batch(p_chain TEXT, p_limit INTEGER)
RETURNS TABLE (id UUID, address TEXT)
LANGUAGE sql
STABLE
SET search_path = public
AS $$
  SELECT u.id,
         CASE WHEN p_chain = 'stellar' THEN u.stellar_address ELSE u.solana_address END AS address
  FROM public.users u
  LEFT JOIN public.deposit_sync_state s
         ON s.user_id = u.id
        AND s.chain = p_chain
  WHERE p_chain IN ('stellar', 'solana')
    AND (CASE WHEN p_chain = 'stellar' THEN u.stellar_address ELSE u.solana_address END) IS NOT NULL
  ORDER BY s.updated_at ASC NULLS FIRST, u.id
  LIMIT GREATEST(p_limit, 0);
$$;

-- Same rule as migration 061: functions are executable by PUBLIC by default.
REVOKE ALL ON FUNCTION public.reconcile_sweep_batch(TEXT, INTEGER) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.reconcile_sweep_batch(TEXT, INTEGER) TO service_role;

COMMENT ON FUNCTION public.reconcile_sweep_batch(TEXT, INTEGER) IS
  'The least-recently-swept addresses on a webhook-less rail (stellar | solana), for the reconcile cron. Service-role only.';
