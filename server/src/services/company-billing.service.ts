import { paymentLock } from "../services/payment-lock.js";
import { z } from "zod";
import type { PoolClient } from "pg";
import {
  withPlatformContext,
  withPlatformReadOnlyContext,
  withTenantContext,
  type TenantContext,
} from "../db/withTenantContext.js";
import { companyRepository } from "../repositories/company.repository.js";
import {
  companyBillingRepository,
  type CompanySubscriptionRow,
} from "../repositories/company-billing.repository.js";
import {
  ConflictError,
  NotFoundError,
  ServiceUnavailableError,
  ValidationError,
} from "../utils/errors.js";
import {
  calculateCompanyMonthlyPrice,
  type CompanyPlanCode,
} from "./company-billing-pricing.service.js";
import {
  getCompanyBillingQuote,
  previewCompanyBilling,
} from "./company-billing-quote.service.js";
import {
  assertCanCancel,
  createTrialWindow,
  dueTransitionStatus,
  getPlanChangeEffectiveAt,
  getRenewalPlan,
  requireBillingReader,
  requireFirmOwner,
  requirePlatformAdmin,
} from "./company-billing-policy.js";
import {
  getMercadoPagoCheckoutSettings,
  getMercadoPagoClient,
  type ProviderPreapproval,
} from "./company-billing-mercadopago.client.js";
import {
  buildPreapprovalCheckout,
  safeMercadoPagoErrorCode,
} from "./company-billing-mercadopago.mapping.js";
import {
  companyBillingJobsRepository,
  enqueueExpiredTrialCancellation,
} from "../repositories/company-billing-jobs.repository.js";
import { companyBillingPaymentRepository } from "../repositories/company-billing-payment.repository.js";

export { previewCompanyBilling } from "./company-billing-quote.service.js";

const uuid = z.uuid();
const planCodeSchema = z.enum(["essential", "professional", "enterprise"]);
const companyRequestSchema = z.strictObject({
  companyId: uuid,
  planCode: planCodeSchema,
});
const trialDurationSchema = z.strictObject({
  trialDurationDays: z.number().int().positive().max(2147483647),
});
const planChangeSchema = z.strictObject({ planCode: planCodeSchema });
const cancelSchema = z.strictObject({
  atPeriodEnd: z.boolean().default(true),
});

function requireChargeablePrice(
  planCode: CompanyPlanCode,
  employeeCount: number,
) {
  const pricing = calculateCompanyMonthlyPrice(planCode, employeeCount);
  if (pricing.consultationRequired || pricing.totalAmountCents === null) {
    throw new ValidationError(
      "Empresas com mais de 30 funcionários exigem análise comercial.",
    );
  }
  const totalAmountCents = pricing.totalAmountCents;
  return { ...pricing, totalAmountCents };
}

function historyFor(
  subscription: CompanySubscriptionRow,
  actorUserId: string | null,
  eventType: string,
  values: {
    newPlanCode?: string;
    newStatus?: string;
    employeeCount?: number;
    amountCents?: number | null;
    effectiveAt?: Date | null;
    previousPlanCode?: string | null;
    previousStatus?: string | null;
    metadata?: Record<string, unknown>;
  } = {},
) {
  return {
    firmId: subscription.firm_id,
    companyId: subscription.company_id,
    subscriptionId: subscription.id,
    actorUserId,
    eventType,
    previousPlanCode: values.previousPlanCode ?? subscription.plan_code,
    newPlanCode: values.newPlanCode ?? subscription.plan_code,
    previousStatus: values.previousStatus ?? subscription.status,
    newStatus: values.newStatus ?? subscription.status,
    employeeCount: values.employeeCount ?? subscription.employee_count,
    amountCents: values.amountCents === undefined
      ? subscription.amount_cents
      : values.amountCents,
    effectiveAt: values.effectiveAt ?? null,
    metadata: values.metadata ?? {},
  };
}

function postgresConstraint(error: unknown, constraint: string): boolean {
  return typeof error === "object"
    && error !== null
    && "constraint" in error
    && error.constraint === constraint;
}

