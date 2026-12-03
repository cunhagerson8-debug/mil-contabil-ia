// Testes de pagamentos Mercado Pago sem rede e sem banco real.
// Execução: npm test (dentro de server/)
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";

process.env.DATABASE_URL = "postgres://test:test@localhost:5432/test";
process.env.JWT_SECRET = "test-secret";
process.env.GEMINI_API_KEY = "test-gemini";
process.env.MERCADO_PAGO_ACCESS_TOKEN = "TEST-token";
process.env.MERCADO_PAGO_WEBHOOK_SECRET = "whsec-test";
process.env.MERCADO_PAGO_BACK_URL = "https://front.example/pagamento";
process.env.MERCADO_PAGO_NOTIFICATION_URL = "https://api.example/api/webhooks/mercadopago";

const { validateWebhookSignature } = await import("../src/payments/webhook-signature.js");
const { mapMpStatus, canTransition } = await import("../src/payments/payment-status.js");
const { applyMpPayment, paymentService } = await import("../src/payments/payment.service.js");

const SECRET = "whsec-test";
const sign = (id: string, reqId: string, ts: string, secret = SECRET) =>
  `ts=${ts},v1=${createHmac("sha256", secret).update(`id:${id.toLowerCase()};request-id:${reqId};ts:${ts};`).digest("hex")}`;
const nowTs = () => String(Date.now());

test("assinatura válida é aceita", () => {
  const ts = nowTs();
  assert.equal(validateWebhookSignature({ signatureHeader: sign("123", "r1", ts), requestId: "r1", dataId: "123", secret: SECRET }), true);
});

test("assinatura adulterada, id trocado, segredo errado ou ausente são recusados", () => {
  const ts = nowTs();
  const good = sign("123", "r1", ts);
  assert.equal(validateWebhookSignature({ signatureHeader: good, requestId: "r1", dataId: "124", secret: SECRET }), false);
  assert.equal(validateWebhookSignature({ signatureHeader: good, requestId: "r2", dataId: "123", secret: SECRET }), false);
  assert.equal(validateWebhookSignature({ signatureHeader: sign("123", "r1", ts, "outro"), requestId: "r1", dataId: "123", secret: SECRET }), false);
  assert.equal(validateWebhookSignature({ signatureHeader: undefined, requestId: "r1", dataId: "123", secret: SECRET }), false);
  assert.equal(validateWebhookSignature({ signatureHeader: "ts=1,v1=zz", requestId: "r1", dataId: "123", secret: SECRET }), false);
});

test("assinatura antiga (replay) é recusada", () => {
  const old = String(Date.now() - 3_600_000);
  assert.equal(validateWebhookSignature({ signatureHeader: sign("123", "r1", old), requestId: "r1", dataId: "123", secret: SECRET }), false);
});

test("mapeamento de status e ordem de transições", () => {
  assert.equal(mapMpStatus("in_process"), "pending");
  assert.equal(mapMpStatus("approved"), "approved");
  assert.equal(mapMpStatus("charged_back"), "charged_back");
  assert.equal(canTransition("approved", "pending"), false);
  assert.equal(canTransition("approved", "approved"), false);
  assert.equal(canTransition("pending", "approved"), true);
  assert.equal(canTransition("approved", "refunded"), true);
  assert.equal(canTransition("rejected", "approved"), true);
});

test("webhook com assinatura inválida responde 401 e não consulta o MP", async () => {
  let fetched = false;
  const original = globalThis.fetch;
  globalThis.fetch = (async () => { fetched = true; return new Response("{}"); }) as typeof fetch;
  const { pool } = await import("../src/db/pool.js");
  const originalQuery = pool.query.bind(pool);
  (pool as unknown as { query: unknown }).query = async () => ({ rows: [], rowCount: 0 });
  try {
    await assert.rejects(
      paymentService.handleWebhook({ signature: "ts=1,v1=" + "0".repeat(64), requestId: "r", dataId: "1", topic: "payment" }),
      (e: Error) => e.name === "UnauthorizedError",
    );
    assert.equal(fetched, false);
  } finally {
    globalThis.fetch = original;
    (pool as unknown as { query: unknown }).query = originalQuery;
  }
});

