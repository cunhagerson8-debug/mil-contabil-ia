import { paymentLock } from "../src/services/payment-lock.js";
import { randomUUID, createHmac } from "node:crypto";
import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { PreApproval } from "mercadopago";
import type { CompanySubscriptionRow } from "../src/repositories/company-billing.repository.js";
import type { CompanyBillingJobRow } from "../src/repositories/company-billing-jobs.repository.js";
import type { CompanyBillingMercadoPagoClient } from "../src/services/company-billing-mercadopago.client.js";

process.env.DATABASE_URL = "postgres://tenant-test:tenant-test@localhost:5432/test";
process.env.ADMIN_DATABASE_URL = "postgres://admin-test:admin-test@localhost:5432/test";
process.env.JWT_SECRET = "subscription-test-jwt";
const contextSecret = "subscription-test-context-secret-0123456789";
process.env.RLS_CONTEXT_SECRET = contextSecret;
process.env.GEMINI_API_KEY = "subscription-test";
process.env.MERCADO_PAGO_ACCESS_TOKEN = "mock-token-unused-by-network";
process.env.MERCADO_PAGO_BACK_URL = "https://example.test/return";
process.env.MERCADO_PAGO_NOTIFICATION_URL = "https://example.test/webhook";

const { pool, adminPool } = await import("../src/db/pool.js");
const { subscriptionService: service } = await import("../src/services/subscription.service.js");
const { subscriptionsRouter } = await import("../src/routes/subscriptions.routes.js");
const { errorHandler } = await import("../src/middleware/errorHandler.js");
const { companyBillingService } = await import("../src/services/company-billing.service.js");
const { companyBillingRepository: billing } = await import("../src/repositories/company-billing.repository.js");
const { companyBillingJobsRepository: jobs } = await import("../src/repositories/company-billing-jobs.repository.js");
const { companyRepository } = await import("../src/repositories/company.repository.js");
const { employeeRepository } = await import("../src/repositories/employee.repository.js");
const { companyBillingPaymentRepository: payments } = await import("../src/repositories/company-billing-payment.repository.js");
const { processCompanyBillingWebhook } = await import("../src/services/company-billing-webhook.service.js");

const firmA = randomUUID();
const firmB = randomUUID();
const admin = { role: "platform_admin", userId: randomUUID(), firmId: null };
const ownerA = { role: "firm_owner", userId: randomUUID(), firmId: firmA };
const ownerB = { role: "firm_owner", userId: randomUUID(), firmId: firmB };
const accountant = { ...ownerA, userId: randomUUID(), role: "accountant" };
const planId = randomUUID();
const subscriptionA = { id: randomUUID(), firm_id: firmA, current_period_start: new Date("2030-01-01"), current_period_end: new Date("2030-02-01") };
const subscriptionB = { ...subscriptionA, id: randomUUID(), firm_id: firmB };
const invoiceA = { id: randomUUID(), firm_id: firmA };
const invoiceB = { id: randomUUID(), firm_id: firmB };
const input = { firmId: firmB, planId, currentPeriodStart: "2030-01-01", currentPeriodEnd: "2030-02-01" };

