-- 069: Solana USDC accounts our fee payer paid rent to open, one row per account, ever
-- (lib/solana/rent-once.ts). Status moves reserved -> paid, or reserved -> released.

CREATE TABLE IF NOT EXISTS public.solana_rent_paid (
  token_account  text PRIMARY KEY,
  owner          text,
  status         text NOT NULL DEFAULT 'reserved' CHECK (status IN ('reserved', 'paid', 'released')),
  signature      text,
  paid_for       text,
  reserved_at    timestamptz NOT NULL DEFAULT now(),
  paid_at        timestamptz,
  created_at     timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS solana_rent_paid_owner_idx ON public.solana_rent_paid (owner);

ALTER TABLE public.solana_rent_paid ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "Service role has full access" ON public.solana_rent_paid;
CREATE POLICY "Service role has full access"
  ON public.solana_rent_paid FOR ALL TO service_role USING (true) WITH CHECK (true);

REVOKE ALL ON public.solana_rent_paid FROM PUBLIC, anon, authenticated;
GRANT ALL ON public.solana_rent_paid TO service_role;

-- Rows cannot be deleted, and a paid row is final.
CREATE OR REPLACE FUNCTION public.solana_rent_paid_keep_record()
RETURNS trigger
LANGUAGE plpgsql
SET search_path TO 'public'
AS $$
BEGIN
  IF tg_op = 'DELETE' THEN
    RAISE EXCEPTION 'solana_rent_paid rows are kept.';
  END IF;
  IF old.status = 'paid' AND new.status IS DISTINCT FROM 'paid' THEN
    RAISE EXCEPTION 'A paid rent record cannot be reopened.';
  END IF;
  RETURN new;
END;
$$;

REVOKE ALL ON FUNCTION public.solana_rent_paid_keep_record() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS solana_rent_paid_keep_record ON public.solana_rent_paid;
CREATE TRIGGER solana_rent_paid_keep_record
  BEFORE UPDATE OR DELETE ON public.solana_rent_paid
  FOR EACH ROW EXECUTE FUNCTION public.solana_rent_paid_keep_record();

COMMENT ON TABLE public.solana_rent_paid IS
  'Solana USDC accounts our fee payer paid rent to open. One per account, ever. Service-role access only.';
