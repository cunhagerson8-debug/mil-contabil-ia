-- Return for the privileged database role before evaluating tenant-only functions.

CREATE OR REPLACE FUNCTION public.guard_nonowner_soft_delete()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF public.app_is_privileged_database_role() THEN
    RETURN NEW;
  END IF;

  IF public.app_current_role() IS DISTINCT FROM 'firm_owner'
     AND NEW.deleted_at IS DISTINCT FROM OLD.deleted_at THEN
    RAISE EXCEPTION 'Somente firm_owner pode remover o registro'
      USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION public.guard_nonowner_link_changes()
RETURNS trigger
LANGUAGE plpgsql
AS $$
DECLARE
  v_columns text[];
  v_column text;
BEGIN
  IF public.app_is_privileged_database_role() THEN
    RETURN NEW;
  END IF;

  IF public.app_current_role() = 'firm_owner' THEN
    RETURN NEW;
  END IF;

  v_columns := CASE TG_TABLE_NAME
    WHEN 'companies' THEN ARRAY['id', 'firm_id', 'contador_responsavel_id']
    WHEN 'company_partners' THEN ARRAY['company_id']
    WHEN 'digital_certificates' THEN ARRAY['company_id']
    WHEN 'clients' THEN ARRAY['id', 'firm_id', 'company_id']
    WHEN 'client_contacts' THEN ARRAY['client_id']
    WHEN 'client_documents' THEN ARRAY['client_id']
    WHEN 'client_history_entries' THEN ARRAY['client_id']
    WHEN 'tax_obligations' THEN ARRAY['id', 'firm_id', 'company_id']
    WHEN 'invoices' THEN ARRAY['id', 'firm_id', 'company_id']
    WHEN 'invoice_items' THEN ARRAY['invoice_id']
    WHEN 'alerts' THEN ARRAY['firm_id', 'company_id', 'source_obligation_id', 'source_invoice_id', 'source_certificate_id']
    WHEN 'portal_documents' THEN ARRAY['client_id']
    WHEN 'portal_guides' THEN ARRAY['client_id', 'tax_obligation_id']
    WHEN 'portal_messages' THEN ARRAY['client_id', 'sender_user_id', 'resposta_id']
    WHEN 'hr_departments' THEN ARRAY['firm_id', 'company_id']
    WHEN 'hr_employees' THEN ARRAY['firm_id', 'company_id', 'department_id']
    WHEN 'hr_employee_documents' THEN ARRAY['employee_id']
    WHEN 'hr_vacations' THEN ARRAY['employee_id']
    WHEN 'hr_leaves' THEN ARRAY['employee_id']
    ELSE ARRAY[]::text[]
  END;

  FOREACH v_column IN ARRAY v_columns LOOP
    IF (to_jsonb(NEW) -> v_column) IS DISTINCT FROM (to_jsonb(OLD) -> v_column) THEN
      RAISE EXCEPTION 'Usuário operacional não pode alterar vínculos'
        USING ERRCODE = '42501';
    END IF;
  END LOOP;

  RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION public.guard_portal_guide_update()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF public.app_is_privileged_database_role() THEN
    RETURN NEW;
  END IF;

  IF public.app_current_role() IN ('firm_owner', 'accountant') THEN
    RETURN NEW;
  END IF;

  IF public.app_current_role() = 'company_manager'
     AND (to_jsonb(NEW) - ARRAY['pago', 'paid_at', 'updated_at'])
         IS NOT DISTINCT FROM
         (to_jsonb(OLD) - ARRAY['pago', 'paid_at', 'updated_at'])
     AND NEW.pago IS TRUE
     AND EXISTS (
       SELECT 1 FROM public.clients cl
       WHERE cl.id = OLD.client_id
         AND cl.firm_id = public.app_current_firm_id()
         AND public.app_user_can_manage_company(cl.company_id)
     ) THEN
    NEW.paid_at := now();
    RETURN NEW;
  END IF;

  RAISE EXCEPTION 'Somente equipe autorizada pode alterar estes campos da guia'
    USING ERRCODE = '42501';
END;
$$;
