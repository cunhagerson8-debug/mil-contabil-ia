import { env } from "../config/env.js";
import type { PoolClient } from "pg";
import { z } from "zod";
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
  parseProviderDate,
  safeMercadoPagoErrorCode,
} from "../services/company-billing-mercadopago.mapping.js";
import { processCompanyBillingWebhook } from "../services/company-billing-webhook.service.js";
import { getRenewalPlan } from "../services/company-billing-policy.js";
import { ConflictError } from "../utils/errors.js";
import { bindProviderCheckout, renewalJobKey } from "../services/company-billing.service.js";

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

async function lockJobSubscription(client: PoolClient, job: CompanyBillingJobRow) {
  if (!job.subscription_id || !job.firm_id) throw new Error("Job financeiro sem assinatura.");
  const subscription = await companyBillingRepository.findForUpdate(client, job.subscription_id, job.firm_id);
  if (!subscription || subscription.company_id !== job.company_id) {
    throw new Error("A assinatura do job não pertence à empresa informada.");
  }
  const claim = await companyBillingJobsRepository.lockClaim(client, job);
  return claim ? { subscription, claim } : null;
}

function renewalPeriod(subscription: CompanySubscriptionRow, job: CompanyBillingJobRow) {
  if (subscription.status !== "active" || subscription.cancel_at_period_end
    || !subscription.external_preapproval_id || !subscription.current_period_end) return null;
  const end = new Date(subscription.current_period_end);
  if (job.idempotency_key !== renewalJobKey(subscription.id, end)
    || (typeof job.payload.periodEnd === "string" && new Date(job.payload.periodEnd).getTime() !== end.getTime())
    || (subscription.renewal_prepared_for_period_end
      && new Date(subscription.renewal_prepared_for_period_end).getTime() === end.getTime())) return null;
  return end;
}

const renewalQuoteSchema = z.object({
  planCode: z.enum(["essential", "professional", "enterprise"]),
  employeeCount: z.number().int().nonnegative(),
  amountCents: z.number().int().positive().nullable(),
});

async function syncRecurringAmount(job: CompanyBillingJobRow, gateway: CompanyBillingMercadoPagoClient) {
  const prepared = await withPlatformContext(async (client) => {
    const locked = await lockJobSubscription(client, job);
    if (!locked || !renewalPeriod(locked.subscription, locked.claim)) return false;
    if (locked.claim.payload.quote) return true;
    const { subscription } = locked;
    const planCode = getRenewalPlan(subscription.plan_code, subscription.pending_plan_code);
    const company = await companyRepository.findByIdForFirm(client, subscription.company_id, subscription.firm_id);
    if (!company) throw new Error("Empresa da assinatura não encontrada.");
    const employeeCount = await employeeRepository.countBillableEmployees(client, subscription.company_id, subscription.firm_id);
    const pricing = calculateCompanyMonthlyPrice(planCode, employeeCount);
    await companyBillingJobsRepository.saveRenewalQuote(client, locked.claim, {
      planCode, employeeCount, amountCents: pricing.totalAmountCents,
    });
    return true;
  });
  if (!prepared) return;

  await withPlatformContext(async (client) => {
    const locked = await lockJobSubscription(client, job);
    if (!locked) return;
    const { subscription, claim } = locked;
    const periodEnd = renewalPeriod(subscription, claim);
    if (!periodEnd) return;
    const { planCode, employeeCount, amountCents } = renewalQuoteSchema.parse(claim.payload.quote);
    const { id, firm_id: firmId, company_id: companyId } = subscription;
    const pause = amountCents === null;
    const remote = await updateAndVerifyProviderSubscription(
      gateway, subscription,
      pause ? { status: "paused" }
        : { auto_recurring: { transaction_amount: amountCents / 100, currency_id: "BRL" } },
      job.id,
      (current) => pause ? current.status === "paused"
        : current.status === "authorized" && current.auto_recurring?.currency_id === "BRL"
          && Math.round((current.auto_recurring.transaction_amount ?? NaN) * 100) === amountCents,
      periodEnd,
    );
    const updated = pause
      ? await companyBillingRepository.updateProviderSubscriptionState(client, id, firmId, companyId, {
          providerStatus: "paused", localStatus: "paused",
        })
      : await companyBillingRepository.prepareRenewal(client, id, firmId, employeeCount, amountCents, periodEnd, remote.status);
    if (!updated) throw new ConflictError("A assinatura mudou durante a preparação da renovação.");

    const event = pause ? "commercial_review_required" : "renewal_prepared";
    const metadata = { planCode, employeeCount, amountCents, periodEnd: periodEnd.toISOString(), jobId: job.id };
    if (await companyBillingPaymentRepository.recordBillingEvent(client, {
      firmId, companyId, subscriptionId: id, eventId: job.idempotency_key, requestId: job.id,
      topic: "worker_recurring_amount_sync", providerPaymentId: null,
      paymentStatus: pause ? event : "recurring_amount_updated", amountCents, metadata,
    })) {
      await companyBillingRepository.addHistory(client, {
        ...historyForWorker(subscription, event, metadata), newStatus: updated.status,
        newPlanCode: planCode, employeeCount, amountCents, effectiveAt: periodEnd,
      });
      await companyBillingRepository.recordAudit(client, firmId, null, id, "update", event, metadata);
    }
  });
}

