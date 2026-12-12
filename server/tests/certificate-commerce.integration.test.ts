import assert from "node:assert/strict";
import { createHmac, randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { Payment, User } from "mercadopago";
import { Client } from "pg";
import {
  certificateOrderStatus, commissionCents, createCertificateOrder, orderInput,
  recordCertificatePayment, updateCertificateIssuance,
} from "../src/services/certificate-commerce.js";

test("commission is 15%, rounded to cents and held when an amount exists", () => {
  assert.equal(commissionCents(999, true), 150);
  assert.equal(commissionCents(999, false), null);
  assert.equal(commissionCents(null, true), null);
});

const port = process.env.CERTIFICATE_ISOLATED_TEST_PORT;
const fixtureSchema = `
  CREATE ROLE mil_platform_admin BYPASSRLS;
  CREATE ROLE mil_app;
  CREATE TABLE firms (id uuid PRIMARY KEY);
  CREATE FUNCTION app_current_firm_id() RETURNS uuid LANGUAGE sql
    AS 'SELECT nullif(current_setting(''test.firm'', true), '''')::uuid';
  CREATE FUNCTION app_current_role() RETURNS text LANGUAGE sql AS 'SELECT ''firm_owner''::text';
`;
const migration = new URL("../../database/migrations/037_certificate_commerce.sql", import.meta.url);
const historyMigration = new URL("../../database/migrations/038_certificate_payment_history.sql", import.meta.url);

test("isolated PostgreSQL: Mila and direct orders, settlement, duplicate events, credits and RLS",
  { skip: !port }, async () => {
    assert.match(port!, /^\d{1,5}$/);
    const client = new Client({ host: "127.0.0.1", port: Number(port), user: "postgres", database: "postgres" });
    await client.connect();
    try {
      await client.query("BEGIN");
      await client.query(fixtureSchema);
      await client.query(await readFile(migration, "utf8"));
      await client.query(await readFile(historyMigration, "utf8"));
      const firm = randomUUID();
      await client.query("INSERT INTO firms VALUES ($1)", [firm]);
      await client.query("SET LOCAL ROLE mil_platform_admin");
      assert.equal((await client.query("SELECT count(*)::int AS n FROM certificate_sale_products WHERE price_cents IS NULL")).rows[0].n, 2);
      await client.query("UPDATE certificate_sale_products SET price_cents = 10000");
      await client.query("INSERT INTO certificate_sale_partners (code, name, kind, firm_id) VALUES ('partner-firm', 'Partner', 'firm', $1)", [firm]);
      await client.query("INSERT INTO certificate_sale_partners (code, name, kind) VALUES ('self-employed', 'Independent', 'independent')");
      const order = (overrides: object) => orderInput.parse({
        requestId: randomUUID(), accessKey: randomBytes(32).toString("hex"), product: "e-cpf",
        origin: "mil_contabil_site", name: "Test customer", email: "test@example.invalid", consent: true, ...overrides,
      });
      const direct = order({});
      const mila = order({ origin: "mil_contabil_mila", product: "e-cnpj", partner: "partner-firm" });
      assert.deepEqual(await createCertificateOrder(client, direct), { accepted: true });
      await createCertificateOrder(client, direct);
      await createCertificateOrder(client, order({ origin: "mil_contabil_mila" }));
      await createCertificateOrder(client, mila);
      const { rows } = await client.query(
        "SELECT id, request_id, commission_cents, commission_state, origin FROM certificate_sale_orders",
      );
      assert.equal(rows.length, 2);
      const qr = rows.find(row => row.request_id === direct.requestId);
      const card = rows.find(row => row.request_id === mila.requestId);
      assert.equal(qr.commission_cents, null);
      assert.equal(card.origin, "mil_contabil_mila");
      assert.equal(card.commission_cents, 1500);
      assert.equal(card.commission_state, "held");
      await assert.rejects(certificateOrderStatus(client, qr.id, mila.accessKey), { name: "NotFoundError" });
      assert.equal((await certificateOrderStatus(client, qr.id, direct.accessKey)).payment_state, "awaiting_payment");
      const payment = { id: "1001", reference: "certificate-sale:" + qr.id,
        amount: 100, currency: "BRL", status: "approved", method: "pix" };
      await recordCertificatePayment(client, payment);
      assert.equal((await certificateOrderStatus(client, qr.id, direct.accessKey)).payment_state, "awaiting_payment");
      await client.query("UPDATE certificate_sale_orders SET sandbox_checkout_started = true");
      await recordCertificatePayment(client, { ...payment, amount: 99 });
      assert.equal((await certificateOrderStatus(client, qr.id, direct.accessKey)).payment_state, "awaiting_payment");
      const pending = { ...payment, status: "pending", updatedAt: "2026-12-07T10:00:00Z" };
      await recordCertificatePayment(client, pending);
      await recordCertificatePayment(client, pending);
      assert.equal((await client.query("SELECT status FROM certificate_sale_payments WHERE order_id = $1", [qr.id])).rows[0].status, "pending");
      assert.equal((await certificateOrderStatus(client, qr.id, direct.accessKey)).issuance_state, "awaiting_payment");
      await assert.rejects(updateCertificateIssuance(client, qr.id, { action: "reserve" }, randomUUID()), { name: "ConflictError" });
      await recordCertificatePayment(client, { ...payment, updatedAt: "2026-12-07T10:01:00Z" });
      await recordCertificatePayment(client, pending);
      await recordCertificatePayment(client, payment);
      await assert.rejects(recordCertificatePayment(client, { ...payment, id: "9999" }), { name: "ConflictError" });
      const cardPayment = { ...payment, id: "1002", reference: "certificate-sale:" + card.id, method: "visa" };
      await recordCertificatePayment(client, cardPayment);
      assert.deepEqual((await client.query("SELECT method FROM certificate_sale_payments ORDER BY provider_id")).rows,
        [{ method: "pix" }, { method: "mercado_pago" }]);
      const actor = randomUUID();
      const stock = async () => (await client.query("SELECT total, reserved, consumed FROM certificate_sale_stock")).rows[0];
      await assert.rejects(updateCertificateIssuance(client, qr.id,
        { action: "confirm", protocol: "TEST-ISSUE", evidenceChecked: true }, actor), { name: "ConflictError" });
      await updateCertificateIssuance(client, qr.id, { action: "reserve" }, actor);
      await updateCertificateIssuance(client, qr.id, { action: "reserve" }, actor);
      await updateCertificateIssuance(client, card.id, { action: "reserve" }, actor);
      assert.deepEqual(await stock(), { total: 10, reserved: 2, consumed: 0 });
      await recordCertificatePayment(client, { ...cardPayment, status: "refunded" });
      await recordCertificatePayment(client, cardPayment);
      assert.deepEqual((await client.query(
        "SELECT action FROM certificate_sale_audit WHERE order_id = $1 AND action LIKE 'payment_status:%' ORDER BY id",
        [card.id],
      )).rows.map(row => row.action), ["payment_status:paid", "payment_status:reversed"]);
      assert.deepEqual((await client.query(
        "SELECT payment_state, commission_state FROM certificate_sale_orders WHERE id = $1", [card.id],
      )).rows[0], { payment_state: "reversed", commission_state: "void" });
      assert.deepEqual(await stock(), { total: 10, reserved: 1, consumed: 0 });
      const confirm = { action: "confirm", protocol: "TEST-ISSUE", evidenceChecked: true } as const;
      await updateCertificateIssuance(client, qr.id, confirm, actor);
      await updateCertificateIssuance(client, qr.id, confirm, actor);
      assert.deepEqual(await stock(), { total: 10, reserved: 0, consumed: 1 });
      for (const [index, state] of ["rejected", "cancelled"].entries()) {
        const attempt = order({ email: state + "@example.invalid", partner: "self-employed" });
        await createCertificateOrder(client, attempt);
        const { rows: [target] } = await client.query(
          "UPDATE certificate_sale_orders SET sandbox_checkout_started = true WHERE request_id = $1 RETURNING id",
          [attempt.requestId],
        );
        const notification = { ...payment, id: String(3000 + index), reference: "certificate-sale:" + target.id, status: state };
        await recordCertificatePayment(client, { ...notification, status: "pending" });
        assert.deepEqual((await client.query(
          "SELECT payment_state, issuance_state, commission_state, commission_cents FROM certificate_sale_orders WHERE id = $1",
          [target.id],
        )).rows[0], { payment_state: "awaiting_payment", issuance_state: "awaiting_payment", commission_state: "held", commission_cents: 1500 });
        await recordCertificatePayment(client, notification);
        await recordCertificatePayment(client, notification);
        await recordCertificatePayment(client, { ...notification, status: "approved" });
        assert.deepEqual((await client.query(
          `SELECT p.status, o.payment_state, o.issuance_state, o.commission_state FROM certificate_sale_orders o
           JOIN certificate_sale_payments p ON p.order_id = o.id WHERE o.id = $1`, [target.id],
        )).rows[0], { status: state, payment_state: "awaiting_payment", issuance_state: "cancelled", commission_state: "void" });
        await assert.rejects(updateCertificateIssuance(client, target.id, { action: "reserve" }, actor), { name: "ConflictError" });
        assert.deepEqual((await client.query(
          "SELECT action FROM certificate_sale_audit WHERE order_id = $1 AND action LIKE 'payment_status:%' ORDER BY id",
          [target.id],
        )).rows.map(row => row.action), ["payment_status:pending", "payment_status:" + state]);
      }
      await client.query("SET LOCAL ROLE mil_app");
      await client.query("SELECT set_config('test.firm', $1, true)", [firm]);
      assert.deepEqual((await client.query("SELECT id FROM certificate_sale_orders")).rows, [{ id: card.id }]);
      await client.query("SELECT set_config('test.firm', $1, true)", [randomUUID()]);
      assert.deepEqual((await client.query("SELECT id FROM certificate_sale_orders")).rows, []);
      await client.query("SAVEPOINT check_private");
      await assert.rejects(client.query("SELECT email FROM certificate_sale_customers"), { code: "42501" });
      await client.query("ROLLBACK TO SAVEPOINT check_private");
    } finally {
      await client.query("ROLLBACK");
      await client.end();
    }
  });

test("isolated HTTP: catalog, site and Mila orders, admin listing and sandbox webhook",
  { skip: !port }, async t => {
    assert.match(port!, /^\d{1,5}$/);
    const client = new Client({ host: "127.0.0.1", port: Number(port), user: "postgres", database: "postgres" });
    await client.connect();
    await client.query("BEGIN");
    await client.query(fixtureSchema);
    const fixturePassword = randomBytes(32).toString("hex");
    await client.query(`CREATE ROLE mil_platform_login LOGIN NOINHERIT PASSWORD '${fixturePassword}'; GRANT mil_platform_admin TO mil_platform_login`);
    await client.query(await readFile(migration, "utf8"));
    await client.query(await readFile(historyMigration, "utf8"));
    await client.query(await readFile(new URL("../../database/migrations/039_certificate_launch_prices.sql", import.meta.url), "utf8"));
    const historicId = randomUUID();
    await createCertificateOrder(client as unknown as import("pg").PoolClient, orderInput.parse({
      requestId: historicId, accessKey: randomBytes(32).toString("hex"), product: "e-cpf",
      origin: "mil_contabil_site", name: "Historic fixture", email: "historic@example.invalid", consent: true,
    }));
    await client.query(await readFile(new URL("../../database/migrations/045_certificate_approved_prices.sql", import.meta.url), "utf8"));
    const savedHistoricalPrice = await client.query("SELECT price_cents FROM certificate_sale_orders WHERE request_id=$1",[historicId]);
    assert.equal(savedHistoricalPrice.rows[0]?.price_cents,15000);
    await client.query("COMMIT");
    t.after(async () => {
      try {
        await client.query(`
          DROP TABLE certificate_sale_audit, certificate_sale_payments, certificate_sale_stock, certificate_sale_orders,
            certificate_sale_customers, certificate_sale_partners, certificate_sale_products, firms;
          DROP FUNCTION app_current_firm_id(), app_current_role();
        `);
      } finally {
        await client.end();
      }
    });
    process.env.DATABASE_URL = `postgres://mil_app@127.0.0.1:${port}/postgres`;
    process.env.ADMIN_DATABASE_URL = `postgres://mil_platform_login:${fixturePassword}@127.0.0.1:${port}/postgres`;
    process.env.CERTIFICATE_SALES_ENABLED = "true";
    process.env.NODE_ENV = "test";
    process.env.JWT_SECRET = "fixture-jwt-not-used";
    process.env.RLS_CONTEXT_SECRET = "fixture-rls-context-00000000000000000000";
    process.env.GEMINI_API_KEY = "fixture-gemini-not-used";
    process.env.CERTIFICATE_SALES_MP_TEST_ACCESS_TOKEN = "APP_USR-fixture-not-used";
    process.env.CERTIFICATE_SALES_MP_TEST_SELLER_ID = "321";
    process.env.CERTIFICATE_SALES_MP_WEBHOOK_SECRET = "fixture-webhook-secret";
    const { createApp } = await import("../src/app.js");
    const { closePool } = await import("../src/db/pool.js");
    const { milaService } = await import("../src/services/mila.service.js");
    const { authService } = await import("../src/services/auth.service.js");
    const adminId = randomUUID();
    t.mock.method(authService, "verifyToken", () => ({ sub: adminId, role: "platform_admin" }));
    t.mock.method(authService, "getUserById", async () => ({
      id: adminId, firmId: null, role: "platform_admin", status: "active",
    }));
    t.mock.method(milaService, "chat", async () => "Selecione e-CNPJ no formulário de certificados.");
    const server = createApp().listen(0, "127.0.0.1");
    t.after(async () => {
      await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
      await closePool();
    });
    await once(server, "listening");
    const address = server.address();
    assert.ok(address && typeof address !== "string");
    const base = `http://127.0.0.1:${address.port}`;
    const post = (path: string, body: unknown) => fetch(base + path, {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
    });
    assert.equal((await fetch(base + "/api/admin/certificate-sales")).status, 401);
    assert.equal((await fetch(base + "/api/partner/certificate-sales")).status, 401);
    const catalog = await fetch(base + "/api/public/certificate-sales/catalog");
    assert.equal(catalog.status, 200);
    assert.deepEqual(await catalog.json(), { products: [
      { code: "e-cnpj", price_cents: 24000 }, { code: "e-cpf", price_cents: 18000 },
    ] });
    const chat = await post("/api/public/mila/chat", { message: "Preciso de e-CNPJ" });
    assert.match((await chat.json()).response, /e-CNPJ/);
    const stale = await post("/api/public/certificate-sales/orders", {
      requestId: randomUUID(), accessKey: randomBytes(32).toString("hex"), origin: "mil_contabil_site",
      product: "e-cpf", quotedPriceCents: 15000, name: "Stale fixture", email: "stale@example.invalid", consent: true,
    });
    assert.equal(stale.status,409);
    const order = await post("/api/public/certificate-sales/orders", {
      requestId: randomUUID(), accessKey: randomBytes(32).toString("hex"), origin: "mil_contabil_mila",
      product: "e-cnpj", name: "Fixture customer", email: "http@example.invalid", consent: true,
    });
    assert.equal(order.status, 201);
    assert.deepEqual(await order.json(), { accepted: true });
    const { rows: [saved] } = await client.query("SELECT id, origin FROM certificate_sale_orders WHERE origin='mil_contabil_mila'");
    assert.equal(saved.origin, "mil_contabil_mila");
    const siteOrder = await post("/api/public/certificate-sales/orders", {
      requestId: randomUUID(), accessKey: randomBytes(32).toString("hex"), origin: "mil_contabil_site",
      product: "e-cpf", name: "Site fixture", email: "site@example.invalid", consent: true,
    });
    assert.equal(siteOrder.status, 201);
    const panel = await fetch(base + "/api/admin/certificate-sales", {
      headers: { Authorization: "Bearer fixture" },
    });
    assert.equal(panel.status, 200);
    const { orders } = await panel.json();
    assert.deepEqual(
      orders.map(({ origin, product, price_cents }) => [origin, product, price_cents]).sort(),
      [["mil_contabil_mila", "e-cnpj", 24000], ["mil_contabil_site", "e-cpf", 15000], ["mil_contabil_site", "e-cpf", 18000]],
    );
    await client.query("UPDATE certificate_sale_orders SET sandbox_checkout_started = true WHERE id = $1", [saved.id]);
    let providerStatus = "pending";
    t.mock.method(User.prototype, "get", async () => ({ id: 321, site_id: "MLB", tags: ["test_user"] }));
    const lookup = t.mock.method(Payment.prototype, "get", async () => ({
      id: 12345, live_mode: false, collector_id: 321, external_reference: "certificate-sale:" + saved.id,
      status: providerStatus, currency_id: "BRL", transaction_amount: 240, payment_method_id: "pix",
    }));
    const webhook = "/api/certificate-sales/webhooks/mercadopago?data.id=12345";
    assert.equal((await post(webhook, {})).status, 401);
    assert.equal(lookup.mock.callCount(), 0);
    const ts = Date.now();
    const signature = createHmac("sha256", "fixture-webhook-secret")
      .update(`id:12345;request-id:fixture;ts:${ts};`).digest("hex");
    for (const status of ["pending", "approved", "approved", "refunded", "refunded"]) {
      providerStatus = status;
      const response = await fetch(base + webhook, {
        method: "POST", headers: { "x-request-id": "fixture", "x-signature": `ts=${ts},v1=${signature}` },
      });
      assert.equal(response.status, 204);
    }
    assert.equal((await client.query("SELECT count(*)::int AS n FROM certificate_sale_payments")).rows[0].n, 1);
    assert.deepEqual((await client.query(
      "SELECT action FROM certificate_sale_audit WHERE action LIKE 'payment_status:%' ORDER BY id",
    )).rows.map(row => row.action), ["payment_status:pending", "payment_status:paid", "payment_status:reversed"]);
  });
