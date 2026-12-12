import { createHash, timingSafeEqual } from "node:crypto";
import type { PoolClient } from "pg";
import { z } from "zod";
import { insertCommercialLead } from "../repositories/commercialLeadWrite.repository.js";
import { normalizeBrazilianWhatsApp } from "../validators/commercialLead.validators.js";
import { ConflictError, NotFoundError, ValidationError } from "../utils/errors.js";

export const certificateProduct = z.enum(["e-cpf", "e-cnpj"]);
export const partnerCode = z.string().trim().toLowerCase().regex(/^[a-z0-9-]{3,40}$/);
export const orderInput = z.object({
  requestId: z.uuid(),
  accessKey: z.string().regex(/^[a-f0-9]{64}$/),
  product: certificateProduct,
  quotedPriceCents: z.int().positive().max(100000000).optional(),
  origin: z.enum(["mil_contabil_site", "mil_contabil_mila"]),
  partner: partnerCode.optional(),
  leadOrigin: z.enum(["certificates_page", "mila", "campaign"]).optional(),
  name: z.string().trim().min(2).max(120),
  email: z.email().max(254).toLowerCase(),
  whatsapp: z.string().trim().max(24).refine(value => normalizeBrazilianWhatsApp(value) !== null).optional(),
  consent: z.literal(true),
}).strict();

export function orderDigest(input: string): string {
  return createHash("sha256").update(input).digest("hex");
}

function equalDigest(key: string, digest: string): boolean {
  return timingSafeEqual(Buffer.from(orderDigest(key), "hex"), Buffer.from(digest, "hex"));
}

export function commissionCents(price: number | null, hasPartner: boolean): number | null {
  return price === null || !hasPartner ? null : Math.floor((price * 15 + 50) / 100);
}

export async function audit(client: PoolClient, action: string, orderId?: string, actorId?: string) {
  await client.query(
    "INSERT INTO certificate_sale_audit (order_id, actor_id, action) VALUES ($1, $2, $3)",
    [orderId ?? null, actorId ?? null, action],
  );
}

export async function createCertificateOrder(client: PoolClient, input: z.infer<typeof orderInput>) {
  await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [input.requestId]);
  const previous = await client.query(
    "SELECT id, access_digest FROM certificate_sale_orders WHERE request_id = $1", [input.requestId],
  );
  if (previous.rows[0]) {
    if (!equalDigest(input.accessKey, previous.rows[0].access_digest)) throw new NotFoundError("Solicitação", input.requestId);
    return { accepted: true };
  }

  const partner = input.partner && (await client.query(
    "SELECT id FROM certificate_sale_partners WHERE code = $1 AND active", [input.partner],
  )).rows[0]?.id;
  if (input.partner && !partner) throw new ValidationError("Indicação de parceiro inválida.");
  const { rows: [product] } = await client.query(
    "SELECT price_cents FROM certificate_sale_products WHERE code = $1 FOR SHARE", [input.product],
  );
  if (!product) throw new NotFoundError("Produto", input.product);
  if (input.quotedPriceCents !== undefined && input.quotedPriceCents !== product.price_cents) {
    throw new ConflictError("O preço do catálogo mudou. Reabra a página de certificados para conferir o valor atualizado.");
  }
  await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 1))", [input.email]);
  const { rows: [customer] } = await client.query(
    `INSERT INTO certificate_sale_customers (email, name) VALUES ($1, $2)
     ON CONFLICT (email) DO UPDATE SET email = EXCLUDED.email RETURNING id`, [input.email, input.name],
  );
  const { rowCount } = await client.query(
    `SELECT 1 FROM certificate_sale_orders WHERE customer_id = $1 AND product = $2
     AND issuance_state IN ('awaiting_payment', 'ready', 'reserved')`, [customer.id, input.product],
  );
  // A repeat purchase request can carry new contact information even while
  // the existing order is still open. Keep the lead without duplicating the order.
  if (input.whatsapp) {
    await insertCommercialLead(client, {
      name: input.name, whatsappE164: normalizeBrazilianWhatsApp(input.whatsapp)!,
      email: input.email, serviceInterest: "undecided", voluntaryDetails: null,
      consentVersion: "certificate-order-v2", intent: "certificate_issue", product: input.product,
      origin: input.origin === "mil_contabil_mila" ? "mila" : input.leadOrigin === "campaign" ? "campaign" : "certificates_page",
      requestId: input.requestId,
    });
  }
  if (rowCount) return { accepted: true };
  const { rows: [order] } = await client.query(
    `INSERT INTO certificate_sale_orders
       (request_id, access_digest, customer_id, product, origin, partner_id, price_cents, commission_cents)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING id`,
    [input.requestId, orderDigest(input.accessKey), customer.id, input.product, input.origin,
      partner || null, product.price_cents, commissionCents(product.price_cents, Boolean(partner))],
  );
  await audit(client, "order_created", order.id);
  return { accepted: true };
}

export async function certificateOrderStatus(client: PoolClient, id: string, key: string) {
  const { rows: [order] } = await client.query(
    `SELECT id, product, payment_state, issuance_state, access_digest
     FROM certificate_sale_orders WHERE id = $1`, [id],
  );
  if (!order || !equalDigest(key, order.access_digest)) throw new NotFoundError("Pedido", id);
  const { access_digest, ...status } = order;
  return status;
}

function certificatePaymentState(status: string) {
  switch (status) {
    case "pending":
    case "in_process": return "pending";
    case "approved": return "paid";
    case "rejected":
    case "cancelled": return status;
    case "refunded":
    case "charged_back": return "reversed";
    default: return undefined;
  }
}

