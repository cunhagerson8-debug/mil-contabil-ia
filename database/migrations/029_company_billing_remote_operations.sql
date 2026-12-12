ALTER TABLE company_subscriptions ADD COLUMN checkout_dispatched_at timestamptz;

-- Requests issued by older versions may already have reached Mercado Pago.
UPDATE company_subscriptions s
SET checkout_dispatched_at = now()
WHERE s.external_preapproval_id IS NULL AND (
    s.provider_status = 'checkout_creating' OR EXISTS (
        SELECT 1 FROM audit_logs a
        WHERE a.firm_id = s.firm_id AND a.entity_table = 'company_subscriptions'
          AND a.entity_id = s.id AND a.metadata->>'operation' = 'request_mercadopago_checkout'
    )
);

ALTER TABLE company_billing_jobs ADD COLUMN claim_token uuid;
ALTER TABLE company_billing_jobs DROP CONSTRAINT company_billing_jobs_job_type_check;
ALTER TABLE company_billing_jobs ADD CONSTRAINT company_billing_jobs_job_type_check
    CHECK (job_type IN ('webhook_notification', 'sync_recurring_amount',
                        'cancel_provider_subscription', 'reconcile_checkout'));

INSERT INTO company_billing_jobs (job_type, idempotency_key, subscription_id, firm_id, company_id)
SELECT 'reconcile_checkout', 'checkout:' || id::text, id, firm_id, company_id
FROM company_subscriptions
WHERE checkout_dispatched_at IS NOT NULL AND external_preapproval_id IS NULL
ON CONFLICT (idempotency_key) DO NOTHING;
