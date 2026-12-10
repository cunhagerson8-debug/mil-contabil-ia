ALTER TABLE certificate_sale_payments
  DROP CONSTRAINT certificate_sale_payments_status_check,
  ADD CONSTRAINT certificate_sale_payments_status_check
    CHECK (status IN ('pending', 'paid', 'rejected', 'cancelled', 'reversed')),
  ADD COLUMN provider_updated_at timestamptz;
