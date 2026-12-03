
-- ============================================================
-- 024_company_billing.sql
-- Faturamento das empresas clientes da MIL Contábil IA
-- Separado do faturamento dos escritórios (migration 009)
-- ============================================================

-- ------------------------------------------------------------
-- Assinaturas das empresas clientes
-- ------------------------------------------------------------

-- A duração só passa a existir após configuração explícita pelo administrador.
CREATE TABLE company_billing_settings (
    singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
    trial_duration_days integer NOT NULL CHECK (trial_duration_days > 0),
    updated_by uuid REFERENCES users(id) ON DELETE SET NULL,
    updated_at timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE company_billing_settings
    ENABLE ROW LEVEL SECURITY;

REVOKE ALL PRIVILEGES ON TABLE company_billing_settings FROM PUBLIC, mil_app;
GRANT ALL ON TABLE company_billing_settings TO mil_platform_admin;

-- A chave composta permite que toda referência de billing valide também
-- que a empresa pertence ao escritório informado.
ALTER TABLE companies
    ADD CONSTRAINT uq_companies_id_firm
    UNIQUE (id, firm_id);

CREATE TABLE company_subscriptions (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),

    firm_id uuid NOT NULL
        REFERENCES firms(id) ON DELETE RESTRICT,

    company_id uuid NOT NULL,

    plan_code text NOT NULL
        CHECK (plan_code IN (
            'essential',
            'professional',
            'enterprise'
        )),

    status text NOT NULL DEFAULT 'pending'
        CHECK (status IN (
            'pending',
            'trialing',
            'active',
            'past_due',
            'paused',
            'cancelled',
            'expired'
        )),

    employee_count integer NOT NULL DEFAULT 0
        CHECK (employee_count >= 0),

    amount_cents integer NOT NULL
        CHECK (amount_cents >= 0),

    currency char(3) NOT NULL DEFAULT 'BRL',

    payment_provider text NOT NULL DEFAULT 'mercadopago',

    external_preapproval_id text UNIQUE,

    external_customer_id text,

    trial_started_at timestamptz,
    trial_ends_at timestamptz,

    current_period_start timestamptz,
    current_period_end timestamptz,

    pending_plan_code text
        CHECK (pending_plan_code IN ('essential', 'professional', 'enterprise')),
    pending_employee_count integer
        CHECK (pending_employee_count IS NULL OR pending_employee_count >= 0),
    pending_amount_cents integer
        CHECK (pending_amount_cents IS NULL OR pending_amount_cents >= 0),
    plan_change_effective_at timestamptz,

    renewal_employee_count integer
        CHECK (renewal_employee_count IS NULL OR renewal_employee_count >= 0),
    renewal_amount_cents integer
        CHECK (renewal_amount_cents IS NULL OR renewal_amount_cents >= 0),
    renewal_prepared_at timestamptz,

    cancel_at_period_end boolean NOT NULL DEFAULT false,
    cancelled_at timestamptz,

    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),

    CONSTRAINT uq_company_subscriptions_identity
        UNIQUE (id, firm_id, company_id),

    CONSTRAINT fk_company_subscriptions_company_firm
        FOREIGN KEY (company_id, firm_id)
        REFERENCES companies(id, firm_id)
        ON DELETE RESTRICT,

    CONSTRAINT chk_company_subscription_trial_dates
        CHECK (
            (trial_started_at IS NULL AND trial_ends_at IS NULL)
            OR (
                trial_started_at IS NOT NULL
                AND trial_ends_at IS NOT NULL
                AND trial_ends_at > trial_started_at
            )
        ),

    CONSTRAINT chk_company_subscription_trialing_dates
        CHECK (
            status <> 'trialing'
            OR (trial_started_at IS NOT NULL AND trial_ends_at IS NOT NULL)
        ),

    CONSTRAINT chk_company_subscription_pending_plan
        CHECK (
            (
                pending_plan_code IS NULL
                AND pending_employee_count IS NULL
                AND pending_amount_cents IS NULL
                AND plan_change_effective_at IS NULL
            )
            OR (
                pending_plan_code IS NOT NULL
                AND pending_employee_count IS NOT NULL
                AND pending_amount_cents IS NOT NULL
                AND plan_change_effective_at IS NOT NULL
            )
        )
);

