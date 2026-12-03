import type {
  CompanySubscriptionRow,
} from "../repositories/company-billing.repository.js";
import type {
  MercadoPagoCheckoutSettings,
} from "./company-billing-mercadopago.client.js";
import type {
  CompanyBillingMercadoPagoClient,
} from "./company-billing-mercadopago.client.js";
import { ValidationError } from "../utils/errors.js";

export function buildPreapprovalCheckout(
  subscription: CompanySubscriptionRow,
  payerEmail: string,
  settings: MercadoPagoCheckoutSettings,
  now = new Date(),
) {
  const planLabel = {
    essential: "Essencial",
    professional: "Profissional",
    enterprise: "Empresarial",
  }[subscription.plan_code];
  if (!planLabel || subscription.amount_cents <= 0) {
    throw new ValidationError("A assinatura não possui um plano ou valor válido para checkout.");
  }
  const normalizedEmail = payerEmail.trim().toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(normalizedEmail)) {
    throw new ValidationError("A empresa precisa ter um e-mail de cobrança válido.");
  }
  const trialEndsAt = subscription.trial_ends_at
    ? new Date(subscription.trial_ends_at)
    : null;
  return {
    body: {
      reason: `Assinatura mensal MIL Contábil IA - ${planLabel}`,
      external_reference: subscription.id,
      payer_email: normalizedEmail,
      back_url: settings.backUrl,
      notification_url: settings.notificationUrl,
      auto_recurring: {
        frequency: 1,
        frequency_type: "months",
        ...(subscription.status === "trialing"
          && trialEndsAt
          && trialEndsAt.getTime() > now.getTime()
          ? { start_date: trialEndsAt.toISOString() }
          : {}),
        transaction_amount: subscription.amount_cents / 100,
        currency_id: "BRL",
      },
    },
    idempotencyKey: subscription.checkout_idempotency_key,
  };
}

export function moneyToCents(amount: number | undefined): number {
  if (
    amount === undefined
    || !Number.isFinite(amount)
    || amount < 0
    || amount > 21474836.47
  ) {
    throw new Error("O valor retornado pelo Mercado Pago é inválido.");
  }
  return Math.round(amount * 100);
}

export function parseProviderDate(value: string | undefined): Date | null {
  if (!value) return null;
  const parsed = new Date(value);
  return Number.isFinite(parsed.getTime()) ? parsed : null;
}

export function mercadoPagoWebhookRequestKey(
  topic: string,
  dataId: string,
  requestId: string,
): string {
  return `mercadopago:${topic}:${dataId}:${requestId}`;
}

export function mercadoPagoBillingEventId(
  topic: string,
  dataId: string,
  providerEventId: string | null,
  requestKey: string,
): string {
  return providerEventId
    ? `mercadopago:${topic}:${dataId}:${providerEventId}`
    : requestKey;
}

export function nextRetryAt(now: Date, attemptCount: number): Date {
  const delaySeconds = Math.min(60 * 2 ** Math.max(0, attemptCount - 1), 3600);
  return new Date(now.getTime() + delaySeconds * 1000);
}

export function safeMercadoPagoErrorCode(error: unknown): string {
  if (typeof error === "object" && error !== null && "status" in error) {
    const status = Number(error.status);
    if (Number.isInteger(status) && status >= 400 && status <= 599) {
      return `mercadopago_http_${status}`;
    }
  }
  if (error instanceof Error && error.name === "InvalidWebhookSignatureError") {
    return "invalid_webhook_signature";
  }
  return "mercadopago_request_failed";
}

export async function createMercadoPagoCheckout(
  subscription: CompanySubscriptionRow,
  payerEmail: string,
  settings: MercadoPagoCheckoutSettings,
  client: CompanyBillingMercadoPagoClient,
): Promise<{ externalPreapprovalId: string; checkoutUrl: string }> {
  const request = buildPreapprovalCheckout(subscription, payerEmail, settings);
  const response = await client.createPreapproval(
    request.body,
    request.idempotencyKey,
  );
  if (
    !response.id
    || response.external_reference !== subscription.id
    || !response.init_point
  ) {
    throw new Error("O Mercado Pago retornou uma assinatura sem os identificadores esperados.");
  }
  return {
    externalPreapprovalId: response.id,
    checkoutUrl: response.init_point,
  };
}
