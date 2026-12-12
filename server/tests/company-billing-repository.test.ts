import assert from "node:assert/strict";
import { test } from "node:test";
import type { PoolClient } from "pg";
import { companyBillingRepository } from "../src/repositories/company-billing.repository.js";
import {
  companyBillingJobsRepository,
  enqueueExpiredTrialCancellation,
} from "../src/repositories/company-billing-jobs.repository.js";
import {
  companyBillingPaymentRepository,
} from "../src/repositories/company-billing-payment.repository.js";

function fakeClient(responseRows: unknown[] = []) {
  const calls: Array<{ sql: string; params: unknown[] }> = [];
  const client = {
    async query(sql: string, params: unknown[] = []) {
      calls.push({ sql, params });
      return { rows: responseRows };
    },
  } as unknown as PoolClient;
  return { client, calls };
}

function fakeClientWithResponses(responses: unknown[][]) {
  const calls: Array<{ sql: string; params: unknown[] }> = [];
  let responseIndex = 0;
  const client = {
    async query(sql: string, params: unknown[] = []) {
      calls.push({ sql, params });
      return { rows: responses[responseIndex++] ?? [] };
    },
  } as unknown as PoolClient;
  return { client, calls };
}

test("trial eligibility query is explicitly scoped to company and firm", async () => {
  const { client, calls } = fakeClient([{ used: true }]);
  const used = await companyBillingRepository.hasUsedTrial(
    client,
    "firm-a",
    "company-a",
  );

  assert.equal(used, true);
  assert.deepEqual(calls[0].params, ["firm-a", "company-a"]);
  assert.match(calls[0].sql, /firm_id = \$1/);
  assert.match(calls[0].sql, /company_id = \$2/);
  assert.match(calls[0].sql, /trial_started_at IS NOT NULL/);
});

test("provider payment updates are fenced by tenant, invoice, cycle and provider version", async () => {
  const { client, calls } = fakeClient();
  const cycleAt = new Date("2026-04-01T00:00:00Z");
  await companyBillingPaymentRepository.upsertPayment(client, {
    firmId: "firm-a", companyId: "company-a", subscriptionId: "subscription-a",
    providerPaymentId: "payment-a", invoiceId: "invoice-a",
    status: "approved", currency: "BRL", amountCents: 9900, paidAt: cycleAt,
    cycleAt, providerUpdatedAt: cycleAt, metadata: {},
  });
  assert.match(calls[0].sql, /company_billing_payments\.firm_id = EXCLUDED\.firm_id/);
  assert.match(calls[0].sql, /company_billing_payments\.cycle_at = EXCLUDED\.cycle_at/);
  assert.match(calls[0].sql, /company_billing_payments\.provider_updated_at <= EXCLUDED\.provider_updated_at/);
});

test("new contracts are blocked while an earlier provider cancellation is unresolved", async () => {
  const { client, calls } = fakeClient([{ unresolved: true }]);
  const unresolved = await companyBillingRepository.hasUnresolvedProviderSubscription(
    client,
    "firm-a",
    "company-a",
  );

  assert.equal(unresolved, true);
  assert.deepEqual(calls[0].params, ["firm-a", "company-a"]);
  assert.match(calls[0].sql, /s\.status IN \('cancelled', 'expired'\)/);
  assert.match(calls[0].sql, /s\.provider_status.*NOT IN \('cancelled', 'canceled'\)/);
  assert.match(calls[0].sql, /j\.status = 'completed'/);
});

test("expired trial preapprovals are queued for provider cancellation", async () => {
  const { client, calls } = fakeClient([{ id: "job-a" }]);
  await enqueueExpiredTrialCancellation(client, {
    id: "subscription-a",
    firm_id: "firm-a",
    company_id: "company-a",
  });

  assert.equal(calls[0].params[0], "cancel_provider_subscription");
  assert.equal(calls[0].params[1], "trial-expiry-cancel:subscription-a");
  assert.equal(calls[0].params[2], "subscription-a");
  assert.equal(calls[0].params[3], "firm-a");
  assert.equal(calls[0].params[4], "company-a");
});

test("trial checkout persists its provider link without leaving trialing state", async () => {
  const { client, calls } = fakeClient([]);
  await companyBillingRepository.saveCheckoutLink(
    client,
    "subscription-a",
    "firm-a",
    "company-a",
    "preapproval-a",
    "https://provider.example/checkout",
  );

  assert.deepEqual(calls[0].params, [
    "subscription-a",
    "firm-a",
    "company-a",
    "preapproval-a",
    "https://provider.example/checkout",
  ]);
  assert.match(calls[0].sql, /external_preapproval_id IS NULL\s+OR external_preapproval_id = \$4/);
});