for (const initialStatus of ["past_due", "paused", "cancelled"]) {
  test(`regularização de ${initialStatus} mantém a assinatura anterior e reutiliza o checkout`, async (t) => {
    t.mock.method(paymentLock, "assertOpen", () => {});
    const companyId = randomUUID();
    const payload = { companyId, planCode: "essential" };
    const previous = {
      id: randomUUID(), firm_id: firmA, company_id: companyId, status: initialStatus,
      plan_code: "essential", amount_cents: 9900, employee_count: 0,
      external_preapproval_id: "previous-contract", provider_status: "authorized",
    } as CompanySubscriptionRow;
    let replacement: CompanySubscriptionRow | null = null;
    let remoteConcealed = true;
    const { client, calls } = mockClient(true);
    replaceConnect(t, adminPool, async () => client);
    t.mock.method(companyRepository, "findByIdForFirm", async (_client, id, firmId) =>
      id === companyId && firmId === firmA ? { email: "billing@example.test" } : null);
    t.mock.method(employeeRepository, "countBillableEmployees", async () => 0);
    t.mock.method(billing, "findCurrentForCompany", async () =>
      replacement ?? (previous.status === "cancelled" ? null : previous));
    t.mock.method(billing, "findByCompany", async () => replacement ?? previous);
    t.mock.method(billing, "markCheckoutDispatched", async () => {
      replacement!.checkout_dispatched_at = new Date().toISOString();
    });
    t.mock.method(jobs, "findCheckoutRequest", async () => ({ payerEmail: "billing@example.test" }));
    t.mock.method(billing, "findForUpdate", async (_client, id) =>
      replacement?.id === id ? replacement : null);
    t.mock.method(billing, "hasUnresolvedProviderSubscription", async () =>
      previous.status === "cancelled" && previous.provider_status !== "canceled");
    const cancel = t.mock.method(billing, "cancel", async () => {
      previous.status = "cancelled";
      return previous;
    });
    const enqueue = t.mock.method(jobs, "enqueue", async () => ({ id: randomUUID(), created: true }));
    const history = t.mock.method(billing, "addHistory", async () => {});
    const audit = t.mock.method(billing, "recordAudit", async () => {});
    const create = t.mock.method(billing, "create", async (_client, data) => {
      replacement = {
        ...previous, id: randomUUID(), status: data.status,
        external_preapproval_id: null, checkout_idempotency_key: randomUUID(),
        provider_status: data.providerStatus, cancel_at_period_end: false,
      };
      return replacement;
    });
    t.mock.method(billing, "saveCheckoutLink", async (_client, _id, _firmId, _companyId, providerId, url) => {
      replacement = { ...replacement!, external_preapproval_id: providerId, checkout_url: url };
      return replacement;
    });
    const remote = t.mock.method(PreApproval.prototype, "create", async (request) => ({
      id: "replacement-contract", external_reference: request.body.external_reference,
      init_point: "https://www.mercadopago.com.br/checkout/test", status: "pending",
    }));
    t.mock.method(PreApproval.prototype, "get", async () => ({
      id: "replacement-contract", external_reference: replacement?.id,
      init_point: "https://www.mercadopago.com.br/checkout/test", status: "pending",
    }));
    t.mock.method(PreApproval.prototype, "search", async () => ({
      results: remoteConcealed ? [] : [{ id: "replacement-contract", external_reference: replacement?.id }],
    }));

    await assert.rejects(companyBillingService.startCheckout(accountant, payload), { name: "ForbiddenError" });
    await assert.rejects(companyBillingService.startCheckout(ownerB, payload), { name: "NotFoundError" });
    await assert.rejects(companyBillingService.startCheckout(ownerA, payload), /confirmação/);
    assert.equal(cancel.mock.callCount(), initialStatus === "cancelled" ? 0 : 1);
    assert.equal(enqueue.mock.callCount(), cancel.mock.callCount());
    if (initialStatus !== "cancelled") {
      assert.equal(enqueue.mock.calls[0].arguments[1].subscriptionId, previous.id);
      assert.equal(calls.at(-1)?.sql, "COMMIT");
    }
    await assert.rejects(companyBillingService.startCheckout(ownerA, payload), /confirmação/);
    assert.equal(remote.mock.callCount(), 0);
    previous.provider_status = "canceled";

    remote.mock.mockImplementationOnce(async () => { throw new Error("Resposta remota perdida"); });
    await assert.rejects(companyBillingService.startCheckout(ownerA, payload), { name: "ServiceUnavailableError" });
    remoteConcealed = false;
    const first = await companyBillingService.startCheckout(ownerA, payload);
    const retry = await companyBillingService.startCheckout(ownerA, payload);
    assert.equal(first.subscription.status, "pending");
    assert.equal(first.subscription.id, retry.subscription.id);
    assert.notEqual(first.subscription.id, previous.id);
    assert.equal(previous.external_preapproval_id, "previous-contract");
    assert.equal(previous.status, "cancelled");
    assert.equal(create.mock.callCount(), 1);
    assert.equal(remote.mock.callCount(), 1);
    assert.equal(remote.mock.calls[0].arguments[0].requestOptions.idempotencyKey,
      enqueue.mock.calls.at(-1)?.arguments[1].payload.request.idempotencyKey);
    assert.equal(history.mock.calls.at(-1)?.arguments[1].metadata.previousSubscriptionId, previous.id);
    assert.ok(audit.mock.calls.some(({ arguments: args }) => args.includes("mercadopago_checkout_linked")));
  });
}

