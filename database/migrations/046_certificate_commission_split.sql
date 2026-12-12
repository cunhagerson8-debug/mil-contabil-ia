-- Preserve legacy sales and apply the approved policy to new registrations.
ALTER TABLE commercial_team_sales
  ADD COLUMN fixed_certificate_commission boolean NOT NULL DEFAULT false,
  ADD COLUMN commission_leader_id uuid,
  ADD CONSTRAINT commercial_sale_commission_leader_firm
    FOREIGN KEY (commission_leader_id,firm_id) REFERENCES commercial_lead_sellers(user_id,firm_id),
  ADD CONSTRAINT commercial_sale_commission_leader_valid
    CHECK (commission_leader_id IS NULL OR
      (fixed_certificate_commission AND team_id IS NOT NULL AND commission_leader_id<>seller_id));

ALTER TABLE commercial_team_commissions
  ALTER COLUMN rule_id DROP NOT NULL,
  ADD COLUMN leader_amount_cents integer NOT NULL DEFAULT 0 CHECK (leader_amount_cents IN (0,1500));

ALTER TABLE commercial_team_sales ALTER COLUMN fixed_certificate_commission SET DEFAULT true;

CREATE OR REPLACE FUNCTION app_private.sync_commercial_team_commission() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE
  sale public.commercial_team_sales%ROWTYPE;
  order_state public.certificate_sale_orders%ROWTYPE;
  rule public.commercial_commission_rules%ROWTYPE;
  amount integer;
  leader_amount integer := 0;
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
      SELECT sale.id,'reversal',-(c.amount_cents+c.leader_amount_cents) FROM public.commercial_team_commissions c WHERE c.sale_id=sale.id;
    ELSIF OLD.payment_state='reversed' AND order_state.payment_state='paid' THEN
      INSERT INTO public.commercial_financial_events(sale_id,kind,amount_cents)
      SELECT sale.id,'reinstatement',(c.amount_cents+c.leader_amount_cents) FROM public.commercial_team_commissions c WHERE c.sale_id=sale.id;
    END IF;
  END IF;
  IF order_state.payment_state <> 'paid' OR order_state.issuance_state <> 'issued' THEN
    RETURN NEW;
  END IF;
  IF sale.fixed_certificate_commission THEN
    IF sale.commission_leader_id IS NULL THEN
      amount := 5000;
    ELSE
      amount := 3500;
      leader_amount := 1500;
    END IF;
  ELSE
    SELECT * INTO rule FROM public.commercial_commission_rules WHERE id=sale.rule_id;
    amount := coalesce(rule.fixed_cents, round(sale.amount_cents::numeric * rule.rate_basis_points / 10000)::int);
  END IF;
  IF amount > 0 THEN
    INSERT INTO public.commercial_team_commissions(sale_id,rule_id,amount_cents,leader_amount_cents)
    VALUES(sale.id,sale.rule_id,amount,leader_amount) ON CONFLICT DO NOTHING
    RETURNING amount_cents+leader_amount_cents INTO generated;
    IF generated IS NOT NULL THEN
      INSERT INTO public.commercial_financial_events(sale_id,kind,amount_cents) VALUES(sale.id,'generated',generated);
    END IF;
  END IF;
  RETURN NEW;
END;
$$;
