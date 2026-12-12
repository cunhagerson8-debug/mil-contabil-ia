import type { PoolClient } from "pg";

export type CompanyBillingJobType =
  | "webhook_notification"
  | "sync_recurring_amount"
  | "reconcile_checkout"
  | "cancel_provider_subscription";

export interface CompanyBillingJobRow {
  id: string;
  job_type: CompanyBillingJobType;
  idempotency_key: string;
  subscription_id: string | null;
  firm_id: string | null;
  company_id: string | null;
  provider_event_id: string | null;
  provider_request_id: string | null;
  notification_topic: string | null;
  provider_resource_id: string | null;
  payload: Record<string, unknown>;
  status: "pending" | "processing" | "completed" | "failed";
  attempt_count: number;
  available_at: string;
  locked_at: string | null;
  claim_token: string | null;
  last_error_code: string | null;
}

type JobClaim = Pick<CompanyBillingJobRow, "id" | "claim_token">;

export const companyBillingJobsRepository = {
  async enqueue(
    client: PoolClient,
    job: {
      jobType: CompanyBillingJobType;
      idempotencyKey: string;
      subscriptionId?: string;
      firmId?: string;
      companyId?: string;
      providerEventId?: string;
      providerRequestId?: string;
      notificationTopic?: string;
      providerResourceId?: string;
      payload?: Record<string, unknown>;
      availableAt?: Date;
    },
  ): Promise<{ id: string; created: boolean }> {
    const { rows } = await client.query<{ id: string }>(
      `INSERT INTO company_billing_jobs (
         job_type, idempotency_key, subscription_id, firm_id, company_id,
         provider_event_id, provider_request_id, notification_topic,
         provider_resource_id, payload, available_at
       )
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10::jsonb, COALESCE($11, now()))
       ON CONFLICT (idempotency_key) DO NOTHING
       RETURNING id`,
      [
        job.jobType,
        job.idempotencyKey,
        job.subscriptionId ?? null,
        job.firmId ?? null,
        job.companyId ?? null,
        job.providerEventId ?? null,
        job.providerRequestId ?? null,
        job.notificationTopic ?? null,
        job.providerResourceId ?? null,
        JSON.stringify(job.payload ?? {}),
        job.availableAt ?? null,
      ],
    );
    if (rows[0]) return { id: rows[0].id, created: true };

    if (job.jobType === "cancel_provider_subscription" && !job.availableAt) {
      const expedited = await client.query<{ id: string }>(
        `UPDATE company_billing_jobs
         SET available_at = now(),
             updated_at = now()
         WHERE idempotency_key = $1
           AND job_type = 'cancel_provider_subscription'
           AND status = 'pending'
           AND available_at > now()
         RETURNING id`,
        [job.idempotencyKey],
      );
      if (expedited.rows[0]) {
        return { id: expedited.rows[0].id, created: false };
      }
    }

    const existing = await client.query<{ id: string }>(
      `SELECT id
       FROM company_billing_jobs
       WHERE idempotency_key = $1`,
      [job.idempotencyKey],
    );
    if (!existing.rows[0]) {
      throw new Error("Não foi possível localizar o trabalho idempotente.");
    }
    return { id: existing.rows[0].id, created: false };
  },

  async enqueueDueRenewals(client: PoolClient, now: Date): Promise<number> {
    const result = await client.query(
      `INSERT INTO company_billing_jobs (
         job_type, idempotency_key, subscription_id, firm_id, company_id,
         payload, available_at
       )
       SELECT
         'sync_recurring_amount',
         'renewal:' || s.id::text || ':' ||
           to_char(s.current_period_end AT TIME ZONE 'UTC',
                   'YYYYMMDD"T"HH24MISS.MS"Z"'),
         s.id, s.firm_id, s.company_id,
         jsonb_build_object('reason', 'scheduled_renewal', 'periodEnd', s.current_period_end),
         $1::timestamptz
       FROM company_subscriptions s
       WHERE s.status = 'active'
         AND s.cancel_at_period_end = false
         AND s.external_preapproval_id IS NOT NULL
         AND s.current_period_end IS NOT NULL
         AND s.current_period_end <= $1::timestamptz + interval '1 day'
         AND s.renewal_prepared_for_period_end
               IS DISTINCT FROM s.current_period_end
       ON CONFLICT (idempotency_key) DO NOTHING`,
      [now],
    );
    return result.rowCount ?? 0;
  },

  async claimBatch(
    client: PoolClient,
    now: Date,
    batchSize: number,
  ): Promise<CompanyBillingJobRow[]> {
    const { rows } = await client.query<CompanyBillingJobRow>(
      `WITH ready AS (
         SELECT id
         FROM company_billing_jobs
         WHERE (
             status = 'pending'
             AND available_at <= $1
           )
           OR (
             status = 'processing'
             AND locked_at <= $1 - interval '5 minutes'
           )
         ORDER BY available_at, created_at
         FOR UPDATE SKIP LOCKED
         LIMIT $2
       )
       UPDATE company_billing_jobs j
       SET status = 'processing',
           attempt_count = attempt_count + 1,
           claim_token = gen_random_uuid(),
           locked_at = $1,
           updated_at = $1
       FROM ready
       WHERE j.id = ready.id
       RETURNING j.*`,
      [now, batchSize],
    );
    return rows;
  },

  async attachSubscription(
    client: PoolClient,
    job: JobClaim,
    subscription: { id: string; firm_id: string; company_id: string },
  ): Promise<boolean> {
    const result = await client.query(
      `UPDATE company_billing_jobs
       SET subscription_id = $2,
           firm_id = $3,
           company_id = $4,
           updated_at = now()
       WHERE id = $1
         AND job_type = 'webhook_notification'
         AND status = 'processing'
         AND claim_token = $5
         AND (
           subscription_id IS NULL
           OR (
             subscription_id = $2
             AND firm_id = $3
             AND company_id = $4
           )
         )`,
      [job.id, subscription.id, subscription.firm_id, subscription.company_id, job.claim_token],
    );
    if (result.rowCount === 1) return true;
    const claim = await client.query(
      `SELECT id FROM company_billing_jobs
       WHERE id = $1 AND status = 'processing' AND claim_token = $2`,
      [job.id, job.claim_token],
    );
    if (claim.rowCount) throw new Error("O job de cobrança já pertence a outra assinatura.");
    return false;
  },

  async lockClaim(client: PoolClient, job: JobClaim): Promise<CompanyBillingJobRow | null> {
    const { rows } = await client.query<CompanyBillingJobRow>(
      `SELECT * FROM company_billing_jobs
       WHERE id = $1 AND status = 'processing' AND claim_token = $2 FOR UPDATE`,
      [job.id, job.claim_token],
    );
    return rows[0] ?? null;
  },

  async saveRenewalQuote(client: PoolClient, job: JobClaim, quote: object): Promise<void> {
    await client.query(
      `UPDATE company_billing_jobs SET payload = payload || jsonb_build_object('quote', $3::jsonb)
       WHERE id = $1 AND status = 'processing' AND claim_token = $2`,
      [job.id, job.claim_token, JSON.stringify(quote)],
    );
  },

  async hasFrozenRenewalQuote(client: PoolClient, key: string): Promise<boolean> {
    const { rowCount } = await client.query(
      `SELECT id FROM company_billing_jobs WHERE idempotency_key = $1 AND payload ? 'quote'`,
      [key],
    );
    return rowCount === 1;
  },

  async findCheckoutRequest(client: PoolClient, subscriptionId: string): Promise<Record<string, unknown>> {
    const { rows } = await client.query<{ payload: Record<string, unknown> }>(
      `SELECT payload FROM company_billing_jobs
       WHERE subscription_id = $1 AND job_type = 'reconcile_checkout' AND idempotency_key = 'checkout:' || $1::text`,
      [subscriptionId],
    );
    return rows[0]?.payload ?? {};
  },

  async complete(client: PoolClient, job: JobClaim): Promise<boolean> {
    const result = await client.query(
      `UPDATE company_billing_jobs
       SET status = 'completed',
           claim_token = NULL,
           locked_at = NULL,
           last_error_code = NULL,
           completed_at = now(),
           updated_at = now()
       WHERE id = $1 AND status = 'processing' AND claim_token = $2`,
      [job.id, job.claim_token],
    );
    return (result.rowCount ?? 0) === 1;
  },

  async fail(
    client: PoolClient,
    job: JobClaim,
    errorCode: string,
    retryAt: Date,
    maxAttempts: number,
  ): Promise<void> {
    await client.query(
      `UPDATE company_billing_jobs
       SET status = CASE WHEN attempt_count >= $4 THEN 'failed' ELSE 'pending' END,
           available_at = $3,
           locked_at = NULL,
           claim_token = NULL,
           last_error_code = $2,
           updated_at = now()
       WHERE id = $1 AND status = 'processing' AND claim_token = $5`,
      [job.id, errorCode, retryAt, maxAttempts, job.claim_token],
    );
  },

  async reprocessFailed(client: PoolClient, jobId: string): Promise<boolean> {
    const result = await client.query(
      `UPDATE company_billing_jobs
       SET status = 'pending',
           attempt_count = 0,
           available_at = now(),
           locked_at = NULL,
           claim_token = NULL,
           last_error_code = NULL,
           completed_at = NULL,
           updated_at = now()
       WHERE id = $1 AND status = 'failed'`,
      [jobId],
    );
    return (result.rowCount ?? 0) === 1;
  },

  async findFailed(client: PoolClient, limit = 100): Promise<CompanyBillingJobRow[]> {
    const { rows } = await client.query<CompanyBillingJobRow>(
      `SELECT *
       FROM company_billing_jobs
       WHERE status = 'failed'
       ORDER BY updated_at DESC
       LIMIT $1`,
      [Math.min(Math.max(limit, 1), 100)],
    );
    return rows;
  },
};

export async function enqueueExpiredTrialCancellation(
  client: PoolClient,
  subscription: { id: string; firm_id: string; company_id: string },
): Promise<{ id: string; created: boolean }> {
  return companyBillingJobsRepository.enqueue(client, {
    jobType: "cancel_provider_subscription",
    idempotencyKey: `trial-expiry-cancel:${subscription.id}`,
    subscriptionId: subscription.id,
    firmId: subscription.firm_id,
    companyId: subscription.company_id,
    payload: { reason: "trial_expired_without_provider_authorization" },
  });
}
