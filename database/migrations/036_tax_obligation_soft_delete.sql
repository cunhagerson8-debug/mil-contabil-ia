-- Keep the existing links and audit snapshots when an obligation is removed.
REVOKE DELETE ON TABLE public.tax_obligations FROM mil_app, mil_platform_admin;

CREATE TRIGGER trg_tax_obligations_guard_soft_delete_role
    BEFORE UPDATE OF deleted_at ON public.tax_obligations
    FOR EACH ROW EXECUTE FUNCTION public.guard_nonowner_soft_delete();

CREATE FUNCTION app_private.guard_tax_obligation_paid_deletion()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
BEGIN
    IF NEW.deleted_at IS NOT NULL AND (OLD.paid_at IS NOT NULL OR NEW.paid_at IS NOT NULL) THEN
        RAISE EXCEPTION 'A paid obligation cannot be removed or marked paid after removal'
            USING ERRCODE = '23514';
    END IF;
    RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION app_private.guard_tax_obligation_paid_deletion() FROM PUBLIC;

CREATE TRIGGER trg_tax_obligations_guard_paid_deletion
    BEFORE UPDATE OF deleted_at, paid_at ON public.tax_obligations
    FOR EACH ROW EXECUTE FUNCTION app_private.guard_tax_obligation_paid_deletion();

CREATE OR REPLACE FUNCTION public.recalculate_obligation_statuses()
RETURNS void
LANGUAGE plpgsql
AS $$
BEGIN
    UPDATE public.tax_obligations
    SET status = 'vencida'
    WHERE deleted_at IS NULL
      AND status NOT IN ('vencida', 'nao_aplicavel')
      AND paid_at IS NULL
      AND vencimento < CURRENT_DATE;

    UPDATE public.tax_obligations
    SET status = 'proxima_vencimento'
    WHERE deleted_at IS NULL
      AND status = 'em_dia'
      AND paid_at IS NULL
      AND vencimento >= CURRENT_DATE
      AND vencimento <= CURRENT_DATE + INTERVAL '15 days';
END;
$$;
