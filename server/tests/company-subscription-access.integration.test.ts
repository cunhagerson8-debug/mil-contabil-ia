import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import test from "node:test";
import pg from "pg";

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
  const { withPlatformContext, withTenantContext } = await import("../src/db/withTenantContext.js");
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
    ["trialing", 200], ["expired", 403], ["past_due", 403], ["paused", 403],
    ["cancelled", 403], ["active", 200],
  ] as const) {
    await t.test(status, async () => {
      await fixture.query(`UPDATE company_subscriptions SET status = $1,
        current_period_start = now() - interval '1 day', current_period_end = now() + interval '1 day',
        last_payment_id = 'fixture-approved', last_payment_status = 'approved' WHERE id = $2`, [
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
  await t.test("paid and free entitlement use the database clock independently of status", async (entitlement) => {
    const { rows: [owner] } = await fixture.query("SELECT id, firm_id FROM users WHERE email = $1", [email]);
    const ctx = { role: "firm_owner", userId: owner.id, firmId: owner.firm_id };
    for (const [name, fields, restricted] of [
      ["expired active", "status = 'active', current_period_end = now()", true],
      ["future paid", "current_period_start = now() + interval '1 day', current_period_end = now() + interval '1 month', trial_ends_at = now()", true],
      ["future paid with valid trial", "trial_ends_at = now() + interval '1 hour'", false],
      ["paid now with expired trial", "current_period_start = now(), trial_ends_at = now()", false],
      ["scheduled cancellation before end", "cancel_at_period_end = true", false],
      ["scheduled cancellation at end", "current_period_start = now() - interval '1 day', current_period_end = now()", true],
      ["unconfirmed", "cancel_at_period_end = false, current_period_end = now() + interval '1 day', last_payment_status = 'pending'", true],
      ["missing paid start", "last_payment_status = 'approved', current_period_start = NULL", true],
      ["pending without a trial", "status = 'pending', trial_started_at = NULL, trial_ends_at = NULL", true],
      ["trial in the future", "status = 'trialing', trial_started_at = now() + interval '1 hour', trial_ends_at = now() + interval '2 hours'", true],
      ["free window in progress", "trial_started_at = now() - interval '1 hour'", false],
    ] as const) {
      await entitlement.test(name, async () => {
        await fixture.query(`UPDATE company_subscriptions SET ${fields} WHERE id = $1`, [subscription.id]);
        const { subscription: result } = await request(`${billingPath}/subscription`, 200);
        assert.equal(result.operations_restricted, restricted);
        await request(companyPath, 200);
        await request(companyPath, restricted ? 403 : 200, "PUT", { nomeFantasia: name });
        if (name === "expired active") {
          await assert.rejects(withTenantContext(ctx, (client) => client.query(
            "INSERT INTO company_partners (company_id, nome, cpf, participacao) VALUES ($1, 'Fixture', '00000000000', 10)",
            [company.id],
          )), { code: "P4020" });
        }
      });
    }
    const { companyBillingRepository } = await import("../src/repositories/company-billing.repository.js");
    const hour = 3_600_000;
    for (const [name, offset] of [
      ["contiguous cycles", 0], ["overlapping cycles", -hour], ["gap between cycles", hour],
    ] as const) {
      await entitlement.test(name, async () => {
        const { company: renewalCompany } = await request("/api/companies", 201, "POST", {
          razaoSocial: name, nomeFantasia: name, cnpj: String(420 + offset / hour).padStart(14, "0"),
          cnae: "6920601", regime: "Simples Nacional", responsavel: "Fixture", dataAbertura: "2026-01-01",
        });
        const renewalCompanyPath = `/api/companies/${renewalCompany.id}`;
        const renewalBillingPath = `/api/company-billing/companies/${renewalCompany.id}`;
        const { rows: [row] } = await fixture.query(`INSERT INTO company_subscriptions
          (firm_id, company_id, plan_code, status, amount_cents,
           current_period_start, current_period_end, last_payment_id, last_payment_status, last_payment_cycle_at)
          SELECT firm_id, id, 'essential', 'active', 9900,
                 now() - interval '29 days', now() + interval '3 hours', $2, 'approved', now() - interval '29 days'
          FROM companies WHERE id = $1
          RETURNING id, firm_id, current_period_start, current_period_end,
                    trial_started_at, trial_ends_at, previous_paid_period`, [renewalCompany.id, randomUUID()]);
        assert.equal(row.trial_started_at, null);
        assert.equal(row.trial_ends_at, null);
        assert.equal(row.previous_paid_period, null);
        const previousStart: Date = row.current_period_start;
        const previousEnd: Date = row.current_period_end;
        const cycleAt = new Date(previousEnd.getTime() + offset);
        const nextEnd = new Date(cycleAt.getTime() + 30 * 24 * hour);
        await withPlatformContext(async (client) => {
          const updated = await companyBillingRepository.applyVerifiedPayment(client, {
            subscriptionId: row.id, firmId: row.firm_id, companyId: renewalCompany.id,
            paymentId: randomUUID(), paymentStatus: "approved", cycleAt,
            appliedPlanCode: null, appliedEmployeeCount: null, appliedAmountCents: null,
            clearPendingPlan: false, nextPaymentAt: nextEnd,
          });
          assert.deepEqual(updated?.current_period_start, cycleAt);
          assert.deepEqual(updated?.current_period_end, nextEnd);
          const { rows: [period] } = await client.query(
            `SELECT lower(previous_paid_period) AS starts_at, upper(previous_paid_period) AS ends_at
             FROM company_subscriptions WHERE id = $1`, [row.id],
          );
          assert.deepEqual(period, { starts_at: previousStart, ends_at: previousEnd });
        });
        let operation = 0;
        async function expectAccess(restricted: boolean) {
          const { subscription: result } = await request(`${renewalBillingPath}/subscription`, 200);
          assert.equal(result.operations_restricted, restricted);
          assert.equal(Object.hasOwn(result, "previous_paid_period"), false);
          await request(renewalCompanyPath, 200);
          await request(renewalCompanyPath, restricted ? 403 : 200, "PUT", { nomeFantasia: `${name} ${++operation}` });
        }
        await expectAccess(false);
        for (const [asOf, restricted] of [
          [new Date(previousEnd.getTime() - hour / 2), false],
          [previousEnd, offset > 0],
          [new Date(previousEnd.getTime() + (offset > 0 ? hour / 2 : hour)), offset > 0],
          [cycleAt, false],
          [new Date(cycleAt.getTime() + 2 * hour), false],
          [new Date(nextEnd.getTime() + hour), true],
        ] as const) {
          // Shift both windows by the same amount so the database clock falls at this point in the timeline.
          await fixture.query(`UPDATE company_subscriptions SET
            previous_paid_period = tstzrange($2::timestamptz + (now() - $6::timestamptz),
                                             $3::timestamptz + (now() - $6::timestamptz), '[)'),
            current_period_start = $4::timestamptz + (now() - $6::timestamptz),
            current_period_end = $5::timestamptz + (now() - $6::timestamptz)
            WHERE id = $1`, [row.id, previousStart, previousEnd, cycleAt, nextEnd, asOf]);
          await expectAccess(restricted);
        }
      });
    }
  });
  await t.test("administração escreve sob seu papel sem ampliar o contexto RLS", async () => {
    await fixture.query("UPDATE company_subscriptions SET status = 'past_due' WHERE id = $1", [subscription.id]);
    const { rows: [owner] } = await fixture.query("SELECT id, firm_id FROM users WHERE email = $1", [email]);
    const ctx = { role: "firm_owner", userId: owner.id, firmId: owner.firm_id };
    await withPlatformContext(async (client) => {
      const { rows } = await client.query(
        "UPDATE companies SET nome_fantasia = $1 WHERE id = $2 RETURNING current_user AS role",
        ["Operação administrativa autorizada", company.id],
      );
      assert.deepEqual(rows, [{ role: "mil_platform_admin" }]);
      assert.equal((await client.query("UPDATE companies SET deleted_at = now() WHERE id = $1", [company.id])).rowCount, 1);
      await client.query("UPDATE companies SET deleted_at = NULL WHERE id = $1", [company.id]);
      const { rows: [portalClient] } = await client.query(
        `INSERT INTO clients (firm_id, company_id, nome, tipo, documento)
         VALUES ($1, $2, 'Cliente fixture', 'pessoa_juridica', '00000000000401') RETURNING id`,
        [owner.firm_id, company.id],
      );
      const { rows: [guide] } = await client.query(
        `INSERT INTO portal_guides (client_id, titulo, tipo, valor, vencimento)
         VALUES ($1, 'Guia fixture', 'das', 10, CURRENT_DATE) RETURNING id`,
        [portalClient.id],
      );
      assert.equal((await client.query(
        "UPDATE portal_guides SET titulo = 'Alteração administrativa autorizada' WHERE id = $1",
        [guide.id],
      )).rowCount, 1);
    });
    await assert.rejects(withPlatformContext((client) => client.query("SELECT public.app_current_role()")), {
      code: "42501",
    });
    for (const sql of [
      "SET LOCAL ROLE mil_platform_admin",
      "SELECT * FROM company_billing_jobs",
      "SELECT secret FROM app_private.rls_context_secrets",
    ]) {
      await assert.rejects(withTenantContext(ctx, (client) => client.query(sql)), { code: "42501" });
    }
    const { rows: [acl] } = await fixture.query(`
      SELECT EXISTS (
        SELECT 1 FROM pg_proc p, LATERAL aclexplode(COALESCE(p.proacl, acldefault('f', p.proowner))) a
        WHERE p.oid IN ('public.app_current_role()'::regprocedure,
                        'app_private.enforce_company_subscription_write()'::regprocedure)
          AND a.grantee = 0 AND a.privilege_type = 'EXECUTE'
      ) AS public_execute
    `);
    assert.equal(acl.public_execute, false);
    await request(companyPath, 200);
    await request(companyPath, 403, "PUT", { nomeFantasia: "Alteração operacional bloqueada" });
  });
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
  await t.test("substituição só devolve acesso quando a nova assinatura fica ativa", async () => {
    await fixture.query("UPDATE company_subscriptions SET status = 'cancelled' WHERE id = $1", [subscription.id]);
    const { rows: [replacement] } = await fixture.query(
      `INSERT INTO company_subscriptions (firm_id, company_id, plan_code, status, employee_count, amount_cents)
       SELECT firm_id, company_id, plan_code, 'pending', employee_count, amount_cents
       FROM company_subscriptions WHERE id = $1 RETURNING id`,
      [subscription.id],
    );
    for (const [status, expected] of [["pending", 403], ["past_due", 403], ["active", 200]] as const) {
      await fixture.query(`UPDATE company_subscriptions SET status = $1,
        current_period_start = now() - interval '1 day', current_period_end = now() + interval '1 day',
        last_payment_id = CASE WHEN $1 = 'active' THEN 'fixture-replacement' END,
        last_payment_status = CASE WHEN $1 = 'active' THEN 'approved' END WHERE id = $2`, [status, replacement.id]);
      await request(companyPath, 200);
      await request(`${billingPath}/history`, 200);
      await request(companyPath, expected, "PUT", { nomeFantasia: `Regularização ${status}` });
    }
  });
});
