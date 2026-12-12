import { z } from "zod";
import {
  getMercadoPagoClient,
  getMercadoPagoWebhookSecret,
  verifyMercadoPagoWebhookSignature,
} from "./company-billing-mercadopago.client.js";
import {
  getPaymentApplication,
  providerStatusDecision,
  resolveMercadoPagoNotification,
} from "./company-billing-webhook.processor.js";
import {
  withPlatformContext,
} from "../db/withTenantContext.js";
import {
  companyBillingRepository,
  type CompanySubscriptionRow,
} from "../repositories/company-billing.repository.js";
import {
  companyBillingJobsRepository,
  type CompanyBillingJobRow,
} from "../repositories/company-billing-jobs.repository.js";
import {
  companyBillingPaymentRepository,
} from "../repositories/company-billing-payment.repository.js";
import {
  mercadoPagoBillingEventId,
  mercadoPagoWebhookRequestKey,
} from "./company-billing-mercadopago.mapping.js";
import {
  ConflictError,
  ServiceUnavailableError,
  UnauthorizedError,
  ValidationError,
} from "../utils/errors.js";

const webhookTopicSchema = z.enum([
  "payment",
  "subscription_authorized_payment",
  "subscription_preapproval",
]);
const providerPaymentIdSchema = z.string().regex(/^\d{1,32}$/);

function oneHeaderValue(value: string | string[] | undefined): string | undefined {
  if (typeof value === "string") return value;
  return value?.length === 1 ? value[0] : undefined;
}

function objectValue(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null
    ? value as Record<string, unknown>
    : {};
}

function eventText(value: unknown): string | undefined {
  if (typeof value === "string" && value.length > 0) return value;
  if (typeof value === "number" && Number.isSafeInteger(value)) return String(value);
  return undefined;
}

export interface MercadoPagoWebhookRequest {
  signature: string | string[] | undefined;
  requestId: string | string[] | undefined;
  dataId: string | string[] | undefined;
  queryType: string | string[] | undefined;
  queryTopic: string | string[] | undefined;
  body: unknown;
}

export async function receiveMercadoPagoWebhook(
  request: MercadoPagoWebhookRequest,
): Promise<{ accepted: true; duplicate: boolean }> {
  const requestId = oneHeaderValue(request.requestId);
  const dataId = oneHeaderValue(request.dataId);
  try {
    verifyMercadoPagoWebhookSignature({
      signature: request.signature,
      requestId: request.requestId,
      dataId: request.dataId,
      secret: getMercadoPagoWebhookSecret(),
    });
  } catch (error) {
    if (error instanceof ServiceUnavailableError) throw error;
    throw new UnauthorizedError("Assinatura da notificação Mercado Pago inválida.");
  }

  if (!requestId || !dataId) {
    throw new ValidationError("A notificação Mercado Pago não contém os identificadores obrigatórios.");
  }

  const queryType = oneHeaderValue(request.queryType);
  const queryTopic = oneHeaderValue(request.queryTopic);
  const body = objectValue(request.body);
  const bodyData = objectValue(body.data);
  const topic = webhookTopicSchema.safeParse(
    queryType ?? queryTopic ?? eventText(body.type),
  );
  if (!topic.success) {
    throw new ValidationError("O tipo de notificação Mercado Pago não é suportado.");
  }

  const notificationId = eventText(body.id);
  const eventKey = mercadoPagoWebhookRequestKey(
    topic.data,
    dataId,
    requestId,
  );
  const queued = await withPlatformContext((client) =>
    companyBillingJobsRepository.enqueue(client, {
      jobType: "webhook_notification",
      idempotencyKey: eventKey,
      providerEventId: notificationId,
      providerRequestId: requestId,
      notificationTopic: topic.data,
      providerResourceId: dataId,
      payload: {
        action: eventText(body.action) ?? null,
        bodyResourceId: eventText(bodyData.id) ?? null,
      },
    }));
  return { accepted: true, duplicate: !queued.created };
}