export async function recordCertificatePayment(client: PoolClient, payment: {
  id: string; reference: string; amount: number; currency: string; status: string; method: string;
  updatedAt?: string;
}) {
  const reference = /^certificate-sale:([a-f0-9-]{36})$/i.exec(payment.reference)?.[1];
  const state = certificatePaymentState(payment.status);
  if (!reference || !z.uuid().safeParse(reference).success || payment.currency !== "BRL" || !state) return;
  const updatedAt = payment.updatedAt && Number.isFinite(Date.parse(payment.updatedAt)) ? new Date(payment.updatedAt) : null;
  const { rows: [order] } = await client.query(
    "SELECT price_cents, issuance_state, sandbox_checkout_started FROM certificate_sale_orders WHERE id = $1 FOR UPDATE",
    [reference],
  );
  if (!order?.sandbox_checkout_started || !order.price_cents || Math.round(payment.amount * 100) !== order.price_cents) return;
  const { rows: [existing] } = await client.query(
    "SELECT provider_id, status, provider_updated_at FROM certificate_sale_payments WHERE order_id = $1", [reference],
  );
  if (existing && existing.provider_id !== payment.id) {
    throw new ConflictError("Pagamento adicional requer conciliação administrativa.");
  }
  if (existing?.provider_updated_at && updatedAt && updatedAt < existing.provider_updated_at) return;
  if (existing?.status === "reversed") return;
  if (existing && ["rejected", "cancelled"].includes(existing.status) && state !== "reversed") return;
  if (existing?.status === "paid" && state !== "reversed" && state !== "cancelled") return;
  if (existing?.status === state && (!updatedAt || (existing.provider_updated_at && updatedAt <= existing.provider_updated_at))) return;
  const changed = await client.query(
    `INSERT INTO certificate_sale_payments (provider_id, order_id, amount_cents, method, status, provider_updated_at)
     VALUES ($1, $2, $3, $4, $5, $6)
     ON CONFLICT (provider_id) DO UPDATE SET status = EXCLUDED.status, method = EXCLUDED.method, updated_at = now(),
       provider_updated_at = coalesce(EXCLUDED.provider_updated_at, certificate_sale_payments.provider_updated_at)
     WHERE certificate_sale_payments.order_id = EXCLUDED.order_id RETURNING provider_id`,
    [payment.id, reference, order.price_cents, payment.method === "pix" ? "pix" : "mercado_pago", state, updatedAt],
  );
  if (!changed.rowCount) throw new ConflictError("Pagamento vinculado a outro pedido.");
  if (existing?.status === state) return;
  await audit(client, "payment_status:" + state, reference);

  if (state === "reversed" || state === "cancelled" || state === "rejected") {
    if (order.issuance_state === "reserved") {
      await client.query("UPDATE certificate_sale_stock SET reserved = reserved - 1 WHERE id");
    }
    await client.query(
      `UPDATE certificate_sale_orders SET commission_state = 'void',
       payment_state = CASE WHEN $2 = 'reversed' OR payment_state = 'paid' THEN 'reversed' ELSE payment_state END,
       issuance_state = CASE WHEN issuance_state = 'issued' THEN 'issued' ELSE 'cancelled' END WHERE id = $1`,
      [reference, state],
    );
    return;
  }
  if (state !== "paid" || order.issuance_state !== "awaiting_payment") return;
  await client.query(
    "UPDATE certificate_sale_orders SET payment_state = 'paid', issuance_state = 'ready' WHERE id = $1",
    [reference],
  );
}

export const issuanceInput = z.discriminatedUnion("action", [
  z.object({ action: z.literal("reserve") }).strict(),
  z.object({ action: z.literal("cancel") }).strict(),
  z.object({ action: z.literal("confirm"), protocol: z.string().trim().regex(/^[a-zA-Z0-9._-]{3,100}$/),
    evidenceChecked: z.literal(true) }).strict(),
]);

export async function updateCertificateIssuance(client: PoolClient, id: string,
  input: z.infer<typeof issuanceInput>, actorId: string) {
  const { rows: [order] } = await client.query(
    `SELECT issuance_state AS state, payment_state, provider_protocol, sandbox_checkout_started
     FROM certificate_sale_orders WHERE id = $1 FOR UPDATE`,
    [id],
  );
  if (!order) throw new NotFoundError("Pedido", id);
  if (input.action === "reserve") {
    if (order.state === "reserved") return;
    if (order.state !== "ready" || order.payment_state !== "paid") throw new ConflictError("Pedido ainda indisponível para reserva.");
    const result = await client.query(
      "UPDATE certificate_sale_stock SET reserved = reserved + 1 WHERE id AND reserved + consumed < total",
    );
    if (!result.rowCount) throw new ConflictError("Sem créditos disponíveis.");
    await client.query("UPDATE certificate_sale_orders SET issuance_state = 'reserved' WHERE id = $1", [id]);
  } else if (input.action === "cancel") {
    if (order.state === "cancelled") return;
    if (order.payment_state === "paid" || order.state === "issued" || order.sandbox_checkout_started) {
      throw new ConflictError("O cancelamento exige conciliação do pagamento.");
    }
    await client.query(
      "UPDATE certificate_sale_orders SET issuance_state = 'cancelled', commission_state = 'void' WHERE id = $1", [id],
    );
  } else {
    if (order.state === "issued" && order.provider_protocol === input.protocol) return;
    if (order.state !== "reserved" || order.payment_state !== "paid") throw new ConflictError("Emissão sem reserva válida.");
    await client.query(
      "UPDATE certificate_sale_orders SET issuance_state = 'issued', provider_protocol = $2 WHERE id = $1",
      [id, input.protocol],
    );
    await client.query("UPDATE certificate_sale_stock SET reserved = reserved - 1, consumed = consumed + 1 WHERE id");
  }
  await audit(client, input.action, id, actorId);
}
