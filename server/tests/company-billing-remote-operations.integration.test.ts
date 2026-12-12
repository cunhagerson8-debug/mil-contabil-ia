import { paymentLock } from "../src/services/payment-lock.js";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import test from "node:test";
import jwt from "jsonwebtoken";
import { PreApproval } from "mercadopago";
import pg from "pg";

const fixtureUrl = process.env.REMOTE_BILLING_INTEGRATION_DATABASE_URL;

test("contratos remotos com PostgreSQL e workers reais", { skip: !fixtureUrl }, async (t) => {
    t.mock.method(paymentLock, "assertOpen", () => {});
  const urls = [fixtureUrl, process.env.DATABASE_URL, process.env.ADMIN_DATABASE_URL]
    .map((value) => new URL(value ?? ""));
  for (const [index, url] of urls.entries()) {
    assert.equal(url.protocol, "postgresql:");
    assert.equal(url.hostname, "127.0.0.1");
    assert.equal(url.pathname, "/mil_comercial_fixture");
    assert.equal(url.port, urls[0].port);
    assert.equal(url.username, ["postgres", "mil_app_login", "mil_platform_login"][index]);
  }
  const db = new pg.Client({ connectionString: fixtureUrl });
  await db.connect();
  t.after(() => db.end());
  assert.equal((await db.query("SELECT id FROM schema_migrations WHERE filename='029_company_billing_remote_operations.sql'")).rowCount, 1);
  const { createApp } = await import("../src/app.js");
  const { closePool } = await import("../src/db/pool.js");
  const { withPlatformContext } = await import("../src/db/withTenantContext.js");
  const { companyBillingRepository: subscriptions } = await import("../src/repositories/company-billing.repository.js");
  const { companyBillingJobsRepository: jobs } = await import("../src/repositories/company-billing-jobs.repository.js");
  const { runCompanyBillingWorkerOnce: run } = await import("../src/jobs/company-billing.job.js");
  const app = createApp().listen(0, "127.0.0.1");
  await once(app, "listening");
  t.after(async () => {
    await new Promise<void>((resolve) => app.close(() => resolve()));
    await closePool();
  });
  const address = app.address();
  assert.ok(address && typeof address !== "string");
  const base = "http://127.0.0.1:" + address.port;
  let ownerToken: string;
  async function request(path: string, expect: number, method = "GET", body?: object, token = ownerToken) {
    const result = await fetch(base + path, {
      method,
      headers: { "Content-Type": "application/json", ...(token ? { Authorization: "Bearer " + token } : {}) },
      body: body && JSON.stringify(body),
    });
    const json = await result.json();
    assert.equal(result.status, expect, path + " " + JSON.stringify(json.error));
    return json;
  }
  async function row(sql: string, params: unknown[] = []) { return (await db.query(sql, params)).rows[0]; }
  const email = "operations-" + randomUUID() + "@example.test";
  const cnpj = () => "0000" + randomUUID().replace(/\D/g, "").padEnd(10, "8").slice(0, 10);
  ownerToken = (await request("/api/auth/register", 201, "POST", {
    firm: { name: "Escritório fixture contratos", cnpj: cnpj(), email },
    admin: { fullName: "Proprietário", email, password: randomUUID() },
  })).token;
  const admin = await row(
    "INSERT INTO users(role,status,full_name,email,password_hash) VALUES('platform_admin','active','Fixture',$1,'fixture') RETURNING id,session_version",
    ["admin-" + email],
  );
  const adminToken = jwt.sign({ sub: admin.id, firmId: null, role: "platform_admin",
    sessionVersion: admin.session_version }, process.env.JWT_SECRET!);
  async function company() {
    const { company } = await request("/api/companies", 201, "POST", {
      razaoSocial: "Empresa fixture", nomeFantasia: "Empresa fixture", cnpj: cnpj(),
      cnae: "6920601", regime: "Simples Nacional", responsavel: "Fixture", dataAbertura: "2026-01-01", email,
    });
    await request("/api/companies/" + company.id, 200, "PUT", { email });
    return company.id as string;
  }

  type Contract = { id: string; external_reference: string; payer_email: string; init_point: string;
    status: string; auto_recurring: { transaction_amount: number; currency_id: string }; next_payment_date?: string };
  const remotes = new Map<string, Contract>();
  const requests: Array<{ key: string; body: Record<string, unknown> }> = [];
  const updates: Array<{ id: string; key: string; body: Record<string, unknown> }> = [];
  let loseResponse = false;
  let hideSearch = false;
  let failUpdate = false;
  let loseUpdateResponse = false;
  let onCreate: (() => Promise<void>) | undefined;
  t.mock.method(PreApproval.prototype, "create", async ({ body, requestOptions }) => {
    requests.push({ key: requestOptions.idempotencyKey, body: structuredClone(body) });
    const remote = {
      id: randomUUID(), external_reference: body.external_reference, payer_email: body.payer_email,
      status: "pending", auto_recurring: body.auto_recurring,
      init_point: "https://www.mercadopago.com.br/checkout/fixture",
    };
    remotes.set(remote.id, remote);
    if (onCreate) await onCreate();
    if (loseResponse) { loseResponse = false; throw new Error("Resposta perdida após criar"); }
    return { ...remote };
  });
  t.mock.method(PreApproval.prototype, "search", async ({ options }) => ({
    results: hideSearch ? [] : [...remotes.values()].filter((remote) =>
      options.payer_email ? remote.payer_email === options.payer_email : remote.external_reference === options.q),
  }));
  t.mock.method(PreApproval.prototype, "get", async ({ id }) => {
    const remote = remotes.get(id);
    assert.ok(remote, "Contrato remoto sintético deve existir");
    return structuredClone(remote);
  });
  t.mock.method(PreApproval.prototype, "update", async ({ id, body, requestOptions }) => {
    updates.push({ id, key: requestOptions.idempotencyKey, body: structuredClone(body) });
    if (failUpdate) { failUpdate = false; throw new Error("Provedor temporariamente indisponível"); }
    const remote = remotes.get(id)!;
    if (body.status) remote.status = body.status;
    if (body.auto_recurring) remote.auto_recurring = { ...remote.auto_recurring, ...body.auto_recurring };
    if (loseUpdateResponse) { loseUpdateResponse = false; throw new Error("Resposta perdida após atualizar"); }
    return structuredClone(remote);
  });
  const checkout = (companyId: string, status: number) => request(
    "/api/company-billing/companies/" + companyId + "/checkout", status, "POST", { planCode: "essential" },
  );
  async function clearCheckoutJob(id: string) {
    await db.query("UPDATE company_billing_jobs SET available_at=now()-interval '1 second' WHERE subscription_id=$1 AND job_type='reconcile_checkout'", [id]);
    await run();
  }

  await t.test("repetição e duas solicitações simultâneas usam um único POST", async () => {
    const id = await company();
    let reached!: () => void, release!: () => void;
    const entered = new Promise<void>((resolve) => { reached = resolve; });
    const gate = new Promise<void>((resolve) => { release = resolve; });
    onCreate = async () => { reached(); await gate; };
    hideSearch = true;
    const first = checkout(id, 201);
    try {
      await Promise.race([entered, first.then(() => { throw new Error("Checkout não chegou à barreira"); })]);
      await checkout(id, 503);
    } finally {
      release();
      onCreate = undefined;
      hideSearch = false;
      await first;
    }
    const result = await checkout(id, 201);
    assert.equal(result.checkout.subscription.id, (await first).checkout.subscription.id);
    assert.equal(requests.length, 1);
    await clearCheckoutJob(result.checkout.subscription.id);
  });

  await t.test("perda de resposta e busca vazia preservam conteúdo e reconciliam sem reenviar POST", async () => {
    const id = await company();
    loseResponse = true;
    hideSearch = true;
    await checkout(id, 503);
    await checkout(id, 503);
    const first = requests.at(-1)!;
    assert.equal(first.body.status, "pending");
    await request("/api/companies/" + id, 200, "PUT", { email: "changed@example.test" });
    hideSearch = false;
    const result = await checkout(id, 201);
    const saved = await row("SELECT payload FROM company_billing_jobs WHERE subscription_id=$1 AND job_type='reconcile_checkout'", [result.checkout.subscription.id]);
    assert.deepEqual(saved.payload.request, { body: first.body, idempotencyKey: first.key });
    assert.equal(requests.length, 2);
    await clearCheckoutJob(result.checkout.subscription.id);
  });

  await t.test("falha na gravação após criação remota é recuperada pelo worker", async (subtest) => {
    const id = await company();
    const save = subscriptions.saveCheckoutLink;
    subtest.mock.method(subscriptions, "saveCheckoutLink").mock.mockImplementationOnce(async (...args: Parameters<typeof save>) => {
      await save(...args);
      throw new Error("Falha simulada após gravar, antes de confirmar transação");
    });
    await checkout(id, 500);
    const local = await row("SELECT id,external_preapproval_id FROM company_subscriptions WHERE company_id=$1", [id]);
    assert.equal(local.external_preapproval_id, null);
    await clearCheckoutJob(local.id);
    assert.ok((await row("SELECT external_preapproval_id FROM company_subscriptions WHERE id=$1", [local.id])).external_preapproval_id);
    assert.equal((await checkout(id, 201)).checkout.subscription.id, local.id);
    assert.equal(requests.length, 3);
  });

  await t.test("renovação única por ciclo congela a cotação, retenta e evita dois workers", async () => {
    const id = await company();
    const { checkout: link } = await checkout(id, 201);
    await clearCheckoutJob(link.subscription.id);
    const sub = link.subscription;
    const remote = remotes.get(sub.external_preapproval_id)!;
    const end = new Date(Date.now() + 60_000);
    remote.next_payment_date = end.toISOString();
    remote.status = "authorized";
    remote.auto_recurring.transaction_amount = 1;
    await db.query("UPDATE company_subscriptions SET status='active',current_period_end=$2 WHERE id=$1", [sub.id, end]);
    failUpdate = true;
    await run();
    const job = await row("SELECT id,status,payload,available_at,attempt_count FROM company_billing_jobs WHERE subscription_id=$1 AND job_type='sync_recurring_amount'", [sub.id]);
    assert.equal(job.status, "pending");
    assert.equal(job.attempt_count, 1);
    assert.equal(job.payload.quote.amountCents, 9900);

    loseUpdateResponse = true;
    const outcomes = await Promise.all([run(new Date(job.available_at)), run(new Date(job.available_at))]);
    assert.equal(outcomes.reduce((sum, item) => sum + item.processedJobs, 0), 1);
    const changes = updates.filter((update) => update.id === remote.id);
    assert.equal(changes.length, 2);
    assert.deepEqual(changes[0], changes[1]);
    assert.equal(remote.auto_recurring.transaction_amount, 99);
    assert.deepEqual(await row("SELECT count(*)::int AS rows FROM company_subscription_history WHERE subscription_id=$1 AND event_type='renewal_prepared'", [sub.id]), { rows: 1 });
    assert.deepEqual(await row("SELECT count(*)::int AS rows FROM company_billing_jobs WHERE subscription_id=$1 AND job_type='sync_recurring_amount'", [sub.id]), { rows: 1 });
  });

  for (const atPeriodEnd of [false, true]) {
    await t.test("cancelamento " + (atPeriodEnd ? "ao fim do ciclo" : "imediato") + " confirma o estado remoto", async () => {
      const id = await company();
      const { checkout: link } = await checkout(id, 201);
      const sub = link.subscription;
      await clearCheckoutJob(sub.id);
      const remote = remotes.get(sub.external_preapproval_id)!;
      remote.status = "authorized";
      const end = new Date(Date.now() + 5 * 60_000);
      remote.next_payment_date = end.toISOString();
      const start = new Date(end.getTime() - 30 * 86_400_000);
      await db.query(
        `UPDATE company_subscriptions
         SET status = 'active', provider_status = 'authorized',
             current_period_start = $2, current_period_end = $3,
             last_payment_id = $4, last_payment_status = 'approved', last_payment_cycle_at = $2
         WHERE id = $1`,
        [sub.id, start, end, `fixture-${sub.id}`],
      );
      await request("/api/company-billing/subscriptions/" + sub.id + "/cancel", 200, "POST", { atPeriodEnd });
      await run(new Date(Date.now() + 1000));
      assert.equal(remote.status, "canceled");
      assert.deepEqual(updates.filter((update) => update.id === remote.id).map((update) => update.body), [{ status: "canceled" }]);
      const beforeEnd = await row("SELECT status,provider_status FROM company_subscriptions WHERE id=$1", [sub.id]);
      assert.deepEqual(beforeEnd, { status: atPeriodEnd ? "active" : "cancelled", provider_status: "canceled" });
      await request("/api/companies/" + id, atPeriodEnd ? 200 : 403, "PUT", { nomeFantasia: "Acesso" });
      await run(new Date(end.getTime() + 1000));
      assert.equal((await row("SELECT status FROM company_subscriptions WHERE id=$1", [sub.id])).status, "cancelled");
      await request("/api/companies/" + id, 403, "PUT", { nomeFantasia: "Bloqueada" });
    });
  }

  await t.test("worker interrompido perde a reserva; administrador retoma uma falha sem repetir POST", async () => {
    const id = await company();
    hideSearch = true;
    loseResponse = true;
    await checkout(id, 503);
    const local = await row("SELECT id FROM company_subscriptions WHERE company_id=$1", [id]);
    const pending = await row("UPDATE company_billing_jobs SET available_at=now()-interval '1 second',attempt_count=6 WHERE subscription_id=$1 RETURNING id", [local.id]);
    const first = (await withPlatformContext((client) => jobs.claimBatch(client, new Date(), 25))).find((job) => job.id === pending.id);
    assert.ok(first?.claim_token);
    const afterLease = new Date(Date.now() + 360_000);
    await run(afterLease);
    assert.equal((await row("SELECT status FROM company_billing_jobs WHERE id=$1", [pending.id])).status, "failed");
    assert.equal(await withPlatformContext((client) => jobs.complete(client, first)), false);
    const path = "/api/company-billing/admin/jobs/" + pending.id + "/reprocess";
    await request(path, 403, "POST");
    await request(path, 200, "POST", undefined, adminToken);
    hideSearch = false;
    const createCount = requests.length;
    await run(afterLease);
    assert.equal(requests.length, createCount);
    assert.equal((await row("SELECT status FROM company_billing_jobs WHERE id=$1", [pending.id])).status, "completed");
    assert.ok((await row("SELECT external_preapproval_id FROM company_subscriptions WHERE id=$1", [local.id])).external_preapproval_id);
  });
  assert.deepEqual(await row("SELECT count(*)::int AS total FROM company_billing_jobs WHERE status<>'completed'"), { total: 0 });
  assert.deepEqual(await row("SELECT count(*)::int AS total FROM company_subscriptions WHERE checkout_dispatched_at IS NOT NULL AND external_preapproval_id IS NULL"), { total: 0 });
});
