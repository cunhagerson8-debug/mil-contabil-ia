import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { test } from "node:test";
import type {
  CompanyBillingMercadoPagoClient,
  ProviderPayment,
  ProviderPreapproval,
} from "../src/services/company-billing-mercadopago.client.js";
import type {
  CompanySubscriptionRow,
} from "../src/repositories/company-billing.repository.js";
import type {
  CompanyBillingJobRow,
} from "../src/repositories/company-billing-jobs.repository.js";
import {
  buildPreapprovalCheckout,
  mercadoPagoBillingEventId,
  mercadoPagoWebhookRequestKey,
  nextRetryAt,
  safeMercadoPagoErrorCode,
} from "../src/services/company-billing-mercadopago.mapping.js";
import {
  verifyMercadoPagoWebhookSignature,
} from "../src/services/company-billing-mercadopago.client.js";
import {
  getPaymentApplication,
  providerStatusDecision,
  resolveMercadoPagoNotification,
} from "../src/services/company-billing-webhook.processor.js";

const subscriptionId = "123e4567-e89b-42d3-a456-426614174000";
const firmId = "123e4567-e89b-42d3-a456-426614174001";
const companyId = "123e4567-e89b-42d3-a456-426614174002";
const providerSubscriptionId = "preapproval-123";

function makeSubscription(
  overrides: Partial<CompanySubscriptionRow> = {},
): CompanySubscriptionRow {
  return {
    id: subscriptionId,
    firm_id: firmId,
    company_id: companyId,
    plan_code: "essential",
    status: "pending",
    employee_count: 2,
    amount_cents: 9900,
    currency: "BRL",
    payment_provider: "mercadopago",
    external_preapproval_id: providerSubscriptionId,
    external_customer_id: null,
    checkout_idempotency_key: "123e4567-e89b-42d3-a456-426614174003",
    checkout_url: "https://www.mercadopago.com.br/checkout",
    provider_status: "authorized",
    last_payment_id: null,
    last_payment_status: null,
    delinquent_since: null,
    trial_started_at: null,
    trial_ends_at: null,
    current_period_start: null,
    current_period_end: null,
    pending_plan_code: null,
    pending_employee_count: null,
    pending_amount_cents: null,
    plan_change_effective_at: null,
    renewal_employee_count: null,
    renewal_amount_cents: null,
    renewal_prepared_at: null,
    renewal_prepared_for_period_end: null,
    cancel_at_period_end: false,
    cancelled_at: null,
    created_at: "2026-01-01T00:00:00.000Z",
    updated_at: "2026-01-01T00:00:00.000Z",
    ...overrides,
  };
}

function makeJob(
  topic: string,
  resourceId: string,
): CompanyBillingJobRow {
  return {
    id: "job-1",
    job_type: "webhook_notification",
    idempotency_key: `mercadopago:${topic}:event-1`,
    subscription_id: null,
    firm_id: null,
    company_id: null,
    provider_event_id: "event-1",
    provider_request_id: "request-1",
    notification_topic: topic,
    provider_resource_id: resourceId,
    payload: {},
    status: "processing",
    attempt_count: 1,
    available_at: "2026-01-01T00:00:00.000Z",
    locked_at: "2026-01-01T00:00:00.000Z",
    claim_token: "fixture-attempt",
    last_error_code: null,
  };
}

function signedWebhook(
  secret: string,
  requestId: string,
  dataId: string,
  timestamp: number,
): string {
  const manifest = `id:${dataId};request-id:${requestId};ts:${timestamp};`;
  const digest = createHmac("sha256", secret).update(manifest).digest("hex");
  return `ts=${timestamp},v1=${digest}`;
}

test("checkout mapping sends the backend amount and defers trial billing until its end", () => {
  const trial = makeSubscription({
    status: "trialing",
    trial_started_at: "2026-01-01T00:00:00.000Z",
    trial_ends_at: "2026-01-18T00:00:00.000Z",
  });
  const request = buildPreapprovalCheckout(trial, " billing@example.com ", {
    backUrl: "https://app.example.com/billing",
    notificationUrl: "https://api.example.com/api/company-billing/webhooks/mercadopago",
  }, new Date("2026-01-10T00:00:00.000Z"));

  assert.equal(request.body.payer_email, "billing@example.com");
  assert.equal(request.body.auto_recurring.transaction_amount, 99);
  assert.equal(
    request.body.auto_recurring.start_date,
    "2026-01-18T00:00:00.000Z",
  );
  assert.equal(request.body.external_reference, subscriptionId);
  assert.equal(request.idempotencyKey, trial.checkout_idempotency_key);
  const expiredTrial = buildPreapprovalCheckout(
    { ...trial, trial_ends_at: "2026-01-05T00:00:00.000Z" },
    "billing@example.com",
    {
      backUrl: "https://app.example.com/billing",
      notificationUrl: "https://api.example.com/webhooks",
    },
    new Date("2026-01-10T00:00:00.000Z"),
  );
  assert.equal(expiredTrial.body.auto_recurring.start_date, undefined);
  assert.throws(() =>
    buildPreapprovalCheckout(trial, "not-an-email", {
      backUrl: "https://app.example.com/billing",
      notificationUrl: "https://api.example.com/webhooks",
    }));
});

