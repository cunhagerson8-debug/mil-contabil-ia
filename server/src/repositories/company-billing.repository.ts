import type { PoolClient } from "pg";

export interface CompanySubscriptionRow {
  id: string;
  firm_id: string;
  company_id: string;
  plan_code: string;
  status: string;
  employee_count: number;
  amount_cents: number;
  currency: string;
  payment_provider: string;
  external_preapproval_id: string | null;
  external_customer_id: string | null;
  checkout_idempotency_key: string;
  checkout_url: string | null;
  checkout_dispatched_at?: string | null;
  provider_status: string | null;
  last_payment_id: string | null;
  last_payment_status: string | null;
  last_payment_cycle_at?: string | null;
  delinquent_since: string | null;
  trial_started_at: string | null;
  trial_ends_at: string | null;
  current_period_start: string | null;
  current_period_end: string | null;
  previous_paid_period?: string | null;
  pending_plan_code: string | null;
  pending_employee_count: number | null;
  pending_amount_cents: number | null;
  plan_change_effective_at: string | null;
  renewal_employee_count: number | null;
  renewal_amount_cents: number | null;
  renewal_prepared_at: string | null;
  renewal_prepared_for_period_end: string | null;
  cancel_at_period_end: boolean;
  cancelled_at: string | null;
  created_at: string;
  updated_at: string;
}

export interface CompanySubscriptionHistoryRow {
  id: string;
  firm_id: string;
  company_id: string;
  subscription_id: string;
  actor_user_id: string | null;
  event_type: string;
  previous_plan_code: string | null;
  new_plan_code: string;
  previous_status: string | null;
  new_status: string;
  employee_count: number;
  amount_cents: number | null;
  effective_at: string | null;
  metadata: Record<string, unknown>;
  created_at: string;
}

export interface CompanySubscriptionCreate {
  firmId: string;
  companyId: string;
  planCode: string;
  status: "pending" | "trialing";
  employeeCount: number;
  amountCents: number;
  trialStartedAt?: Date;
  trialEndsAt?: Date;
  providerStatus?: "checkout_creating";
}

export interface HistoryEntry {
  firmId: string;
  companyId: string;
  subscriptionId: string;
  actorUserId: string | null;
  eventType: string;
  previousPlanCode?: string | null;
  newPlanCode: string;
  previousStatus?: string | null;
  newStatus: string;
  employeeCount: number;
  amountCents: number | null;
  effectiveAt?: Date | null;
  metadata?: Record<string, unknown>;
}

export interface DueTransitionRow extends CompanySubscriptionRow {
  previous_status: string;
  previous_cancel_at_period_end: boolean;
  previous_provider_status: string | null;
}

const SUBSCRIPTION_CURRENT_STATUSES = "'pending', 'trialing', 'active', 'past_due', 'paused'";

