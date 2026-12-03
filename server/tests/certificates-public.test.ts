// Venda pública/parceiro/escritório de certificados, sem rede nem banco real.
import { test } from "node:test";
import assert from "node:assert/strict";

process.env.DATABASE_URL = "postgres://test:test@localhost:5432/test";
process.env.JWT_SECRET = "test-secret";
process.env.GEMINI_API_KEY = "test-gemini";
process.env.MERCADO_PAGO_ACCESS_TOKEN = "TEST-token";
process.env.MERCADO_PAGO_WEBHOOK_SECRET = "whsec-test";
process.env.MERCADO_PAGO_BACK_URL = "https://front.example/certificados";
process.env.MERCADO_PAGO_NOTIFICATION_URL = "https://api.example/api/webhooks/mercadopago";

const { isValidCpf, isValidCnpj } = await import("../src/payments/documents.js");
const { customerSchema } = await import("../src/payments/customer.schema.js");
const { paymentService } = await import("../src/payments/payment.service.js");
const { pool } = await import("../src/db/pool.js");

const CPF = "529.982.247-25";
const CNPJ = "11.222.333/0001-81";
const address = { zip: "01001-000", street: "Praça da Sé", number: "1", district: "Sé", city: "São Paulo", state: "sp" };
const pf = { type: "pf", name: "Maria da Silva", document: CPF, email: "Maria@Example.com", phone: "(11) 91234-5678", birthDate: "1990-05-10", address };
const pj = { type: "pj", name: "Empresa X", document: CNPJ, email: "a@x.com", phone: "1133334444", companyName: "Empresa X Ltda", responsibleName: "João Souza", responsibleCpf: CPF, address };

test("CPF e CNPJ: dígitos verificadores", () => {
  assert.equal(isValidCpf(CPF), true);
  assert.equal(isValidCpf("111.111.111-11"), false);
  assert.equal(isValidCpf("529.982.247-24"), false);
  assert.equal(isValidCnpj(CNPJ), true);
  assert.equal(isValidCnpj("11.222.333/0001-80"), false);
});

test("customerSchema: normaliza e exige dados por tipo", () => {
  const ok = customerSchema.parse(pf);
  assert.equal(ok.document, "52998224725");
  assert.equal(ok.email, "maria@example.com");
  assert.equal(ok.address.state, "SP");
  assert.ok(customerSchema.safeParse({ ...pf, birthDate: undefined }).error);
  assert.ok(customerSchema.safeParse({ ...pf, document: "123" }).error);
  assert.ok(customerSchema.safeParse(pj).success);
  assert.ok(customerSchema.safeParse({ ...pj, responsibleCpf: undefined }).error);
});

// Banco e Mercado Pago falsos
interface Ctx { inserts: { sql: string; params: unknown[] }[]; products: Record<string, { kind: string; price: string }>; partner?: { firm_id: string; commission_rate: string }; storedHash?: string; preferenceBody?: any }
function install(state: Ctx) {
  const client = {
    release() {},
    async query(sql: string, params: unknown[] = []) {
      const s = sql.replace(/\s+/g, " ").trim();
      if (["BEGIN", "COMMIT", "ROLLBACK"].includes(s)) return { rows: [], rowCount: 0 };
      if (s.startsWith("SELECT firm_id, commission_rate FROM certificate_partners")) return state.partner ? { rows: [state.partner], rowCount: 1 } : { rows: [], rowCount: 0 };
      if (s.startsWith("SELECT id, name, kind, price_amount FROM certificate_products")) {
        const p = state.products[params[0] as string];
        return p ? { rows: [{ id: params[0], name: "Cert", kind: p.kind, price_amount: p.price }], rowCount: 1 } : { rows: [], rowCount: 0 };
      }
      if (s.startsWith("INSERT INTO certificate_orders")) { state.inserts.push({ sql: s, params }); state.storedHash = params[18] as string; return { rows: [{ id: "o-1" }], rowCount: 1 }; }
      if (s.startsWith("INSERT INTO payments")) { state.inserts.push({ sql: s, params }); return { rows: [{ id: "11111111-1111-1111-1111-111111111111" }], rowCount: 1 }; }
      if (s.startsWith("UPDATE payments SET mp_preference_id")) return { rows: [], rowCount: 1 };
      if (s.startsWith("UPDATE payments SET status = 'cancelled'")) return { rows: [{ certificate_order_id: "o-1" }], rowCount: 1 };
      if (s.startsWith("UPDATE certificate_orders SET status = 'cancelled'")) return { rows: [], rowCount: 1 };
      throw new Error("SQL inesperado: " + s);
    },
  };
  (pool as any).connect = async () => client;
  (pool as any).query = (sql: string, params?: unknown[]) => client.query(sql, params);
  globalThis.fetch = (async (_u: string, init: any) => {
    state.preferenceBody = JSON.parse(init.body);
    return new Response(JSON.stringify({ id: "pref-1", init_point: "https://mp/checkout" }), { status: 201 });
  }) as typeof fetch;
}