test("webhook da regularização aplica recusa e aprovação uma vez e preserva a assinatura cancelada", async (t) => {
  const companyId = randomUUID();
  const replacement = {
    id: randomUUID(), firm_id: firmA, company_id: companyId, status: "pending",
    amount_cents: 9900, external_preapproval_id: "replacement-contract",
    created_at: "2026-12-04T10:00:00Z", current_period_end: null, current_period_start: null,
  } as CompanySubscriptionRow;
  const previous = {
    ...replacement, id: randomUUID(), status: "cancelled", external_preapproval_id: "previous-contract",
  };
  const subscriptions = [replacement, previous];
  const providerPayments = new Map([
    ["1", { subscription: replacement, status: "rejected" }],
    ["2", { subscription: replacement, status: "approved" }],
    ["3", { subscription: previous, status: "approved" }],
  ]);
  const { client } = mockClient(true);
  replaceConnect(t, adminPool, async () => client);
  t.mock.method(billing, "findByExternalPreapproval", async (_client, id) =>
    subscriptions.find((row) => row.external_preapproval_id === id));
  t.mock.method(billing, "findForUpdate", async (_client, id) => {
    const row = subscriptions.find((subscription) => subscription.id === id);
    return row ? { ...row } : null;
  });
  t.mock.method(billing, "recordAudit", async () => {});
  const history = t.mock.method(billing, "addHistory", async () => {});
  t.mock.method(jobs, "attachSubscription", async () => true);
  const events = new Set<string>();
  const approvals = new Set<string>();
  const paymentSnapshots = new Map<string, Awaited<ReturnType<typeof payments.findProviderPayment>>>();
  t.mock.method(payments, "findProviderPayment", async (_client, id) => paymentSnapshots.get(id) ?? null);
  t.mock.method(payments, "upsertPayment", async (_client, data) => {
    paymentSnapshots.set(data.providerPaymentId, {
      subscription_id: data.subscriptionId, firm_id: data.firmId, company_id: data.companyId,
      payment_status: data.status, provider_invoice_id: data.invoiceId,
      cycle_at: data.cycleAt, provider_updated_at: data.providerUpdatedAt,
    } as NonNullable<Awaited<ReturnType<typeof payments.findProviderPayment>>>);
    return true;
  });
  t.mock.method(payments, "recordBillingEvent", async (_client, event) => {
    if (events.has(event.eventId)) return false;
    events.add(event.eventId);
    if (event.paymentStatus === "approved" && event.providerPaymentId) approvals.add(event.providerPaymentId);
    return true;
  });
  const apply = t.mock.method(billing, "applyVerifiedPayment", async (_client, payment) => {
    const row = subscriptions.find((subscription) => subscription.id === payment.subscriptionId)!;
    if (row.status !== "cancelled") row.status = payment.paymentStatus === "approved" ? "active" : "past_due";
    row.last_payment_id = payment.paymentId;
    row.last_payment_status = payment.paymentStatus;
    row.last_payment_cycle_at = payment.cycleAt.toISOString();
    return row;
  });
  const gateway: CompanyBillingMercadoPagoClient = {
    async getPayment(id) {
      const { subscription, status } = providerPayments.get(id)!;
      return { id: Number(id), status, currency_id: "BRL", transaction_amount: 99,
        external_reference: subscription.id, date_approved: "2026-12-04T15:00:00Z",
        date_last_updated: "2026-12-04T15:00:01Z" };
    },
    async getPreapproval(id) {
      const row = subscriptions.find((subscription) => subscription.external_preapproval_id === id)!;
      return { id, external_reference: row.id, status: row === previous ? "canceled" : "authorized" };
    },
    async getInvoice(id) {
      const paymentId = id.replace("invoice-", "");
      const fixture = providerPayments.get(paymentId)!;
      return { id, debit_date: "2026-12-04T15:00:00Z", preapproval_id: fixture.subscription.external_preapproval_id!,
        payment: { id: paymentId, status: fixture.status, status_detail: "test" } };
    },
    async findPreapprovalByReference() { return null; },
    async findInvoiceByPayment(id) { return this.getInvoice(`invoice-${id}`); },
    async updatePreapproval() { throw new Error("Operação fora do cenário"); },
    async createPreapproval() { throw new Error("Operação fora do cenário"); },
  };
  async function notify(paymentId: string, eventId: string) {
    await processCompanyBillingWebhook({
      id: randomUUID(), job_type: "webhook_notification", idempotency_key: randomUUID(),
      notification_topic: "payment", provider_resource_id: paymentId, provider_event_id: eventId,
    } as CompanyBillingJobRow, gateway);
  }

  await notify("1", "rejected");
  assert.equal(replacement.status, "past_due");
  await notify("1", "rejected");
  await notify("2", "approved");
  assert.equal(replacement.status, "active");
  await notify("2", "approved");
  await notify("2", "approved-redelivered-with-new-event-id");
  assert.equal(apply.mock.callCount(), 2);
  await notify("1", "late-rejection-after-approval");
  assert.equal(replacement.status, "active");
  assert.equal(apply.mock.callCount(), 2);
  await notify("3", "approved-after-cancellation");
  assert.equal(previous.status, "cancelled");
  assert.equal(replacement.status, "active");
  assert.ok(approvals.has("3"));
  assert.equal(history.mock.callCount(), 3);
});

