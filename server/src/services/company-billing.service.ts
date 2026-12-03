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
} from "./company-billing-mercadopago.client.js";
import {
  createMercadoPagoCheckout,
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
): Omit<T, "checkout_idempotency_key"> {
  const { checkout_idempotency_key: _checkoutKey, ...publicFields } = subscription;
  return publicFields;
}

function isValidBillingEmail(value: string | null): value is string {
  return typeof value === "string"
    && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value.trim());
}

function renewalJobKey(subscriptionId: string, periodEnd: Date): string {
  return `renewal:${subscriptionId}:${periodEnd.toISOString().replace(/[-:]/g, "")}`;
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
      return subscription ? publicSubscription(subscription) : null;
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
    const checkoutSettings = getMercadoPagoCheckoutSettings();
    const gateway = getMercadoPagoClient();

    const prepared = await withPlatformContext(async (client) => {
      const company = await companyRepository.findByIdForFirm(
        client,
        input.companyId,
        firmId,
      );
      if (!company) throw new NotFoundError("Empresa", input.companyId);
      await assertNoUnresolvedProviderSubscription(client, firmId, input.companyId);
      if (!isValidBillingEmail(company.email)) {
        throw new ValidationError(
          "Cadastre um e-mail de cobrança válido nos dados da empresa antes de contratar.",
        );
      }

      const current = await companyBillingRepository.findCurrentForCompany(
        client,
        firmId,
        input.companyId,
      );
      if (current) {
        if (
          !["pending", "trialing"].includes(current.status)
          || current.plan_code !== input.planCode
        ) {
          throw new ConflictError(
            "A empresa já possui uma assinatura ou checkout pendente para outro plano.",
          );
        }
        if (current.external_preapproval_id) {
          return {
            subscription: current,
            payerEmail: company.email,
            alreadyCreated: true,
          };
        }
      }

      const { employeeCount } = await getCompanyBillingQuote(
        client,
        firmId,
        input.companyId,
        input.planCode,
      );
      const pricing = requireChargeablePrice(input.planCode, employeeCount);
      const subscription = current
        ? await companyBillingRepository.refreshPendingCheckout(
            client,
            current.id,
            firmId,
            input.companyId,
            input.planCode,
            employeeCount,
            pricing.totalAmountCents,
          )
        : await companyBillingRepository.create(client, {
            firmId,
            companyId: input.companyId,
            planCode: input.planCode,
            status: "pending",
            employeeCount,
            amountCents: pricing.totalAmountCents,
          });
      if (!subscription) {
        throw new ConflictError("O checkout foi alterado por outra solicitação.");
      }

      await companyBillingRepository.recordAudit(
        client,
        firmId,
        actorUserId,
        subscription.id,
        current ? "update" : "insert",
        "request_mercadopago_checkout",
        {
          planCode: input.planCode,
          employeeCount,
          amountCents: pricing.totalAmountCents,
        },
      );
      if (!current) {
        await companyBillingRepository.addHistory(client, historyFor(
          subscription,
          actorUserId,
          "subscription_created",
          { metadata: { paymentProvider: "mercadopago" } },
        ));
      }
      return {
        subscription,
        payerEmail: company.email,
        alreadyCreated: false,
      };
    });

    let checkout: { externalPreapprovalId: string; checkoutUrl: string };
    try {
      if (prepared.alreadyCreated && prepared.subscription.external_preapproval_id) {
        const remote = await gateway.getPreapproval(
          prepared.subscription.external_preapproval_id,
        );
        if (
          remote.id !== prepared.subscription.external_preapproval_id
          || remote.external_reference !== prepared.subscription.id
          || !remote.init_point
        ) {
          throw new Error("O checkout remoto não corresponde à assinatura local.");
        }
        checkout = {
          externalPreapprovalId: remote.id,
          checkoutUrl: remote.init_point,
        };
      } else {
        checkout = await createMercadoPagoCheckout(
          prepared.subscription,
          prepared.payerEmail,
          checkoutSettings,
          gateway,
        );
      }
    } catch (error) {
      const errorCode = safeMercadoPagoErrorCode(error);
      await withPlatformContext((client) =>
        companyBillingRepository.recordAudit(
          client,
          firmId,
          actorUserId,
          prepared.subscription.id,
          "update",
          "mercadopago_checkout_failed",
          { errorCode },
        ));
      throw new ServiceUnavailableError(
        "Não foi possível iniciar o checkout Mercado Pago. Tente novamente.",
      );
    }

    const saved = await withPlatformContext(async (client) => {
      const subscription = await companyBillingRepository.saveCheckoutLink(
        client,
        prepared.subscription.id,
        firmId,
        input.companyId,
        checkout.externalPreapprovalId,
        checkout.checkoutUrl,
      );
      if (!subscription) {
        throw new ConflictError("O checkout remoto conflita com a assinatura local.");
      }
      await companyBillingRepository.recordAudit(
        client,
        firmId,
        actorUserId,
        subscription.id,
        "update",
        "mercadopago_checkout_created",
        { externalPreapprovalId: checkout.externalPreapprovalId },
      );
      return subscription;
    });

    return {
      subscription: publicSubscription(saved),
      checkoutUrl: checkout.checkoutUrl,
      pricing: calculateCompanyMonthlyPrice(
        planCodeSchema.parse(saved.plan_code),
        saved.employee_count,
      ),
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
        payload: { reason: "manual_renewal_preparation" },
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

      const updated = await companyBillingRepository.cancel(
        client,
        id,
        firmId,
        atPeriodEnd,
      );
      if (!updated) throw new NotFoundError("Assinatura", id);

      await companyBillingRepository.addHistory(client, historyFor(
        updated,
        actorUserId,
        atPeriodEnd ? "cancellation_scheduled" : "cancelled",
        {
          previousPlanCode: existing.plan_code,
          previousStatus: existing.status,
          newStatus: updated.status,
          effectiveAt: atPeriodEnd && existing.current_period_end
            ? new Date(existing.current_period_end)
            : new Date(),
          metadata: { atPeriodEnd },
        },
      ));
      await companyBillingRepository.recordAudit(
        client,
        firmId,
        actorUserId,
        id,
        "update",
        "cancel",
        { atPeriodEnd },
      );
      if (updated.external_preapproval_id) {
        await companyBillingJobsRepository.enqueue(client, {
          jobType: "cancel_provider_subscription",
          idempotencyKey: `cancel:${updated.id}`,
          subscriptionId: updated.id,
          firmId,
          companyId: updated.company_id,
          payload: { requestedAtPeriodEnd: atPeriodEnd },
        });
      }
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