test("compra pública: sem conta, preço do catálogo, token devolvido uma vez e só o hash guardado", async () => {
  const st: Ctx = { inserts: [], products: { "00000000-0000-0000-0000-0000000000a1": { kind: "e-cpf", price: "150.00" } } };
  install(st);
  const customer = customerSchema.parse(pf);
  const r = await paymentService.createPublicCertificateCheckout({ productId: "00000000-0000-0000-0000-0000000000a1", customer, acceptTerms: true });
  assert.equal(r.checkoutUrl, "https://mp/checkout");
  assert.match(r.accessToken, /^[0-9a-f]{64}$/);
  const order = st.inserts[0].params;
  assert.equal(order[0], "public");
  assert.equal(order[1], null); // sem escritório
  assert.equal(order[7], "150.00"); // preço do catálogo
  assert.notEqual(st.storedHash, r.accessToken); // só o hash é persistido
  assert.equal(st.preferenceBody.items[0].unit_price, 150);
  assert.equal(st.preferenceBody.payer.identification.type, "CPF");
  assert.ok(st.preferenceBody.back_urls.success.includes("order=o-1"));
  assert.deepEqual(st.preferenceBody.payment_methods.excluded_payment_types.map((x: any) => x.id), ["ticket", "atm"]);
});

test("venda por parceiro registra origem, escritório e comissão calculada", async () => {
  const st: Ctx = { inserts: [], products: { "00000000-0000-0000-0000-0000000000b1": { kind: "e-cnpj", price: "250.00" } }, partner: { firm_id: "f-9", commission_rate: "10.00" } };
  install(st);
  await paymentService.createPublicCertificateCheckout({ productId: "00000000-0000-0000-0000-0000000000b1", customer: customerSchema.parse(pj), partnerCode: "contabil-x", acceptTerms: true });
  const p = st.inserts[0].params;
  assert.equal(p[0], "partner");
  assert.equal(p[1], null);
  assert.equal(p[2], "f-9");
  assert.equal(p[19], 10);
  assert.equal(p[20], 25);
  assert.equal(p[21], "pending");
});

test("código de parceiro inválido não bloqueia: vira venda pública", async () => {
  const st: Ctx = { inserts: [], products: { "00000000-0000-0000-0000-0000000000a1": { kind: "e-cpf", price: "150.00" } } };
  install(st);
  await paymentService.createPublicCertificateCheckout({ productId: "00000000-0000-0000-0000-0000000000a1", customer: customerSchema.parse(pf), partnerCode: "nao-existe", acceptTerms: true });
  assert.equal(st.inserts[0].params[0], "public");
  assert.equal(st.inserts[0].params[20], null);
});

test("tipo do titular precisa combinar com o produto", async () => {
  const st: Ctx = { inserts: [], products: { "00000000-0000-0000-0000-0000000000b1": { kind: "e-cnpj", price: "250.00" } } };
  install(st);
  await assert.rejects(
    paymentService.createPublicCertificateCheckout({ productId: "00000000-0000-0000-0000-0000000000b1", customer: customerSchema.parse(pf), acceptTerms: true }),
    (e: Error) => e.name === "ValidationError",
  );
  assert.equal(st.inserts.length, 0);
});

test("falha do Mercado Pago cancela pedido e pagamento criados", async () => {
  const st: Ctx = { inserts: [], products: { "00000000-0000-0000-0000-0000000000a1": { kind: "e-cpf", price: "150.00" } } };
  install(st);
  globalThis.fetch = (async () => new Response("{}", { status: 500 })) as typeof fetch;
  await assert.rejects(
    paymentService.createPublicCertificateCheckout({ productId: "00000000-0000-0000-0000-0000000000a1", customer: customerSchema.parse(pf), acceptTerms: true }),
    (e: Error) => e.name === "ServiceUnavailableError",
  );
});

test("status público: exige o token correto; admin-only para detalhes e parceiros", async () => {
  const { createHash } = await import("node:crypto");
  const token = "ab".repeat(32);
  const hash = createHash("sha256").update(token).digest("hex");
  (pool as any).query = async () => ({ rowCount: 1, rows: [{ status: "paid", amount: "150.00", paid_at: null, fulfilled_at: null, access_token_hash: hash, product_name: "Cert", payment_status: "approved" }] });
  const ok = await paymentService.getPublicOrderStatus("o-1", token);
  assert.equal(ok.status, "paid");
  assert.equal("access_token_hash" in ok, false);
  await assert.rejects(paymentService.getPublicOrderStatus("o-1", "cd".repeat(32)), (e: Error) => e.name === "NotFoundError");
  await assert.rejects(paymentService.getPublicOrderStatus("o-1", undefined), (e: Error) => e.name === "NotFoundError");
  const staff = { userId: "u", firmId: "f", role: "firm_owner" };
  await assert.rejects(paymentService.getOrderDetail(staff, "o-1"), (e: Error) => e.name === "ForbiddenError");
  await assert.rejects(paymentService.listPartners(staff), (e: Error) => e.name === "ForbiddenError");
});