type Query = { sql: string; params: unknown[] };
function mockClient(isAdmin: boolean, respond: (query: Query) => unknown[] = () => []) {
  const calls: Query[] = [];
  const contexts: Array<{ firmId: string; userId: string; transactionId: string; backendPid: number }> = [];
  let transaction = 0;
  const client = {
    release() {},
    async query(statement: string, params: unknown[] = []) {
      const sql = statement.replace(/\s+/g, " ").trim();
      calls.push({ sql, params });
      if (sql.startsWith("BEGIN")) transaction++;
      if (sql.includes("AS effective_role")) {
        return { rows: [{
          effective_role: isAdmin ? "mil_platform_admin" : "mil_app",
          session_user_name: isAdmin ? "mil_platform_login" : "mil_app_login",
          session_can_login: true,
          rolbypassrls: isAdmin,
          rolsuper: false,
        }] };
      }
      if (sql.includes("txid_current()")) {
        return { rows: [{
          backend_pid: 42,
          transaction_id: String(transaction),
          database_name: "test",
          session_user_name: "mil_app_login",
        }] };
      }
      if (sql.includes("app_private.set_rls_context")) {
        const [payload, signature] = String(params[0]).split(".");
        assert.equal(signature, createHmac("sha256", contextSecret).update(payload).digest("hex"));
        contexts.push(JSON.parse(Buffer.from(payload, "base64").toString()));
        assert.equal(contexts.at(-1)?.transactionId, String(transaction));
      }
      return { rows: respond({ sql, params }) };
    },
  };

  return { client, calls, contexts };
}

function replaceConnect(t: TestContext, target: typeof pool, connect: () => Promise<unknown>) {
  t.mock.method(target, "connect", connect);
}

type Handler = (req: never, res: never, next: (error?: unknown) => void) => void;
const router = subscriptionsRouter as unknown as {
  stack: Array<{ route?: { path: string; methods: Record<string, boolean>; stack: Array<{ handle: Handler }> } }>;
};