test("due transitions only process expired trials and scheduled cancellations", async () => {
  const { client, calls } = fakeClient();
  const now = new Date("2026-03-01T00:00:00.000Z");
  await companyBillingRepository.processDueTransitions(client, now);

  assert.deepEqual(calls[0].params, [now]);
  assert.match(calls[0].sql, /status = 'trialing'[\s\S]*?trial_ends_at <= \$1/);
  assert.match(calls[0].sql, /cancel_at_period_end = true[\s\S]*?current_period_end <= \$1/);
  assert.match(calls[0].sql, /previous_status/);
  assert.match(calls[0].sql, /previous_cancel_at_period_end/);
  assert.match(calls[0].sql, /previous_provider_status/);
  assert.match(calls[0].sql, /provider_status = 'authorized'[\s\S]*?THEN 'pending'/);
  assert.match(calls[0].sql, /pending_plan_code = NULL/);
});

test("renewal preparation persists backend-calculated values under the firm scope", async () => {
  const { client, calls } = fakeClient([]);
  await companyBillingRepository.prepareRenewal(
    client,
    "subscription-a",
    "firm-a",
    12,
    25900,
  );

  assert.deepEqual(calls[0].params, [
    "subscription-a",
    "firm-a",
    12,
    25900,
    undefined,
    null,
  ]);
  assert.match(calls[0].sql, /renewal_employee_count = \$3/);
  assert.match(calls[0].sql, /renewal_amount_cents = \$4/);
  assert.match(calls[0].sql, /WHERE id = \$1 AND firm_id = \$2/);
});

test("scheduled provider cancellation is queued immediately to prevent a renewal race", async () => {
  const { client, calls } = fakeClient([{ id: "job-a" }]);
  await companyBillingJobsRepository.enqueue(client, {
    jobType: "cancel_provider_subscription",
    idempotencyKey: "cancel:subscription-a",
    subscriptionId: "subscription-a",
    firmId: "firm-a",
    companyId: "company-a",
    payload: { requestedAtPeriodEnd: true },
  });

  assert.equal(calls[0].params[10], null);
  assert.match(calls[0].sql, /available_at/);
  assert.match(calls[0].sql, /COALESCE\(\$11, now\(\)\)/);
});

test("repeated period-end cancellation expedites an existing pending provider job", async () => {
  const { client, calls } = fakeClientWithResponses([
    [],
    [{ id: "job-a" }],
  ]);
  const result = await companyBillingJobsRepository.enqueue(client, {
    jobType: "cancel_provider_subscription",
    idempotencyKey: "cancel:subscription-a",
    subscriptionId: "subscription-a",
    firmId: "firm-a",
    companyId: "company-a",
    payload: { requestedAtPeriodEnd: true },
  });

  assert.deepEqual(result, { id: "job-a", created: false });
  assert.equal(calls.length, 2);
  assert.match(calls[1].sql, /status = 'pending'/);
  assert.match(calls[1].sql, /available_at > now\(\)/);
});

test("renewal jobs exclude subscriptions scheduled for cancellation", async () => {
  const { client, calls } = fakeClient();
  await companyBillingJobsRepository.enqueueDueRenewals(
    client,
    new Date("2026-04-01T00:00:00.000Z"),
  );

  assert.match(calls[0].sql, /cancel_at_period_end = false/);
});

test("worker claims jobs with row locks and persists bounded retries", async () => {
  const { client, calls } = fakeClient();
  const now = new Date("2026-04-01T00:00:00.000Z");
  await companyBillingJobsRepository.claimBatch(client, now, 25);
  assert.match(calls[0].sql, /FOR UPDATE SKIP LOCKED/);
  assert.match(calls[0].sql, /locked_at <= \$1 - interval '5 minutes'/);

  const retryAt = new Date("2026-04-01T00:01:00.000Z");
  await companyBillingJobsRepository.fail(
    client,
    { id: "job-a", claim_token: "claim-a" },
    "mercadopago_http_503",
    retryAt,
    8,
  );
  assert.deepEqual(calls[1].params, [
    "job-a",
    "mercadopago_http_503",
    retryAt,
    8,
    "claim-a",
  ]);
  assert.match(calls[1].sql, /attempt_count >= \$4 THEN 'failed' ELSE 'pending'/);
});

test("failed worker jobs can be safely returned to the queue", async () => {
  const calls: Array<{ sql: string; params: unknown[] }> = [];
  const client = {
    async query(sql: string, params: unknown[] = []) {
      calls.push({ sql, params });
      return { rows: [], rowCount: 1 };
    },
  } as unknown as PoolClient;

  assert.equal(await companyBillingJobsRepository.reprocessFailed(client, "job-a"), true);
  assert.deepEqual(calls[0].params, ["job-a"]);
  assert.match(calls[0].sql, /status = 'pending'/);
  assert.match(calls[0].sql, /attempt_count = 0/);
  assert.match(calls[0].sql, /WHERE id = \$1 AND status = 'failed'/);
});
