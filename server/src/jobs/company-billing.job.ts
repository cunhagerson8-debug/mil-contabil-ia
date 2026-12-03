import { env } from "../config/env.js";
import { withPlatformContext } from "../db/withTenantContext.js";
import {
  companyBillingRepository,
  type CompanySubscriptionRow,
} from "../repositories/company-billing.repository.js";
import {
  enqueueExpiredTrialCancellation,
  companyBillingJobsRepository,
  type CompanyBillingJobRow,
} from "../repositories/company-billing-jobs.repository.js";
import { companyBillingPaymentRepository } from "../repositories/company-billing-payment.repository.js";
import { companyRepository } from "../repositories/company.repository.js";
import { employeeRepository } from "../repositories/employee.repository.js";
import {
  calculateCompanyMonthlyPrice,
} from "../services/company-billing-pricing.service.js";
import {
  getMercadoPagoClient,
  hasMercadoPagoAccessToken,
  type CompanyBillingMercadoPagoClient,
} from "../services/company-billing-mercadopago.client.js";
import {
  nextRetryAt,
  safeMercadoPagoErrorCode,
} from "../services/company-billing-mercadopago.mapping.js";
import { processCompanyBillingWebhook } from "../services/company-billing-webhook.service.js";
import { getRenewalPlan } from "../services/company-billing-policy.js";
import { ConflictError } from "../utils/errors.js";

const PROCESS_INTERVAL_MS = 30_000;
const JOB_BATCH_SIZE = 25;
const MAX_ATTEMPTS = 8;

function historyForWorker(
  subscription: CompanySubscriptionRow,
  eventType: string,
  metadata: Record<string, unknown> = {},
) {
  return {
    firmId: subscription.firm_id,
    companyId: subscription.company_id,
    subscriptionId: subscription.id,
    actorUserId: null,
    eventType,
    previousPlanCode: subscription.plan_code,
    newPlanCode: subscription.plan_code,
    previousStatus: subscription.status,
    newStatus: subscription.status,
    employeeCount: subscription.employee_count,
    amountCents: subscription.amount_cents,
    effectiveAt: new Date(),
    metadata,
  };
}

async function findJobSubscription(job: CompanyBillingJobRow) {
  if (!job.subscription_id || !job.firm_id) {
    throw new Error("O trabalho financeiro não está vinculado a uma assinatura.");
  }
  const subscription = await withPlatformContext((client) =>
    companyBillingRepository.findByIdForFirm(
      client,
      job.subscription_id!,
      job.firm_id!,
    ));
  if (!subscription) throw new Error("A assinatura do trabalho não existe mais.");
  if (job.company_id !== subscription.company_id) {
    throw new Error("A empresa do trabalho não corresponde à assinatura.");
  }
  return subscription;
}

