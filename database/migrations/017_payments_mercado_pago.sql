-- =============================================================================
-- 017_payments_mercado_pago.sql
-- Pagamentos via Mercado Pago: catálogo de certificados digitais (e-CPF/e-CNPJ),
-- pedidos de certificado, transações e log de webhooks.
-- Só adiciona objetos novos; não altera dados existentes.
-- =============================================================================

CREATE TABLE certificate_products (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  code            text NOT NULL UNIQUE,
  kind            text NOT NULL CHECK (kind IN ('e-cpf', 'e-cnpj')),
  name            text NOT NULL,
  description     text,
  price_amount    numeric(10,2) NOT NULL CHECK (price_amount > 0),
  validity_months integer NOT NULL DEFAULT 12 CHECK (validity_months > 0),
  is_active       boolean NOT NULL DEFAULT true,
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now()
);

CREATE TRIGGER trg_certificate_products_updated_at BEFORE UPDATE ON certificate_products
  FOR EACH ROW EXECUTE FUNCTION set_updated_at();

-- Escritórios parceiros que indicam vendas públicas (link ?parceiro=<code>) e,
-- no futuro, recebem comissão. commission_rate é um percentual (0-100).
CREATE TABLE certificate_partners (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  firm_id          uuid NOT NULL UNIQUE REFERENCES firms(id) ON DELETE CASCADE,
  code             text NOT NULL UNIQUE CHECK (code ~ '^[a-z0-9-]{3,40}$'),
  commission_rate  numeric(5,2) NOT NULL DEFAULT 0 CHECK (commission_rate >= 0 AND commission_rate <= 100),
  is_active        boolean NOT NULL DEFAULT true,
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now()
);

CREATE TRIGGER trg_certificate_partners_updated_at BEFORE UPDATE ON certificate_partners
  FOR EACH ROW EXECUTE FUNCTION set_updated_at();

-- Pedido de certificado. origin:
--   'firm'    compra autenticada de um escritório (firm_id preenchido; client_id/company_id opcionais)
--   'public'  compra pública sem conta (firm_id nulo)
--   'partner' compra pública indicada por um escritório parceiro (partner_firm_id preenchido)
CREATE TABLE certificate_orders (
  id                   uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  origin               text NOT NULL CHECK (origin IN ('firm', 'public', 'partner')),
  firm_id              uuid REFERENCES firms(id) ON DELETE SET NULL,
  partner_firm_id      uuid REFERENCES firms(id) ON DELETE SET NULL,
  company_id           uuid REFERENCES companies(id) ON DELETE SET NULL,
  client_id            uuid REFERENCES clients(id) ON DELETE SET NULL,
  product_id           uuid NOT NULL REFERENCES certificate_products(id),
  buyer_user_id        uuid REFERENCES users(id) ON DELETE SET NULL,
  amount               numeric(10,2) NOT NULL CHECK (amount > 0),
  status               text NOT NULL DEFAULT 'pending_payment'
                       CHECK (status IN ('pending_payment', 'paid', 'fulfilled', 'cancelled')),
  -- Dados do titular necessários para a emissão (dados pessoais: acesso restrito).
  customer_type        text NOT NULL CHECK (customer_type IN ('pf', 'pj')),
  customer_name        text NOT NULL,
  customer_document    text NOT NULL,          -- CPF ou CNPJ, só dígitos
  customer_email       text NOT NULL,
  customer_phone       text NOT NULL,
  customer_birth_date  date,                   -- obrigatório para e-CPF
  customer_company_name text,                  -- razão social, para e-CNPJ
  customer_responsible_name text,              -- responsável legal, para e-CNPJ
  customer_responsible_cpf  text,
  customer_address     jsonb,
  accepted_terms_at    timestamptz NOT NULL,
  access_token_hash    text,                   -- SHA-256 do token que permite ao comprador consultar o status
  -- Comissionamento (preparado para uso futuro; snapshot da taxa na criação do pedido).
  commission_rate      numeric(5,2),
  commission_amount    numeric(10,2),
  commission_status    text NOT NULL DEFAULT 'none'
                       CHECK (commission_status IN ('none', 'pending', 'payable', 'paid', 'cancelled')),
  paid_at              timestamptz,
  fulfilled_at         timestamptz,
  fulfillment_note     text,
  created_at           timestamptz NOT NULL DEFAULT now(),
  updated_at           timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT chk_orders_origin_firm CHECK (
    (origin = 'firm' AND firm_id IS NOT NULL AND partner_firm_id IS NULL)
    OR (origin = 'public' AND firm_id IS NULL AND partner_firm_id IS NULL)
    OR (origin = 'partner' AND firm_id IS NULL AND partner_firm_id IS NOT NULL)
  )
);

CREATE INDEX idx_certificate_orders_firm ON certificate_orders(firm_id, created_at DESC);
CREATE INDEX idx_certificate_orders_partner ON certificate_orders(partner_firm_id, created_at DESC);
CREATE INDEX idx_certificate_orders_status ON certificate_orders(status);
CREATE INDEX idx_certificate_orders_origin ON certificate_orders(origin, created_at DESC);