async function routeStatus(
  method: string,
  path: string,
  ctx: Parameters<typeof service.list>[0] | undefined
): Promise<number> {
  const route = router.stack.find(({ route }) => route?.path === path && route.methods[method])?.route;
  assert.ok(route);
  return new Promise((resolve, reject) => {
    const req = { tenantContext: ctx } as never;
    const res = {
      status(code: number) { resolve(code); return this; },
      json() {},
    } as never;
    try {
      route.stack[0].handle(req, res, (error) => {
        if (!error) resolve(200);
        else errorHandler(error, req, res, reject);
      });
    } catch (error) {
      reject(error);
    }
  });
}

test("rotas aplicam a matriz HTTP de assinaturas e faturas", async () => {
  const routes = [
    ["get", "/", 200, 200],
    ["get", "/:id", 200, 200],
    ["get", "/current", 403, 200],
    ["get", "/invoices", 403, 200],
    ["get", "/invoices/:id", 403, 200],
    ["post", "/", 200, 403],
    ["put", "/:id", 200, 403],
    ["post", "/:id/cancel", 200, 403],
  ] as const;
  for (const [method, path, adminStatus, ownerStatus] of routes) {
    assert.equal(await routeStatus(method, path, admin), adminStatus, path);
    assert.equal(await routeStatus(method, path, ownerA), ownerStatus, path);
    assert.equal(await routeStatus(method, path, accountant), 403, path);
    assert.equal(await routeStatus(method, path, undefined), 401, path);
  }
  const declaredPaths = router.stack.flatMap(({ route }) => route ? [route.path] : []);
  assert.ok(declaredPaths.indexOf("/invoices") < declaredPaths.indexOf("/:id"));
  assert.ok(router.stack.every(({ route }) =>
    !route?.path.startsWith("/invoices") || Object.keys(route.methods).every((method) => method === "get")
  ));
});

test("chamadas diretas sem autorização são negadas antes de adquirir conexão", async (t) => {
  const operational = t.mock.method(pool, "connect");
  const platform = t.mock.method(adminPool, "connect");
  for (const role of [accountant, admin]) {
    await assert.rejects(service.list(role), { name: "ForbiddenError" });
    await assert.rejects(service.getById(role, subscriptionA.id), { name: "ForbiddenError" });
    await assert.rejects(service.getCurrent(role), { name: "ForbiddenError" });
    await assert.rejects(service.listInvoices(role), { name: "ForbiddenError" });
    await assert.rejects(service.getInvoice(role, invoiceA.id), { name: "ForbiddenError" });
  }
  for (const role of [accountant, ownerA]) {
    await assert.rejects(service.listAdmin(role), { name: "ForbiddenError" });
    await assert.rejects(service.getByIdAdmin(role, subscriptionB.id), { name: "ForbiddenError" });
    await assert.rejects(service.create(role, input), { name: "ForbiddenError" });
    await assert.rejects(service.update(role, subscriptionB.id, input), { name: "ForbiddenError" });
    await assert.rejects(service.cancel(role, subscriptionB.id), { name: "ForbiddenError" });
  }
  assert.equal(operational.mock.callCount(), 0);
  assert.equal(platform.mock.callCount(), 0);
});

test("payloads e UUIDs inválidos falham antes da conexão", async (t) => {
  const operational = t.mock.method(pool, "connect");
  const platform = t.mock.method(adminPool, "connect");
  await assert.rejects(service.create(admin, { ...input, firmId: "invalido" }), { name: "ZodError" });
  await assert.rejects(service.create(admin, { ...input, role: "firm_owner" }), { name: "ZodError" });
  await assert.rejects(service.create(admin, { ...input, status: "pago" }), { name: "ZodError" });
  await assert.rejects(service.create(admin, { ...input, currentPeriodEnd: "2029-01-01" }), { name: "ValidationError" });
  await assert.rejects(service.update(admin, subscriptionA.id, { firmId: firmB }), { name: "ZodError" });
  await assert.rejects(service.cancel(admin, subscriptionA.id, { atPeriodEnd: "false" }), { name: "ZodError" });
  await assert.rejects(service.getById(ownerA, "invalid"), { name: "ZodError" });
  await assert.rejects(service.getInvoice(ownerA, "invalid"), { name: "ZodError" });
  assert.equal(operational.mock.callCount(), 0);
  assert.equal(platform.mock.callCount(), 0);
});

