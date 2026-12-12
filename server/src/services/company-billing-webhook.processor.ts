import type {
  CompanySubscriptionRow,
} from "../repositories/company-billing.repository.js";
import type {
  CompanyBillingJobRow,
} from "../repositories/company-billing-jobs.repository.js";
import type {
  CompanyBillingMercadoPagoClient,
  ProviderInvoice,
  ProviderPayment,
  ProviderPreapproval,
} from "./company-billing-mercadopago.client.js";
import {
  moneyToCents,
  parseProviderDate,
} from "./company-billing-mercadopago.mapping.js";

export interface CompanyBillingWebhookLookup {
  findByExternalPreapproval(id: string): Promise<CompanySubscriptionRow | null>;
  findInvoiceIdByPayment(id: string): Promise<string | null>;
}

export type ResolvedMercadoPagoNotification =
  | {
      kind: "subscription";
      job: CompanyBillingJobRow;
      subscription: CompanySubscriptionRow;
      providerSubscription: ProviderPreapproval;
      localStatus: string;
    }
  | {
      kind: "payment";
      job: CompanyBillingJobRow;
      subscription: CompanySubscriptionRow;
      providerSubscription: ProviderPreapproval;
      payment: ProviderPayment;
      amountCents: number;
      approvedAt: Date | null;
      invoiceId: string;
      cycleAt: Date;
      providerUpdatedAt: Date;
      nextPaymentAt: Date | null;
    };

export function providerStatusDecision(
  subscription: CompanySubscriptionRow,
  providerStatus: string,
): string {
  const expiredTrial = subscription.status === "expired"
    && subscription.trial_started_at !== null;
  if (subscription.status === "cancelled" || (subscription.status === "expired" && !expiredTrial)) {
    return subscription.status;
  }
  if (providerStatus === "paused") return "paused";
  if (["cancelled", "canceled"].includes(providerStatus)) {
    return subscription.cancel_at_period_end && subscription.current_period_end
      ? subscription.status
      : "cancelled";
  }
  if (providerStatus === "rejected") return "past_due";
  if (providerStatus === "authorized") {
    if (expiredTrial) return "pending";
    return subscription.status;
  }
  if (providerStatus === "pending") {
    return expiredTrial ? "pending" : subscription.status;
  }
  throw new Error("O Mercado Pago retornou um estado de assinatura desconhecido.");
}

function requireProviderId(expectedId: string, actualId: string | number | undefined) {
  if (actualId === undefined || String(actualId) !== expectedId) {
    throw new Error("O identificador do recurso retornado não corresponde à notificação.");
  }
}

async function validateProviderSubscription(
  provider: ProviderPreapproval,
  subscription: CompanySubscriptionRow,
) {
  if (
    provider.id !== subscription.external_preapproval_id
    || provider.external_reference !== subscription.id
    || !provider.status
  ) {
    throw new Error("A assinatura do Mercado Pago não corresponde ao vínculo local.");
  }
}

function validatePayment(payment: ProviderPayment) {
  if (!payment.id || !payment.status || payment.currency_id !== "BRL") {
    throw new Error("O pagamento retornado pelo Mercado Pago está incompleto ou em moeda inesperada.");
  }
  const amountCents = moneyToCents(payment.transaction_amount);
  const approvedAt = parseProviderDate(payment.date_approved);
  if (payment.status === "approved" && !approvedAt) {
    throw new Error("O pagamento aprovado não contém data de confirmação válida.");
  }
  const providerUpdatedAt = parseProviderDate(payment.date_last_updated);
  if (!providerUpdatedAt) throw new Error("Pagamento sem data de atualização do provedor.");
  return { amountCents, approvedAt, providerUpdatedAt };
}