// ---- applyMpPayment com client falso -------------------------------------
interface Row { [k: string]: unknown }
function fakeClient(payment: Row) {
  const state = { payment: { ...payment }, order: "pending_payment", invoice: "open", sub: { status: "paused", plan_id: "old", end: new Date() } };
  const client = {
    async query(sql: string, params: unknown[] = []) {
      const s = sql.replace(/\s+/g, " ");
      if (s.startsWith("SELECT * FROM payments")) return { rows: [state.payment], rowCount: 1 };
      if (s.startsWith("UPDATE payments SET")) { state.payment.status = params[1]; state.payment.mp_payment_id = params[2]; return { rows: [], rowCount: 1 }; }
      if (s.startsWith("UPDATE certificate_orders SET status='paid'")) { state.order = "paid"; return { rows: [], rowCount: 1 }; }
      if (s.startsWith("UPDATE certificate_orders SET status='cancelled'")) { state.order = "cancelled"; return { rows: [], rowCount: 1 }; }
      if (s.startsWith("UPDATE platform_invoices SET status='paid'")) { state.invoice = "paid"; return { rows: [], rowCount: 1 }; }
      if (s.startsWith("UPDATE platform_invoices SET status='void'")) { state.invoice = "void"; return { rows: [], rowCount: 1 }; }
      if (s.startsWith("SELECT current_period_end")) return { rows: [{ current_period_end: state.sub.end, status: state.sub.status }], rowCount: 1 };
      if (s.startsWith("SELECT billing_interval")) return { rows: [{ billing_interval: "monthly" }], rowCount: 1 };
      if (s.startsWith("UPDATE subscriptions SET status='active'")) { state.sub = { status: "active", plan_id: params[1] as string, end: params[3] as Date }; return { rows: [], rowCount: 1 }; }
      if (s.startsWith("UPDATE subscriptions SET status='past_due'")) { state.sub.status = "past_due"; return { rows: [], rowCount: 1 }; }
      throw new Error("SQL inesperado: " + s);
    },
  };
  return { client: client as never, state };
}
const REF = "11111111-1111-1111-1111-111111111111";
const mp = (over: Row = {}) => ({ id: 987, status: "approved", external_reference: REF, transaction_amount: 250, currency_id: "BRL", payment_method_id: "pix", payment_type_id: "bank_transfer", ...over }) as never;

test("pedido de certificado: aprovado confirma o pedido; repetição é idempotente", async () => {
  const { client, state } = fakeClient({ id: REF, kind: "certificate_order", certificate_order_id: "o1", amount: "250.00", currency: "BRL", status: "created" });
  assert.equal(await applyMpPayment(client, mp()), "applied");
  assert.equal(state.order, "paid");
  assert.equal(state.payment.status, "approved");
  assert.equal(await applyMpPayment(client, mp()), "unchanged");
  assert.equal(await applyMpPayment(client, mp({ status: "pending" })), "unchanged");
  assert.equal(state.payment.status, "approved");
});

test("valor divergente não confirma o pagamento", async () => {
  const { client, state } = fakeClient({ id: REF, kind: "certificate_order", certificate_order_id: "o1", amount: "250.00", currency: "BRL", status: "created" });
  assert.equal(await applyMpPayment(client, mp({ transaction_amount: 1 })), "rejected_amount_mismatch");
  assert.equal(state.order, "pending_payment");
  assert.equal(state.payment.status, "created");
});

test("assinatura: aprovado ativa e renova; reembolso marca past_due", async () => {
  const { client, state } = fakeClient({ id: REF, kind: "subscription", platform_invoice_id: "i1", subscription_id: "s1", plan_id: "p1", amount: "199.00", currency: "BRL", status: "created" });
  assert.equal(await applyMpPayment(client, mp({ transaction_amount: 199 })), "applied");
  assert.equal(state.invoice, "paid");
  assert.equal(state.sub.status, "active");
  assert.equal(state.sub.plan_id, "p1");
  assert.ok(state.sub.end.getTime() > Date.now() + 27 * 86_400_000);
  assert.equal(await applyMpPayment(client, mp({ transaction_amount: 199, status: "refunded" })), "applied");
  assert.equal(state.invoice, "void");
  assert.equal(state.sub.status, "past_due");
});

test("referência desconhecida ou ausente é ignorada", async () => {
  const { client } = fakeClient({});
  assert.equal(await applyMpPayment(client, mp({ external_reference: null })), "ignored_no_reference");
});