async function assertNoUnresolvedProviderSubscription(
  client: PoolClient,
  firmId: string,
  companyId: string,
): Promise<void> {
  if (await companyBillingRepository.hasUnresolvedProviderSubscription(
    client,
    firmId,
    companyId,
  )) {
    throw new ConflictError(
      "Uma assinatura anterior ainda aguarda confirmação de cancelamento pelo Mercado Pago.",
    );
  }
}

function publicSubscription<T extends CompanySubscriptionRow>(
  subscription: T,
): Omit<T, "checkout_idempotency_key" | "previous_paid_period"> {
  const { checkout_idempotency_key: _checkoutKey, previous_paid_period: _previousPaidPeriod, ...publicFields } = subscription;
  return { ...publicFields, checkout_url: null };
}

function isValidBillingEmail(value: string | null): value is string {
  return typeof value === "string"
    && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value.trim());
}

export function renewalJobKey(subscriptionId: string, periodEnd: Date): string {
  return `renewal:${subscriptionId}:${periodEnd.toISOString().replace(/[-:]/g, "")}`;
}

async function cancelCompanySubscription(
  client: PoolClient,
  existing: CompanySubscriptionRow,
  actorUserId: string,
  atPeriodEnd: boolean,
  regularization = false,
) {
  if ((existing.checkout_dispatched_at || existing.provider_status === "checkout_creating")
    && !existing.external_preapproval_id) {
    throw new ConflictError("Retome o checkout em andamento antes de cancelar a assinatura.");
  }
  const { id, firm_id: firmId, company_id: companyId } = existing;
  // Never record a local cancellation while the provider update is blocked.
  if (existing.external_preapproval_id) {
    paymentLock.assertOpen("Cancelamento remoto indispon\u00edvel. A assinatura permanece inalterada. Contate o suporte.");
  }
  const updated = await companyBillingRepository.cancel(client, id, firmId, atPeriodEnd);
  if (!updated) throw new NotFoundError("Assinatura", id);

  const metadata = { atPeriodEnd, ...(regularization ? { regularization: true } : {}) };
  await companyBillingRepository.addHistory(client, historyFor(
    updated,
    actorUserId,
    atPeriodEnd ? "cancellation_scheduled" : "cancelled",
    {
      previousStatus: existing.status,
      effectiveAt: atPeriodEnd && existing.current_period_end
        ? new Date(existing.current_period_end)
        : new Date(),
      metadata,
    },
  ));
  await companyBillingRepository.recordAudit(client, firmId, actorUserId, id, "update", "cancel", metadata);
  if (updated.external_preapproval_id) {
    await companyBillingJobsRepository.enqueue(client, {
      jobType: "cancel_provider_subscription",
      idempotencyKey: `cancel:${id}`,
      subscriptionId: id,
      firmId,
      companyId,
      payload: { ...metadata, requestedAtPeriodEnd: atPeriodEnd },
    });
  }
  return updated;
}

export async function bindProviderCheckout(
  client: PoolClient,
  subscription: CompanySubscriptionRow,
  remote: ProviderPreapproval,
  actorUserId: string | null,
) {
  const { id, firm_id: firmId, company_id: companyId } = subscription;
  if (!remote.id || remote.external_reference !== id) {
    throw new ConflictError("O checkout remoto não pertence à tentativa local.");
  }
  const updated = await companyBillingRepository.saveCheckoutLink(
    client, id, firmId, companyId, remote.id, remote.init_point ?? null,
  );
  if (!updated) throw new ConflictError("O checkout remoto conflita com a assinatura local.");
  if (!subscription.external_preapproval_id) {
    await companyBillingRepository.recordAudit(client, firmId, actorUserId, id,
      "update", "mercadopago_checkout_linked", { externalPreapprovalId: remote.id });
  }
  if (["canceled", "cancelled"].includes(remote.status ?? "")) {
    return await companyBillingRepository.updateProviderSubscriptionState(client, id, firmId, companyId, {
      providerStatus: "canceled", localStatus: "cancelled",
    }) ?? updated;
  }
  if (["cancelled", "expired"].includes(updated.status)) {
    await companyBillingJobsRepository.enqueue(client, {
      jobType: "cancel_provider_subscription", idempotencyKey: `cancel:${id}`,
      subscriptionId: id, firmId, companyId, payload: { reason: "checkout_reconciled_after_closure" },
    });
  }
  return updated;
}