CREATE INDEX idx_company_subscriptions_firm
    ON company_subscriptions(firm_id);

CREATE INDEX idx_company_subscriptions_company
    ON company_subscriptions(company_id);

CREATE INDEX idx_company_subscriptions_status
    ON company_subscriptions(status);

CREATE UNIQUE INDEX uq_company_subscription_active
    ON company_subscriptions(company_id)
    WHERE status IN (
        'pending',
        'trialing',
        'active',
        'past_due',
        'paused'
    );

CREATE UNIQUE INDEX uq_company_subscription_single_trial
    ON company_subscriptions(company_id)
    WHERE trial_started_at IS NOT NULL;

CREATE TRIGGER trg_company_subscriptions_updated_at
BEFORE UPDATE ON company_subscriptions
FOR EACH ROW EXECUTE FUNCTION set_updated_at();

CREATE TABLE company_subscription_history (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    firm_id uuid NOT NULL,
    company_id uuid NOT NULL,
    subscription_id uuid NOT NULL,
    actor_user_id uuid REFERENCES users(id) ON DELETE SET NULL,

    event_type text NOT NULL
        CHECK (event_type IN (
            'subscription_created',
            'trial_started',
            'plan_change_scheduled',
            'renewal_prepared',
            'commercial_review_required',
            'cancellation_scheduled',
            'cancelled',
            'trial_expired'
        )),

    previous_plan_code text
        CHECK (
            previous_plan_code IS NULL
            OR previous_plan_code IN ('essential', 'professional', 'enterprise')
        ),
    new_plan_code text NOT NULL
        CHECK (new_plan_code IN ('essential', 'professional', 'enterprise')),
    previous_status text,
    new_status text NOT NULL
        CHECK (new_status IN (
            'pending', 'trialing', 'active', 'past_due',
            'paused', 'cancelled', 'expired'
        )),
    employee_count integer NOT NULL CHECK (employee_count >= 0),
    amount_cents integer CHECK (amount_cents IS NULL OR amount_cents >= 0),
    effective_at timestamptz,
    metadata jsonb NOT NULL DEFAULT '{}'::jsonb,
    created_at timestamptz NOT NULL DEFAULT now(),

    CONSTRAINT fk_company_subscription_history_company_firm
        FOREIGN KEY (company_id, firm_id)
        REFERENCES companies(id, firm_id)
        ON DELETE RESTRICT,

    CONSTRAINT fk_company_subscription_history_subscription
        FOREIGN KEY (subscription_id, firm_id, company_id)
        REFERENCES company_subscriptions(id, firm_id, company_id)
        ON DELETE RESTRICT
);

CREATE INDEX idx_company_subscription_history_timeline
    ON company_subscription_history(company_id, created_at DESC);


-- ------------------------------------------------------------
-- Histórico de pagamentos e notificações
-- ------------------------------------------------------------

CREATE TABLE company_billing_events (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),

    firm_id uuid NOT NULL
        REFERENCES firms(id) ON DELETE RESTRICT,

    company_id uuid NOT NULL,

    subscription_id uuid NOT NULL,

    payment_provider text NOT NULL DEFAULT 'mercadopago',

    provider_event_id text NOT NULL,

    provider_payment_id text,

    event_type text NOT NULL,

    payment_status text,

    amount_cents integer
        CHECK (amount_cents IS NULL OR amount_cents >= 0),

    currency char(3) NOT NULL DEFAULT 'BRL',

    processed_at timestamptz,

    processing_error text,

    metadata jsonb NOT NULL DEFAULT '{}'::jsonb,

    created_at timestamptz NOT NULL DEFAULT now(),

    CONSTRAINT uq_company_billing_provider_event
        UNIQUE (payment_provider, provider_event_id),

    CONSTRAINT fk_company_billing_events_company_firm
        FOREIGN KEY (company_id, firm_id)
        REFERENCES companies(id, firm_id)
        ON DELETE RESTRICT,

    CONSTRAINT fk_company_billing_events_subscription_identity
        FOREIGN KEY (subscription_id, firm_id, company_id)
        REFERENCES company_subscriptions(id, firm_id, company_id)
        ON DELETE RESTRICT
);

