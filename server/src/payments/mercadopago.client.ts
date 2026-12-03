// =============================================================================
// Cliente mínimo da API REST oficial do Mercado Pago (Checkout Pro).
// Credenciais vêm só de env; nunca são logadas nem devolvidas ao cliente.
// =============================================================================
import { randomUUID } from "node:crypto";
import { env } from "../config/env.js";
import { ServiceUnavailableError } from "../utils/errors.js";

const API = "https://api.mercadopago.com";

export interface MpPayment {
  id: number | string;
  status: string;
  status_detail?: string;
  external_reference?: string | null;
  transaction_amount: number;
  currency_id?: string;
  payment_method_id?: string;
  payment_type_id?: string;
  date_approved?: string | null;
  payer?: { email?: string | null };
}

export interface PreferenceInput {
  externalReference: string;
  title: string;
  amount: number;
  payer: { email: string; name?: string; document?: { type: "CPF" | "CNPJ"; number: string } };
  /** Parâmetros extras anexados às URLs de retorno (ex.: order=<id>). */
  backParams?: Record<string, string>;
}

export interface PreferenceResult {
  id: string;
  initPoint: string;
  sandboxInitPoint: string | null;
}

export function mercadoPagoConfigured(): boolean {
  const c = env.mercadoPago;
  return Boolean(c.accessToken && c.webhookSecret && c.notificationUrl && c.backUrl);
}

export function assertMercadoPagoConfigured(): void {
  if (!mercadoPagoConfigured()) {
    throw new ServiceUnavailableError("Pagamentos indisponíveis: integração Mercado Pago não configurada.");
  }
}

function withStatus(base: string, status: string, extra: Record<string, string> = {}): string {
  const url = new URL(base);
  url.searchParams.set("mp_status", status);
  for (const [k, v] of Object.entries(extra)) url.searchParams.set(k, v);
  return url.toString();
}

async function mpFetch(path: string, init: RequestInit & { idempotencyKey?: string } = {}): Promise<unknown> {
  const { idempotencyKey, ...rest } = init;
  let response: Response;
  try {
    response = await fetch(`${API}${path}`, {
      ...rest,
      headers: {
        Authorization: `Bearer ${env.mercadoPago.accessToken}`,
        "Content-Type": "application/json",
        ...(idempotencyKey ? { "X-Idempotency-Key": idempotencyKey } : {}),
      },
      signal: AbortSignal.timeout(15_000),
    });
  } catch {
    throw new ServiceUnavailableError("Não foi possível contatar o Mercado Pago.");
  }
  if (!response.ok) {
    // Não repassa o corpo da resposta (pode conter dados do pagador).
    throw new ServiceUnavailableError(`Mercado Pago recusou a requisição (status ${response.status}).`);
  }
  return response.json();
}

export const mercadoPagoClient = {
  async createPreference(input: PreferenceInput): Promise<PreferenceResult> {
    assertMercadoPagoConfigured();
    const back = env.mercadoPago.backUrl!;
    const expires = new Date(Date.now() + 3 * 24 * 3_600_000).toISOString();
    const data = (await mpFetch("/checkout/preferences", {
      method: "POST",
      idempotencyKey: randomUUID(),
      body: JSON.stringify({
        items: [{
          id: input.externalReference,
          title: input.title,
          quantity: 1,
          currency_id: "BRL",
          unit_price: input.amount,
        }],
        payer: {
          email: input.payer.email,
          ...(input.payer.name ? { name: input.payer.name } : {}),
          ...(input.payer.document ? { identification: { type: input.payer.document.type, number: input.payer.document.number } } : {}),
        },
        external_reference: input.externalReference,
        notification_url: env.mercadoPago.notificationUrl,
        back_urls: {
          success: withStatus(back, "success", input.backParams),
          pending: withStatus(back, "pending", input.backParams),
          failure: withStatus(back, "failure", input.backParams),
        },
        auto_return: "approved",
        // Pix e cartão apenas: exclui boleto e lotérica.
        payment_methods: { excluded_payment_types: [{ id: "ticket" }, { id: "atm" }], installments: 12 },
        expires: true,
        expiration_date_to: expires,
      }),
    })) as { id: string; init_point: string; sandbox_init_point?: string };
    return { id: data.id, initPoint: data.init_point, sandboxInitPoint: data.sandbox_init_point ?? null };
  },

  async getPayment(id: string): Promise<MpPayment> {
    assertMercadoPagoConfigured();
    if (!/^\d+$/.test(id)) throw new ServiceUnavailableError("Identificador de pagamento inválido.");
    return (await mpFetch(`/v1/payments/${id}`)) as MpPayment;
  },
};
