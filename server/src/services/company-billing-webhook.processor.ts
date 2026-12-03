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
  findById(id: string): Promise<CompanySubscriptionRow | null>;
  findByExternalPreapproval(id: string): Promise<CompanySubscriptionRow | null>;
}

export type ResolvedMercadoPagoNotification =
  | {
      kind: "subscription";
      job: CompanyBillingJobRow;
      subscription: CompanySubscriptionRow;
      providerSubscription: ProviderPreapproval;
      localStatus: string;
      nextPaymentAt: Date | null;
    }
  | {
      kind: "payment";
      job: CompanyBillingJobRow;
      subscription: CompanySubscriptionRow;
      providerSubscription: ProviderPreapproval;
      payment: ProviderPayment;
      amountCents: number;
      approvedAt: Date | null;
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
    if (subscription.status === "paused" && !subscription.cancel_at_period_end) {
      return "pending";
    }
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

function validatePayment(
  payment: ProviderPayment,
  subscription: CompanySubscriptionRow,
): { amountCents: number; approvedAt: Date | null } {
  if (!payment.id || !payment.status || payment.currency_id !== "BRL") {
    throw new Error("O pagamento retornado pelo Mercado Pago está incompleto ou em moeda inesperada.");
  }
  const amountCents = moneyToCents(payment.transaction_amount);
  const acceptedAmounts = [
    subscription.amount_cents,
    subscription.pending_amount_cents,
    subscription.renewal_amount_cents,
  ].filter((amount): amount is number => amount !== null);
  if (!acceptedAmounts.includes(amountCents)) {
    throw new Error("O valor do pagamento não corresponde a nenhum valor contratado.");
  }

  const approvedAt = parseProviderDate(payment.date_approved);
  if (payment.status === "approved" && !approvedAt) {
    throw new Error("O pagamento aprovado não contém data de confirmação válida.");
  }
  return { amountCents, approvedAt };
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
      nextPaymentAt: parseProviderDate(providerSubscription.next_payment_date),
    };
  }

  let providerPayment: ProviderPayment;
  let providerSubscriptionId: string;

  if (job.notification_topic === "subscription_authorized_payment") {
    const invoice: ProviderInvoice = await gateway.getInvoice(job.provider_resource_id);
    requireProviderId(job.provider_resource_id, invoice.id);
    if (!invoice.preapproval_id || !invoice.payment?.id) {
      throw new Error("A fatura recorrente não possui assinatura ou pagamento associado.");
    }
    providerSubscriptionId = invoice.preapproval_id;
    providerPayment = await gateway.getPayment(invoice.payment.id);
    requireProviderId(invoice.payment.id, providerPayment.id);
  } else if (job.notification_topic === "payment") {
    providerPayment = await gateway.getPayment(job.provider_resource_id);
    requireProviderId(job.provider_resource_id, providerPayment.id);
    if (!providerPayment.external_reference) {
      throw new Error("O pagamento não possui referência externa para conciliação.");
    }
    const subscription = await lookup.findById(providerPayment.external_reference);
    if (!subscription?.external_preapproval_id) {
      throw new Error("O pagamento não corresponde a uma assinatura recorrente local.");
    }
    providerSubscriptionId = subscription.external_preapproval_id;
  } else {
    throw new Error("O tipo de notificação Mercado Pago não é suportado.");
  }

  const subscription = await lookup.findByExternalPreapproval(providerSubscriptionId);
  if (!subscription) throw new Error("A assinatura externa não está vinculada localmente.");
  const providerSubscription = await gateway.getPreapproval(providerSubscriptionId);
  await validateProviderSubscription(providerSubscription, subscription);
  const { amountCents, approvedAt } = validatePayment(providerPayment, subscription);

  if (
    providerPayment.status === "approved"
    && providerSubscription.status !== "authorized"
  ) {
    throw new Error("Pagamento recebido para assinatura não autorizada pelo Mercado Pago.");
  }

  return {
    kind: "payment",
    job,
    subscription,
    providerSubscription,
    payment: providerPayment,
    amountCents,
    approvedAt,
    nextPaymentAt: parseProviderDate(providerSubscription.next_payment_date),
  };
}

export function getPaymentApplication(
  subscription: CompanySubscriptionRow,
  payment: { status?: string },
  amountCents: number,
  approvalAlreadyApplied = false,
) {
  const approved = payment.status === "approved";
  if (approved && approvalAlreadyApplied) {
    return {
      localStatus: subscription.status,
      appliedPlanCode: null,
      appliedEmployeeCount: null,
      appliedAmountCents: null,
      clearPendingPlan: false,
      duplicateApproval: true,
    };
  }

  const failureStatuses = new Set([
    "rejected",
    "cancelled",
    "refunded",
    "charged_back",
  ]);
  const expiredTrial = subscription.status === "expired"
    && subscription.trial_started_at !== null;
  if (!approved && !failureStatuses.has(payment.status ?? "")) {
    return {
      localStatus: subscription.status,
      appliedPlanCode: null,
      appliedEmployeeCount: null,
      appliedAmountCents: null,
      clearPendingPlan: false,
      duplicateApproval: false,
    };
  }

  if (!approved) {
    return {
      localStatus: subscription.status === "cancelled"
        || (subscription.status === "expired" && !expiredTrial)
        ? subscription.status
        : "past_due",
      appliedPlanCode: null,
      appliedEmployeeCount: null,
      appliedAmountCents: null,
      clearPendingPlan: false,
      duplicateApproval: false,
    };
  }

  const pendingIsEffective = Boolean(
    subscription.pending_plan_code
      && subscription.pending_amount_cents === amountCents,
  );
  const renewalMatches = subscription.renewal_amount_cents === amountCents;
  const currentMatches = subscription.amount_cents === amountCents;

  if (!pendingIsEffective && !renewalMatches && !currentMatches) {
    throw new Error("O valor aprovado não corresponde ao ciclo de cobrança esperado.");
  }

  if (
    subscription.status === "cancelled"
    || (subscription.status === "expired" && !expiredTrial)
  ) {
    return {
      localStatus: subscription.status,
      appliedPlanCode: null,
      appliedEmployeeCount: null,
      appliedAmountCents: null,
      clearPendingPlan: false,
      duplicateApproval: false,
    };
  }

  if (pendingIsEffective) {
    return {
      localStatus: "active",
      appliedPlanCode: subscription.pending_plan_code,
      appliedEmployeeCount: subscription.pending_employee_count,
      appliedAmountCents: subscription.pending_amount_cents,
      clearPendingPlan: true,
      duplicateApproval: false,
    };
  }

  if (renewalMatches) {
    return {
      localStatus: "active",
      appliedPlanCode: subscription.pending_plan_code ?? subscription.plan_code,
      appliedEmployeeCount: subscription.renewal_employee_count,
      appliedAmountCents: subscription.renewal_amount_cents,
      clearPendingPlan: subscription.pending_plan_code !== null,
      duplicateApproval: false,
    };
  }

  return {
    localStatus: "active",
    appliedPlanCode: null,
    appliedEmployeeCount: null,
    appliedAmountCents: null,
    clearPendingPlan: false,
    duplicateApproval: false,
  };
}
