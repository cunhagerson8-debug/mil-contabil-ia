import type { PoolClient } from "pg";

export interface CompanyBillingPaymentRow {
  id: string;
  firm_id: string;
  company_id: string;
  subscription_id: string;
  payment_provider: string;
  provider_payment_id: string;
  payment_status: string;
  amount_cents: number;
  currency: string;
  paid_at: string | null;
  metadata: Record<string, unknown>;
  created_at: string;
  updated_at: string;
}

export const companyBillingPaymentRepository = {
  async hasApprovedPaymentEvent(
    client: PoolClient,
    values: {
      firmId: string;
      companyId: string;
      subscriptionId: string;
      providerPaymentId: string;
    },
  ): Promise<boolean> {
    const { rows } = await client.query<{ approved: boolean }>(
      `SELECT EXISTS (
         SELECT 1
         FROM company_billing_events
         WHERE firm_id = $1
           AND company_id = $2
           AND subscription_id = $3
           AND payment_provider = 'mercadopago'
           AND provider_payment_id = $4
           AND payment_status = 'approved'
       ) AS approved`,
      [
        values.firmId,
        values.companyId,
        values.subscriptionId,
        values.providerPaymentId,
      ],
    );
    return rows[0]?.approved === true;
  },

  async findPaymentsByCompany(
    client: PoolClient,
    firmId: string,
    companyId: string,
  ): Promise<CompanyBillingPaymentRow[]> {
    const { rows } = await client.query<CompanyBillingPaymentRow>(
      `SELECT *
       FROM company_billing_payments
       WHERE firm_id = $1 AND company_id = $2
       ORDER BY created_at DESC, id`,
      [firmId, companyId],
    );
    return rows;
  },

  async upsertPayment(
    client: PoolClient,
    payment: {
      firmId: string;
      companyId: string;
      subscriptionId: string;
      providerPaymentId: string;
      status: string;
      amountCents: number;
      currency: string;
      paidAt: Date | null;
      metadata: Record<string, unknown>;
    },
  ): Promise<boolean> {
    const result = await client.query(
      `INSERT INTO company_billing_payments (
         firm_id, company_id, subscription_id, provider_payment_id,
         payment_status, amount_cents, currency, paid_at, metadata
       )
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb)
       ON CONFLICT (payment_provider, provider_payment_id)
       DO UPDATE SET
         payment_status = EXCLUDED.payment_status,
         amount_cents = EXCLUDED.amount_cents,
         currency = EXCLUDED.currency,
         paid_at = COALESCE(EXCLUDED.paid_at, company_billing_payments.paid_at),
         metadata = company_billing_payments.metadata || EXCLUDED.metadata,
         updated_at = now()
       WHERE company_billing_payments.subscription_id = EXCLUDED.subscription_id
         AND company_billing_payments.company_id = EXCLUDED.company_id
         AND company_billing_payments.firm_id = EXCLUDED.firm_id`,
      [
        payment.firmId,
        payment.companyId,
        payment.subscriptionId,
        payment.providerPaymentId,
        payment.status,
        payment.amountCents,
        payment.currency,
        payment.paidAt,
        JSON.stringify(payment.metadata),
      ],
    );
    return (result.rowCount ?? 0) === 1;
  },

  async recordBillingEvent(
    client: PoolClient,
    event: {
      firmId: string;
      companyId: string;
      subscriptionId: string;
      eventId: string;
      requestId: string;
      topic: string;
      providerPaymentId: string | null;
      paymentStatus: string | null;
      amountCents: number | null;
      metadata?: Record<string, unknown>;
    },
  ): Promise<boolean> {
    const result = await client.query(
      `INSERT INTO company_billing_events (
         firm_id, company_id, subscription_id, payment_provider,
         provider_event_id, provider_request_id, notification_topic,
         provider_payment_id, event_type, payment_status, amount_cents,
         currency, processed_at, metadata
       )
       VALUES (
         $1, $2, $3, 'mercadopago', $4, $5, $6, $7, $6, $8, $9,
         'BRL', now(), $10::jsonb
       )
       ON CONFLICT (payment_provider, provider_event_id) DO NOTHING`,
      [
        event.firmId,
        event.companyId,
        event.subscriptionId,
        event.eventId,
        event.requestId,
        event.topic,
        event.providerPaymentId,
        event.paymentStatus,
        event.amountCents,
        JSON.stringify(event.metadata ?? {}),
      ],
    );
    return (result.rowCount ?? 0) === 1;
  },
};