async function syncRecurringAmount(
  job: CompanyBillingJobRow,
  gateway: CompanyBillingMercadoPagoClient,
): Promise<void> {
  const subscription = await findJobSubscription(job);
  if (
    subscription.status !== "active"
    || subscription.cancel_at_period_end
    || !subscription.external_preapproval_id
    || !subscription.current_period_end
  ) {
    return;
  }

  const planCode = getRenewalPlan(
    subscription.plan_code,
    subscription.pending_plan_code,
  );
  const quote = await withPlatformContext(async (client) => {
    const company = await companyRepository.findByIdForFirm(
      client,
      subscription.company_id,
      subscription.firm_id,
    );
    if (!company) throw new Error("A empresa da assinatura não existe mais.");
    const employeeCount = await employeeRepository.countBillableEmployees(
      client,
      subscription.company_id,
      subscription.firm_id,
    );
    return {
      employeeCount,
      pricing: calculateCompanyMonthlyPrice(planCode, employeeCount),
    };
  });

  if (quote.pricing.consultationRequired || quote.pricing.totalAmountCents === null) {
    const paused = await updateAndVerifyProviderSubscription(
      gateway,
      subscription,
      { status: "paused" },
      job.id,
      (remote) => remote.status === "paused",
    );
    await withPlatformContext(async (client) => {
      const current = await companyBillingRepository.findByIdForFirm(
        client,
        subscription.id,
        subscription.firm_id,
      );
      if (!current || current.company_id !== subscription.company_id) {
        throw new ConflictError("A associação tenant da assinatura foi alterada.");
      }
      const eventRecorded = await companyBillingPaymentRepository.recordBillingEvent(
        client,
        {
          firmId: current.firm_id,
          companyId: current.company_id,
          subscriptionId: current.id,
          eventId: job.idempotency_key,
          requestId: job.id,
          topic: "worker_recurring_amount_sync",
          providerPaymentId: null,
          paymentStatus: "commercial_review_required",
          amountCents: null,
          metadata: { employeeCount: quote.employeeCount },
        },
      );
      const updated = await companyBillingRepository.updateProviderSubscriptionState(
        client,
        current.id,
        current.firm_id,
        current.company_id,
        {
          providerStatus: paused.status ?? "paused",
          localStatus: "paused",
          nextPaymentAt: null,
        },
      );
      if (!updated) throw new Error("Não foi possível suspender a cobrança automática.");
      if (!eventRecorded) return;

      await companyBillingRepository.addHistory(client, {
        ...historyForWorker(current, "commercial_review_required", {
          employeeCount: quote.employeeCount,
          providerStatus: paused.status,
        }),
        newStatus: updated.status,
      });
      await companyBillingRepository.recordAudit(
        client,
        updated.firm_id,
        null,
        updated.id,
        "update",
        "renewal_requires_commercial_review",
        { employeeCount: quote.employeeCount, jobId: job.id },
      );
    });
    return;
  }

  const amountCents = quote.pricing.totalAmountCents;
  const periodEnd = new Date(subscription.current_period_end);
  const remote = await updateAndVerifyProviderSubscription(
    gateway,
    subscription,
    {
      auto_recurring: {
        transaction_amount: amountCents / 100,
        currency_id: "BRL",
      },
    },
    job.id,
    (current) =>
      current.status === "authorized"
      && current.auto_recurring?.currency_id === "BRL"
      && Math.round((current.auto_recurring.transaction_amount ?? NaN) * 100)
        === amountCents,
  );

  await withPlatformContext(async (client) => {
    const updated = await companyBillingRepository.prepareRenewal(
      client,
      subscription.id,
      subscription.firm_id,
      quote.employeeCount,
      amountCents,
      periodEnd,
      remote.status,
    );
    if (!updated) return;
    const eventRecorded = await companyBillingPaymentRepository.recordBillingEvent(
      client,
      {
        firmId: updated.firm_id,
        companyId: updated.company_id,
        subscriptionId: updated.id,
        eventId: job.idempotency_key,
        requestId: job.id,
        topic: "worker_recurring_amount_sync",
        providerPaymentId: null,
        paymentStatus: "recurring_amount_updated",
        amountCents,
        metadata: {
          planCode,
          employeeCount: quote.employeeCount,
          effectiveAt: periodEnd.toISOString(),
        },
      },
    );
    if (!eventRecorded) return;

    await companyBillingRepository.addHistory(client, {
      ...historyForWorker(updated, "renewal_prepared", {
        providerStatus: remote.status,
        jobId: job.id,
      }),
      newPlanCode: planCode,
      employeeCount: quote.employeeCount,
      amountCents,
      effectiveAt: periodEnd,
    });
    await companyBillingRepository.recordAudit(
      client,
      updated.firm_id,
      null,
      updated.id,
      "update",
      "sync_recurring_amount",
      {
        jobId: job.id,
        planCode,
        employeeCount: quote.employeeCount,
        amountCents,
        effectiveAt: periodEnd.toISOString(),
      },
    );
  });
}

async function cancelProviderSubscription(
  job: CompanyBillingJobRow,
  gateway: CompanyBillingMercadoPagoClient,
): Promise<void> {
  const subscription = await findJobSubscription(job);
  if (!subscription.external_preapproval_id) return;
  await updateAndVerifyProviderSubscription(
    gateway,
    subscription,
    { status: "cancelled" },
    job.id,
    (remote) => ["cancelled", "canceled"].includes(remote.status ?? ""),
  );
}