CREATE TRIGGER trg_certificate_orders_updated_at BEFORE UPDATE ON certificate_orders
  FOR EACH ROW EXECUTE FUNCTION set_updated_at();

-- Uma linha por tentativa de pagamento. O id é o external_reference enviado ao Mercado Pago.
CREATE TABLE payments (
  id                    uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  firm_id               uuid REFERENCES firms(id) ON DELETE CASCADE,
  kind                  text NOT NULL CHECK (kind IN ('subscription', 'certificate_order')),
  certificate_order_id  uuid REFERENCES certificate_orders(id),
  platform_invoice_id   uuid REFERENCES platform_invoices(id),
  subscription_id       uuid REFERENCES subscriptions(id),
  plan_id               uuid REFERENCES plans(id),
  amount                numeric(10,2) NOT NULL CHECK (amount > 0),
  currency              text NOT NULL DEFAULT 'BRL',
  status                text NOT NULL DEFAULT 'created'
                        CHECK (status IN ('created', 'pending', 'approved', 'rejected', 'cancelled', 'refunded', 'charged_back')),
  mp_preference_id      text,
  mp_payment_id         text UNIQUE,
  mp_status             text,
  mp_status_detail      text,
  payment_method        text,
  payment_type          text,
  payer_email           text,
  paid_at               timestamptz,
  created_by            uuid REFERENCES users(id) ON DELETE SET NULL,
  raw                   jsonb,
  created_at            timestamptz NOT NULL DEFAULT now(),
  updated_at            timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT chk_payments_target CHECK (
    (kind = 'certificate_order' AND certificate_order_id IS NOT NULL)
    OR (kind = 'subscription' AND firm_id IS NOT NULL AND platform_invoice_id IS NOT NULL AND subscription_id IS NOT NULL AND plan_id IS NOT NULL)
  )
);

CREATE INDEX idx_payments_firm ON payments(firm_id, created_at DESC);
CREATE INDEX idx_payments_status ON payments(status);

CREATE TRIGGER trg_payments_updated_at BEFORE UPDATE ON payments
  FOR EACH ROW EXECUTE FUNCTION set_updated_at();

-- Log de notificações recebidas (auditoria; idempotência real está no estado de payments).
CREATE TABLE payment_webhook_events (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  mp_payment_id    text,
  request_id       text,
  topic            text,
  signature_valid  boolean NOT NULL,
  outcome          text NOT NULL,
  detail           text,
  received_at      timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX idx_payment_webhook_events_payment ON payment_webhook_events(mp_payment_id);

-- RLS: leitura isolada por escritório. Escrita é feita pelo servidor (conexão
-- privilegiada), com firm_id sempre derivado do token e nunca do corpo da requisição.
ALTER TABLE certificate_products ENABLE ROW LEVEL SECURITY;
ALTER TABLE certificate_orders ENABLE ROW LEVEL SECURITY;
ALTER TABLE certificate_partners ENABLE ROW LEVEL SECURITY;
ALTER TABLE payments ENABLE ROW LEVEL SECURITY;
ALTER TABLE payment_webhook_events ENABLE ROW LEVEL SECURITY;

CREATE POLICY certificate_products_select_active ON certificate_products
  FOR SELECT USING (is_active = true);

-- Escritório vê os pedidos que fez (firm_id) e as vendas que indicou (partner_firm_id).
-- Vendas públicas sem parceiro (firm_id e partner_firm_id nulos) só o platform_admin vê.
CREATE POLICY certificate_orders_select_firm ON certificate_orders
  FOR SELECT USING (
    app_current_role() IN ('firm_owner', 'accountant')
    AND (firm_id = app_current_firm_id() OR partner_firm_id = app_current_firm_id())
  );

CREATE POLICY certificate_partners_select_own ON certificate_partners
  FOR SELECT USING (firm_id = app_current_firm_id() AND app_current_role() = 'firm_owner');

CREATE POLICY payments_select_firm ON payments
  FOR SELECT USING (
    firm_id = app_current_firm_id() AND app_current_role() IN ('firm_owner', 'accountant')
  );
-- payment_webhook_events: sem policy = inacessível ao role de aplicação comum.

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'mil_app') THEN
    GRANT SELECT ON certificate_products, certificate_orders, certificate_partners, payments TO mil_app;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'mil_platform_admin') THEN
    GRANT ALL ON certificate_products, certificate_orders, certificate_partners, payments, payment_webhook_events TO mil_platform_admin;
  END IF;
END $$;

-- Catálogo inicial (preços editáveis pelo platform_admin via API).
INSERT INTO certificate_products (code, kind, name, description, price_amount, validity_months) VALUES
  ('ecpf-a1',  'e-cpf',  'Certificado Digital e-CPF A1',  'Pessoa física, validade de 12 meses.',  150.00, 12),
  ('ecnpj-a1', 'e-cnpj', 'Certificado Digital e-CNPJ A1', 'Pessoa jurídica, validade de 12 meses.', 250.00, 12)
ON CONFLICT (code) DO NOTHING;