async function reconcileCheckout(job: CompanyBillingJobRow, gateway: CompanyBillingMercadoPagoClient) {
  await withPlatformContext(async (client) => {
    const locked = await lockJobSubscription(client, job);
    if (!locked || locked.subscription.external_preapproval_id) return;
    const { subscription, claim } = locked;
    const payerEmail = typeof claim.payload.payerEmail === "string" ? claim.payload.payerEmail : undefined;
    const remote = await gateway.findPreapprovalByReference(subscription.id, payerEmail);
    if (!remote) throw new Error("Contrato ainda não localizado no provedor.");
    await bindProviderCheckout(client, subscription, remote, null);
  });
}

async function cancelProviderSubscription(job: CompanyBillingJobRow, gateway: CompanyBillingMercadoPagoClient) {
  await withPlatformContext(async (client) => {
    const locked = await lockJobSubscription(client, job);
    if (!locked) return;
    const { subscription } = locked;
    if (!subscription.external_preapproval_id) return;
    await updateAndVerifyProviderSubscription(
      gateway, subscription, { status: "canceled" }, job.id,
      (remote) => ["cancelled", "canceled"].includes(remote.status ?? ""),
    );
    if (subscription.provider_status === "canceled") return;
    await companyBillingRepository.updateProviderSubscriptionState(
      client, subscription.id, subscription.firm_id, subscription.company_id,
      { providerStatus: "canceled", localStatus: subscription.status },
    );
    await companyBillingRepository.recordAudit(client, subscription.firm_id, null, subscription.id,
      "update", "mercadopago_cancellation_confirmed", {
        jobId: job.id, atPeriodEnd: subscription.cancel_at_period_end,
        effectiveAt: subscription.cancel_at_period_end ? subscription.current_period_end : subscription.cancelled_at,
      });
  });
}

async function updateAndVerifyProviderSubscription(
  gateway: CompanyBillingMercadoPagoClient,
  subscription: CompanySubscriptionRow,
  body: Parameters<CompanyBillingMercadoPagoClient["updatePreapproval"]>[1],
  idempotencyKey: string,
  verify: (remote: Awaited<ReturnType<CompanyBillingMercadoPagoClient["getPreapproval"]>>) => boolean,
  periodEnd?: Date,
) {
  const externalId = subscription.external_preapproval_id;
  if (!externalId) throw new Error("A assinatura não possui vínculo com o Mercado Pago.");
  async function readRemote() {
    const remote = await gateway.getPreapproval(externalId!);
    if (remote.id !== externalId || remote.external_reference !== subscription.id) {
      throw new Error("O contrato remoto não corresponde à assinatura local.");
    }
    const due = parseProviderDate(remote.next_payment_date);
    if (periodEnd && due && Math.abs(due.getTime() - periodEnd.getTime()) >= 86_400_000) {
      throw new Error("O provedor já está em outro ciclo de renovação.");
    }
    return remote;
  }
  const before = await readRemote();
  const remoteDue = parseProviderDate(before.next_payment_date);
  if (verify(before)) return before;
  if (periodEnd && (!remoteDue || before.status !== "authorized")) {
    throw new Error("O provedor não confirmou o ciclo autorizado para alteração.");
  }

  try {
    await gateway.updatePreapproval(externalId, body, idempotencyKey);
  } catch (error) {
    const after = await readRemote();
    if (verify(after)) return after;
    throw error;
  }
  const after = await readRemote();
  if (!verify(after)) throw new Error("O Mercado Pago não confirmou a atualização da assinatura.");
  return after;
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
    case "reconcile_checkout":
      await reconcileCheckout(job, gateway);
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
        const completed = await withPlatformContext((client) =>
          companyBillingJobsRepository.complete(client, job));
        if (completed) processedJobs += 1;
      } catch (error) {
        const errorCode = safeMercadoPagoErrorCode(error);
        await withPlatformContext((client) =>
          companyBillingJobsRepository.fail(
            client,
            job,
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
