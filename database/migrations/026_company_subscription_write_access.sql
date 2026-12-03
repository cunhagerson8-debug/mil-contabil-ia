-- Subscription restrictions apply to tenant writes. Existing RLS still decides
-- which companies and rows the actor can access.
CREATE FUNCTION app_private.company_operations_restricted(target_company_id uuid)
RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
    SELECT COALESCE((
        SELECT s.status IN ('expired', 'past_due')
            OR (s.status IN ('trialing', 'pending') AND s.trial_ends_at <= statement_timestamp())
        FROM public.company_subscriptions s
        WHERE s.company_id = target_company_id
          AND s.firm_id = public.app_current_firm_id()
          AND public.app_user_can_access_company(s.company_id)
          AND (s.status <> 'pending' OR s.trial_ends_at IS NOT NULL)
        ORDER BY s.created_at DESC, s.id DESC
        LIMIT 1
    ), false);
$$;

REVOKE ALL ON FUNCTION app_private.company_operations_restricted(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app_private.company_operations_restricted(uuid) TO mil_app;

CREATE FUNCTION app_private.enforce_company_subscription_write()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
DECLARE
    old_row jsonb;
    new_row jsonb;
    target_row jsonb;
    target_company uuid;
BEGIN
    -- The platform role cannot execute the signed tenant context functions.
    -- Return first, since SQL can reorder terms in a boolean expression.
    IF current_user <> 'mil_app' THEN
        IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
        RETURN NEW;
    END IF;

    IF public.app_current_role() IS DISTINCT FROM 'platform_admin' THEN
        IF TG_OP <> 'INSERT' THEN old_row := to_jsonb(OLD); END IF;
        IF TG_OP <> 'DELETE' THEN new_row := to_jsonb(NEW); END IF;

        -- The checkout requires a valid company email. Keep that correction
        -- available through the existing authorized company update route.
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
                ELSE target_company := (target_row->>'company_id')::uuid;
            END CASE;
            IF target_company IS NOT NULL
               AND app_private.company_operations_restricted(target_company) THEN
                RAISE EXCEPTION USING ERRCODE = 'P4020',
                    MESSAGE = 'As alterações operacionais estão bloqueadas. Regularize a assinatura da empresa.';
            END IF;
        END LOOP;
    END IF;

    IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
    RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION app_private.enforce_company_subscription_write() FROM PUBLIC;

CREATE TRIGGER trg_subscription_company_write
BEFORE UPDATE OR DELETE ON companies
FOR EACH ROW EXECUTE FUNCTION app_private.enforce_company_subscription_write('company');

DO $$
DECLARE
    table_name text;
BEGIN
    FOREACH table_name IN ARRAY ARRAY[
        'clients', 'digital_certificates', 'hr_employees', 'invoices', 'tax_obligations'
    ] LOOP
        EXECUTE format(
            'CREATE TRIGGER trg_subscription_write BEFORE INSERT OR UPDATE OR DELETE ON %I
             FOR EACH ROW EXECUTE FUNCTION app_private.enforce_company_subscription_write(%L)',
            table_name, 'direct'
        );
    END LOOP;

    FOREACH table_name IN ARRAY ARRAY['portal_documents', 'portal_guides', 'portal_messages'] LOOP
        EXECUTE format(
            'CREATE TRIGGER trg_subscription_write BEFORE INSERT OR UPDATE OR DELETE ON %I
             FOR EACH ROW EXECUTE FUNCTION app_private.enforce_company_subscription_write(%L)',
            table_name, 'client'
        );
    END LOOP;
END;
$$;