test("proprietários A e B recebem apenas seus dados em uma conexão reutilizada", async (t) => {
  const { client, calls, contexts } = mockClient(false, ({ sql, params }) => {
    if (sql.includes("FROM subscriptions")) {
      if (sql.includes("WHERE id = $1")) {
        assert.match(sql, /AND firm_id = \$2/);
        return [subscriptionA, subscriptionB].filter((row) => row.id === params[0] && row.firm_id === params[1]);
      }
      assert.match(sql, /WHERE firm_id = \$1/);
      return [subscriptionA, subscriptionB].filter((row) => row.firm_id === params[0]);
    }
    if (sql.includes("FROM platform_invoices")) {
      assert.match(sql, /WHERE firm_id = \$1/);
      if (params.length === 2) assert.match(sql, /AND id = \$2/);
      return [invoiceA, invoiceB].filter((row) => row.firm_id === params[0] && (params.length === 1 || row.id === params[1]));
    }
    return [];
  });
  replaceConnect(t, pool, async () => client);
  const platform = t.mock.method(adminPool, "connect");
  assert.deepEqual(await service.list(ownerA), [subscriptionA]);
  assert.equal(await service.getCurrent(ownerB), subscriptionB);
  await assert.rejects(service.getById(ownerA, subscriptionB.id), { name: "NotFoundError" });
  assert.deepEqual(await service.listInvoices(ownerB), [invoiceB]);
  await assert.rejects(service.getInvoice(ownerA, invoiceB.id), { name: "NotFoundError" });
  assert.equal(await service.getInvoice(ownerA, invoiceA.id), invoiceA);
  assert.deepEqual(contexts.map(({ firmId }) => firmId), [firmA, firmB, firmA, firmB, firmA, firmA]);
  assert.deepEqual(contexts.map(({ userId }) => userId), [ownerA, ownerB, ownerA, ownerB, ownerA, ownerA].map(({ userId }) => userId));
  assert.ok(contexts.every(({ backendPid }) => backendPid === 42));
  assert.equal(new Set(contexts.map(({ transactionId }) => transactionId)).size, contexts.length);
  assert.equal(calls.filter(({ sql }) => sql === "SET LOCAL ROLE mil_app").length, contexts.length);
  assert.equal(platform.mock.callCount(), 0);
});

test("administrador consulta os dois escritórios em transações administrativas somente leitura", async (t) => {
  const { client, calls } = mockClient(true, ({ sql }) => {
    if (sql.includes("FROM subscriptions")) return sql.includes("WHERE id") ? [subscriptionB] : [subscriptionA, subscriptionB];
    return [];
  });
  replaceConnect(t, adminPool, async () => client);
  const operational = t.mock.method(pool, "connect");
  assert.deepEqual(await service.listAdmin(admin), [subscriptionA, subscriptionB]);
  assert.equal(await service.getByIdAdmin(admin, subscriptionB.id), subscriptionB);
  assert.equal(calls.filter(({ sql }) => sql === "BEGIN READ ONLY").length, 2);
  assert.equal(operational.mock.callCount(), 0);
});

