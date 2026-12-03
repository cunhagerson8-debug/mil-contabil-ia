// =============================================================================
// Pagamentos Mercado Pago: checkout de assinatura e de certificados digitais,
// processamento de webhook e confirmação automática.
// Escritas usam o pool direto (RLS só libera leitura ao role de aplicação) com
// firm_id sempre vindo do token. Leituras passam por withTenantContext.
// =============================================================================
import { randomBytes } from "node:crypto";
import type { PoolClient } from "pg";
import { pool } from "../db/pool.js";
import { env } from "../config/env.js";
import { withTenantContext, type TenantContext } from "../db/withTenantContext.js";
import { ConflictError, ForbiddenError, NotFoundError, UnauthorizedError } from "../utils/errors.js";
import { assertMercadoPagoConfigured, mercadoPagoClient, type MpPayment } from "./mercadopago.client.js";
import { canTransition, mapMpStatus, type LocalPaymentStatus } from "./payment-status.js";
import { validateWebhookSignature } from "./webhook-signature.js";

async function inTx<T>(fn: (c: PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const out = await fn(client);
    await client.query("COMMIT");
    return out;
  } catch (e) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw e;
  } finally {
    client.release();
  }
}

function requireFirm(ctx: TenantContext): string {
  if (!ctx.firmId) throw new ConflictError("Usuário sem escritório associado.");
  return ctx.firmId;
}

async function loadPayer(c: PoolClient, ctx: TenantContext) {
  const r = await c.query(`SELECT email, full_name FROM users WHERE id = $1 AND firm_id = $2`, [ctx.userId, ctx.firmId]);
  if (r.rowCount === 0) throw new NotFoundError("Usuário", ctx.userId);
  return { email: String(r.rows[0].email), name: String(r.rows[0].full_name ?? "") || undefined };
}

async function failCheckout(paymentId: string) {
  await inTx(async (c) => {
    const p = await c.query(
      `UPDATE payments SET status = 'cancelled', mp_status_detail = 'checkout_creation_failed'
       WHERE id = $1 AND status = 'created' RETURNING certificate_order_id`, [paymentId]);
    const orderId = p.rows[0]?.certificate_order_id;
    if (orderId) await c.query(`UPDATE certificate_orders SET status = 'cancelled' WHERE id = $1 AND status = 'pending_payment'`, [orderId]);
  });
}

async function openPreference(paymentId: string, title: string, amount: number, payer: { email: string; name?: string }) {
  try {
    const pref = await mercadoPagoClient.createPreference({ externalReference: paymentId, title, amount, payer });
    await pool.query(`UPDATE payments SET mp_preference_id = $2, payer_email = $3 WHERE id = $1`, [paymentId, pref.id, payer.email]);
    return { paymentId, preferenceId: pref.id, checkoutUrl: pref.initPoint, sandboxCheckoutUrl: pref.sandboxInitPoint };
  } catch (e) {
    await failCheckout(paymentId);
    throw e;
  }
}

function addInterval(from: Date, interval: string): Date {
  const d = new Date(from);
  if (interval === "yearly") d.setUTCFullYear(d.getUTCFullYear() + 1);
  else d.setUTCMonth(d.getUTCMonth() + 1);
  return d;
}