export const companyBillingRepository = {
  async lockCompanyCheckout(client: PoolClient, companyId: string, firmId: string): Promise<void> {
    await client.query(
      `SELECT id FROM companies WHERE id = $1 AND firm_id = $2 AND deleted_at IS NULL FOR NO KEY UPDATE`,
      [companyId, firmId],
    );
  },

  async markCheckoutDispatched(client: PoolClient, id: string, firmId: string): Promise<void> {
    await client.query(
      `UPDATE company_subscriptions SET checkout_dispatched_at = now(), provider_status = 'checkout_creating'
       WHERE id = $1 AND firm_id = $2 AND checkout_dispatched_at IS NULL`,
      [id, firmId],
    );
  },

  async findByCompany(
    client: PoolClient,
    firmId: string,
    companyId: string,
  ): Promise<CompanySubscriptionRow | null> {
    const { rows } = await client.query<CompanySubscriptionRow>(
      `SELECT *
       FROM company_subscriptions
       WHERE firm_id = $1 AND company_id = $2
       ORDER BY created_at DESC, id DESC
       LIMIT 1`,
      [firmId, companyId],
    );
    return rows[0] ?? null;
  },

  async operationsRestricted(client: PoolClient, companyId: string): Promise<boolean> {
    const { rows } = await client.query<{ restricted: boolean }>(
      "SELECT app_private.company_operations_restricted($1) AS restricted",
      [companyId],
    );
    return rows[0].restricted;
  },

  async findByIdForFirm(
    client: PoolClient,
    subscriptionId: string,
    firmId: string,
  ): Promise<CompanySubscriptionRow | null> {
    const { rows } = await client.query<CompanySubscriptionRow>(
      `SELECT *
       FROM company_subscriptions
       WHERE id = $1 AND firm_id = $2
       LIMIT 1`,
      [subscriptionId, firmId],
    );
    return rows[0] ?? null;
  },

  async findByIdGlobal(
    client: PoolClient,
    subscriptionId: string,
  ): Promise<CompanySubscriptionRow | null> {
    const { rows } = await client.query<CompanySubscriptionRow>(
      `SELECT *
       FROM company_subscriptions
       WHERE id = $1
       LIMIT 1`,
      [subscriptionId],
    );
    return rows[0] ?? null;
  },

  async findForUpdate(
    client: PoolClient,
    subscriptionId: string,
    firmId: string,
  ): Promise<CompanySubscriptionRow | null> {
    const { rows } = await client.query<CompanySubscriptionRow>(
      `SELECT *
       FROM company_subscriptions
       WHERE id = $1 AND firm_id = $2
       FOR UPDATE`,
      [subscriptionId, firmId],
    );
    return rows[0] ?? null;
  },

  async findByExternalPreapproval(
    client: PoolClient,
    externalPreapprovalId: string,
  ): Promise<CompanySubscriptionRow | null> {
    const { rows } = await client.query<CompanySubscriptionRow>(
      `SELECT *
       FROM company_subscriptions
       WHERE external_preapproval_id = $1
       LIMIT 1`,
      [externalPreapprovalId],
    );
    return rows[0] ?? null;
  },

  async refreshPendingCheckout(
    client: PoolClient,
    subscriptionId: string,
    firmId: string,
    companyId: string,
    planCode: string,
    employeeCount: number,
    amountCents: number,
  ): Promise<CompanySubscriptionRow | null> {
    const { rows } = await client.query<CompanySubscriptionRow>(
      `UPDATE company_subscriptions
       SET employee_count = $4,
           amount_cents = $5,
           provider_status = CASE WHEN status = 'pending' THEN 'checkout_creating' ELSE provider_status END,
           updated_at = now()
       WHERE id = $1
         AND firm_id = $2
         AND company_id = $3
         AND plan_code = $6
         AND status IN ('pending', 'trialing')
         AND external_preapproval_id IS NULL
       RETURNING *`,
      [subscriptionId, firmId, companyId, employeeCount, amountCents, planCode],
    );
    return rows[0] ?? null;
  },

  async saveCheckoutLink(
    client: PoolClient,
    subscriptionId: string,
    firmId: string,
    companyId: string,
    externalPreapprovalId: string,
    checkoutUrl: string | null,
  ): Promise<CompanySubscriptionRow | null> {
    const { rows } = await client.query<CompanySubscriptionRow>(
      `UPDATE company_subscriptions
       SET external_preapproval_id = COALESCE(external_preapproval_id, $4),
           checkout_url = COALESCE(checkout_url, $5),
           provider_status = CASE WHEN provider_status = 'checkout_creating' THEN 'pending' ELSE provider_status END,
           updated_at = now()
       WHERE id = $1
         AND firm_id = $2
         AND company_id = $3
         AND (
           external_preapproval_id IS NULL
           OR external_preapproval_id = $4
         )
       RETURNING *`,
      [
        subscriptionId,
        firmId,
        companyId,
        externalPreapprovalId,
        checkoutUrl,
      ],
    );
    return rows[0] ?? null;
  },

  async updateProviderSubscriptionState(
    client: PoolClient,
    subscriptionId: string,
    firmId: string,
    companyId: string,
    values: {
      providerStatus: string;
      localStatus: string;
    },
  ): Promise<CompanySubscriptionRow | null> {
    const { rows } = await client.query<CompanySubscriptionRow>(
      `UPDATE company_subscriptions
       SET provider_status = $2,
           status = CASE
            WHEN status = 'cancelled' THEN status
            WHEN status = 'expired' AND trial_started_at IS NULL THEN status
             ELSE $3
           END,
           cancelled_at = CASE
            WHEN $3 = 'cancelled'
               THEN COALESCE(cancelled_at, now())
             ELSE cancelled_at
           END,
           updated_at = now()
       WHERE id = $1 AND firm_id = $4 AND company_id = $5
       RETURNING *`,
      [
        subscriptionId,
        values.providerStatus,
        values.localStatus,
        firmId,
        companyId,
      ],
    );
    return rows[0] ?? null;
  },

  async applyVerifiedPayment(
    client: PoolClient,
    values: {
      subscriptionId: string;
      firmId: string;
      companyId: string;
      paymentId: string;
      paymentStatus: string;
      appliedPlanCode: string | null;
      appliedEmployeeCount: number | null;
      appliedAmountCents: number | null;
      clearPendingPlan: boolean;
      nextPaymentAt: Date | null;
      cycleAt: Date;
    },
  ): Promise<CompanySubscriptionRow | null> {
    const { rows } = await client.query<CompanySubscriptionRow>(
      `UPDATE company_subscriptions
       SET last_payment_id = $2,
           last_payment_status = $3,
           last_payment_cycle_at = $11,
           status = CASE
             WHEN status = 'cancelled' THEN status
             WHEN status = 'expired' AND trial_started_at IS NULL THEN status
             WHEN $3 = 'approved' THEN 'active'
             WHEN $3 IN ('rejected', 'cancelled', 'refunded', 'charged_back')
               THEN 'past_due'
             ELSE status
           END,
           previous_paid_period = CASE
             WHEN $3 = 'approved'
                  AND status <> 'cancelled'
                  AND (status <> 'expired' OR trial_started_at IS NOT NULL)
               THEN CASE
                 WHEN $11 = current_period_start THEN previous_paid_period
                 WHEN status = 'active'
                      AND last_payment_status = 'approved'
                      AND last_payment_id IS NOT NULL
                      AND current_period_start < current_period_end
                      AND current_period_end > statement_timestamp()
                      AND $11 > statement_timestamp()
                   THEN tstzrange(current_period_start, current_period_end, '[)')
                 ELSE NULL
               END
             ELSE previous_paid_period
           END,
           current_period_start = CASE
             WHEN $3 = 'approved'
                  AND status <> 'cancelled'
                  AND (status <> 'expired' OR trial_started_at IS NOT NULL)
               THEN $11
             ELSE current_period_start
           END,
           current_period_end = CASE
             WHEN $3 = 'approved'
                  AND status <> 'cancelled'
                  AND (status <> 'expired' OR trial_started_at IS NOT NULL)
               THEN COALESCE($8, current_period_end)
             ELSE current_period_end
           END,
           plan_code = CASE
             WHEN $3 = 'approved'
                  AND status <> 'cancelled'
                  AND (status <> 'expired' OR trial_started_at IS NOT NULL)
                  AND $4::text IS NOT NULL
               THEN $4
             ELSE plan_code
           END,
           employee_count = CASE
             WHEN $3 = 'approved'
                  AND status <> 'cancelled'
                  AND (status <> 'expired' OR trial_started_at IS NOT NULL)
                  AND $5::integer IS NOT NULL
               THEN $5
             ELSE employee_count
           END,
           amount_cents = CASE
             WHEN $3 = 'approved'
                  AND status <> 'cancelled'
                  AND (status <> 'expired' OR trial_started_at IS NOT NULL)
                  AND $6::integer IS NOT NULL
               THEN $6
             ELSE amount_cents
           END,
           pending_plan_code = CASE WHEN $7 THEN NULL ELSE pending_plan_code END,
           pending_employee_count = CASE WHEN $7 THEN NULL ELSE pending_employee_count END,
           pending_amount_cents = CASE WHEN $7 THEN NULL ELSE pending_amount_cents END,
           plan_change_effective_at = CASE WHEN $7 THEN NULL ELSE plan_change_effective_at END,
           renewal_employee_count = CASE
             WHEN $3 = 'approved' THEN NULL
             ELSE renewal_employee_count
           END,
           renewal_amount_cents = CASE
             WHEN $3 = 'approved' THEN NULL
             ELSE renewal_amount_cents
           END,
           renewal_prepared_at = CASE
             WHEN $3 = 'approved' THEN NULL
             ELSE renewal_prepared_at
           END,
           renewal_prepared_for_period_end = CASE
             WHEN $3 = 'approved' THEN NULL
             ELSE renewal_prepared_for_period_end
           END,
           delinquent_since = CASE
             WHEN $3 = 'approved' THEN NULL
             WHEN $3 IN ('rejected', 'cancelled', 'refunded', 'charged_back')
               THEN COALESCE(delinquent_since, now())
             ELSE delinquent_since
           END,
           updated_at = now()
       WHERE id = $1 AND firm_id = $9 AND company_id = $10
       RETURNING *`,
      [
        values.subscriptionId,
        values.paymentId,
        values.paymentStatus,
        values.appliedPlanCode,
        values.appliedEmployeeCount,
        values.appliedAmountCents,
        values.clearPendingPlan,
        values.nextPaymentAt,
        values.firmId,
        values.companyId,
        values.cycleAt,
      ],
    );
    return rows[0] ?? null;
  },

  async findCurrentForCompany(
    client: PoolClient,
    firmId: string,
    companyId: string,
  ): Promise<CompanySubscriptionRow | null> {
    const { rows } = await client.query<CompanySubscriptionRow>(
      `SELECT *
       FROM company_subscriptions
       WHERE firm_id = $1
         AND company_id = $2
         AND status IN (${SUBSCRIPTION_CURRENT_STATUSES})
       ORDER BY created_at DESC
       LIMIT 1
       FOR UPDATE`,
      [firmId, companyId],
    );
    return rows[0] ?? null;
  },

  async hasUsedTrial(
    client: PoolClient,
    firmId: string,
    companyId: string,
  ): Promise<boolean> {
    const { rows } = await client.query<{ used: boolean }>(
      `SELECT EXISTS (
         SELECT 1
         FROM company_subscriptions
         WHERE firm_id = $1
           AND company_id = $2
           AND trial_started_at IS NOT NULL
       ) AS used`,
      [firmId, companyId],
    );
    return rows[0]?.used === true;
  },

  async hasUnresolvedProviderSubscription(
    client: PoolClient,
    firmId: string,
    companyId: string,
  ): Promise<boolean> {
    const { rows } = await client.query<{ unresolved: boolean }>(
      `SELECT EXISTS (
         SELECT 1
         FROM company_subscriptions s
         WHERE s.firm_id = $1
           AND s.company_id = $2
           AND s.status IN ('cancelled', 'expired')
           AND ((s.external_preapproval_id IS NULL AND s.checkout_dispatched_at IS NOT NULL)
             OR (s.external_preapproval_id IS NOT NULL
             AND COALESCE(s.provider_status, '') NOT IN ('cancelled', 'canceled')
             AND NOT EXISTS (
             SELECT 1
             FROM company_billing_jobs j
             WHERE j.subscription_id = s.id
               AND j.job_type = 'cancel_provider_subscription'
               AND j.status = 'completed'
           )))
       ) AS unresolved`,
      [firmId, companyId],
    );
    return rows[0]?.unresolved === true;
  },

  async getTrialDurationDays(client: PoolClient): Promise<number | null> {
    const { rows } = await client.query<{ trial_duration_days: number }>(
      `SELECT trial_duration_days
       FROM company_billing_settings
       WHERE singleton = true`,
    );
    return rows[0]?.trial_duration_days ?? null;
  },

  async setTrialDurationDays(
    client: PoolClient,
    days: number,
    actorUserId: string,
  ): Promise<number> {
    const { rows } = await client.query<{ trial_duration_days: number }>(
      `INSERT INTO company_billing_settings (singleton, trial_duration_days, updated_by)
       VALUES (true, $1, $2)
       ON CONFLICT (singleton) DO UPDATE
       SET trial_duration_days = EXCLUDED.trial_duration_days,
           updated_by = EXCLUDED.updated_by,
           updated_at = now()
       RETURNING trial_duration_days`,
      [days, actorUserId],
    );
    return rows[0].trial_duration_days;
  },

  async create(
    client: PoolClient,
    data: CompanySubscriptionCreate,
  ): Promise<CompanySubscriptionRow> {
    const { rows } = await client.query<CompanySubscriptionRow>(
      `INSERT INTO company_subscriptions (
         firm_id, company_id, plan_code, status, employee_count, amount_cents,
         trial_started_at, trial_ends_at, current_period_start, current_period_end, provider_status
       )
       VALUES (
         $1, $2, $3, $4, $5, $6, $7, $8,
         $7, $8, $9
       )
       RETURNING *`,
      [
        data.firmId,
        data.companyId,
        data.planCode,
        data.status,
        data.employeeCount,
        data.amountCents,
        data.trialStartedAt ?? null,
        data.trialEndsAt ?? null,
        data.providerStatus ?? null,
      ],
    );
    return rows[0];
  },

  async schedulePlanChange(
    client: PoolClient,
    subscriptionId: string,
    firmId: string,
    planCode: string,
    employeeCount: number,
    amountCents: number,
    effectiveAt: Date,
  ): Promise<CompanySubscriptionRow | null> {
    const { rows } = await client.query<CompanySubscriptionRow>(
      `UPDATE company_subscriptions
       SET pending_plan_code = $3,
           pending_employee_count = $4,
           pending_amount_cents = $5,
           plan_change_effective_at = $6,
           renewal_employee_count = NULL,
           renewal_amount_cents = NULL,
           renewal_prepared_at = NULL,
           updated_at = now()
       WHERE id = $1 AND firm_id = $2
       RETURNING *`,
      [subscriptionId, firmId, planCode, employeeCount, amountCents, effectiveAt],
    );
    return rows[0] ?? null;
  },

  async prepareRenewal(
    client: PoolClient,
    subscriptionId: string,
    firmId: string,
    employeeCount: number,
    amountCents: number | null,
    periodEnd: Date,
    providerStatus?: string,
  ): Promise<CompanySubscriptionRow | null> {
    const { rows } = await client.query<CompanySubscriptionRow>(
      `UPDATE company_subscriptions
       SET renewal_employee_count = $3,
           renewal_amount_cents = $4,
           renewal_prepared_at = now(),
       renewal_prepared_for_period_end = $5,
       provider_status = COALESCE($6, provider_status),
           updated_at = now()
       WHERE id = $1 AND firm_id = $2
         AND current_period_end = $5
         AND status = 'active'
         AND cancel_at_period_end = false
       RETURNING *`,
      [
        subscriptionId,
        firmId,
        employeeCount,
        amountCents,
        periodEnd,
        providerStatus ?? null,
      ],
    );
    return rows[0] ?? null;
  },

  async cancel(
    client: PoolClient,
    subscriptionId: string,
    firmId: string,
    atPeriodEnd: boolean,
  ): Promise<CompanySubscriptionRow | null> {
    const { rows } = await client.query<CompanySubscriptionRow>(
      `UPDATE company_subscriptions
       SET cancel_at_period_end = $3,
           cancelled_at = CASE WHEN $3 THEN cancelled_at ELSE now() END,
           status = CASE WHEN $3 THEN status ELSE 'cancelled' END,
           pending_plan_code = NULL,
           pending_employee_count = NULL,
           pending_amount_cents = NULL,
           plan_change_effective_at = NULL,
           updated_at = now()
       WHERE id = $1 AND firm_id = $2
       RETURNING *`,
      [subscriptionId, firmId, atPeriodEnd],
    );
    return rows[0] ?? null;
  },

  async processDueTransitions(
    client: PoolClient,
    now: Date,
  ): Promise<DueTransitionRow[]> {
    const { rows } = await client.query<DueTransitionRow>(
      `WITH due AS (
         SELECT id, status AS previous_status,
                cancel_at_period_end AS previous_cancel_at_period_end,
                provider_status AS previous_provider_status
         FROM company_subscriptions
         WHERE (
             status = 'trialing'
             AND trial_ends_at <= $1
           )
           OR (
             status IN ('active', 'past_due', 'paused')
             AND cancel_at_period_end = true
             AND current_period_end <= $1
             AND (
               external_preapproval_id IS NULL
               OR provider_status IN ('cancelled', 'canceled')
               OR EXISTS (
                 SELECT 1
                 FROM company_billing_jobs jobs
                 WHERE jobs.subscription_id = company_subscriptions.id
                   AND jobs.job_type = 'cancel_provider_subscription'
                   AND jobs.status = 'completed'
               )
             )
           )
         FOR UPDATE
       )
       UPDATE company_subscriptions s
       SET status = CASE
             WHEN s.status = 'trialing'
                  AND NOT s.cancel_at_period_end
                  AND s.provider_status = 'authorized'
               THEN 'pending'
             WHEN s.status = 'trialing' AND NOT s.cancel_at_period_end THEN 'expired'
             ELSE 'cancelled'
           END,
           cancelled_at = CASE
             WHEN s.status = 'trialing' AND NOT s.cancel_at_period_end THEN s.cancelled_at
             ELSE COALESCE(s.cancelled_at, $1)
           END,
           cancel_at_period_end = false,
           pending_plan_code = NULL,
           pending_employee_count = NULL,
           pending_amount_cents = NULL,
           plan_change_effective_at = NULL,
           renewal_employee_count = NULL,
           renewal_amount_cents = NULL,
           renewal_prepared_at = NULL,
           updated_at = now()
       FROM due
       WHERE s.id = due.id
       RETURNING s.*, due.previous_status, due.previous_cancel_at_period_end,
                 due.previous_provider_status`,
      [now],
    );
    return rows;
  },

  async findHistoryByCompany(
    client: PoolClient,
    firmId: string,
    companyId: string,
  ): Promise<CompanySubscriptionHistoryRow[]> {
    const { rows } = await client.query<CompanySubscriptionHistoryRow>(
      `SELECT *
       FROM company_subscription_history
       WHERE firm_id = $1 AND company_id = $2
       ORDER BY created_at DESC, id`,
      [firmId, companyId],
    );
    return rows;
  },

  async addHistory(client: PoolClient, entry: HistoryEntry): Promise<void> {
    await client.query(
      `INSERT INTO company_subscription_history (
         firm_id, company_id, subscription_id, actor_user_id, event_type,
         previous_plan_code, new_plan_code, previous_status, new_status,
         employee_count, amount_cents, effective_at, metadata
       )
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13::jsonb)`,
      [
        entry.firmId,
        entry.companyId,
        entry.subscriptionId,
        entry.actorUserId,
        entry.eventType,
        entry.previousPlanCode ?? null,
        entry.newPlanCode,
        entry.previousStatus ?? null,
        entry.newStatus,
        entry.employeeCount,
        entry.amountCents,
        entry.effectiveAt ?? null,
        JSON.stringify(entry.metadata ?? {}),
      ],
    );
  },

  async recordAudit(
    client: PoolClient,
    firmId: string,
    actorUserId: string | null,
    subscriptionId: string,
    action: "insert" | "update",
    operation: string,
    metadata: Record<string, unknown> = {},
  ): Promise<void> {
    await client.query(
      `INSERT INTO audit_logs (
         firm_id, actor_user_id, action, entity_table, entity_id, metadata
       )
       VALUES ($1, $2, $3, 'company_subscriptions', $4, $5::jsonb)`,
      [
        firmId,
        actorUserId,
        action,
        subscriptionId,
        JSON.stringify({ source: "company_billing", operation, ...metadata }),
      ],
    );
  },
};
