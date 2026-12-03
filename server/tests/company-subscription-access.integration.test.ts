import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import test from "node:test";
import pg from "pg";
import jwt from "jsonwebtoken";

const fixtureUrl = process.env.COMMERCIAL_ACCESS_TEST_DATABASE_URL;

test("assinatura restringe somente alterações operacionais da empresa", {
  skip: !fixtureUrl,
}, async (t) => {
  const connections = [fixtureUrl, process.env.DATABASE_URL, process.env.ADMIN_DATABASE_URL]
    .map((value) => new URL(value ?? ""));
  for (const [index, url] of connections.entries()) {
    assert.equal(url.protocol, "postgresql:");
    assert.equal(url.hostname, "127.0.0.1");
    assert.equal(url.pathname, "/mil_comercial_fixture");
    assert.equal(url.port, connections[0].port);
    assert.equal(url.username, ["postgres", "mil_app_login", "mil_platform_login"][index]);
  }
  const fixture = new pg.Client({ connectionString: fixtureUrl });
  await fixture.connect();
  t.after(() => fixture.end());
  const { createApp } = await import("../src/app.js");
  const { closePool } = await import("../src/db/pool.js");
  const server = createApp().listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await closePool();
  });
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  let token: string | undefined;
  async function request(path: string, status: number, method = "GET", body?: object) {
    const response = await fetch(`http://127.0.0.1:${address.port}${path}`, {
      method,
      headers: {
        "Content-Type": "application/json",
        ...(token && { Authorization: `Bearer ${token}` }),
      },
      body: body && JSON.stringify(body),
    });
    const result = await response.json();
    assert.equal(response.status, status, JSON.stringify(result.error));
    return result;
  }
  const email = `${randomUUID()}@example.test`;
  const password = randomUUID();
  const session = await request("/api/auth/register", 201, "POST", {
    firm: { name: "Escritório fixture", cnpj: "00000000000400", email },
    admin: { fullName: "Proprietário fixture", email, password },
  });
  await t.test("um token emitido pelo backend anterior permanece válido para sessão versão zero", async () => {
    const secret = process.env.JWT_SECRET;
    assert.ok(secret);
    token = jwt.sign({
      sub: session.user.id, firmId: session.user.firmId, role: session.user.role,
    }, secret, { expiresIn: "1h" });
    const { user } = await request("/api/auth/me", 200);
    assert.equal(user.id, session.user.id);
  });
  token = session.token;
  const { company } = await request("/api/companies", 201, "POST", {
    razaoSocial: "Empresa fixture", nomeFantasia: "Empresa fixture",
    cnpj: "00000000000401", cnae: "6920601", regime: "Simples Nacional",
    responsavel: "Responsável fixture", dataAbertura: "2026-01-01",
  });
  const companyPath = `/api/companies/${company.id}`;
  const billingPath = `/api/company-billing/companies/${company.id}`;
  const { rows: [subscription] } = await fixture.query(
    `INSERT INTO company_subscriptions
       (firm_id, company_id, plan_code, status, employee_count, amount_cents,
        trial_started_at, trial_ends_at)
     SELECT firm_id, id, 'essential', 'trialing', 0, 0, now(), now() + interval '1 day'
     FROM companies WHERE id = $1 RETURNING id`,
    [company.id],
  );
  for (const [status, expected] of [
    ["trialing", 200], ["expired", 403], ["past_due", 403], ["active", 200],
  ] as const) {
    await t.test(status, async () => {
      await fixture.query("UPDATE company_subscriptions SET status = $1 WHERE id = $2", [
        status, subscription.id,
      ]);
      await request(companyPath, 200);
      await request(`${billingPath}/subscription`, 200);
      await request(companyPath, expected, "PUT", { nomeFantasia: `Empresa ${status}` });
      await request("/api/certificates", expected === 200 ? 201 : 403, "POST", {
        companyId: company.id, titular: "Empresa fixture", cnpj: "00000000000401",
        vaultReference: `fixture/${status}`, validFrom: "2026-01-01", validUntil: "2027-01-01",
      });
      await request(companyPath, 200, "PUT", { email: `${status}@example.test` });
      await request("/api/auth/login", 200, "POST", { email, password });
    });
  }
  await t.test("janela encerrada bloqueia antes do job e durante regularização pendente", async () => {
    for (const status of ["trialing", "pending"]) {
      await fixture.query(
        `UPDATE company_subscriptions
         SET status = $1, trial_started_at = now() - interval '2 days',
             trial_ends_at = now() - interval '1 day' WHERE id = $2`,
        [status, subscription.id],
      );
      await request(companyPath, 200);
      await request(companyPath, 403, "PUT", { nomeFantasia: "Alteração bloqueada" });
    }
  });
});
