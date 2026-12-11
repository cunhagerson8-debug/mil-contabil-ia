CREATE OR REPLACE FUNCTION app_private.verified_rls_context()
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_token text;
  v_payload_part text;
  v_signature_part text;
  v_payload jsonb;
  v_secret bytea;
  v_expected_signature bytea;
  v_received_signature bytea;
  v_signature_difference integer := 0;
  v_signature_byte integer;
  v_expiry bigint;
  v_now bigint;
BEGIN
  v_token := pg_catalog.current_setting('app.rls_context_token', true);
  IF v_token IS NULL OR length(v_token) > 2048 THEN
    RETURN NULL;
  END IF;

  v_payload_part := split_part(v_token, '.', 1);
  v_signature_part := split_part(v_token, '.', 2);
  IF v_payload_part = ''
     OR v_signature_part !~ '^[0-9a-f]{64}$'
     OR split_part(v_token, '.', 3) <> '' THEN
    RETURN NULL;
  END IF;

  SELECT secret
  INTO v_secret
  FROM app_private.rls_context_secrets
  WHERE singleton = true;

  IF v_secret IS NULL THEN
    RETURN NULL;
  END IF;

  v_expected_signature := public.hmac(convert_to(v_payload_part, 'UTF8'), v_secret, 'sha256');
  v_received_signature := decode(v_signature_part, 'hex');
  FOR v_signature_byte IN 0..31 LOOP
    v_signature_difference := v_signature_difference
      | (get_byte(v_expected_signature, v_signature_byte) # get_byte(v_received_signature, v_signature_byte));
  END LOOP;
  IF v_signature_difference <> 0 THEN
    RETURN NULL;
  END IF;

  v_payload := convert_from(decode(v_payload_part, 'base64'), 'UTF8')::jsonb;
  IF jsonb_typeof(v_payload) <> 'object'
     OR NOT (v_payload ?& ARRAY[
       'v', 'userId', 'firmId', 'role', 'expiresAt', 'backendPid',
       'transactionId', 'databaseName', 'sessionUser'
     ])
     OR v_payload ->> 'v' <> '1'
     OR v_payload ->> 'userId' !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$'
     OR v_payload ->> 'firmId' !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$'
     OR v_payload ->> 'role' NOT IN ('firm_owner', 'accountant', 'company_manager', 'company_user', 'commercial_seller')
     OR v_payload ->> 'backendPid' <> pg_backend_pid()::text
     OR v_payload ->> 'transactionId' <> txid_current()::text
     OR v_payload ->> 'databaseName' <> current_database()
     OR v_payload ->> 'sessionUser' <> session_user THEN
    RETURN NULL;
  END IF;

  IF v_payload ->> 'expiresAt' !~ '^[0-9]+$' THEN
    RETURN NULL;
  END IF;
  v_expiry := (v_payload ->> 'expiresAt')::bigint;
  v_now := extract(epoch FROM statement_timestamp())::bigint;
  IF v_expiry <= v_now OR v_expiry > v_now + 1200 THEN
    RETURN NULL;
  END IF;

  RETURN jsonb_build_object(
    'user_id', v_payload ->> 'userId',
    'firm_id', v_payload ->> 'firmId',
    'role', v_payload ->> 'role'
  );
EXCEPTION
  WHEN data_exception THEN
    RETURN NULL;
END;
$$;

-- Accounts and lead memberships are opt-in. Existing users retain their roles.
ALTER TABLE commercial_lead_sellers
  ADD COLUMN admin_notes text CHECK (length(admin_notes) <= 1000),
  ADD COLUMN created_at timestamptz NOT NULL DEFAULT now();

REVOKE SELECT ON commercial_lead_sellers FROM mil_app;
GRANT SELECT (user_id, firm_id, active, created_at) ON commercial_lead_sellers TO mil_app;

CREATE TABLE commercial_seller_events (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  seller_id uuid NOT NULL REFERENCES commercial_lead_sellers(user_id),
  actor_id uuid NOT NULL,
  action text NOT NULL CHECK (action IN ('created', 'blocked', 'reactivated', 'invited')),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX commercial_seller_events_by_seller ON commercial_seller_events (seller_id, created_at DESC);
ALTER TABLE commercial_seller_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE commercial_seller_events FORCE ROW LEVEL SECURITY;
GRANT SELECT, INSERT ON commercial_seller_events TO mil_platform_admin;

-- Exclude commercial sessions from existing tenant policies, including policies
-- that look only at firm_id. Lead policies still require the seller's own ID.
DO $$
DECLARE
  target record;
BEGIN
  FOR target IN
    SELECT n.nspname, c.relname FROM pg_catalog.pg_class c
    JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public' AND c.relrowsecurity
      AND c.relname NOT IN ('commercial_leads', 'commercial_lead_sellers', 'commercial_lead_events', 'commercial_lead_receipts')
  LOOP
    EXECUTE format(
      'CREATE POLICY deny_commercial_seller ON %I.%I AS RESTRICTIVE FOR ALL TO mil_app
       USING (public.app_current_role() IS DISTINCT FROM ''commercial_seller'')
       WITH CHECK (public.app_current_role() IS DISTINCT FROM ''commercial_seller'')',
      target.nspname, target.relname);
  END LOOP;
END;
$$;

CREATE POLICY commercial_lead_seller_contact ON commercial_lead_events FOR INSERT TO mil_app
WITH CHECK (
  kind = 'contact' AND actor_id = app_current_user_id()
  AND previous_value IS NULL AND next_value IS NULL AND note IS NOT NULL
  AND EXISTS (SELECT 1 FROM commercial_leads l WHERE l.id = lead_id)
);
CREATE POLICY commercial_contacts_own_actor
ON commercial_lead_events AS RESTRICTIVE FOR SELECT TO mil_app
USING (public.app_current_role() IS DISTINCT FROM 'commercial_seller'
  OR (kind = 'contact' AND actor_id = public.app_current_user_id()));

GRANT INSERT (lead_id, actor_id, kind, note) ON commercial_lead_events TO mil_app;

CREATE FUNCTION app_private.touch_commercial_lead_contact() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF NEW.kind = 'contact' THEN
    UPDATE public.commercial_leads
    SET last_contacted_at = NEW.created_at, updated_at = NEW.created_at
    WHERE id = NEW.lead_id
      AND (session_user <> 'mil_app_login' OR seller_id = NEW.actor_id);
    IF NOT FOUND THEN
      RAISE insufficient_privilege USING MESSAGE = 'Commercial lead assignment changed';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION app_private.touch_commercial_lead_contact() FROM PUBLIC;
CREATE TRIGGER touch_commercial_lead_contact AFTER INSERT ON commercial_lead_events
FOR EACH ROW EXECUTE FUNCTION app_private.touch_commercial_lead_contact();

-- The general tenant user-management routes cannot administer commercial accounts.
CREATE POLICY commercial_users_managed_by_platform ON users AS RESTRICTIVE FOR ALL TO mil_app
USING (role <> 'commercial_seller') WITH CHECK (role <> 'commercial_seller');

-- Existing accounting users may share emails between offices. A commercial
-- identity uses the same login entry point and must be unambiguous.
CREATE FUNCTION app_private.check_commercial_login_email() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF NEW.deleted_at IS NOT NULL THEN RETURN NEW; END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended(lower(NEW.email::text), 42));
  IF EXISTS (
    SELECT 1 FROM public.users u WHERE u.deleted_at IS NULL AND u.id <> NEW.id
    AND u.email = NEW.email
    AND (NEW.role = 'commercial_seller' OR u.role = 'commercial_seller')
  ) THEN
    RAISE unique_violation USING MESSAGE = 'Commercial login email must be unique';
  END IF;
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION app_private.check_commercial_login_email() FROM PUBLIC;
CREATE TRIGGER check_commercial_login_email BEFORE INSERT OR UPDATE OF email, role, deleted_at ON users
FOR EACH ROW EXECUTE FUNCTION app_private.check_commercial_login_email();
