-- Provider evidence is nullable for payments imported before cycle reconciliation.
ALTER TABLE company_billing_payments
    ADD COLUMN provider_invoice_id text,
    ADD COLUMN cycle_at timestamptz,
    ADD COLUMN provider_updated_at timestamptz;

ALTER TABLE company_subscriptions
    ADD COLUMN last_payment_cycle_at timestamptz;