test("payment notifications resolve through verified provider resources and tenant subscription", async () => {
  const subscription = makeSubscription();
  const providerPayment = {
    id: 456,
    status: "approved",
    currency_id: "BRL",
    transaction_amount: 99,
    date_approved: "2026-01-15T12:00:00.000Z",
    date_last_updated: "2026-01-15T12:00:01.000Z",
    external_reference: subscription.id,
  } as ProviderPayment;
  const providerPreapproval = {
    id: providerSubscriptionId,
    external_reference: subscription.id,
    status: "authorized",
    next_payment_date: "2026-02-15T12:00:00.000Z",
  } as ProviderPreapproval;
  const gateway = {
    getPayment: async () => providerPayment,
    getPreapproval: async () => providerPreapproval,
    findInvoiceByPayment: async () => ({ id: "567", preapproval_id: providerSubscriptionId, debit_date: "2026-01-15T12:00:00Z", payment: { id: "456", status: "approved", status_detail: "accredited" } }),
    findPreapprovalByReference: async () => null,
    getInvoice: async () => {
      throw new Error("Invoice lookup was not expected.");
    },
    createPreapproval: async () => providerPreapproval,
    updatePreapproval: async () => providerPreapproval,
  } satisfies CompanyBillingMercadoPagoClient;

  const result = await resolveMercadoPagoNotification(
    makeJob("payment", String(providerPayment.id)),
    gateway,
    {
      findInvoiceIdByPayment: async () => null,
      findByExternalPreapproval: async (id) =>
        id === providerSubscriptionId ? subscription : null,
    },
  );

  assert.equal(result.kind, "payment");
  if (result.kind !== "payment") return;
  assert.equal(result.amountCents, 9900);
  assert.equal(result.approvedAt?.toISOString(), "2026-01-15T12:00:00.000Z");
  assert.equal(result.subscription.firm_id, firmId);
  assert.equal(result.subscription.company_id, companyId);
});

test("payment notifications reject mismatched provider subscription references", async () => {
  const subscription = makeSubscription();
  const gateway = {
    getPayment: async () => ({
      id: 456,
      status: "approved",
      currency_id: "BRL",
      transaction_amount: 99,
      date_approved: "2026-01-15T12:00:00.000Z",
    date_last_updated: "2026-01-15T12:00:01.000Z",
      external_reference: subscription.id,
    } as ProviderPayment),
    getPreapproval: async () => ({
      id: providerSubscriptionId,
      external_reference: "another-subscription",
      status: "authorized",
    } as ProviderPreapproval),
    findInvoiceByPayment: async () => ({ id: "567", preapproval_id: providerSubscriptionId, debit_date: "2026-01-15T12:00:00Z", payment: { id: "456", status: "approved", status_detail: "accredited" } }),
    findPreapprovalByReference: async () => null,
    getInvoice: async () => {
      throw new Error("Invoice lookup was not expected.");
    },
    createPreapproval: async () => ({} as ProviderPreapproval),
    updatePreapproval: async () => ({} as ProviderPreapproval),
  } satisfies CompanyBillingMercadoPagoClient;

  await assert.rejects(
    resolveMercadoPagoNotification(
      makeJob("payment", "456"),
      gateway,
      {
        findInvoiceIdByPayment: async () => null,
        findByExternalPreapproval: async () => subscription,
      },
    ),
    /não corresponde ao vínculo local/,
  );
});

function decision(
  subscription: CompanySubscriptionRow,
  status: string,
  cycle = "2026-01-15T12:00:00Z",
  amountCents = 9900,
  id = 456,
) {
  return getPaymentApplication(subscription, {
    payment: { id, status },
    providerSubscription: { status: "authorized" },
    cycleAt: new Date(cycle),
    providerUpdatedAt: new Date(new Date(cycle).getTime() + 1000),
    amountCents,
    nextPaymentAt: null,
  });
}

