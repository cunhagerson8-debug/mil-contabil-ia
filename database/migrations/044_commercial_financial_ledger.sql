CREATE TABLE commercial_commission_rules (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  seller_id uuid NOT NULL REFERENCES commercial_lead_sellers(user_id),
  product text NOT NULL CHECK (product IN ('e-cpf','e-cnpj','mil_contabil_ia')),
  fixed_cents integer CHECK (fixed_cents BETWEEN 1 AND 100000000),
  rate_basis_points integer CHECK (rate_basis_points BETWEEN 1 AND 10000),
  recurring boolean NOT NULL DEFAULT false,
  enabled boolean NOT NULL,
  actor_id uuid NOT NULL REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  CHECK ((fixed_cents IS NULL) <> (rate_basis_points IS NULL)),
  CHECK (product = 'mil_contabil_ia' OR NOT recurring),
  CHECK (product <> 'mil_contabil_ia' OR rate_basis_points IS NOT NULL)
);
CREATE INDEX commercial_rules_latest ON commercial_commission_rules(seller_id,product,created_at DESC);
CREATE TABLE commercial_team_sales (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  lead_id uuid NOT NULL REFERENCES commercial_leads(id),
  order_id uuid NOT NULL UNIQUE REFERENCES certificate_sale_orders(id),
  seller_id uuid NOT NULL,
  firm_id uuid NOT NULL,
  team_id uuid,
  product text NOT NULL CHECK (product IN ('e-cpf','e-cnpj')),
  amount_cents integer NOT NULL CHECK (amount_cents > 0),
  rule_id uuid REFERENCES commercial_commission_rules(id),
  actor_id uuid NOT NULL REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY(seller_id,firm_id) REFERENCES commercial_lead_sellers(user_id,firm_id),
  FOREIGN KEY(team_id,firm_id) REFERENCES commercial_teams(id,firm_id)
);
CREATE TABLE commercial_team_commissions (
  sale_id uuid PRIMARY KEY REFERENCES commercial_team_sales(id),
  rule_id uuid NOT NULL REFERENCES commercial_commission_rules(id),
  amount_cents integer NOT NULL CHECK (amount_cents > 0),
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','approved','paid')),
  created_at timestamptz NOT NULL DEFAULT now(),
  approved_at timestamptz,
  approved_by uuid REFERENCES users(id),
  settled_at timestamptz,
  settled_by uuid REFERENCES users(id),
  settlement_reference text
);
CREATE TABLE commercial_financial_events (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  sale_id uuid NOT NULL REFERENCES commercial_team_sales(id),
  kind text NOT NULL CHECK (kind IN ('sale_registered','manual_payment_verified','manual_payment_reversed','payment_confirmed','issued','generated','approved','settled','reversal','reinstatement')),
  actor_id uuid REFERENCES users(id),
  reference text,
  amount_cents integer,
  occurred_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX commercial_financial_timeline ON commercial_financial_events(sale_id,occurred_at,id);

ALTER TABLE commercial_commission_rules ENABLE ROW LEVEL SECURITY;
ALTER TABLE commercial_team_sales ENABLE ROW LEVEL SECURITY;
ALTER TABLE commercial_team_commissions ENABLE ROW LEVEL SECURITY;
ALTER TABLE commercial_financial_events ENABLE ROW LEVEL SECURITY;
CREATE POLICY commercial_sale_own ON commercial_team_sales FOR SELECT TO mil_app
USING (seller_id=public.app_current_user_id() AND firm_id=public.app_current_firm_id());
CREATE POLICY commercial_team_commission_own ON commercial_team_commissions FOR SELECT TO mil_app
USING (EXISTS(SELECT 1 FROM commercial_team_sales s WHERE s.id=sale_id));
GRANT SELECT ON commercial_team_sales TO mil_app;
GRANT SELECT (sale_id,amount_cents,status,created_at,approved_at,settled_at) ON commercial_team_commissions TO mil_app;
GRANT SELECT, INSERT ON commercial_commission_rules,commercial_team_sales,commercial_financial_events TO mil_platform_admin;
GRANT SELECT, UPDATE ON commercial_team_commissions TO mil_platform_admin;
GRANT USAGE ON SEQUENCE commercial_financial_events_id_seq TO mil_platform_admin;

CREATE FUNCTION app_private.sync_commercial_team_commission() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE
  sale public.commercial_team_sales%ROWTYPE;
  order_state public.certificate_sale_orders%ROWTYPE;
  rule public.commercial_commission_rules%ROWTYPE;
  amount integer;
  generated integer;
BEGIN
  IF TG_TABLE_NAME = 'certificate_sale_orders' THEN
    SELECT * INTO sale FROM public.commercial_team_sales WHERE order_id=NEW.id;
    order_state := NEW;
  ELSE
    sale := NEW;
    SELECT * INTO order_state FROM public.certificate_sale_orders WHERE id=sale.order_id;
  END IF;
  IF sale.id IS NULL THEN RETURN NEW; END IF;
  IF TG_TABLE_NAME = 'certificate_sale_orders' THEN
    IF order_state.payment_state='paid' AND OLD.payment_state <> 'paid' THEN
      INSERT INTO public.commercial_financial_events(sale_id,kind,amount_cents)
      VALUES(sale.id,'payment_confirmed',sale.amount_cents);
    END IF;
    IF order_state.issuance_state='issued' AND OLD.issuance_state <> 'issued' THEN
      INSERT INTO public.commercial_financial_events(sale_id,kind) VALUES(sale.id,'issued');
    END IF;
    IF order_state.payment_state='reversed' AND OLD.payment_state <> 'reversed' THEN
      INSERT INTO public.commercial_financial_events(sale_id,kind,amount_cents)
      SELECT sale.id,'reversal',-c.amount_cents FROM public.commercial_team_commissions c WHERE c.sale_id=sale.id;
    ELSIF OLD.payment_state='reversed' AND order_state.payment_state='paid' THEN
      INSERT INTO public.commercial_financial_events(sale_id,kind,amount_cents)
      SELECT sale.id,'reinstatement',c.amount_cents FROM public.commercial_team_commissions c WHERE c.sale_id=sale.id;
    END IF;
  END IF;
  IF order_state.payment_state <> 'paid' OR order_state.issuance_state <> 'issued' OR sale.rule_id IS NULL THEN
    RETURN NEW;
  END IF;
  SELECT * INTO rule FROM public.commercial_commission_rules WHERE id=sale.rule_id;
  amount := coalesce(rule.fixed_cents, round(sale.amount_cents::numeric * rule.rate_basis_points / 10000)::int);
  IF amount > 0 THEN
    INSERT INTO public.commercial_team_commissions(sale_id,rule_id,amount_cents)
    VALUES(sale.id,rule.id,amount) ON CONFLICT DO NOTHING RETURNING amount_cents INTO generated;
    IF generated IS NOT NULL THEN
      INSERT INTO public.commercial_financial_events(sale_id,kind,amount_cents) VALUES(sale.id,'generated',generated);
    END IF;
  END IF;
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION app_private.sync_commercial_team_commission() FROM PUBLIC;
CREATE TRIGGER commercial_commission_on_order AFTER UPDATE OF payment_state,issuance_state ON certificate_sale_orders
FOR EACH ROW EXECUTE FUNCTION app_private.sync_commercial_team_commission();
CREATE TRIGGER commercial_commission_on_sale AFTER INSERT ON commercial_team_sales
FOR EACH ROW EXECUTE FUNCTION app_private.sync_commercial_team_commission();
