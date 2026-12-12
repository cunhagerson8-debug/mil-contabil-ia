import { paymentLock } from "../services/payment-lock.js";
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
  findPreapprovalByReference(reference: string, payerEmail?: string): Promise<ProviderPreapproval | null>;
  updatePreapproval(
    id: string,
    body: ProviderPreapprovalUpdate,
    idempotencyKey: string,
  ): Promise<ProviderPreapprovalUpdateResponse>;
  getPayment(id: string): Promise<ProviderPayment>;
  getInvoice(id: string): Promise<ProviderInvoice>;
  findInvoiceByPayment(id: number): Promise<ProviderInvoice | null>;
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
    const config = new MercadoPagoConfig({ accessToken, options: { timeout: 8000, maxRetries: 0 } });
    this.preapproval = new PreApproval(config);
    this.payment = new Payment(config);
    this.invoice = new Invoice(config);
  }

  createPreapproval(
    body: ProviderPreapprovalRequest & { notification_url: string },
    idempotencyKey: string,
  ): Promise<ProviderPreapproval> {
    paymentLock.assertOpen();
    return this.preapproval.create({
      body,
      requestOptions: { idempotencyKey },
    });
  }

  getPreapproval(id: string): Promise<ProviderPreapproval> {
    return this.preapproval.get({ id });
  }

  async findPreapprovalByReference(reference: string, payerEmail?: string): Promise<ProviderPreapproval | null> {
    const ids = new Set<string>();
    const limit = 50;
    for (let offset = 0; offset < 500; offset += limit) {
      const { results, paging } = await this.preapproval.search({
        options: { ...(payerEmail ? { payer_email: payerEmail } : { q: reference }), limit, offset },
      });
      for (const result of results ?? []) {
        if (String(result.external_reference) === reference && result.id) ids.add(result.id);
      }
      if (ids.size > 1) throw new Error("Mais de um contrato remoto corresponde à tentativa de checkout.");
      if (paging?.total !== undefined ? offset + limit >= paging.total : (results?.length ?? 0) < limit) {
        const [id] = ids;
        if (!id) return null;
        const contract = await this.getPreapproval(id);
        if (contract.id !== id || contract.external_reference !== reference) {
          throw new Error("O contrato recuperado não corresponde à tentativa de checkout.");
        }
        return contract;
      }
    }
    throw new Error("Busca de checkout excedeu o limite seguro de reconciliação.");
  }

  updatePreapproval(
    id: string,
    body: ProviderPreapprovalUpdate,
    idempotencyKey: string,
  ): Promise<ProviderPreapprovalUpdateResponse> {
    paymentLock.assertOpen();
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

  async findInvoiceByPayment(id: number): Promise<ProviderInvoice | null> {
    const { results } = await this.invoice.search({ options: { payment_id: id, limit: 2 } });
    const matches = results?.filter((invoice) => String(invoice.payment?.id) === String(id)) ?? [];
    if (matches.length > 1) throw new Error("O pagamento consta em mais de uma fatura recorrente.");
    return matches[0] ?? null;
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
