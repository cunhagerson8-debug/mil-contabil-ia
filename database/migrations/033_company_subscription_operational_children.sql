-- Administrative writes do not carry a tenant context. Inspect the database
-- role before running any checks that depend on a signed tenant context.
CREATE OR REPLACE FUNCTION app_private.enforce_company_subscription_write()
RETURNS trigger
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = pg_catalog, public
AS $$
DECLARE
    old_row jsonb;
    new_row jsonb;
    target_row jsonb;
    target_company uuid;
BEGIN
    IF current_user <> 'mil_app' THEN
        IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
        RETURN NEW;
    END IF;

    IF TG_OP <> 'INSERT' THEN old_row := to_jsonb(OLD); END IF;
    IF TG_OP <> 'DELETE' THEN new_row := to_jsonb(NEW); END IF;

    -- Preserve email-only corrections required for checkout.
    IF TG_TABLE_NAME = 'companies' AND TG_OP = 'UPDATE'
       AND (old_row - 'email' - 'updated_at') = (new_row - 'email' - 'updated_at') THEN
        RETURN NEW;
    END IF;

    FOREACH target_row IN ARRAY ARRAY[old_row, new_row] LOOP
        CONTINUE WHEN target_row IS NULL;
        CASE TG_ARGV[0]
            WHEN 'company' THEN target_company := (target_row->>'id')::uuid;
            WHEN 'client' THEN
                SELECT c.company_id INTO target_company
                FROM public.clients c WHERE c.id = (target_row->>'client_id')::uuid;
            WHEN 'invoice' THEN
                SELECT i.company_id INTO target_company
                FROM public.invoices i WHERE i.id = (target_row->>'invoice_id')::uuid;
            WHEN 'employee' THEN
                SELECT e.company_id INTO target_company
                FROM public.hr_employees e WHERE e.id = (target_row->>'employee_id')::uuid;
            ELSE target_company := (target_row->>'company_id')::uuid;
        END CASE;
        IF target_company IS NOT NULL
           AND app_private.company_operations_restricted(target_company) THEN
            RAISE EXCEPTION USING ERRCODE = 'P4020',
                MESSAGE = 'As alterações operacionais estão bloqueadas. Regularize a assinatura da empresa.';
        END IF;
    END LOOP;

    IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
    RETURN NEW;
END;
$$;

-- Keep the parent lookup under invoker RLS. Existing policies still authorize
-- each operation; the trigger only adds the subscription restriction.
CREATE TRIGGER trg_subscription_write
BEFORE INSERT OR UPDATE OR DELETE ON public.invoice_items
FOR EACH ROW EXECUTE FUNCTION app_private.enforce_company_subscription_write('invoice');

DO $$
DECLARE
    target record;
BEGIN
    FOR target IN SELECT * FROM (VALUES
        ('company_partners', 'direct'),
        ('client_contacts', 'client'),
        ('client_documents', 'client'),
        ('client_history_entries', 'client'),
        ('hr_departments', 'direct'),
        ('hr_employee_sensitive_data', 'direct'),
        ('hr_employee_documents', 'employee'),
        ('hr_vacations', 'employee'),
        ('hr_leaves', 'employee')
    ) AS child(table_name, company_path) LOOP
        EXECUTE format(
            'CREATE TRIGGER trg_subscription_write BEFORE INSERT OR UPDATE OR DELETE ON public.%I
             FOR EACH ROW EXECUTE FUNCTION app_private.enforce_company_subscription_write(%L)',
            target.table_name, target.company_path
        );
    END LOOP;
END;
$$;