test("regularização só aplica o pagamento vigente e preserva contratos cancelados", () => {
  const pending = makeSubscription({ status: "pending" });
  assert.equal(decision(pending, "pending").reason, "non_final_payment");
  assert.equal(decision(pending, "rejected").reason, "applied");
  assert.equal(decision(pending, "approved").reason, "applied");
  assert.equal(decision(makeSubscription({ status: "cancelled" }), "approved").reason, "terminal_subscription");
  const active = makeSubscription({
    status: "active", last_payment_id: "456", last_payment_status: "approved",
    last_payment_cycle_at: "2026-01-15T12:00:00Z",
    current_period_start: "2026-01-15T12:00:00Z", current_period_end: "2026-02-15T12:00:00Z",
  });
  assert.equal(decision(active, "approved").reason, "duplicate_payment_status");
  assert.equal(decision(active, "rejected", undefined, 9900, 455).reason, "cycle_already_paid");
  assert.equal(decision(active, "refunded").reason, "applied");
  assert.equal(decision(active, "approved", "2026-03-15T12:00:00Z", 9900, 457).reason, "different_cycle");
});

test("renovação aplica o plano preparado apenas no ciclo e valor previstos", () => {
  const active = makeSubscription({
    status: "active", current_period_start: "2026-01-15T12:00:00Z",
    current_period_end: "2026-02-15T12:00:00Z", last_payment_cycle_at: "2026-01-15T12:00:00Z",
    last_payment_id: "455", last_payment_status: "approved",
    pending_plan_code: "professional", pending_employee_count: 11, pending_amount_cents: 22900,
    plan_change_effective_at: "2026-02-15T12:00:00Z", renewal_prepared_for_period_end: "2026-02-15T12:00:00Z",
    renewal_employee_count: 12, renewal_amount_cents: 25900,
  });
  assert.equal(decision(active, "approved", "2026-01-15T12:00:00Z", 25900).reason, "cycle_already_paid");
  assert.equal(decision(active, "approved", "2026-02-15T12:00:00Z", 9900).reason, "unexpected_amount");
  const renewal = decision(active, "approved", "2026-02-15T12:00:00Z", 25900);
  assert.equal(renewal.reason, "applied");
  if (renewal.reason !== "applied") return;
  assert.equal(renewal.appliedPlanCode, "professional");
  assert.equal(renewal.appliedEmployeeCount, 12);
  assert.equal(renewal.appliedAmountCents, 25900);
  assert.equal(renewal.clearPendingPlan, true);
});

test("confirmed provider cancellation is applied even when cancellation was scheduled", async () => {
  const subscription = makeSubscription({
    status: "active",
    cancel_at_period_end: true,
  });
  const gateway = {
    getPreapproval: async () => ({
      id: providerSubscriptionId,
      external_reference: subscription.id,
      status: "cancelled",
    } as ProviderPreapproval),
    getPayment: async () => ({} as ProviderPayment),
    findInvoiceByPayment: async () => ({ id: "567", preapproval_id: providerSubscriptionId, debit_date: "2026-01-15T12:00:00Z", payment: { id: "456", status: "approved", status_detail: "accredited" } }),
    findPreapprovalByReference: async () => null,
    getInvoice: async () => ({}),
    createPreapproval: async () => ({} as ProviderPreapproval),
    updatePreapproval: async () => ({} as ProviderPreapproval),
  } satisfies CompanyBillingMercadoPagoClient;
  const result = await resolveMercadoPagoNotification(
    makeJob("subscription_preapproval", providerSubscriptionId),
    gateway,
    {
      findInvoiceIdByPayment: async () => null,
      findByExternalPreapproval: async () => subscription,
    },
  );

  assert.equal(result.kind, "subscription");
  if (result.kind === "subscription") {
    assert.equal(result.localStatus, "cancelled");
  }
});

test("suspension is applied only when the provider reports a paused subscription", async () => {
  const subscription = makeSubscription({ status: "active" });
  const gateway = {
    getPreapproval: async () => ({
      id: providerSubscriptionId,
      external_reference: subscription.id,
      status: "paused",
    } as ProviderPreapproval),
    getPayment: async () => ({} as ProviderPayment),
    findInvoiceByPayment: async () => ({ id: "567", preapproval_id: providerSubscriptionId, debit_date: "2026-01-15T12:00:00Z", payment: { id: "456", status: "approved", status_detail: "accredited" } }),
    findPreapprovalByReference: async () => null,
    getInvoice: async () => ({}),
    createPreapproval: async () => ({} as ProviderPreapproval),
    updatePreapproval: async () => ({} as ProviderPreapproval),
  } satisfies CompanyBillingMercadoPagoClient;
  const result = await resolveMercadoPagoNotification(
    makeJob("subscription_preapproval", providerSubscriptionId),
    gateway,
    {
      findInvoiceIdByPayment: async () => null,
      findByExternalPreapproval: async () => subscription,
    },
  );

  assert.equal(result.kind, "subscription");
  if (result.kind === "subscription") {
    assert.equal(result.localStatus, "paused");
  }
});