test("criação, atualização e cancelamento atribuem o ator autenticado ao escritório-alvo", async (t) => {
  const { client, calls } = mockClient(true, ({ sql, params }) => {
    if (sql.startsWith("SELECT id FROM firms")) {
      assert.deepEqual(params, [firmB]);
      assert.match(sql, /deleted_at IS NULL/);
      return [{ id: firmB }];
    }
    if (sql.startsWith("SELECT id FROM plans")) return [{ id: planId }];
    if (sql.startsWith("INSERT INTO subscriptions")) assert.equal(params[0], firmB);
    if (sql.startsWith("INSERT INTO subscriptions") || sql.startsWith("UPDATE subscriptions") || sql.endsWith("FOR UPDATE")) {
      return [subscriptionB];
    }
    return [];
  });
  replaceConnect(t, adminPool, async () => client);
  assert.equal(await service.create(admin, input), subscriptionB);
  assert.equal(await service.update(admin, subscriptionB.id, { status: "active" }), subscriptionB);
  assert.equal(await service.cancel(admin, subscriptionB.id, { atPeriodEnd: false }), subscriptionB);

  const auditCalls = calls.filter(({ sql }) => sql.startsWith("INSERT INTO audit_logs"));
  assert.deepEqual(auditCalls.map(({ params }) => params.slice(0, 4)), [
    [firmB, admin.userId, "insert", subscriptionB.id],
    [firmB, admin.userId, "update", subscriptionB.id],
    [firmB, admin.userId, "update", subscriptionB.id],
  ]);
  assert.deepEqual(auditCalls.map(({ params }) => JSON.parse(String(params[4])).operation), ["create", "update", "cancel"]);
  for (const call of auditCalls) assert.equal(calls[calls.indexOf(call) + 1].sql, "COMMIT");
});

test("criação para escritório inexistente ou excluído falha sem alteração", async (t) => {
  const { client, calls } = mockClient(true);
  replaceConnect(t, adminPool, async () => client);
  await assert.rejects(service.create(admin, input), { name: "NotFoundError" });
  assert.equal(calls.some(({ sql }) => sql.startsWith("INSERT")), false);
  assert.equal(calls.at(-1)?.sql, "ROLLBACK");
});

test("falha ao registrar auditoria reverte a transação administrativa", async (t) => {
  const { client, calls } = mockClient(true, ({ sql }) => {
    if (sql.startsWith("UPDATE subscriptions")) return [subscriptionB];
    if (sql.startsWith("INSERT INTO audit_logs")) throw new Error("falha de auditoria simulada");
    return [];
  });
  replaceConnect(t, adminPool, async () => client);
  await assert.rejects(service.cancel(admin, subscriptionB.id), /falha de auditoria simulada/);
  assert.equal(calls.at(-1)?.sql, "ROLLBACK");
  assert.equal(calls.some(({ sql }) => sql === "COMMIT"), false);
});

test("payment lock prevents dispatch even with configured credentials", async () => {
  const { getMercadoPagoClient } = await import("../src/services/company-billing-mercadopago.client.js");
  const { createSandboxCertificateCheckout } = await import("../src/services/certificate-test-checkout.js");
  const blocked = /Pagamentos indispon/u;
  await assert.rejects(companyBillingService.startCheckout(ownerA, { companyId: randomUUID(), planCode: "essential" }), blocked);
  await assert.rejects(createSandboxCertificateCheckout(randomUUID(), randomUUID()), blocked);
  const sdk = getMercadoPagoClient();
  assert.throws(() => sdk.createPreapproval({} as never, "fixture"), blocked);
  assert.throws(() => sdk.updatePreapproval("fixture", {} as never, "fixture"), blocked);
});

test("locked remote cancellation leaves local subscription and queue untouched", async (t) => {
  const { client } = mockClient(true);
  replaceConnect(t, adminPool, async () => client);
  const id = randomUUID();
  t.mock.method(billing, "findForUpdate", async () => ({
    id, firm_id: firmA, company_id: randomUUID(), status: "active",
    current_period_end: new Date(Date.now() + 86400000), external_preapproval_id: "fixture-contract",
  }));
  const cancel = t.mock.method(billing, "cancel", async () => assert.fail("unexpected write"));
  const enqueue = t.mock.method(jobs, "enqueue", async () => assert.fail("unexpected job"));
  for (const atPeriodEnd of [false, true]) {
    await assert.rejects(companyBillingService.cancel(ownerA, id, { atPeriodEnd }), /Cancelamento remoto/);
  }
  assert.equal(cancel.mock.callCount(), 0);
  assert.equal(enqueue.mock.callCount(), 0);
});