export async function resolveMercadoPagoNotification(
  job: CompanyBillingJobRow,
  gateway: CompanyBillingMercadoPagoClient,
  lookup: CompanyBillingWebhookLookup,
): Promise<ResolvedMercadoPagoNotification> {
  if (
    job.job_type !== "webhook_notification"
    || !job.notification_topic
    || !job.provider_resource_id
  ) {
    throw new Error("O trabalho não contém uma notificação Mercado Pago válida.");
  }

  if (job.notification_topic === "subscription_preapproval") {
    const providerSubscription = await gateway.getPreapproval(job.provider_resource_id);
    requireProviderId(job.provider_resource_id, providerSubscription.id);
    if (!providerSubscription.external_reference) {
      throw new Error("A notificação não possui referência externa de assinatura.");
    }
    const subscription = await lookup.findByExternalPreapproval(job.provider_resource_id);
    if (!subscription) throw new Error("A assinatura externa não está vinculada localmente.");
    await validateProviderSubscription(providerSubscription, subscription);
    const providerStatus = providerSubscription.status;
    if (!providerStatus) throw new Error("A assinatura externa não possui estado.");
    return {
      kind: "subscription",
      job,
      subscription,
      providerSubscription,
      localStatus: providerStatusDecision(subscription, providerStatus),
    };
  }

  let providerPayment: ProviderPayment;
  let invoice: ProviderInvoice | null;

  if (job.notification_topic === "subscription_authorized_payment") {
    invoice = await gateway.getInvoice(job.provider_resource_id);
    requireProviderId(job.provider_resource_id, invoice.id);
    if (!invoice.preapproval_id || !invoice.payment?.id) {
      throw new Error("A fatura recorrente não possui assinatura ou pagamento associado.");
    }
    providerPayment = await gateway.getPayment(String(invoice.payment.id));
    requireProviderId(String(invoice.payment.id), providerPayment.id);
  } else if (job.notification_topic === "payment") {
    providerPayment = await gateway.getPayment(job.provider_resource_id);
    requireProviderId(job.provider_resource_id, providerPayment.id);
    const paymentId = Number(providerPayment.id);
    if (!Number.isSafeInteger(paymentId) || paymentId <= 0) throw new Error("Identificador de pagamento inválido.");
    const knownInvoice = await lookup.findInvoiceIdByPayment(String(paymentId));
    invoice = knownInvoice ? await gateway.getInvoice(knownInvoice) : await gateway.findInvoiceByPayment(paymentId);
    if (knownInvoice) requireProviderId(knownInvoice, invoice?.id);
    if (!knownInvoice && invoice) requireProviderId(String(paymentId), invoice.payment?.id);
  } else {
    throw new Error("O tipo de notificação Mercado Pago não é suportado.");
  }

  const cycleAt = parseProviderDate(invoice?.debit_date);
  if (!invoice?.id || !invoice.preapproval_id || !cycleAt) {
    throw new Error("Não foi possível identificar a fatura e o ciclo do pagamento recorrente.");
  }
  const subscription = await lookup.findByExternalPreapproval(invoice.preapproval_id);
  if (!subscription) throw new Error("A assinatura externa não está vinculada localmente.");
  if (providerPayment.external_reference && providerPayment.external_reference !== subscription.id) {
    throw new Error("O pagamento não pertence à assinatura indicada pela fatura.");
  }
  const providerSubscription = await gateway.getPreapproval(invoice.preapproval_id);
  await validateProviderSubscription(providerSubscription, subscription);
  const { amountCents, approvedAt, providerUpdatedAt } = validatePayment(providerPayment);

  return {
    kind: "payment",
    job,
    subscription,
    providerSubscription,
    payment: providerPayment,
    amountCents,
    approvedAt,
    invoiceId: String(invoice.id),
    cycleAt,
    providerUpdatedAt,
    nextPaymentAt: parseProviderDate(providerSubscription.next_payment_date),
  };
}

const DAY_MS = 86_400_000;

function sameCycle(left: Date, right: string | Date | null | undefined): boolean {
  return right != null && Math.abs(left.getTime() - new Date(right).getTime()) < DAY_MS;
}

function nextMonthlyCycle(cycle: Date): Date {
  const next = new Date(cycle);
  const day = next.getUTCDate();
  next.setUTCDate(1);
  next.setUTCMonth(next.getUTCMonth() + 1);
  const monthEnd = new Date(Date.UTC(next.getUTCFullYear(), next.getUTCMonth() + 1, 0));
  next.setUTCDate(Math.min(day, monthEnd.getUTCDate()));
  return next;
}