export const companyBillingService = {
  async preview(ctx: TenantContext, payload: unknown) {
    const firmId = requireBillingReader(ctx);
    const input = companyRequestSchema.parse(payload);
    return withTenantContext(ctx, (client) =>
      previewCompanyBilling(client, firmId, input.companyId, input.planCode));
  },

  async getByCompany(ctx: TenantContext, companyId: string) {
    const firmId = requireBillingReader(ctx);
    const id = uuid.parse(companyId);
    return withTenantContext(ctx, async (client) => {
      const company = await companyRepository.findByIdForFirm(client, id, firmId);
      if (!company) throw new NotFoundError("Empresa", id);
      const subscription = await companyBillingRepository.findByCompany(client, firmId, id);
      if (!subscription) return null;
      return {
        ...publicSubscription(subscription),
        operations_restricted: await companyBillingRepository.operationsRestricted(client, id),
      };
    });
  },

  async getHistory(ctx: TenantContext, companyId: string) {
    const firmId = requireBillingReader(ctx);
    const id = uuid.parse(companyId);
    return withTenantContext(ctx, async (client) => {
      const company = await companyRepository.findByIdForFirm(client, id, firmId);
      if (!company) throw new NotFoundError("Empresa", id);
      return companyBillingRepository.findHistoryByCompany(client, firmId, id);
    });
  },

  async getPayments(ctx: TenantContext, companyId: string) {
    const firmId = requireBillingReader(ctx);
    const id = uuid.parse(companyId);
    return withTenantContext(ctx, async (client) => {
      const company = await companyRepository.findByIdForFirm(client, id, firmId);
      if (!company) throw new NotFoundError("Empresa", id);
      return companyBillingPaymentRepository.findPaymentsByCompany(
        client,
        firmId,
        id,
      );
    });
  },

  async registerPending(ctx: TenantContext, payload: unknown) {
    const firmId = requireFirmOwner(ctx);
    const actorUserId = uuid.parse(ctx.userId);
    const input = companyRequestSchema.parse(payload);

    return withPlatformContext(async (client) => {
      const { employeeCount } = await getCompanyBillingQuote(
        client,
        firmId,
        input.companyId,
        input.planCode,
      );
      await assertNoUnresolvedProviderSubscription(client, firmId, input.companyId);
      const chargeable = requireChargeablePrice(input.planCode, employeeCount);
      if (await companyBillingRepository.findCurrentForCompany(
        client,
        firmId,
        input.companyId,
      )) {
        throw new ConflictError("A empresa já possui uma assinatura vigente.");
      }

      try {
        const subscription = await companyBillingRepository.create(client, {
          firmId,
          companyId: input.companyId,
          planCode: input.planCode,
          status: "pending",
          employeeCount,
          amountCents: chargeable.totalAmountCents,
        });
        await companyBillingRepository.addHistory(client, historyFor(
          subscription,
          actorUserId,
          "subscription_created",
          { metadata: { requiresPaymentConfirmation: true } },
        ));
        await companyBillingRepository.recordAudit(
          client,
          firmId,
          actorUserId,
          subscription.id,
          "insert",
          "register_pending",
          {
            planCode: input.planCode,
            employeeCount,
            amountCents: chargeable.totalAmountCents,
          },
        );
        return publicSubscription(subscription);
      } catch (error) {
        if (postgresConstraint(error, "uq_company_subscription_active")) {
          throw new ConflictError("A empresa já possui uma assinatura vigente.");
        }
        throw error;
      }
    });
  },

  async startTrial(ctx: TenantContext, payload: unknown) {
    const firmId = requireFirmOwner(ctx);
    const actorUserId = uuid.parse(ctx.userId);
    const input = companyRequestSchema.parse(payload);

    return withPlatformContext(async (client) => {
      const durationDays = await companyBillingRepository.getTrialDurationDays(client);
      if (durationDays === null) {
        throw new ValidationError(
          "O administrador da plataforma ainda não configurou a duração do período de teste.",
        );
      }

      const { employeeCount } = await getCompanyBillingQuote(
        client,
        firmId,
        input.companyId,
        input.planCode,
      );
      const pricing = requireChargeablePrice(input.planCode, employeeCount);
      await assertNoUnresolvedProviderSubscription(client, firmId, input.companyId);
      if (await companyBillingRepository.hasUsedTrial(
        client,
        firmId,
        input.companyId,
      )) {
        throw new ConflictError("Esta empresa já utilizou o período de teste.");
      }
      if (await companyBillingRepository.findCurrentForCompany(
        client,
        firmId,
        input.companyId,
      )) {
        throw new ConflictError("A empresa já possui uma assinatura vigente.");
      }

      if (await companyBillingRepository.findByCompany(client, firmId, input.companyId)) {
        throw new ConflictError("Uma empresa com assinatura encerrada precisa contratar para voltar a operar.");
      }

      const { start: trialStartedAt, end: trialEndsAt } = createTrialWindow(
        new Date(),
        durationDays,
      );

      try {
        const subscription = await companyBillingRepository.create(client, {
          firmId,
          companyId: input.companyId,
          planCode: input.planCode,
          status: "trialing",
          employeeCount,
          amountCents: pricing.totalAmountCents,
          trialStartedAt,
          trialEndsAt,
        });
        await companyBillingRepository.addHistory(client, historyFor(
          subscription,
          actorUserId,
          "trial_started",
          {
            effectiveAt: trialEndsAt,
            metadata: { trialStartedAt: trialStartedAt.toISOString(), durationDays },
          },
        ));
        await companyBillingRepository.recordAudit(
          client,
          firmId,
          actorUserId,
          subscription.id,
          "insert",
          "start_trial",
          { planCode: input.planCode, employeeCount, durationDays },
        );
        return publicSubscription(subscription);
      } catch (error) {
        if (
          postgresConstraint(error, "uq_company_subscription_active")
          || postgresConstraint(error, "uq_company_subscription_single_trial")
        ) {
          throw new ConflictError(
            "A empresa já possui uma assinatura vigente ou já utilizou o período de teste.",
          );
        }
        throw error;
      }
    });
  },

  async startCheckout(ctx: TenantContext, payload: unknown) {
    const firmId = requireFirmOwner(ctx);
    const actorUserId = uuid.parse(ctx.userId);
    const input = companyRequestSchema.parse(payload);
    paymentLock.assertOpen();
    const gateway = getMercadoPagoClient();

    const prepared = await withPlatformContext(async (client) => {
      await companyBillingRepository.lockCompanyCheckout(client, input.companyId, firmId);
      const company = await companyRepository.findByIdForFirm(client, input.companyId, firmId);
      if (!company) throw new NotFoundError("Empresa", input.companyId);
      let current = await companyBillingRepository.findCurrentForCompany(client, firmId, input.companyId);
      await assertNoUnresolvedProviderSubscription(client, firmId, input.companyId);
      let previous = current ? null : await companyBillingRepository.findByCompany(client, firmId, input.companyId);
      if (current && ["past_due", "paused"].includes(current.status)) {
        const { employeeCount } = await getCompanyBillingQuote(client, firmId, input.companyId, input.planCode);
        requireChargeablePrice(input.planCode, employeeCount);
        if (!isValidBillingEmail(company.email)) throw new ValidationError("Cadastre um e-mail de cobrança válido antes de contratar.");
        previous = await cancelCompanySubscription(client, current, actorUserId, false, true);
        if (previous.external_preapproval_id
          && !["cancelled", "canceled"].includes(previous.provider_status ?? "")) return null;
        current = null;
      }
      if (current && (!["pending", "trialing"].includes(current.status)
        || current.plan_code !== input.planCode || current.cancel_at_period_end)) {
        throw new ConflictError("A empresa já possui uma assinatura ou checkout incompatível com o plano solicitado.");
      }
      if (current?.external_preapproval_id) return { subscription: current };
      if (current && (current.checkout_dispatched_at || current.provider_status === "checkout_creating")) {
        const saved = await companyBillingJobsRepository.findCheckoutRequest(client, current.id);
        return { subscription: current, payerEmail: typeof saved.payerEmail === "string" ? saved.payerEmail : undefined };
      }

      if (!isValidBillingEmail(company.email)) throw new ValidationError("Cadastre um e-mail de cobrança válido antes de contratar.");
      const { employeeCount } = await getCompanyBillingQuote(client, firmId, input.companyId, input.planCode);
      const { totalAmountCents } = requireChargeablePrice(input.planCode, employeeCount);
      const subscription = current
        ? await companyBillingRepository.refreshPendingCheckout(
            client, current.id, firmId, input.companyId, input.planCode, employeeCount, totalAmountCents,
          )
        : await companyBillingRepository.create(client, {
            firmId, companyId: input.companyId, planCode: input.planCode, status: "pending",
            employeeCount, amountCents: totalAmountCents,
          });
      if (!subscription) throw new ConflictError("O checkout foi alterado por outra solicitação.");

      const request = buildPreapprovalCheckout(subscription, company.email, getMercadoPagoCheckoutSettings());
      await companyBillingRepository.markCheckoutDispatched(client, subscription.id, firmId);
      await companyBillingJobsRepository.enqueue(client, {
        jobType: "reconcile_checkout",
        idempotencyKey: "checkout:" + subscription.id,
        subscriptionId: subscription.id, firmId, companyId: input.companyId,
        availableAt: new Date(Date.now() + 30_000),
        payload: { payerEmail: request.body.payer_email, request },
      });
      await companyBillingRepository.recordAudit(client, firmId, actorUserId, subscription.id,
        current ? "update" : "insert", "request_mercadopago_checkout",
        { planCode: input.planCode, employeeCount, amountCents: totalAmountCents });
      if (!current) {
        await companyBillingRepository.addHistory(client, historyFor(subscription, actorUserId, "subscription_created", {
          metadata: { paymentProvider: "mercadopago", ...(previous ? { previousSubscriptionId: previous.id } : {}) },
        }));
      }
      return { subscription, payerEmail: request.body.payer_email, request };
    });
    if (!prepared) {
      throw new ConflictError("A assinatura anterior está sendo encerrada no Mercado Pago. Tente regularizar após a confirmação.");
    }

    const { subscription, payerEmail, request } = prepared;
    let remote: ProviderPreapproval | null = null;
    try {
      if (subscription.external_preapproval_id) {
        remote = await gateway.getPreapproval(subscription.external_preapproval_id);
      } else if (request) {
        try {
          remote = await gateway.createPreapproval(request.body, request.idempotencyKey);
        } catch {
          // A failed response does not prove the request failed at Mercado Pago.
          remote = await gateway.findPreapprovalByReference(subscription.id, payerEmail);
        }
      } else {
        remote = await gateway.findPreapprovalByReference(subscription.id, payerEmail);
      }
    } catch (error) {
      await withPlatformContext((client) => companyBillingRepository.recordAudit(
        client, firmId, actorUserId, subscription.id, "update", "mercadopago_checkout_reconciliation_pending",
        { errorCode: safeMercadoPagoErrorCode(error) },
      ));
    }
    if (!remote) {
      throw new ServiceUnavailableError("O resultado do checkout está em conciliação. Aguarde e consulte novamente.");
    }
    const confirmed = remote;
    const saved = await withPlatformContext(async (client) => {
      const current = await companyBillingRepository.findForUpdate(client, subscription.id, firmId);
      if (!current) throw new NotFoundError("Assinatura", subscription.id);
      return bindProviderCheckout(client, current, confirmed, actorUserId);
    });
    if (!["pending", "trialing"].includes(saved.status) || saved.cancel_at_period_end || !saved.checkout_url) {
      throw new ConflictError("O contrato foi conciliado, mas não tem um checkout disponível.");
    }
    return {
      subscription: publicSubscription(saved), checkoutUrl: saved.checkout_url,
      pricing: calculateCompanyMonthlyPrice(planCodeSchema.parse(saved.plan_code), saved.employee_count),
    };
  },


  async schedulePlanChange(
    ctx: TenantContext,
    subscriptionId: string,
    payload: unknown,
  ) {
    const firmId = requireFirmOwner(ctx);
    const actorUserId = uuid.parse(ctx.userId);
    const id = uuid.parse(subscriptionId);
    const { planCode } = planChangeSchema.parse(payload);

    return withPlatformContext(async (client) => {
      const existing = await companyBillingRepository.findForUpdate(client, id, firmId);
      if (!existing) throw new NotFoundError("Assinatura", id);
      const periodEnd = getPlanChangeEffectiveAt(
        existing.status,
        existing.current_period_end,
        existing.cancel_at_period_end,
      );
      if (await companyBillingJobsRepository.hasFrozenRenewalQuote(client, renewalJobKey(id, new Date(periodEnd)))) {
        throw new ConflictError("O valor deste ciclo já foi enviado para preparação. Aguarde a renovação antes de mudar o plano.");
      }
      if (existing.pending_plan_code === planCode) {
        throw new ConflictError("Este plano já está agendado para a próxima renovação.");
      }

      const { employeeCount } = await getCompanyBillingQuote(
        client,
        firmId,
        existing.company_id,
        planCode,
      );
      const pricing = requireChargeablePrice(planCode, employeeCount);
      const effectiveAt = new Date(periodEnd);
      const updated = await companyBillingRepository.schedulePlanChange(
        client,
        id,
        firmId,
        planCode,
        employeeCount,
        pricing.totalAmountCents,
        effectiveAt,
      );
      if (!updated) throw new NotFoundError("Assinatura", id);

      await companyBillingRepository.addHistory(client, historyFor(
        updated,
        actorUserId,
        "plan_change_scheduled",
        {
          previousPlanCode: existing.plan_code,
          newPlanCode: planCode,
          employeeCount,
          amountCents: pricing.totalAmountCents,
          effectiveAt,
          metadata: { timing: "next_renewal", proration: false },
        },
      ));
      await companyBillingRepository.recordAudit(
        client,
        firmId,
        actorUserId,
        id,
        "update",
        "schedule_plan_change",
        {
          previousPlanCode: existing.plan_code,
          newPlanCode: planCode,
          effectiveAt: effectiveAt.toISOString(),
        },
      );
      return publicSubscription(updated);
    });
  },

  async prepareRenewal(ctx: TenantContext, subscriptionId: string) {
    const firmId = requireFirmOwner(ctx);
    const actorUserId = uuid.parse(ctx.userId);
    const id = uuid.parse(subscriptionId);

    return withPlatformContext(async (client) => {
      const existing = await companyBillingRepository.findForUpdate(client, id, firmId);
      if (!existing) throw new NotFoundError("Assinatura", id);
      if (existing.status !== "active" || !existing.current_period_end) {
        throw new ConflictError("A renovação exige uma assinatura ativa com vencimento definido.");
      }
      if (existing.cancel_at_period_end) {
        throw new ConflictError("A assinatura será cancelada no vencimento e não será renovada.");
      }

      const planCode = getRenewalPlan(
        planCodeSchema.parse(existing.plan_code),
        existing.pending_plan_code,
      );
      const { employeeCount } = await getCompanyBillingQuote(
        client,
        firmId,
        existing.company_id,
        planCode,
      );
      const pricing = calculateCompanyMonthlyPrice(planCode, employeeCount);
      if (!existing.external_preapproval_id) {
        throw new ConflictError("A assinatura ainda não está vinculada ao Mercado Pago.");
      }
      const periodEnd = new Date(existing.current_period_end);
      const queued = await companyBillingJobsRepository.enqueue(client, {
        jobType: "sync_recurring_amount",
        idempotencyKey: renewalJobKey(existing.id, periodEnd),
        subscriptionId: existing.id,
        firmId,
        companyId: existing.company_id,
        payload: { reason: "manual_renewal_preparation", periodEnd: periodEnd.toISOString() },
      });
      await companyBillingRepository.recordAudit(
        client,
        firmId,
        actorUserId,
        id,
        "update",
        "prepare_renewal",
        {
          planCode,
          employeeCount,
          amountCents: pricing.totalAmountCents,
          consultationRequired: pricing.consultationRequired,
          jobId: queued.id,
          created: queued.created,
        },
      );

      return {
        subscription: publicSubscription(existing),
        dueAt: existing.current_period_end,
        planCode,
        pricing,
        queued: true,
      };
    });
  },

  async cancel(ctx: TenantContext, subscriptionId: string, payload: unknown = {}) {
    const firmId = requireFirmOwner(ctx);
    const actorUserId = uuid.parse(ctx.userId);
    const id = uuid.parse(subscriptionId);
    const { atPeriodEnd } = cancelSchema.parse(payload);

    return withPlatformContext(async (client) => {
      const existing = await companyBillingRepository.findForUpdate(client, id, firmId);
      if (!existing) throw new NotFoundError("Assinatura", id);
      assertCanCancel(existing.status, existing.current_period_end !== null, atPeriodEnd);

      const updated = await cancelCompanySubscription(client, existing, actorUserId, atPeriodEnd);
      return publicSubscription(updated);
    });
  },

  async findFailedJobs(ctx: TenantContext) {
    requirePlatformAdmin(ctx);
    return withPlatformReadOnlyContext((client) =>
      companyBillingJobsRepository.findFailed(client));
  },

  async reprocessFailedJob(ctx: TenantContext, jobId: string) {
    requirePlatformAdmin(ctx);
    const id = uuid.parse(jobId);
    return withPlatformContext(async (client) => {
      const updated = await companyBillingJobsRepository.reprocessFailed(client, id);
      if (!updated) {
        throw new ConflictError("O trabalho não está falho ou já foi reprocessado.");
      }
      return { id, status: "pending" as const };
    });
  },

  async processDueTransitions(ctx: TenantContext, now = new Date()) {
    const actorUserId = requirePlatformAdmin(ctx);
    return withPlatformContext(async (client) => {
      const expired = await companyBillingRepository.processDueTransitions(client, now);
      for (const subscription of expired) {
        const nextStatus = dueTransitionStatus(
          subscription.previous_status,
          subscription.previous_cancel_at_period_end,
          subscription.previous_provider_status,
        );
        if (subscription.status !== nextStatus) {
          throw new ConflictError("A transição financeira retornou um estado inconsistente.");
        }
        if (
          nextStatus === "expired"
          && subscription.previous_status === "trialing"
          && !subscription.previous_cancel_at_period_end
          && subscription.external_preapproval_id
          && !["cancelled", "canceled"].includes(subscription.previous_provider_status ?? "")
        ) {
          await enqueueExpiredTrialCancellation(client, subscription);
        }
        const cancelled = nextStatus === "cancelled";
        await companyBillingRepository.addHistory(client, historyFor(
          subscription,
          actorUserId,
          cancelled ? "cancelled" : "trial_expired",
          {
            previousStatus: subscription.previous_status,
            newStatus: nextStatus,
            effectiveAt: now,
            metadata: { processedBy: "billing_transition_job" },
          },
        ));
        await companyBillingRepository.recordAudit(
          client,
          subscription.firm_id,
          actorUserId,
          subscription.id,
          "update",
          "process_due_transition",
          { status: subscription.status },
        );
      }
      return expired.map(publicSubscription);
    });
  },

  async getTrialSettings(ctx: TenantContext) {
    requirePlatformAdmin(ctx);
    return withPlatformReadOnlyContext(async (client) => ({
      trialDurationDays: await companyBillingRepository.getTrialDurationDays(client),
    }));
  },

  async configureTrialDuration(ctx: TenantContext, payload: unknown) {
    const actorUserId = requirePlatformAdmin(ctx);
    const { trialDurationDays } = trialDurationSchema.parse(payload);
    return withPlatformContext(async (client) => {
      const days = await companyBillingRepository.setTrialDurationDays(
        client,
        trialDurationDays,
        actorUserId,
      );
      await client.query(
        `INSERT INTO audit_logs (
           actor_user_id, action, entity_table, entity_id, metadata
         )
         VALUES ($1, 'update', 'company_billing_settings', NULL, $2::jsonb)`,
        [actorUserId, JSON.stringify({ trialDurationDays: days })],
      );
      return { trialDurationDays: days };
    });
  },
};
