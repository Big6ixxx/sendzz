-- 068: Blocked emails and email domains (lib/security/blocklist.ts).
-- Unblocking stamps unblocked_at and keeps the row; one active row per value.

CREATE TABLE IF NOT EXISTS public.blocklist (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  kind          text NOT NULL CHECK (kind IN ('email', 'domain')),
  value         text NOT NULL CHECK (value = lower(value) AND value <> ''),
  reason        text,
  blocked_by    text NOT NULL,
  created_at    timestamptz NOT NULL DEFAULT now(),
  unblocked_at  timestamptz,
  unblocked_by  text
);

CREATE UNIQUE INDEX IF NOT EXISTS blocklist_active_value
  ON public.blocklist (kind, value)
  WHERE unblocked_at IS NULL;

ALTER TABLE public.blocklist ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "Service role has full access" ON public.blocklist;
CREATE POLICY "Service role has full access"
  ON public.blocklist FOR ALL TO service_role USING (true) WITH CHECK (true);

REVOKE ALL ON public.blocklist FROM PUBLIC, anon, authenticated;
GRANT ALL ON public.blocklist TO service_role;

-- Rows cannot be deleted or rewritten; the only change allowed is lifting an active block.
CREATE OR REPLACE FUNCTION public.blocklist_keep_record()
RETURNS trigger
LANGUAGE plpgsql
SET search_path TO 'public'
AS $$
BEGIN
  IF tg_op = 'DELETE' THEN
    RAISE EXCEPTION 'Blocklist rows are kept. Unblock instead of deleting.';
  END IF;
  IF old.unblocked_at IS NOT NULL THEN
    RAISE EXCEPTION 'This block was already lifted. Block again to add a new row.';
  END IF;
  IF new.id IS DISTINCT FROM old.id
     OR new.kind IS DISTINCT FROM old.kind
     OR new.value IS DISTINCT FROM old.value
     OR new.reason IS DISTINCT FROM old.reason
     OR new.blocked_by IS DISTINCT FROM old.blocked_by
     OR new.created_at IS DISTINCT FROM old.created_at
     OR new.unblocked_at IS NULL
     OR new.unblocked_by IS NULL
  THEN
    RAISE EXCEPTION 'A block can only be lifted, by stamping unblocked_at and unblocked_by.';
  END IF;
  RETURN new;
END;
$$;

REVOKE ALL ON FUNCTION public.blocklist_keep_record() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS blocklist_keep_record ON public.blocklist;
CREATE TRIGGER blocklist_keep_record
  BEFORE UPDATE OR DELETE ON public.blocklist
  FOR EACH ROW EXECUTE FUNCTION public.blocklist_keep_record();

COMMENT ON TABLE public.blocklist IS
  'Emails and email domains refused at sign-in checks. Unblocked rows are kept, stamped unblocked_at. Service-role access only.';
