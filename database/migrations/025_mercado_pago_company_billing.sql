-- ============================================================
-- 025_mercado_pago_company_billing.sql
-- Checkout, pagamentos confirmados e processamento idempotente
-- das assinaturas empresariais da migration 024.
-- ============================================================

ALTER TABLE company_subscriptions
    ADD COLUMN checkout_idempotency_key uuid NOT NULL DEFAULT gen_random_uuid(),
    ADD COLUMN checkout_url text,
    ADD COLUMN provider_status text,
    ADD COLUMN last_payment_id text,
    ADD COLUMN last_payment_status text,
    ADD COLUMN delinquent_since timestamptz,
    ADD COLUMN renewal_prepared_for_period_end timestamptz;

CREATE UNIQUE INDEX uq_company_subscription_checkout_key
    ON company_subscriptions(checkout_idempotency_key);

ALTER TABLE company_subscription_history
    DROP CONSTRAINT IF EXISTS company_subscription_history_event_type_check;

ALTER TABLE company_subscription_history
    ADD CONSTRAINT chk_company_subscription_history_event_type
    CHECK (event_type IN (
        'subscription_created',
        'trial_started',
        'plan_change_scheduled',
        'renewal_prepared',
        'commercial_review_required',
        'cancellation_scheduled',
        'cancelled',
        'trial_expired',
        'payment_approved',
        'payment_failed',
        'subscription_paused',
        'subscription_provider_cancelled',
        'recurring_amount_updated'
    ));

ALTER TABLE company_billing_events
    ADD COLUMN provider_request_id text,
    ADD COLUMN notification_topic text;

CREATE TABLE company_billing_payments (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    firm_id uuid NOT NULL,
    company_id uuid NOT NULL,
    subscription_id uuid NOT NULL,
    payment_provider text NOT NULL DEFAULT 'mercadopago',
    provider_payment_id text NOT NULL,
    payment_status text NOT NULL,
    amount_cents integer NOT NULL CHECK (amount_cents >= 0),
    currency char(3) NOT NULL,
    paid_at timestamptz,
    metadata jsonb NOT NULL DEFAULT '{}'::jsonb,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),

    CONSTRAINT uq_company_billing_payment_provider_id
        UNIQUE (payment_provider, provider_payment_id),

    CONSTRAINT fk_company_billing_payments_company_firm
        FOREIGN KEY (company_id, firm_id)
        REFERENCES companies(id, firm_id)
        ON DELETE RESTRICT,

    CONSTRAINT fk_company_billing_payments_subscription
        FOREIGN KEY (subscription_id, firm_id, company_id)
        REFERENCES company_subscriptions(id, firm_id, company_id)
        ON DELETE RESTRICT
);

CREATE INDEX idx_company_billing_payments_timeline
    ON company_billing_payments(company_id, created_at DESC);

ALTER TABLE company_billing_payments
    ENABLE ROW LEVEL SECURITY;

CREATE POLICY company_billing_payments_select_scoped
ON company_billing_payments
FOR SELECT
TO mil_app
USING (
    firm_id = app_current_firm_id()
    AND app_current_role() IN ('firm_owner', 'accountant')
    AND EXISTS (
        SELECT 1
        FROM companies c
        WHERE c.id = company_billing_payments.company_id
          AND c.firm_id = company_billing_payments.firm_id
          AND app_user_can_access_company(c.id)
    )
);

REVOKE ALL PRIVILEGES ON TABLE company_billing_payments FROM PUBLIC, mil_app;
GRANT SELECT ON TABLE company_billing_payments TO mil_app;
GRANT ALL ON TABLE company_billing_payments TO mil_platform_admin;

CREATE TABLE company_billing_jobs (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    job_type text NOT NULL
        CHECK (job_type IN (
            'webhook_notification',
            'sync_recurring_amount',
            'cancel_provider_subscription'
        )),
    idempotency_key text NOT NULL UNIQUE,
    subscription_id uuid,
    firm_id uuid,
    company_id uuid,
    provider_event_id text,
    provider_request_id text,
    notification_topic text
        CHECK (
            notification_topic IS NULL
            OR notification_topic IN (
                'payment',
                'subscription_authorized_payment',
                'subscription_preapproval'
            )
        ),
    provider_resource_id text,
    payload jsonb NOT NULL DEFAULT '{}'::jsonb,
    status text NOT NULL DEFAULT 'pending'
        CHECK (status IN ('pending', 'processing', 'completed', 'failed')),
    attempt_count integer NOT NULL DEFAULT 0 CHECK (attempt_count >= 0),
    available_at timestamptz NOT NULL DEFAULT now(),
    locked_at timestamptz,
    last_error_code text,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    completed_at timestamptz,

    CONSTRAINT chk_company_billing_job_tenant_identity
        CHECK (
            (subscription_id IS NULL AND firm_id IS NULL AND company_id IS NULL)
            OR
            (subscription_id IS NOT NULL AND firm_id IS NOT NULL AND company_id IS NOT NULL)
        ),

    CONSTRAINT chk_company_billing_job_shape
        CHECK (
            (
                job_type = 'webhook_notification'
                AND notification_topic IS NOT NULL
                AND provider_resource_id IS NOT NULL
                AND (
                    subscription_id IS NULL
                    OR (
                        subscription_id IS NOT NULL
                        AND firm_id IS NOT NULL
                        AND company_id IS NOT NULL
                    )
                )
            )
            OR
            (
                job_type <> 'webhook_notification'
                AND subscription_id IS NOT NULL
            )
        ),

    CONSTRAINT fk_company_billing_jobs_company_firm
        FOREIGN KEY (company_id, firm_id)
        REFERENCES companies(id, firm_id)
        ON DELETE RESTRICT,

    CONSTRAINT fk_company_billing_jobs_subscription
        FOREIGN KEY (subscription_id, firm_id, company_id)
        REFERENCES company_subscriptions(id, firm_id, company_id)
        ON DELETE RESTRICT
);

CREATE INDEX idx_company_billing_jobs_ready
    ON company_billing_jobs(status, available_at, created_at);

CREATE INDEX idx_company_billing_jobs_subscription
    ON company_billing_jobs(subscription_id, created_at DESC)
    WHERE subscription_id IS NOT NULL;

ALTER TABLE company_billing_jobs
    ENABLE ROW LEVEL SECURITY;

REVOKE ALL PRIVILEGES ON TABLE company_billing_jobs FROM PUBLIC, mil_app;
GRANT ALL ON TABLE company_billing_jobs TO mil_platform_admin;

COMMENT ON TABLE company_billing_payments IS
'Registro canônico de pagamentos recorrentes, único por identificador do provedor e vinculado à mesma empresa/assinatura.';

COMMENT ON TABLE company_billing_jobs IS
'Fila idempotente de webhooks verificados e operações de sincronização com Mercado Pago.';
