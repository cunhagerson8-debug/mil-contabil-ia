import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { createInterface } from "node:readline";
import { test } from "node:test";
import { stripVTControlCharacters } from "node:util";
import type { PoolClient } from "pg";

test("commercial routes through the frontend proxy preserve catalog, orders and sandbox protections", { timeout: 30000 }, async t => {
  process.env.DATABASE_URL = "postgres://mil_app@127.0.0.1:1/postgres";
  process.env.ADMIN_DATABASE_URL = "postgres://mil_platform_login@127.0.0.1:1/postgres";
  process.env.JWT_SECRET = "fixture-unused";
  process.env.GEMINI_API_KEY = "fixture-unused";
  process.env.RLS_CONTEXT_SECRET = "fixture-rls-context-00000000000000000000";
  process.env.NODE_ENV = "production";
  process.env.CERTIFICATE_SALES_MP_WEBHOOK_SECRET = "fixture-unused";

  const { adminPool, closePool } = await import("../src/db/pool.js");
  const { authService } = await import("../src/services/auth.service.js");
  const { createApp } = await import("../src/app.js");
  const catalog = [{ code: "e-cnpj", price_cents: 24000 }, { code: "e-cpf", price_cents: 18000 }];
  const requests: unknown[][] = [];
  const sql: string[] = [];
  const connection = {
    async query(statement: string, args: unknown[] = []) {
      sql.push(statement);
      if (statement.includes("FROM pg_roles")) return { rows: [{
        session_user_name: "mil_platform_login", session_can_login: true,
        effective_role: "mil_platform_admin", rolbypassrls: true,
      }] };
      if (statement.includes("SELECT code, price_cents")) return { rows: catalog };
      if (statement.includes("SELECT price_cents")) return { rows: catalog.filter(item => item.code === args[0]) };
      if (statement.includes("INSERT INTO certificate_sale_customers")) return { rows: [{ id: randomUUID() }] };
      if (statement.includes("INSERT INTO certificate_sale_orders")) {
        requests.push(args);
        return { rows: [{ id: randomUUID() }] };
      }
      if (statement.includes("FROM certificate_sale_orders o LEFT JOIN")) {
        return { rows: requests.map(args => ({
          product: args[3], origin: args[4], price_cents: args[6], payment_state: "awaiting_payment",
        })) };
      }
      return { rows: [], rowCount: 0 };
    },
    release() {},
  } as unknown as PoolClient;
  t.mock.method(adminPool, "connect", async () => connection);
  const adminId = randomUUID();
  t.mock.method(authService, "verifyToken", () => ({ sub: adminId, role: "platform_admin" }));
  const user = t.mock.method(authService, "getUserById", async () => ({
    id: adminId, firmId: null, role: "platform_admin", status: "active",
  }));
  const server = createApp().listen(0, "127.0.0.1");
  t.after(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    await closePool();
  });
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const frontend = spawn(process.execPath, ["scripts/serve-frontend.mjs"], {
    env: { ...process.env, API_PROXY_TARGET: `http://127.0.0.1:${address.port}`, PORT: "0" },
    stdio: ["ignore", "pipe", "inherit"],
  });
  const lines = createInterface({ input: frontend.stdout });
  t.after(() => {
    lines.close();
    frontend.kill();
  });
  async function readFrontendPort() {
    for await (const line of lines) {
      const match = stripVTControlCharacters(line).trim().match(/^Frontend MIL ouvindo na porta\s+(\d+)$/);
      if (match) return Number(match[1]);
    }
    throw new Error("Frontend closed stdout before reporting its port");
  }
  const port = await Promise.race([
    readFrontendPort(),
    once(frontend, "exit").then(([code]) => { throw new Error(`Frontend exited with code ${code}`); }),
  ]);
  assert.ok(Number.isInteger(port) && port >= 1 && port <= 65535);
  const base = `http://127.0.0.1:${port}`;

  const sales = base + "/api/public/certificate-sales";
  const admin = base + "/api/admin/certificate-sales";
  delete process.env.CERTIFICATE_SALES_ENABLED;
  const unapproved = await fetch(sales + "/catalog");
  assert.equal(unapproved.status, 200);
  assert.deepEqual(await unapproved.json(), { products: catalog.map(({ code }) => ({ code, price_cents: null })) });
  assert.equal((await fetch(sales + "/orders", { method: "POST" })).status, 503);
  assert.equal(requests.length, 0);
  process.env.CERTIFICATE_SALES_ENABLED = "true";
  const response = await fetch(sales + "/catalog");
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { products: catalog });
  assert.equal(sql[0], "BEGIN READ ONLY");
  for (const [product, origin] of [["e-cpf", "mil_contabil_site"], ["e-cnpj", "mil_contabil_mila"]]) {
    const order = await fetch(sales + "/orders", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        product, origin, consent: true, name: "Fixture customer", email: "customer@example.invalid",
        requestId: randomUUID(), accessKey: randomBytes(32).toString("hex"),
      }),
    });
    assert.equal(order.status, 201);
    assert.deepEqual(await order.json(), { accepted: true });
  }
  assert.deepEqual(requests.map(args => [args[3], args[4], args[6]]), [
    ["e-cpf", "mil_contabil_site", 18000],
    ["e-cnpj", "mil_contabil_mila", 24000],
  ]);
  assert.equal((await fetch(admin)).status, 401);
  const dashboard = await fetch(admin, { headers: { Authorization: "Bearer fixture" } });
  assert.equal(dashboard.status, 200);
  assert.deepEqual((await dashboard.json()).orders, [
    { product: "e-cpf", origin: "mil_contabil_site", price_cents: 18000, payment_state: "awaiting_payment" },
    { product: "e-cnpj", origin: "mil_contabil_mila", price_cents: 24000, payment_state: "awaiting_payment" },
  ]);
  process.env.CERTIFICATE_SALES_MP_TEST_NOTIFICATION_URL = "https://example.invalid/sandbox-webhook";
  const checkout = await fetch(admin + "/orders/" + randomUUID() + "/sandbox-checkout", {
    method: "POST", headers: { Authorization: "Bearer fixture" },
  });
  assert.equal(checkout.status, 503);
  user.mock.mockImplementationOnce(async () => ({
    id: adminId, firmId: randomUUID(), role: "firm_owner", status: "active",
  }));
  assert.equal((await fetch(admin, { headers: { Authorization: "Bearer fixture" } })).status, 403);
  const webhook = await fetch(base + "/api/certificate-sales/webhooks/mercadopago", { method: "POST" });
  assert.equal(webhook.status, 503);
  assert.equal(sql.some(statement => /(?:INSERT INTO|UPDATE) certificate_sale_payments/.test(statement)), false);
});