export const paymentService = {
  // ---------------------------------------------------------------- checkout
  async createSubscriptionCheckout(ctx: TenantContext, planId: string) {
    assertMercadoPagoConfigured();
    const firmId = requireFirm(ctx);

    const created = await inTx(async (c) => {
      const plan = await c.query(`SELECT id, name, price_amount, billing_interval FROM plans WHERE id = $1 AND is_active`, [planId]);
      if (plan.rowCount === 0) throw new NotFoundError("Plano", planId);
      const pl = plan.rows[0];

      // Reaproveita a assinatura vigente (renovação/troca de plano). Sem ela, cria uma
      // 'paused' (sem acesso) que só vira 'active' quando o pagamento for aprovado.
      let sub = (await c.query(
        `SELECT id FROM subscriptions WHERE firm_id = $1 AND status IN ('trialing','active','past_due','paused') FOR UPDATE`, [firmId])).rows[0];
      if (!sub) {
        sub = (await c.query(
          `INSERT INTO subscriptions (firm_id, plan_id, status, current_period_start, current_period_end)
           VALUES ($1, $2, 'paused', now(), now()) RETURNING id`, [firmId, planId])).rows[0];
      }

      const periodEnd = addInterval(new Date(), pl.billing_interval);
      const numero = `MIL-${new Date().toISOString().slice(0, 10).replace(/-/g, "")}-${randomBytes(3).toString("hex").toUpperCase()}`;
      const inv = (await c.query(
        `INSERT INTO platform_invoices (firm_id, subscription_id, numero, status, amount_due, period_start, period_end, due_date, payment_provider_ref)
         VALUES ($1, $2, $3, 'open', $4, now(), $5, CURRENT_DATE + 3, NULL) RETURNING id`,
        [firmId, sub.id, numero, pl.price_amount, periodEnd])).rows[0];

      const pay = (await c.query(
        `INSERT INTO payments (firm_id, kind, platform_invoice_id, subscription_id, plan_id, amount, created_by)
         VALUES ($1, 'subscription', $2, $3, $4, $5, $6) RETURNING id`,
        [firmId, inv.id, sub.id, planId, pl.price_amount, ctx.userId])).rows[0];

      const payer = await loadPayer(c, ctx);
      return { paymentId: pay.id as string, title: `Assinatura MIL Contábil IA - ${pl.name}`, amount: Number(pl.price_amount), payer };
    });

    return openPreference(created.paymentId, created.title, created.amount, created.payer);
  },

  async createCertificateCheckout(ctx: TenantContext, input: { productId: string; companyId?: string | null }) {
    assertMercadoPagoConfigured();
    const firmId = requireFirm(ctx);

    const created = await inTx(async (c) => {
      const prod = await c.query(`SELECT id, name, price_amount FROM certificate_products WHERE id = $1 AND is_active`, [input.productId]);
      if (prod.rowCount === 0) throw new NotFoundError("Produto", input.productId);
      const pr = prod.rows[0];

      if (input.companyId) {
        const co = await c.query(`SELECT 1 FROM companies WHERE id = $1 AND firm_id = $2 AND deleted_at IS NULL`, [input.companyId, firmId]);
        if (co.rowCount === 0) throw new NotFoundError("Empresa", input.companyId);
      }

      const order = (await c.query(
        `INSERT INTO certificate_orders (firm_id, company_id, product_id, buyer_user_id, amount)
         VALUES ($1, $2, $3, $4, $5) RETURNING id`,
        [firmId, input.companyId ?? null, pr.id, ctx.userId, pr.price_amount])).rows[0];

      const pay = (await c.query(
        `INSERT INTO payments (firm_id, kind, certificate_order_id, amount, created_by)
         VALUES ($1, 'certificate_order', $2, $3, $4) RETURNING id`,
        [firmId, order.id, pr.price_amount, ctx.userId])).rows[0];

      const payer = await loadPayer(c, ctx);
      return { orderId: order.id as string, paymentId: pay.id as string, title: String(pr.name), amount: Number(pr.price_amount), payer };
    });

    const checkout = await openPreference(created.paymentId, created.title, created.amount, created.payer);
    return { ...checkout, orderId: created.orderId };
  },

  // ----------------------------------------------------------------- leitura
  listPayments(ctx: TenantContext) {
    return withTenantContext(ctx, async (c) =>
      (await c.query(
        `SELECT id, kind, certificate_order_id, platform_invoice_id, subscription_id, amount, currency, status,
                payment_method, payment_type, paid_at, created_at
         FROM payments ORDER BY created_at DESC LIMIT 200`)).rows);
  },

  getPayment(ctx: TenantContext, id: string) {
    return withTenantContext(ctx, async (c) => {
      const r = await c.query(
        `SELECT id, kind, certificate_order_id, platform_invoice_id, subscription_id, amount, currency, status,
                mp_status_detail, payment_method, payment_type, paid_at, created_at
         FROM payments WHERE id = $1`, [id]);
      if (r.rowCount === 0) throw new NotFoundError("Pagamento", id);
      return r.rows[0];
    });
  },

  listProducts(ctx: TenantContext) {
    return withTenantContext(ctx, async (c) =>
      (await c.query(`SELECT id, code, kind, name, description, price_amount, validity_months FROM certificate_products WHERE is_active ORDER BY price_amount`)).rows);
  },

  listOrders(ctx: TenantContext) {
    if (ctx.role === "platform_admin") {
      return pool.query(
        `SELECT o.*, p.name AS product_name FROM certificate_orders o JOIN certificate_products p ON p.id = o.product_id
         ORDER BY o.created_at DESC LIMIT 200`).then((r) => r.rows);
    }
    return withTenantContext(ctx, async (c) =>
      (await c.query(
        `SELECT o.*, p.name AS product_name FROM certificate_orders o JOIN certificate_products p ON p.id = o.product_id
         ORDER BY o.created_at DESC LIMIT 200`)).rows);
  },

  // ------------------------------------------------------- admin (catálogo)
  async upsertProduct(ctx: TenantContext, input: { id?: string; code: string; kind: "e-cpf" | "e-cnpj"; name: string; description?: string | null; priceAmount: number; validityMonths: number; isActive: boolean }) {
    if (ctx.role !== "platform_admin") throw new ForbiddenError();
    if (input.id) {
      const r = await pool.query(
        `UPDATE certificate_products SET code=$2, kind=$3, name=$4, description=$5, price_amount=$6, validity_months=$7, is_active=$8
         WHERE id=$1 RETURNING *`,
        [input.id, input.code, input.kind, input.name, input.description ?? null, input.priceAmount, input.validityMonths, input.isActive]);
      if (r.rowCount === 0) throw new NotFoundError("Produto", input.id);
      return r.rows[0];
    }
    return (await pool.query(
      `INSERT INTO certificate_products (code, kind, name, description, price_amount, validity_months, is_active)
       VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING *`,
      [input.code, input.kind, input.name, input.description ?? null, input.priceAmount, input.validityMonths, input.isActive])).rows[0];
  },

  async fulfillOrder(ctx: TenantContext, orderId: string, note?: string | null) {
    if (ctx.role !== "platform_admin") throw new ForbiddenError();
    const r = await pool.query(
      `UPDATE certificate_orders SET status = 'fulfilled', fulfilled_at = now(), fulfillment_note = $2
       WHERE id = $1 AND status = 'paid' RETURNING *`, [orderId, note ?? null]);
    if (r.rowCount === 0) throw new ConflictError("Pedido inexistente ou ainda não pago.");
    return r.rows[0];
  },

  // ----------------------------------------------------------------- webhook
  async handleWebhook(input: { signature?: string; requestId?: string; dataId?: string; topic?: string }) {
    const secret = env.mercadoPago.webhookSecret;
    if (!secret || !env.mercadoPago.accessToken) {
      throw new ForbiddenError("Webhook Mercado Pago não configurado.");
    }
    const valid = validateWebhookSignature({
      signatureHeader: input.signature, requestId: input.requestId, dataId: input.dataId, secret,
    });
    const log = (outcome: string, detail?: string) =>
      pool.query(
        `INSERT INTO payment_webhook_events (mp_payment_id, request_id, topic, signature_valid, outcome, detail)
         VALUES ($1,$2,$3,$4,$5,$6)`,
        [input.dataId && /^\d+$/.test(input.dataId) ? input.dataId : null, input.requestId ?? null, input.topic ?? null, valid, outcome, detail ?? null])
        .catch(() => undefined);

    if (!valid) {
      await log("rejected_signature");
      throw new UnauthorizedError("Assinatura do webhook inválida.");
    }
    if (input.topic !== "payment" || !input.dataId) {
      await log("ignored_topic");
      return { processed: false };
    }

    const mp = await mercadoPagoClient.getPayment(input.dataId);
    const outcome = await inTx((c) => applyMpPayment(c, mp));
    await log(outcome);
    return { processed: outcome === "applied", outcome };
  },
};