function historyEntry(
  subscription: CompanySubscriptionRow,
  eventType: string,
  values: {
    previousStatus: string;
    newStatus: string;
    planCode?: string;
    employeeCount?: number;
    amountCents?: number | null;
    effectiveAt?: Date | null;
    metadata?: Record<string, unknown>;
  },
) {
  return {
    firmId: subscription.firm_id,
    companyId: subscription.company_id,
    subscriptionId: subscription.id,
    actorUserId: null,
    eventType,
    previousPlanCode: subscription.plan_code,
    newPlanCode: values.planCode ?? subscription.plan_code,
    previousStatus: values.previousStatus,
    newStatus: values.newStatus,
    employeeCount: values.employeeCount ?? subscription.employee_count,
    amountCents: values.amountCents === undefined
      ? subscription.amount_cents
      : values.amountCents,
    effectiveAt: values.effectiveAt ?? null,
    metadata: values.metadata ?? {},
  };
}

export async function processCompanyBillingWebhook(
  job: CompanyBillingJobRow,
  gateway = getMercadoPagoClient(),
): Promise<void> {
  const notification = await resolveMercadoPagoNotification(job, gateway, {
    findByExternalPreapproval: (id) => withPlatformContext((client) =>
      companyBillingRepository.findByExternalPreapproval(client, id)),
    findInvoiceIdByPayment: (id) => withPlatformContext(async (client) =>
      (await companyBillingPaymentRepository.findProviderPayment(client, id))?.provider_invoice_id ?? null),
  });

  if (notification.kind === "subscription") {
    await withPlatformContext(async (client) => {
      if (!await companyBillingJobsRepository.attachSubscription(client, job, notification.subscription)) return;
      const current = await companyBillingRepository.findForUpdate(
        client,
        notification.subscription.id,
        notification.subscription.firm_id,
      );
      if (!current || current.company_id !== notification.subscription.company_id) {
        throw new ConflictError("A associação tenant da assinatura foi alterada.");
      }
      const eventId = mercadoPagoBillingEventId(
        job.notification_topic ?? "subscription_preapproval",
        job.provider_resource_id ?? "",
        job.provider_event_id,
        job.idempotency_key,
      );
      const recorded = await companyBillingPaymentRepository.recordBillingEvent(
        client,
        {
          firmId: current.firm_id,
          companyId: current.company_id,
          subscriptionId: current.id,
          eventId,
          requestId: job.provider_request_id ?? eventId,
          topic: job.notification_topic ?? "subscription_preapproval",
          providerPaymentId: null,
          paymentStatus: notification.providerSubscription.status ?? null,
          amountCents: null,
          metadata: { providerStatus: notification.providerSubscription.status },
        },
      );
      if (!recorded) return;

      const updated = await companyBillingRepository.updateProviderSubscriptionState(
        client,
        current.id,
        current.firm_id,
        current.company_id,
        {
          providerStatus: notification.providerSubscription.status ?? "unknown",
          localStatus: providerStatusDecision(
            current,
            notification.providerSubscription.status ?? "unknown",
          ),
        },
      );
      if (!updated) throw new ConflictError("Não foi possível atualizar a assinatura.");

      if (updated.status !== current.status) {
        const eventType = updated.status === "paused"
          ? "subscription_paused"
          : updated.status === "past_due"
            ? "payment_failed"
            : updated.status === "cancelled"
              ? "subscription_provider_cancelled"
              : null;
        if (eventType) {
          await companyBillingRepository.addHistory(client, historyEntry(
            current,
            eventType,
            {
              previousStatus: current.status,
              newStatus: updated.status,
              effectiveAt: new Date(),
              metadata: { providerStatus: notification.providerSubscription.status },
            },
          ));
        }
      }
      await companyBillingRepository.recordAudit(
        client,
        updated.firm_id,
        null,
        updated.id,
        "update",
        "mercadopago_subscription_notification",
        {
          eventId,
          providerStatus: notification.providerSubscription.status,
          previousStatus: current.status,
          newStatus: updated.status,
        },
      );
    });
    return;
  }

  const { payment, amountCents, approvedAt, invoiceId, cycleAt, providerUpdatedAt } = notification;
  const paymentId = providerPaymentIdSchema.parse(String(payment.id));
  const paymentStatus = payment.status!;
  await withPlatformContext(async (client) => {
    if (!await companyBillingJobsRepository.attachSubscription(client, job, notification.subscription)) return;
    const current = await companyBillingRepository.findForUpdate(
      client, notification.subscription.id, notification.subscription.firm_id,
    );
    if (!current || current.company_id !== notification.subscription.company_id
      || current.external_preapproval_id !== notification.subscription.external_preapproval_id) {
      throw new ConflictError("A associação da assinatura com o pagamento foi alterada.");
    }

    const previous = await companyBillingPaymentRepository.findProviderPayment(client, paymentId);
    if (previous && (previous.subscription_id !== current.id || previous.firm_id !== current.firm_id
      || previous.company_id !== current.company_id
      || (previous.provider_invoice_id && previous.provider_invoice_id !== invoiceId)
      || (previous.cycle_at && previous.cycle_at.getTime() !== cycleAt.getTime()))) {
      throw new ConflictError("O pagamento já está vinculado a outra assinatura ou ciclo.");
    }
    const previousVersion = previous?.provider_updated_at?.getTime();
    const incomingVersion = providerUpdatedAt.getTime();
    const stale = previousVersion !== undefined && (
      previousVersion > incomingVersion
      || (previousVersion === incomingVersion && previous?.payment_status !== paymentStatus)
    );
    const application = stale ? { reason: "stale_provider_snapshot" } as const
      : getPaymentApplication(current, notification);
    const metadata = {
      invoiceId,
      cycleAt: cycleAt.toISOString(),
      providerUpdatedAt: providerUpdatedAt.toISOString(),
      statusDetail: payment.status_detail ?? null,
      reconciliation: application.reason,
    };
    const eventId = mercadoPagoBillingEventId(
      job.notification_topic ?? "payment", job.provider_resource_id ?? "",
      job.provider_event_id, job.idempotency_key,
    ) + `:${paymentId}:${incomingVersion}:${paymentStatus}`;
    const recorded = await companyBillingPaymentRepository.recordBillingEvent(client, {
      firmId: current.firm_id,
      companyId: current.company_id,
      subscriptionId: current.id,
      eventId,
      requestId: job.provider_request_id ?? eventId,
      topic: job.notification_topic ?? "payment",
      providerPaymentId: paymentId,
      paymentStatus,
      amountCents,
      metadata,
    });
    if (!recorded && application.reason !== "applied") return;

    const sameSnapshot = previousVersion === incomingVersion && previous?.payment_status === paymentStatus;
    if (!stale && !sameSnapshot) {
      const stored = await companyBillingPaymentRepository.upsertPayment(client, {
        firmId: current.firm_id,
        companyId: current.company_id,
        subscriptionId: current.id,
        providerPaymentId: paymentId,
        status: paymentStatus,
        amountCents,
        currency: payment.currency_id ?? "BRL",
        paidAt: approvedAt,
        invoiceId,
        cycleAt,
        providerUpdatedAt,
        metadata,
      });
      if (!stored) throw new ConflictError("Não foi possível atualizar o pagamento conciliado.");
    }

    let updated = current;
    if (application.reason === "applied") {
      const result = await companyBillingRepository.applyVerifiedPayment(client, {
        subscriptionId: current.id,
        firmId: current.firm_id,
        companyId: current.company_id,
        paymentId,
        paymentStatus,
        appliedPlanCode: application.appliedPlanCode,
        appliedEmployeeCount: application.appliedEmployeeCount,
        appliedAmountCents: application.appliedAmountCents,
        clearPendingPlan: application.clearPendingPlan,
        nextPaymentAt: application.nextPaymentAt,
        cycleAt,
      });
      if (!result) throw new ConflictError("Não foi possível aplicar o pagamento conciliado.");
      updated = result;
    }

    const eventType = paymentStatus === "approved" ? "payment_approved"
      : ["rejected", "cancelled", "refunded", "charged_back"].includes(paymentStatus) ? "payment_failed"
      : null;
    if (!stale && eventType && (previous?.payment_status !== paymentStatus || application.reason === "applied")) {
      await companyBillingRepository.addHistory(client, historyEntry(current, eventType, {
        previousStatus: current.status,
        newStatus: updated.status,
        planCode: updated.plan_code,
        employeeCount: updated.employee_count,
        amountCents,
        effectiveAt: approvedAt ?? providerUpdatedAt,
        metadata: { paymentId, providerStatus: paymentStatus, ...metadata },
      }));
    }

    await companyBillingRepository.recordAudit(
      client, updated.firm_id, null, updated.id, "update", "mercadopago_payment_notification",
      { eventId, paymentId, paymentStatus, amountCents, previousStatus: current.status, newStatus: updated.status, ...metadata },
    );
  });
}
