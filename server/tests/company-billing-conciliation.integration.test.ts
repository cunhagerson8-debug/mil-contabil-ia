import assert from "node:assert/strict";
import { createHmac, randomUUID } from "node:crypto";
import { once } from "node:events";
import test from "node:test";
import jwt from "jsonwebtoken";
import { Invoice, Payment, PreApproval } from "mercadopago";
import pg from "pg";

const fixtureUrl = process.env.CONCILIATION_INTEGRATION_DATABASE_URL;

test("conciliação de ciclos em PostgreSQL com webhook HTTP e workers reais", { skip: !fixtureUrl }, async (t) => {
  const urls = [fixtureUrl, process.env.DATABASE_URL, process.env.ADMIN_DATABASE_URL]
    .map((value) => new URL(value ?? ""));
  for (const [index, url] of urls.entries()) {
    assert.equal(url.protocol, "postgresql:");
    assert.equal(url.hostname, "127.0.0.1");
    assert.equal(url.pathname, "/mil_comercial_fixture");
    assert.equal(url.port, urls[0].port);
    assert.equal(url.username, ["postgres", "mil_app_login", "mil_platform_login"][index]);
  }
  const fixture = new pg.Client({ connectionString: fixtureUrl });
  await fixture.connect();
  t.after(() => fixture.end());
  const migration = await fixture.query(
    "SELECT id FROM schema_migrations WHERE filename='028_company_billing_payment_cycles.sql'",
  );
  assert.equal(migration.rowCount, 1);
  const { createApp } = await import("../src/app.js");
  const { closePool } = await import("../src/db/pool.js");
  const { withPlatformContext } = await import("../src/db/withTenantContext.js");
  const { runCompanyBillingWorkerOnce: runWorker } = await import("../src/jobs/company-billing.job.js");
  const runCompanyBillingWorkerOnce = () => runWorker(new Date(Date.now() + 1000));
  const { companyBillingJobsRepository } = await import("../src/repositories/company-billing-jobs.repository.js");
  const server = createApp().listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await closePool();
  });
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const base = "http://127.0.0.1:" + address.port;
  async function http(path: string, expected: number, options: {
    method?: string; token?: string; body?: object; headers?: Record<string, string>;
  } = {}) {
    const response = await fetch(base + path, {
      method: options.method ?? "GET",
      headers: {
        "Content-Type": "application/json",
        ...(options.token ? { Authorization: "Bearer " + options.token } : {}),
        ...options.headers,
      },
      body: options.body && JSON.stringify(options.body),
    });
    const data = await response.json();
    assert.equal(response.status, expected, path + " " + JSON.stringify(data.error));
    return data;
  }

  const email = "conciliation-" + randomUUID() + "@example.test";
  const cnpj = () => "0000" + randomUUID().replace(/\D/g, "").padEnd(10, "7").slice(0, 10);
  const { token } = await http("/api/auth/register", 201, {
    method: "POST",
    body: {
      firm: { name: "Escritório conciliação", cnpj: cnpj(), email },
      admin: { fullName: "Proprietário conciliação", email, password: randomUUID() },
    },
  });
  const { company } = await http("/api/companies", 201, {
    method: "POST", token,
    body: {
      razaoSocial: "Empresa conciliação", nomeFantasia: "Empresa conciliação", cnpj: cnpj(),
      cnae: "6920601", regime: "Simples Nacional", responsavel: "Fixture", dataAbertura: "2026-01-01",
    },
  });
  const { rows: [admin] } = await fixture.query(
    "INSERT INTO users (role,status,full_name,email,password_hash) VALUES ('platform_admin','active','Fixture',$1,'fixture') RETURNING id,session_version",
    ["admin-" + email],
  );
  const adminToken = jwt.sign({
    sub: admin.id, firmId: null, role: "platform_admin", sessionVersion: admin.session_version,
  }, process.env.JWT_SECRET!);

  const today = new Date();
  const cycles = [-2, -1, 0, 1].map((offset) => new Date(
    Date.UTC(today.getUTCFullYear(), today.getUTCMonth() + offset, 1),
  ).toISOString());
  const shortlyAfter = (cycle: number) => new Date(Date.parse(cycles[cycle]) + 60_000).toISOString();
  const remoteId = "integration-" + randomUUID();
  const { rows: [subscription] } = await fixture.query(
    `INSERT INTO company_subscriptions
       (firm_id,company_id,plan_code,status,amount_cents,external_preapproval_id,provider_status,created_at,
        trial_started_at,trial_ends_at,current_period_start,current_period_end)
     SELECT firm_id,id,'essential','trialing',9900,$2,'authorized',$3,
       $3::timestamptz,$3::timestamptz + interval '14 days',$3::timestamptz,$3::timestamptz + interval '14 days'
     FROM companies WHERE id=$1 RETURNING id`,
    [company.id, remoteId, cycles[0]],
  );
  type PaymentSnapshot = { id: number; status: string; date_last_updated: string; date_approved?: string };
  const payments = new Map<string, PaymentSnapshot>();
  const invoices = new Map<string, { id: string; preapproval_id: string; debit_date: string;
    payment: { id: string; status: string; status_detail: string } }>();
  let pauseSnapshot: (() => Promise<void>) | undefined;
  let snapshotToPause: string | undefined;
  function payment(id: number, status: string, cycle: number, updatedAt = cycles[cycle]) {
    const key = String(id);
    payments.set(key, { id, status, date_last_updated: updatedAt,
      date_approved: status === "approved" ? updatedAt : undefined });
    invoices.set(key, { id: String(id + 1000), preapproval_id: remoteId, debit_date: cycles[cycle],
      payment: { id: key, status, status_detail: "fixture" } });
  }
  t.mock.method(Payment.prototype, "get", async ({ id }) => {
    const snapshot = payments.get(String(id));
    if (!snapshot) throw new Error("Pagamento ausente na simulação");
    if (snapshotToPause === String(id) && pauseSnapshot) {
      const pause = pauseSnapshot;
      pauseSnapshot = undefined;
      await pause();
    }
    return { ...snapshot, currency_id: "BRL", transaction_amount: 99, external_reference: subscription.id };
  });
  t.mock.method(Invoice.prototype, "search", async ({ options }) => {
    const invoice = invoices.get(String(options.payment_id));
    return { results: invoice ? [invoice] : [] };
  });
  t.mock.method(Invoice.prototype, "get", async ({ id }) => {
    const invoice = [...invoices.values()].find((candidate) => candidate.id === String(id));
    assert.ok(invoice);
    return invoice;
  });
  t.mock.method(PreApproval.prototype, "get", async ({ id }) => ({
    id, status: "authorized", external_reference: subscription.id,
    auto_recurring: { transaction_amount: 99, currency_id: "BRL" },
  }));
  t.mock.method(PreApproval.prototype, "update", async ({ id }) => ({
    id, status: "authorized", external_reference: subscription.id,
    auto_recurring: { transaction_amount: 99, currency_id: "BRL" },
  }));

  async function enqueue(id: number, eventId: string, topic = "payment", requestId = randomUUID()) {
    const resource = String(topic === "payment" ? id : id + 1000);
    const ts = String(Math.floor(Date.now() / 1000));
    const signature = createHmac("sha256", process.env.MERCADO_PAGO_WEBHOOK_SECRET!)
      .update("id:" + resource + ";request-id:" + requestId + ";ts:" + ts + ";").digest("hex");
    return http("/api/company-billing/webhooks/mercadopago?type=" + topic + "&data.id=" + resource, 200, {
      method: "POST", headers: { "x-request-id": requestId, "x-signature": "ts=" + ts + ",v1=" + signature },
      body: { id: eventId, type: topic, data: { id: resource } },
    });
  }
  async function assertState(status: string, id: number | null, access: number) {
    const { rows: [current] } = await fixture.query(
      "SELECT status,last_payment_id FROM company_subscriptions WHERE id=$1", [subscription.id],
    );
    assert.deepEqual(current, { status, last_payment_id: id === null ? null : String(id) });
    await http("/api/companies/" + company.id, 200, { token });
    await http("/api/companies/" + company.id, access, {
      method: "PUT", token, body: { nomeFantasia: "Operação " + randomUUID() },
    });
  }

  await t.test("recusa seguida de aprovação e recusa anterior atrasada", async () => {
    payment(101, "rejected", 0);
    await enqueue(101, "refusal");
    await runCompanyBillingWorkerOnce();
    await assertState("past_due", 101, 403);

    payment(102, "approved", 0, shortlyAfter(0));
    await enqueue(102, "approval");
    await runCompanyBillingWorkerOnce();
    await assertState("active", 102, 403);

    await enqueue(101, "old-refusal");
    await runCompanyBillingWorkerOnce();
    await assertState("active", 102, 403);
    const event = await fixture.query(
      "SELECT metadata->>'reconciliation' AS reason FROM company_billing_events WHERE subscription_id=$1 AND provider_event_id LIKE '%old-refusal%'",
      [subscription.id],
    );
    assert.deepEqual(event.rows, [{ reason: "cycle_already_paid" }]);
  });

  await t.test("repetições no mesmo tópico e em tópico distinto mantêm um lançamento", async () => {
    const requestId = randomUUID();
    assert.equal((await enqueue(102, "approval-copy", "payment", requestId)).duplicate, false);
    assert.equal((await enqueue(102, "approval-copy", "payment", requestId)).duplicate, true);
    await enqueue(102, "same-payment", "subscription_authorized_payment");
    await runCompanyBillingWorkerOnce();
    const { rows: [counts] } = await fixture.query(
      "SELECT (SELECT count(*)::int FROM company_billing_payments WHERE provider_payment_id='102') AS payments, (SELECT count(*)::int FROM company_subscription_history WHERE subscription_id=$1 AND event_type='payment_approved') AS approvals",
      [subscription.id],
    );
    assert.deepEqual(counts, { payments: 1, approvals: 1 });
  });

  await t.test("pagamento de ciclo diferente não libera e pagamento antigo não desfaz renovação", async () => {
    payment(103, "rejected", 1);
    await enqueue(103, "renewal-refused");
    await runCompanyBillingWorkerOnce();
    await assertState("past_due", 103, 403);

    payment(104, "approved", 2);
    await enqueue(104, "cycle-ahead");
    await runCompanyBillingWorkerOnce();
    await assertState("past_due", 103, 403);

    payment(105, "approved", 1, shortlyAfter(1));
    await enqueue(105, "correct-renewal");
    await runCompanyBillingWorkerOnce();
    await assertState("active", 105, 403);
    await enqueue(102, "old-approved-after-renewal");
    await runCompanyBillingWorkerOnce();
    await assertState("active", 105, 403);
  });

  await t.test("dois workers concorrentes não perdem o estorno mais recente", async () => {
    let ready!: () => void;
    let release!: () => void;
    const fetched = new Promise<void>((resolve) => { ready = resolve; });
    const hold = new Promise<void>((resolve) => { release = resolve; });
    pauseSnapshot = async () => { ready(); await hold; };
    snapshotToPause = "105";
    await enqueue(105, "concurrent-older-approval");
    const firstWorker = runCompanyBillingWorkerOnce();
    try {
      await Promise.race([fetched, firstWorker.then(() => { throw new Error("Worker não alcançou a consulta esperada"); })]);
      payment(105, "refunded", 1, new Date(Date.parse(cycles[1]) + 86_400_000).toISOString());
      await enqueue(105, "concurrent-refund");
      assert.ok((await runCompanyBillingWorkerOnce()).processedJobs >= 1);
      await assertState("past_due", 105, 403);
    } finally {
      release();
      await firstWorker;
    }
    await assertState("past_due", 105, 403);
    const { rows: [row] } = await fixture.query(
      "SELECT payment_status FROM company_billing_payments WHERE provider_payment_id='105'",
    );
    assert.equal(row.payment_status, "refunded");
    const { rows: [stale] } = await fixture.query(
      "SELECT metadata->>'reconciliation' AS reason FROM company_billing_events WHERE subscription_id=$1 AND provider_event_id LIKE '%concurrent-older-approval%'",
      [subscription.id],
    );
    assert.equal(stale.reason, "stale_provider_snapshot");
  });

  await t.test("reprocessamento administrativo reconsulta o provedor e reaplica somente o ciclo válido", async () => {
    await enqueue(106, "admin-reprocess");
    await fixture.query(
      "UPDATE company_billing_jobs SET attempt_count=7 WHERE provider_event_id='admin-reprocess'",
    );
    await runCompanyBillingWorkerOnce();
    const { rows: [job] } = await fixture.query(
      "SELECT id,status FROM company_billing_jobs WHERE provider_event_id='admin-reprocess'",
    );
    assert.equal(job.status, "failed");
    const path = "/api/company-billing/admin/jobs/" + job.id + "/reprocess";
    await http(path, 403, { method: "POST", token });
    payment(106, "approved", 2);
    await http(path, 200, { method: "POST", token: adminToken });
    await runCompanyBillingWorkerOnce();
    await assertState("active", 106, 200);
    await http(path, 409, { method: "POST", token: adminToken });
  });

  await t.test("um worker não consegue concluir um job cuja concessão expirou", async () => {
    // Finish the automatic renewal before reserving the lease-test job directly.
    await runCompanyBillingWorkerOnce();
    await enqueue(106, "lease-test");
    const first = await withPlatformContext((client) => companyBillingJobsRepository.claimBatch(client, new Date(Date.now() + 1000), 25));
    const jobs = await withPlatformContext((client) => companyBillingJobsRepository.claimBatch(client, new Date(Date.now() + 360_000), 25));
    const old = first.find((job) => job.provider_event_id === "lease-test");
    const current = jobs.find((job) => job.provider_event_id === "lease-test");
    assert.ok(old && current);
    assert.ok(old.claim_token && current.claim_token);
    assert.notEqual(old.claim_token, current.claim_token);
    assert.equal(await withPlatformContext((client) => companyBillingJobsRepository.complete(client, old)), false);
    await withPlatformContext((client) => companyBillingJobsRepository.fail(client, old, "stale", new Date(), 8));
    assert.equal(await withPlatformContext((client) => companyBillingJobsRepository.complete(client, current)), true);
  });
});
