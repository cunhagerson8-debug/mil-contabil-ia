import {
  Invoice,
  MercadoPagoConfig,
  Payment,
  PreApproval,
  WebhookSignatureValidator,
} from "mercadopago";
import { env } from "../config/env.js";
import { ServiceUnavailableError } from "../utils/errors.js";

type ProviderPreapprovalRequest = Parameters<PreApproval["create"]>[0]["body"];
type ProviderPreapprovalUpdate = Parameters<PreApproval["update"]>[0]["body"];
type ProviderPreapproval = Awaited<ReturnType<PreApproval["get"]>>;
type ProviderPayment = Awaited<ReturnType<Payment["get"]>>;
type ProviderInvoice = Awaited<ReturnType<Invoice["get"]>>;
type ProviderPreapprovalUpdateResponse = Awaited<
  ReturnType<PreApproval["update"]>
>;

export interface CompanyBillingMercadoPagoClient {
  createPreapproval(
    body: ProviderPreapprovalRequest & { notification_url: string },
    idempotencyKey: string,
  ): Promise<ProviderPreapproval>;
  getPreapproval(id: string): Promise<ProviderPreapproval>;
  updatePreapproval(
    id: string,
    body: ProviderPreapprovalUpdate,
    idempotencyKey: string,
  ): Promise<ProviderPreapprovalUpdateResponse>;
  getPayment(id: string): Promise<ProviderPayment>;
  getInvoice(id: string): Promise<ProviderInvoice>;
}

export interface MercadoPagoCheckoutSettings {
  backUrl: string;
  notificationUrl: string;
}

class MercadoPagoClient implements CompanyBillingMercadoPagoClient {
  private readonly preapproval: PreApproval;
  private readonly payment: Payment;
  private readonly invoice: Invoice;

  constructor(accessToken: string) {
    const config = new MercadoPagoConfig({ accessToken });
    this.preapproval = new PreApproval(config);
    this.payment = new Payment(config);
    this.invoice = new Invoice(config);
  }

  createPreapproval(
    body: ProviderPreapprovalRequest & { notification_url: string },
    idempotencyKey: string,
  ): Promise<ProviderPreapproval> {
    return this.preapproval.create({
      body,
      requestOptions: { idempotencyKey },
    });
  }

  getPreapproval(id: string): Promise<ProviderPreapproval> {
    return this.preapproval.get({ id });
  }

  updatePreapproval(
    id: string,
    body: ProviderPreapprovalUpdate,
    idempotencyKey: string,
  ): Promise<ProviderPreapprovalUpdateResponse> {
    return this.preapproval.update({
      id,
      body,
      requestOptions: { idempotencyKey },
    });
  }

  getPayment(id: string): Promise<ProviderPayment> {
    return this.payment.get({ id });
  }

  getInvoice(id: string): Promise<ProviderInvoice> {
    return this.invoice.get({ id });
  }
}

function requireHttpsUrl(value: string | undefined, variable: string): string {
  if (!value) {
    throw new ServiceUnavailableError(
      `A integração de pagamentos requer a configuração de ${variable}.`,
    );
  }
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new ServiceUnavailableError(`${variable} deve ser uma URL válida.`);
  }
  const isLocalDevelopment = env.nodeEnv === "development"
    && ["localhost", "127.0.0.1"].includes(url.hostname);
  if (
    !["https:", ...(isLocalDevelopment ? ["http:"] : [])].includes(url.protocol)
    || url.username
    || url.password
  ) {
    throw new ServiceUnavailableError(`${variable} deve usar HTTPS.`);
  }
  return url.toString();
}

export function getMercadoPagoClient(): CompanyBillingMercadoPagoClient {
  if (!env.mercadoPagoAccessToken) {
    throw new ServiceUnavailableError(
      "A integração Mercado Pago não está configurada.",
    );
  }
  return new MercadoPagoClient(env.mercadoPagoAccessToken);
}

export function hasMercadoPagoAccessToken(): boolean {
  return Boolean(env.mercadoPagoAccessToken);
}

export function getMercadoPagoCheckoutSettings(): MercadoPagoCheckoutSettings {
  return {
    backUrl: requireHttpsUrl(
      env.mercadoPagoBackUrl,
      "MERCADO_PAGO_BACK_URL",
    ),
    notificationUrl: requireHttpsUrl(
      env.mercadoPagoNotificationUrl,
      "MERCADO_PAGO_NOTIFICATION_URL",
    ),
  };
}

export function verifyMercadoPagoWebhookSignature(input: {
  signature: string | string[] | undefined;
  requestId: string | string[] | undefined;
  dataId: string | string[] | undefined;
  secret?: string;
  now?: () => number;
}): void {
  if (!input.secret) {
    throw new ServiceUnavailableError(
      "A validação dos webhooks Mercado Pago não está configurada.",
    );
  }
  WebhookSignatureValidator.validate({
    xSignature: input.signature,
    xRequestId: input.requestId,
    dataId: input.dataId,
    secret: input.secret,
    toleranceSeconds: 300,
    ...(input.now ? { now: input.now } : {}),
  });
}

export function getMercadoPagoWebhookSecret(): string | undefined {
  return env.mercadoPagoWebhookSecret;
}

export type {
  ProviderInvoice,
  ProviderPayment,
  ProviderPreapproval,
  ProviderPreapprovalUpdate,
};