export function getPaymentApplication(
  subscription: CompanySubscriptionRow,
  notification: Extract<ResolvedMercadoPagoNotification, { kind: "payment" }>,
) {
  const { payment, amountCents, cycleAt, providerUpdatedAt, nextPaymentAt, providerSubscription } = notification;
  if (subscription.status === "cancelled"
    || (subscription.status === "expired" && !subscription.trial_started_at)) {
    return { reason: "terminal_subscription" } as const;
  }

  const approved = payment.status === "approved";
  const reversal = ["refunded", "charged_back", "cancelled"].includes(payment.status ?? "");
  const failed = payment.status === "rejected" || reversal;
  if (!approved && !failed) return { reason: "non_final_payment" } as const;

  const samePayment = subscription.last_payment_id === String(payment.id);
  const lastCycle = subscription.last_payment_cycle_at;
  const sameAppliedCycle = sameCycle(cycleAt, lastCycle);
  const renewal = sameCycle(cycleAt, subscription.current_period_end);
  if (samePayment && subscription.last_payment_status === payment.status) {
    return { reason: "duplicate_payment_status" } as const;
  }
  if (samePayment && reversal && subscription.last_payment_status === "approved") {
    return {
      reason: "applied",
      appliedPlanCode: null,
      appliedEmployeeCount: null,
      appliedAmountCents: null,
      clearPendingPlan: false,
      nextPaymentAt: null,
    } as const;
  }
  if (sameAppliedCycle && subscription.last_payment_status === "approved") {
    return { reason: "cycle_already_paid" } as const;
  }

  const startedAt = new Date(subscription.created_at);
  const recurring = providerSubscription.auto_recurring;
  const providerStart = recurring && "start_date" in recurring && typeof recurring.start_date === "string"
    ? parseProviderDate(recurring.start_date) : null;
  // Trial records may also store their free window in the current period columns.
  const trialWindow = subscription.trial_started_at && subscription.trial_ends_at
    && new Date(subscription.current_period_start ?? 0).getTime() === new Date(subscription.trial_started_at).getTime()
    && new Date(subscription.current_period_end ?? 0).getTime() === new Date(subscription.trial_ends_at).getTime();
  const initial = ((!subscription.current_period_start && !subscription.current_period_end) || trialWindow)
    && !lastCycle && cycleAt.getTime() >= startedAt.getTime() - DAY_MS
    && (providerStart ? sameCycle(cycleAt, providerStart) : cycleAt < nextMonthlyCycle(startedAt));
  if ((!sameAppliedCycle && !renewal && !initial)
    || (lastCycle && !sameAppliedCycle && cycleAt.getTime() < new Date(lastCycle).getTime())
    || cycleAt.getTime() > providerUpdatedAt.getTime() + DAY_MS) {
    return { reason: "different_cycle" } as const;
  }
  if (approved && providerSubscription.status !== "authorized") {
    return { reason: "provider_subscription_unavailable" } as const;
  }

  const preparedRenewal = renewal && (!sameAppliedCycle || !subscription.current_period_start
    || !sameCycle(cycleAt, subscription.current_period_start))
    && sameCycle(cycleAt, subscription.renewal_prepared_for_period_end)
    && subscription.renewal_amount_cents !== null;
  const applyPlan = preparedRenewal && subscription.pending_plan_code !== null
    && sameCycle(cycleAt, subscription.plan_change_effective_at);
  const expectedAmount = preparedRenewal ? subscription.renewal_amount_cents : subscription.amount_cents;
  if (amountCents !== expectedAmount) return { reason: "unexpected_amount" } as const;

  const nominalNext = nextMonthlyCycle(cycleAt);
  const next = nextPaymentAt && sameCycle(nominalNext, nextPaymentAt) ? nextPaymentAt : nominalNext;
  return {
    reason: "applied",
    appliedPlanCode: approved && applyPlan ? subscription.pending_plan_code : null,
    appliedEmployeeCount: approved && preparedRenewal ? subscription.renewal_employee_count : null,
    appliedAmountCents: approved && preparedRenewal ? subscription.renewal_amount_cents : null,
    clearPendingPlan: approved && applyPlan,
    nextPaymentAt: approved ? next : null,
  } as const;
}