CREATE INDEX idx_company_billing_events_firm
    ON company_billing_events(firm_id);

CREATE INDEX idx_company_billing_events_company
    ON company_billing_events(company_id);

CREATE INDEX idx_company_billing_events_subscription
    ON company_billing_events(subscription_id);

CREATE INDEX idx_company_billing_events_payment
    ON company_billing_events(provider_payment_id);


-- ------------------------------------------------------------
-- Segurança RLS
-- ------------------------------------------------------------

ALTER TABLE company_subscriptions
    ENABLE ROW LEVEL SECURITY;

ALTER TABLE company_billing_events
    ENABLE ROW LEVEL SECURITY;

ALTER TABLE company_subscription_history
    ENABLE ROW LEVEL SECURITY;


CREATE POLICY company_subscriptions_select_scoped
ON company_subscriptions
FOR SELECT
TO mil_app
USING (
    firm_id = app_current_firm_id()
    AND app_current_role() IN ('firm_owner', 'accountant')
    AND EXISTS (
        SELECT 1
        FROM companies c
        WHERE c.id = company_subscriptions.company_id
          AND c.firm_id = company_subscriptions.firm_id
          AND app_user_can_access_company(c.id)
    )
);

CREATE POLICY company_billing_events_select_scoped
ON company_billing_events
FOR SELECT
TO mil_app
USING (
    firm_id = app_current_firm_id()
    AND app_current_role() IN ('firm_owner', 'accountant')
    AND EXISTS (
        SELECT 1
        FROM companies c
        WHERE c.id = company_billing_events.company_id
          AND c.firm_id = company_billing_events.firm_id
          AND app_user_can_access_company(c.id)
    )
    AND EXISTS (
        SELECT 1
        FROM company_subscriptions s
        WHERE s.id = company_billing_events.subscription_id
          AND s.firm_id = company_billing_events.firm_id
          AND s.company_id = company_billing_events.company_id
    )
);

CREATE POLICY company_subscription_history_select_scoped
ON company_subscription_history
FOR SELECT
TO mil_app
USING (
    firm_id = app_current_firm_id()
    AND app_current_role() IN ('firm_owner', 'accountant')
    AND EXISTS (
        SELECT 1
        FROM companies c
        WHERE c.id = company_subscription_history.company_id
          AND c.firm_id = company_subscription_history.firm_id
          AND app_user_can_access_company(c.id)
    )
    AND EXISTS (
        SELECT 1
        FROM company_subscriptions s
        WHERE s.id = company_subscription_history.subscription_id
          AND s.firm_id = company_subscription_history.firm_id
          AND s.company_id = company_subscription_history.company_id
    )
);



-- ------------------------------------------------------------
-- Permissões explícitas
-- ------------------------------------------------------------

REVOKE ALL PRIVILEGES ON TABLE
    company_subscriptions,
    company_billing_events,
    company_subscription_history
FROM PUBLIC, mil_app;

GRANT SELECT ON TABLE
    company_subscriptions,
    company_billing_events,
    company_subscription_history
TO mil_app;

GRANT ALL ON TABLE
    company_subscriptions,
    company_billing_events,
    company_subscription_history
TO mil_platform_admin;


COMMENT ON TABLE company_subscriptions IS
'Assinaturas comerciais das empresas clientes dos escritórios contábeis. Independente de subscriptions da plataforma.';

COMMENT ON TABLE company_billing_events IS
'Histórico idempotente de pagamentos e notificações do gateway das empresas clientes.';