async function updateAndVerifyProviderSubscription(
  gateway: CompanyBillingMercadoPagoClient,
  subscription: CompanySubscriptionRow,
  body: Parameters<CompanyBillingMercadoPagoClient["updatePreapproval"]>[1],
  idempotencyKey: string,
  verify: (remote: Awaited<ReturnType<CompanyBillingMercadoPagoClient["getPreapproval"]>>) => boolean,
) {
  const externalId = subscription.external_preapproval_id;
  if (!externalId) throw new Error("A assinatura não possui vínculo com o Mercado Pago.");
  try {
    await gateway.updatePreapproval(externalId, body, idempotencyKey);
  } catch (error) {
    const current = await gateway.getPreapproval(externalId);
    if (
      current.id === externalId
      && current.external_reference === subscription.id
      && verify(current)
    ) {
      return current;
    }
    throw error;
  }
  const current = await gateway.getPreapproval(externalId);
  if (
    current.id !== externalId
    || current.external_reference !== subscription.id
    || !verify(current)
  ) {
    throw new Error("O Mercado Pago não confirmou a atualização da assinatura.");
  }
  return current;
}

async function processJob(
  job: CompanyBillingJobRow,
  gateway: CompanyBillingMercadoPagoClient,
): Promise<void> {
  switch (job.job_type) {
    case "webhook_notification":
      await processCompanyBillingWebhook(job, gateway);
      return;
    case "sync_recurring_amount":
      await syncRecurringAmount(job, gateway);
      return;
    case "cancel_provider_subscription":
      await cancelProviderSubscription(job, gateway);
      return;
  }
}

async function processDueTransitions(now: Date): Promise<number> {
  return withPlatformContext(async (client) => {
    const due = await companyBillingRepository.processDueTransitions(client, now);
    for (const subscription of due) {
      const expiredTrial = subscription.previous_status === "trialing"
        && !subscription.previous_cancel_at_period_end;
      if (
        expiredTrial
        && subscription.status === "expired"
        && subscription.external_preapproval_id
        && !["cancelled", "canceled"].includes(subscription.previous_provider_status ?? "")
      ) {
        await enqueueExpiredTrialCancellation(client, subscription);
      }
      await companyBillingRepository.addHistory(client, {
        ...historyForWorker(
          subscription,
          expiredTrial ? "trial_expired" : "cancelled",
          { processedBy: "company_billing_worker" },
        ),
        previousStatus: subscription.previous_status,
        newStatus: subscription.status,
        effectiveAt: now,
      });
      await companyBillingRepository.recordAudit(
        client,
        subscription.firm_id,
        null,
        subscription.id,
        "update",
        "company_billing_worker_transition",
        { status: subscription.status },
      );
    }
    return due.length;
  });
}

export async function runCompanyBillingWorkerOnce(
  now = new Date(),
): Promise<{ queuedRenewals: number; processedJobs: number; transitions: number }> {
  const queuedRenewals = await withPlatformContext((client) =>
    companyBillingJobsRepository.enqueueDueRenewals(client, now));
  let processedJobs = 0;

  if (hasMercadoPagoAccessToken()) {
    const jobs = await withPlatformContext((client) =>
      companyBillingJobsRepository.claimBatch(client, now, JOB_BATCH_SIZE));
    const gateway = getMercadoPagoClient();
    for (const job of jobs) {
      try {
        await processJob(job, gateway);
        await withPlatformContext((client) =>
          companyBillingJobsRepository.complete(client, job.id));
        processedJobs += 1;
      } catch (error) {
        const errorCode = safeMercadoPagoErrorCode(error);
        await withPlatformContext((client) =>
          companyBillingJobsRepository.fail(
            client,
            job.id,
            errorCode,
            nextRetryAt(now, job.attempt_count),
            MAX_ATTEMPTS,
          ));
        console.error("[company-billing-worker] job failed", {
          jobId: job.id,
          errorCode,
        });
      }
    }
  }

  const transitions = await processDueTransitions(now);
  return { queuedRenewals, processedJobs, transitions };
}

export function startCompanyBillingJob(): NodeJS.Timeout {
  let running = false;
  async function run(): Promise<void> {
    if (running) return;
    running = true;
    try {
      await runCompanyBillingWorkerOnce();
    } catch (error) {
      console.error(
        "[company-billing-worker] cycle failed",
        safeMercadoPagoErrorCode(error),
      );
    } finally {
      running = false;
    }
  }

  void run();
  const interval = setInterval(() => void run(), PROCESS_INTERVAL_MS);
  interval.unref();
  console.log(
    `[company-billing-worker] Worker de faturamento iniciado (${env.nodeEnv}).`,
  );
  return interval;
}