// Aplica o estado de um pagamento (já buscado na API do MP) ao banco. Idempotente.
export async function applyMpPayment(c: PoolClient, mp: MpPayment): Promise<string> {
  const ref = mp.external_reference;
  if (!ref || !/^[0-9a-f-]{36}$/i.test(ref)) return "ignored_no_reference";

  const found = await c.query(`SELECT * FROM payments WHERE id = $1 FOR UPDATE`, [ref]);
  if (found.rowCount === 0) return "ignored_unknown_reference";
  const pay = found.rows[0];

  const next: LocalPaymentStatus = mapMpStatus(mp.status);
  if (next === "approved") {
    // Só confirma se valor e moeda baterem com o que foi cobrado.
    const paidCents = Math.round(Number(mp.transaction_amount) * 100);
    const dueCents = Math.round(Number(pay.amount) * 100);
    if (paidCents !== dueCents || (mp.currency_id ?? "BRL") !== pay.currency) return "rejected_amount_mismatch";
  }
  if (pay.mp_payment_id && pay.mp_payment_id !== String(mp.id)) {
    // Outra tentativa de pagamento no mesmo checkout: só a primeira aprovada vale.
    if (pay.status === "approved") return "ignored_duplicate_payment";
  }

  const current = pay.status as LocalPaymentStatus;
  if (!canTransition(current, next)) return "unchanged";

  await c.query(
    `UPDATE payments SET status=$2, mp_payment_id=$3, mp_status=$4, mp_status_detail=$5, payment_method=$6, payment_type=$7,
            paid_at = CASE WHEN $2 = 'approved' THEN COALESCE($8::timestamptz, now()) ELSE paid_at END,
            raw = $9::jsonb
     WHERE id=$1`,
    [pay.id, next, String(mp.id), mp.status, mp.status_detail ?? null, mp.payment_method_id ?? null, mp.payment_type_id ?? null,
     mp.date_approved ?? null,
     // Guarda só campos não sensíveis.
     JSON.stringify({ id: mp.id, status: mp.status, status_detail: mp.status_detail, amount: mp.transaction_amount, currency: mp.currency_id, method: mp.payment_method_id })],
  );

  if (next === "approved") {
    if (pay.kind === "certificate_order") {
      await c.query(`UPDATE certificate_orders SET status='paid', paid_at=now() WHERE id=$1 AND status='pending_payment'`, [pay.certificate_order_id]);
    } else {
      await c.query(
        `UPDATE platform_invoices SET status='paid', amount_paid=amount_due, paid_at=now(), payment_provider_ref=$2
         WHERE id=$1`, [pay.platform_invoice_id, String(mp.id)]);
      const sub = (await c.query(`SELECT current_period_end, status FROM subscriptions WHERE id=$1 FOR UPDATE`, [pay.subscription_id])).rows[0];
      const plan = (await c.query(`SELECT billing_interval FROM plans WHERE id=$1`, [pay.plan_id])).rows[0];
      // Renova a partir do fim do período vigente (se ainda ativo) ou de agora.
      const now = new Date();
      const base = sub.status === "active" && new Date(sub.current_period_end) > now ? new Date(sub.current_period_end) : now;
      const end = addInterval(base, plan.billing_interval);
      await c.query(
        `UPDATE subscriptions SET status='active', plan_id=$2, current_period_start=$3, current_period_end=$4,
                cancel_at_period_end=false, cancelled_at=NULL, payment_provider='mercadopago', payment_provider_ref=$5
         WHERE id=$1`, [pay.subscription_id, pay.plan_id, base, end, String(mp.id)]);
    }
  } else if (next === "refunded" || next === "charged_back") {
    if (pay.kind === "certificate_order") {
      await c.query(`UPDATE certificate_orders SET status='cancelled' WHERE id=$1 AND status IN ('pending_payment','paid')`, [pay.certificate_order_id]);
    } else {
      await c.query(`UPDATE platform_invoices SET status='void' WHERE id=$1`, [pay.platform_invoice_id]);
      await c.query(`UPDATE subscriptions SET status='past_due' WHERE id=$1 AND status='active'`, [pay.subscription_id]);
    }
  }
  return "applied";
}