test("provider reauthorization keeps paused subscriptions blocked until a payment is approved", async () => {
  const subscription = makeSubscription({
    status: "paused",
    provider_status: "paused",
    current_period_end: "2026-02-15T12:00:00.000Z",
  });
  const gateway = {
    getPreapproval: async () => ({
      id: providerSubscriptionId,
      external_reference: subscription.id,
      status: "authorized",
    } as ProviderPreapproval),
    getPayment: async () => ({} as ProviderPayment),
    findInvoiceByPayment: async () => ({ id: "567", preapproval_id: providerSubscriptionId, debit_date: "2026-01-15T12:00:00Z", payment: { id: "456", status: "approved", status_detail: "accredited" } }),
    findPreapprovalByReference: async () => null,
    getInvoice: async () => ({}),
    createPreapproval: async () => ({} as ProviderPreapproval),
    updatePreapproval: async () => ({} as ProviderPreapproval),
  } satisfies CompanyBillingMercadoPagoClient;
  const result = await resolveMercadoPagoNotification(
    makeJob("subscription_preapproval", providerSubscriptionId),
    gateway,
    {
      findInvoiceIdByPayment: async () => null,
      findByExternalPreapproval: async () => subscription,
    },
  );

  assert.equal(result.kind, "subscription");
  if (result.kind === "subscription") {
    assert.equal(result.localStatus, "paused");
  }
  assert.equal(
    providerStatusDecision({
      ...subscription,
      status: "active",
      cancel_at_period_end: true,
    }, "cancelled"),
    "active",
  );
  assert.equal(
    providerStatusDecision({
      ...subscription,
      cancel_at_period_end: true,
    }, "authorized"),
    "paused",
  );
});

test("webhook retries are verified per attempt without widening the replay window", () => {
  const secret = "local-test-secret";
  const firstTimestamp = 1_800_000_000;
  const retryTimestamp = firstTimestamp + 15 * 60;
  const dataId = "456";
  const firstRequestId = "request-1";
  const retryRequestId = "request-2";
  const firstSignature = signedWebhook(
    secret,
    firstRequestId,
    dataId,
    firstTimestamp,
  );
  const retrySignature = signedWebhook(
    secret,
    retryRequestId,
    dataId,
    retryTimestamp,
  );

  assert.doesNotThrow(() => verifyMercadoPagoWebhookSignature({
    signature: firstSignature,
    requestId: firstRequestId,
    dataId,
    secret,
    now: () => firstTimestamp * 1000,
  }));
  assert.doesNotThrow(() => verifyMercadoPagoWebhookSignature({
    signature: retrySignature,
    requestId: retryRequestId,
    dataId,
    secret,
    now: () => retryTimestamp * 1000,
  }));
  assert.throws(() => verifyMercadoPagoWebhookSignature({
    signature: firstSignature,
    requestId: firstRequestId,
    dataId,
    secret,
    now: () => retryTimestamp * 1000,
  }));
  assert.throws(() => verifyMercadoPagoWebhookSignature({
    signature: signedWebhook(
      secret,
      retryRequestId,
      dataId,
      retryTimestamp - 301,
    ),
    requestId: retryRequestId,
    dataId,
    secret,
    now: () => retryTimestamp * 1000,
  }));

  const firstRequestKey = mercadoPagoWebhookRequestKey(
    "payment",
    dataId,
    firstRequestId,
  );
  const retryRequestKey = mercadoPagoWebhookRequestKey(
    "payment",
    dataId,
    retryRequestId,
  );
  assert.notEqual(firstRequestKey, retryRequestKey);
  assert.equal(
    mercadoPagoBillingEventId(
      "payment",
      dataId,
      "notification-123",
      firstRequestKey,
    ),
    mercadoPagoBillingEventId(
      "payment",
      dataId,
      "notification-123",
      retryRequestKey,
    ),
  );
  assert.notEqual(
    mercadoPagoBillingEventId("payment", dataId, null, firstRequestKey),
    mercadoPagoBillingEventId("payment", dataId, null, retryRequestKey),
  );
  assert.equal(
    mercadoPagoWebhookRequestKey("payment", dataId, firstRequestId),
    mercadoPagoWebhookRequestKey("payment", dataId, firstRequestId),
  );
});

test("worker retry delay is bounded and provider errors expose only safe codes", () => {
  const now = new Date("2026-01-01T00:00:00.000Z");
  assert.equal(nextRetryAt(now, 1).getTime() - now.getTime(), 60_000);
  assert.equal(nextRetryAt(now, 10).getTime() - now.getTime(), 3_600_000);
  assert.equal(safeMercadoPagoErrorCode({ status: 503 }), "mercadopago_http_503");
  assert.equal(safeMercadoPagoErrorCode(new Error("token secret")), "mercadopago_request_failed");
});
