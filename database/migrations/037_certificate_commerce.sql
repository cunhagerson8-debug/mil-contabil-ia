CREATE TABLE certificate_sale_products (
  code text PRIMARY KEY CHECK (code IN ('e-cpf', 'e-cnpj')),
  price_cents integer CHECK (price_cents > 0)
);
INSERT INTO certificate_sale_products (code) VALUES ('e-cpf'), ('e-cnpj');

CREATE TABLE certificate_sale_partners (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  code text NOT NULL UNIQUE CHECK (code ~ '^[a-z0-9-]{3,40}$'),
  name text NOT NULL,
  firm_id uuid UNIQUE REFERENCES firms(id),
  kind text NOT NULL CHECK (kind IN ('firm', 'independent')),
  active boolean NOT NULL DEFAULT true,
  CHECK ((kind = 'firm') = (firm_id IS NOT NULL))
);

CREATE TABLE certificate_sale_customers (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  email text NOT NULL UNIQUE,
  name text NOT NULL,
  consented_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE certificate_sale_orders (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  request_id uuid NOT NULL UNIQUE,
  access_digest text NOT NULL,
  customer_id uuid NOT NULL REFERENCES certificate_sale_customers(id),
  product text NOT NULL REFERENCES certificate_sale_products(code),
  origin text NOT NULL CHECK (origin IN ('mil_contabil_site', 'mil_contabil_mila')),
  partner_id uuid REFERENCES certificate_sale_partners(id),
  price_cents integer CHECK (price_cents > 0),
  commission_cents integer CHECK (commission_cents >= 0),
  commission_state text NOT NULL DEFAULT 'held' CHECK (commission_state IN ('held', 'void')),
  payment_state text NOT NULL DEFAULT 'awaiting_payment'
    CHECK (payment_state IN ('awaiting_payment', 'paid', 'reversed')),
  issuance_state text NOT NULL DEFAULT 'awaiting_payment'
    CHECK (issuance_state IN ('awaiting_payment', 'ready', 'reserved', 'issued', 'cancelled')),
  provider_protocol text UNIQUE,
  sandbox_checkout_started boolean NOT NULL DEFAULT false,
  sandbox_checkout_url text,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE certificate_sale_payments (
  provider_id text PRIMARY KEY,
  order_id uuid NOT NULL REFERENCES certificate_sale_orders(id),
  amount_cents integer NOT NULL CHECK (amount_cents > 0),
  method text NOT NULL CHECK (method IN ('pix', 'mercado_pago')),
  status text NOT NULL CHECK (status IN ('paid', 'reversed')),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX certificate_sale_payment_per_order ON certificate_sale_payments (order_id);

CREATE TABLE certificate_sale_stock (
  id boolean PRIMARY KEY DEFAULT true CHECK (id),
  total integer NOT NULL CHECK (total >= 0),
  reserved integer NOT NULL DEFAULT 0 CHECK (reserved >= 0),
  consumed integer NOT NULL DEFAULT 0 CHECK (consumed >= 0),
  CHECK (reserved + consumed <= total)
);
INSERT INTO certificate_sale_stock (total) VALUES (10);

CREATE TABLE certificate_sale_audit (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  order_id uuid REFERENCES certificate_sale_orders(id),
  actor_id uuid,
  action text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE certificate_sale_products ENABLE ROW LEVEL SECURITY;
ALTER TABLE certificate_sale_partners ENABLE ROW LEVEL SECURITY;
ALTER TABLE certificate_sale_customers ENABLE ROW LEVEL SECURITY;
ALTER TABLE certificate_sale_orders ENABLE ROW LEVEL SECURITY;
ALTER TABLE certificate_sale_payments ENABLE ROW LEVEL SECURITY;
ALTER TABLE certificate_sale_stock ENABLE ROW LEVEL SECURITY;
ALTER TABLE certificate_sale_audit ENABLE ROW LEVEL SECURITY;

GRANT SELECT, INSERT, UPDATE ON certificate_sale_products, certificate_sale_partners,
  certificate_sale_customers, certificate_sale_orders, certificate_sale_payments,
  certificate_sale_stock TO mil_platform_admin;
GRANT SELECT, INSERT ON certificate_sale_audit TO mil_platform_admin;
GRANT USAGE ON SEQUENCE certificate_sale_audit_id_seq TO mil_platform_admin;

GRANT SELECT (id, firm_id) ON certificate_sale_partners TO mil_app;
GRANT SELECT (id, partner_id, product, origin, payment_state, issuance_state, commission_cents, created_at)
  ON certificate_sale_orders TO mil_app;
CREATE POLICY certificate_sale_partner_own ON certificate_sale_partners FOR SELECT TO mil_app
  USING (firm_id = app_current_firm_id() AND app_current_role() = 'firm_owner');
CREATE POLICY certificate_sale_order_partner ON certificate_sale_orders FOR SELECT TO mil_app
  USING (EXISTS (SELECT 1 FROM certificate_sale_partners p
    WHERE p.id = partner_id AND p.firm_id = app_current_firm_id() AND app_current_role() = 'firm_owner'));
