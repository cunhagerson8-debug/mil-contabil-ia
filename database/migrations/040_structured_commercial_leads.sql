-- Preserve legacy contact rows and allow distinct opportunities for the same contact.
CREATE TABLE commercial_lead_sellers (
  user_id uuid PRIMARY KEY REFERENCES users(id),
  firm_id uuid NOT NULL REFERENCES firms(id),
  active boolean NOT NULL DEFAULT true
);

ALTER TABLE commercial_leads
  DROP CONSTRAINT uq_commercial_leads_whatsapp,
  DROP CONSTRAINT chk_commercial_leads_status,
  ADD CONSTRAINT chk_commercial_leads_status CHECK (
    status IN ('new', 'waiting', 'contacting', 'qualified', 'negotiating', 'proposal_sent', 'converted', 'closed', 'lost')
  ),
  ADD COLUMN intent text NOT NULL DEFAULT 'other' CHECK (
    intent IN ('certificate_issue', 'certificate_renewal', 'subscription', 'demo', 'commercial_contact', 'other')
  ),
  ADD COLUMN product text CHECK (product IN ('e-cpf', 'e-cnpj', 'mil_contabil_ia')),
  ADD COLUMN origin text NOT NULL DEFAULT 'other' CHECK (
    origin IN ('institutional_site', 'certificates_page', 'mila', 'campaign', 'manual', 'other')
  ),
  ADD COLUMN request_id uuid,
  ADD COLUMN submission_key text UNIQUE,
  ADD COLUMN seller_id uuid REFERENCES commercial_lead_sellers(user_id),
  ADD COLUMN seller_firm_id uuid REFERENCES firms(id),
  ADD CONSTRAINT commercial_lead_seller_pair CHECK ((seller_id IS NULL) = (seller_firm_id IS NULL));

UPDATE commercial_leads
SET intent = 'subscription', product = 'mil_contabil_ia'
WHERE service_interest = 'software_subscription';

CREATE UNIQUE INDEX commercial_leads_request ON commercial_leads (request_id, whatsapp_e164);
CREATE INDEX commercial_leads_contact ON commercial_leads (whatsapp_e164, created_at DESC);
CREATE INDEX commercial_leads_queue ON commercial_leads (seller_id, created_at DESC);
CREATE INDEX commercial_leads_classification ON commercial_leads (intent, origin, product, created_at DESC);

-- Record retries even when a fresh submission was suppressed as an identical repeat.
CREATE TABLE commercial_lead_receipts (
  key text PRIMARY KEY,
  created_at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE commercial_lead_receipts ENABLE ROW LEVEL SECURITY;
CREATE POLICY commercial_lead_receipts_insert ON commercial_lead_receipts FOR INSERT TO mil_app WITH CHECK (true);
GRANT INSERT (key) ON commercial_lead_receipts TO mil_app, mil_platform_admin;

CREATE TABLE commercial_lead_events (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  lead_id uuid NOT NULL REFERENCES commercial_leads(id),
  actor_id uuid,
  kind text NOT NULL CHECK (kind IN ('assigned', 'status', 'contact')),
  previous_value text,
  next_value text,
  note text CHECK (length(note) BETWEEN 1 AND 500),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX commercial_lead_events_timeline ON commercial_lead_events (lead_id, created_at, id);

ALTER TABLE commercial_lead_sellers ENABLE ROW LEVEL SECURITY;
ALTER TABLE commercial_lead_sellers FORCE ROW LEVEL SECURITY;
ALTER TABLE commercial_lead_events ENABLE ROW LEVEL SECURITY;

CREATE POLICY commercial_seller_self ON commercial_lead_sellers FOR SELECT TO mil_app
USING (active AND user_id = app_current_user_id() AND firm_id = app_current_firm_id());

DROP POLICY commercial_leads_public_insert ON commercial_leads;
CREATE POLICY commercial_leads_public_insert ON commercial_leads FOR INSERT TO mil_app
WITH CHECK (
  app_current_user_id() IS NULL AND seller_id IS NULL AND seller_firm_id IS NULL
  AND origin <> 'manual' AND consented_at IS NOT NULL AND consent_version <> ''
);
CREATE POLICY commercial_leads_seller_insert ON commercial_leads FOR INSERT TO mil_app
WITH CHECK (
  origin = 'manual' AND seller_id = app_current_user_id() AND seller_firm_id = app_current_firm_id()
  AND EXISTS (SELECT 1 FROM commercial_lead_sellers s WHERE s.user_id = seller_id AND s.firm_id = seller_firm_id)
);
CREATE POLICY commercial_leads_seller_select ON commercial_leads FOR SELECT TO mil_app
USING (
  seller_id = app_current_user_id() AND seller_firm_id = app_current_firm_id()
  AND EXISTS (SELECT 1 FROM commercial_lead_sellers s WHERE s.user_id = seller_id AND s.firm_id = seller_firm_id)
);
CREATE POLICY commercial_lead_events_seller_select ON commercial_lead_events FOR SELECT TO mil_app
USING (EXISTS (SELECT 1 FROM commercial_leads l WHERE l.id = lead_id));

GRANT SELECT ON commercial_lead_sellers, commercial_leads, commercial_lead_events TO mil_app;
GRANT INSERT (intent, product, origin, request_id, submission_key, seller_id, seller_firm_id) ON commercial_leads TO mil_app;
GRANT INSERT ON commercial_leads TO mil_platform_admin;
GRANT SELECT, INSERT, UPDATE ON commercial_lead_sellers TO mil_platform_admin;
GRANT SELECT, INSERT ON commercial_lead_events TO mil_platform_admin;

CREATE FUNCTION app_private.log_commercial_lead_change() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  old_seller uuid;
BEGIN
  IF TG_OP = 'UPDATE' THEN
    old_seller := OLD.seller_id;
    IF NEW.status IS DISTINCT FROM OLD.status THEN
      INSERT INTO public.commercial_lead_events(lead_id, actor_id, kind, previous_value, next_value)
      VALUES (NEW.id, NEW.updated_by, 'status', OLD.status, NEW.status);
    END IF;
  END IF;
  IF NEW.seller_id IS DISTINCT FROM old_seller THEN
    INSERT INTO public.commercial_lead_events(lead_id, actor_id, kind, previous_value, next_value)
    VALUES (NEW.id, coalesce(NEW.updated_by, NEW.seller_id), 'assigned', old_seller::text, NEW.seller_id::text);
  END IF;
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION app_private.log_commercial_lead_change() FROM PUBLIC;
CREATE TRIGGER log_commercial_lead_change AFTER INSERT OR UPDATE ON commercial_leads
FOR EACH ROW EXECUTE FUNCTION app_private.log_commercial_lead_change();
