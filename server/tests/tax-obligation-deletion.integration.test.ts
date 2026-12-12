import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { setTimeout as delay } from "node:timers/promises";
import test from "node:test";
import jwt from "jsonwebtoken";
import pg from "pg";

const fixtureUrl = process.env.TAX_OBLIGATION_INTEGRATION_DATABASE_URL;

test("fiscal deletion preserves links and serializes against payment", { skip: !fixtureUrl }, async (t) => {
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
  const { createApp } = await import("../src/app.js");
  const { closePool } = await import("../src/db/pool.js");
  const { withTenantContext, withPlatformContext } = await import("../src/db/withTenantContext.js");
  const { taxObligationRepository } = await import("../src/repositories/taxObligation.repository.js");
  const server = createApp().listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await closePool();
  });
  const address = server.address();
  assert.ok(address && typeof address !== "string");

  async function one(sql: string, params: unknown[] = []) {
    const result = await db.query(sql, params);
    assert.equal(result.rowCount, 1, sql);
    return result.rows[0];
  }
  const { id: firmId } = await one(
    "INSERT INTO firms (name,cnpj,email) VALUES ('Fiscal fixture','00000000003601',$1) RETURNING id",
    [`${randomUUID()}@example.test`],
  );
  const { id: companyId } = await one(`INSERT INTO companies
    (firm_id,razao_social,nome_fantasia,cnpj,cnae,regime,responsavel,data_abertura)
    VALUES ($1,'Fiscal fixture','Fiscal fixture','00000000003602','6920601','simples_nacional','Fixture',CURRENT_DATE)
    RETURNING id`, [firmId]);
  const { id: clientId } = await one(`INSERT INTO clients (firm_id,company_id,nome,tipo,documento)
    VALUES ($1,$2,'Fixture','pessoa_juridica','00000000003602') RETURNING id`, [firmId, companyId]);
  async function actor(role: string, actorFirmId: string | null = firmId) {
    const { id: userId } = await one(`INSERT INTO users (firm_id,role,status,full_name,email,password_hash)
      VALUES ($1,$2,'active','Fixture',$3,'fixture') RETURNING id`,
    [actorFirmId, role, `${randomUUID()}@example.test`]);
    return { role, userId, firmId: actorFirmId };
  }
  const owner = await actor("firm_owner");
  const accountant = await actor("accountant");
  const admin = await actor("platform_admin", null);
  await db.query("INSERT INTO user_company_access (user_id,company_id) VALUES ($1,$2)", [accountant.userId, companyId]);

  const obligationPath = "/api/tax-obligations";
  async function request(
    path: string, status: number, method = "GET", context = owner, body?: object,
  ) {
    const token = jwt.sign({
      sub: context.userId, firmId: context.firmId, role: context.role, sessionVersion: 0,
    }, process.env.JWT_SECRET!);
    const response = await fetch(`http://127.0.0.1:${address.port}${path}`, {
      method, headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: body && JSON.stringify(body), signal: AbortSignal.timeout(12000),
    });
    const result = response.status === 204 ? null : await response.json();
    assert.equal(response.status, status, JSON.stringify(result));
    return result;
  }
  async function obligation(name: string): Promise<string> {
    const { id } = await one(`INSERT INTO tax_obligations
      (firm_id,company_id,nome,type,competencia,vencimento,periodicidade)
      VALUES ($1,$2,$3,'das','11/2026',CURRENT_DATE - 1,'mensal') RETURNING id`, [firmId, companyId, name]);
    return id;
  }
  async function waitForBlockedSession(blocker: number) {
    const until = Date.now() + 5000;
    do {
      const { found } = await one(`SELECT EXISTS (
        SELECT 1 FROM pg_stat_activity
        WHERE datname = current_database() AND $1::integer = ANY(pg_blocking_pids(pid))
      ) AS found`, [blocker]);
      if (found) return;
      await delay(25);
    } while (Date.now() < until);
    assert.fail("A requisição concorrente não aguardou o bloqueio da linha.");
  }

  await t.test("soft deletion keeps alerts, portal guides and audit snapshots", async () => {
    const id = await obligation("Vínculos preservados");
    const { id: alertId } = await one(`INSERT INTO alerts
      (firm_id,company_id,title,description,severity,category,source_module,source_obligation_id)
      VALUES ($1,$2,'Fixture','Fixture','critico','obrigacao_fiscal','Fixture',$3) RETURNING id`,
    [firmId, companyId, id]);
    const { id: guideId } = await one(`INSERT INTO portal_guides (client_id,tax_obligation_id,titulo,tipo,valor,vencimento)
      VALUES ($1,$2,'Fixture','das',50,CURRENT_DATE) RETURNING id`, [clientId, id]);
    await request(`${obligationPath}/${id}`, 403, "DELETE", accountant);
    await assert.rejects(withTenantContext(accountant, (client) => client.query(
      "UPDATE tax_obligations SET deleted_at = now() WHERE id = $1", [id],
    )), { code: "42501" });
    const physicalDelete = "DELETE FROM tax_obligations WHERE id = $1";
    await assert.rejects(withTenantContext(owner, (client) => client.query(physicalDelete, [id])), { code: "42501" });
    await assert.rejects(withPlatformContext((client) => client.query(physicalDelete, [id])), { code: "42501" });
    await request(`${obligationPath}/${id}`, 204, "DELETE");
    const state = await one("SELECT deleted_at,paid_at,status FROM tax_obligations WHERE id = $1", [id]);
    assert.ok(state.deleted_at instanceof Date);
    assert.equal(state.paid_at, null);
    await request(`${obligationPath}/${id}`, 404);
    await request(`${obligationPath}/${id}`, 404, "DELETE");
    await request(`${obligationPath}/${id}`, 404, "PUT", owner, { nome: "Alteração após exclusão" });
    const { obligations } = await request(`${obligationPath}?companyId=${companyId}`, 200);
    assert.deepEqual(obligations, []);
    assert.equal((await one("SELECT source_obligation_id FROM alerts WHERE id = $1", [alertId])).source_obligation_id, id);
    const { guides } = await request(`/api/portal/guides/${clientId}`, 200);
    assert.ok(guides.some((guide: { id: string; tax_obligation_id: string }) =>
      guide.id === guideId && guide.tax_obligation_id === id));
    const audit = await one(`SELECT action, actor_user_id, old_values, new_values FROM audit_logs
      WHERE entity_table = 'tax_obligations' AND entity_id = $1 AND action = 'update'`, [id]);
    assert.equal(audit.actor_user_id, owner.userId);
    assert.equal(audit.old_values.deleted_at, null);
    assert.equal(Date.parse(audit.new_values.deleted_at), state.deleted_at.getTime());
    await withPlatformContext((client) => client.query("SELECT recalculate_obligation_statuses()"));
    assert.equal((await one("SELECT status FROM tax_obligations WHERE id = $1", [id])).status, state.status);
    assert.equal((await one("SELECT count(*)::int AS total FROM alerts WHERE source_obligation_id = $1", [id])).total, 1);
  });

  await t.test("payment wins and a concurrent deletion returns conflict", async () => {
    const id = await obligation("Pagamento primeiro");
    let deletion: ReturnType<typeof request> | undefined;
    try {
      await withTenantContext(accountant, async (client) => {
        const { rows: [session] } = await client.query("SELECT pg_backend_pid() AS pid");
        assert.ok((await taxObligationRepository.markPaid(client, id))?.paid_at);
        deletion = request(`${obligationPath}/${id}`, 409, "DELETE");
        void deletion.catch(() => {});
        await waitForBlockedSession(session.pid);
      });
    } finally {
      await deletion;
    }
    const state = await one("SELECT paid_at,deleted_at FROM tax_obligations WHERE id = $1", [id]);
    assert.ok(state.paid_at instanceof Date);
    assert.equal(state.deleted_at, null);
    await request(`${obligationPath}/${id}`, 409, "DELETE", admin);
    await assert.rejects(withPlatformContext((client) => client.query(
      "UPDATE tax_obligations SET paid_at = NULL, deleted_at = now() WHERE id = $1", [id],
    )), { code: "23514" });
  });

  await t.test("deletion wins and a concurrent payment cannot update the removed record", async () => {
    const id = await obligation("Exclusão primeiro");
    let payment: ReturnType<typeof request> | undefined;
    try {
      await withTenantContext(owner, async (client) => {
        const { rows: [session] } = await client.query("SELECT pg_backend_pid() AS pid");
        assert.ok(await taxObligationRepository.findById(client, id, { forUpdate: true }));
        assert.equal(await taxObligationRepository.softDelete(client, id), true);
        payment = request(`${obligationPath}/${id}/mark-paid`, 404, "POST", accountant);
        void payment.catch(() => {});
        await waitForBlockedSession(session.pid);
      });
    } finally {
      await payment;
    }
    const state = await one("SELECT paid_at,deleted_at FROM tax_obligations WHERE id = $1", [id]);
    assert.equal(state.paid_at, null);
    assert.ok(state.deleted_at instanceof Date);
    await assert.rejects(withPlatformContext((client) => client.query(
      "UPDATE tax_obligations SET paid_at = now() WHERE id = $1", [id],
    )), { code: "23514" });
    const another = await obligation("Exclusão administrativa");
    await request(`${obligationPath}/${another}`, 204, "DELETE", admin);
    assert.ok((await one("SELECT deleted_at FROM tax_obligations WHERE id = $1", [another])).deleted_at);
  });

  await t.test("fiscal reads distinguish paid records from unpaid in-date obligations", async () => {
    const id = await obligation("Confirmação no painel fiscal");
    const path = `${obligationPath}/${id}`;
    const unpaid = (await request(path, 200)).obligation;
    assert.equal(unpaid.status, "Em Dia");
    assert.equal(unpaid.paidAt, null);
    const paid = (await request(`${path}/mark-paid`, 200, "POST")).obligation;
    assert.equal(paid.status, "Em Dia");
    assert.ok(Number.isFinite(Date.parse(paid.paidAt)));
    const { obligations } = await request(`${obligationPath}?companyId=${companyId}`, 200);
    assert.equal(obligations.find((item: { id: string }) => item.id === id).paidAt, paid.paidAt);
  });

  await t.test("fiscal form can create an overdue obligation and recalculate status on edit", async () => {
    const { obligation: created } = await request(obligationPath, 201, "POST", owner, {
      companyId, nome: "Formulário fiscal", type: "DAS", competencia: "11/2026",
      vencimento: "2000-01-01", periodicidade: "Mensal",
    });
    assert.equal(created.status, "Vencida");
    const { obligation: updated } = await request(`${obligationPath}/${created.id}`, 200, "PUT", owner, {
      vencimento: "2099-01-01",
    });
    assert.equal(updated.status, "Em Dia");
  });

  await t.test("certificate registration history is scoped and omits vault references", async () => {
    const { id: otherFirm } = await one(
      "INSERT INTO firms (name,cnpj,email) VALUES ('Outra fixture','00000000003603',$1) RETURNING id",
      [`${randomUUID()}@example.test`],
    );
    const otherOwner = await actor("firm_owner", otherFirm);
    const path = `/api/certificates/companies/${companyId}`;
    assert.deepEqual((await request(path, 200)).certificates, []);
    await request(path, 404, "GET", otherOwner);
    const first = (await request("/api/certificates", 201, "POST", owner, {
      companyId, titular: "Cadastro anterior", cnpj: "00000000003602", vaultReference: "fixture/old",
      validFrom: "2000-01-01", validUntil: "2001-01-01",
    })).certificate;
    const second = (await request("/api/certificates", 201, "POST", owner, {
      companyId, titular: "Cadastro vigente", cnpj: "00000000003602", vaultReference: "fixture/new",
      validFrom: "2000-01-01", validUntil: "2099-01-01",
    })).certificate;
    const { certificates } = await request(path, 200, "GET", accountant);
    assert.deepEqual(certificates.map((record: { id: string }) => record.id), [second.id, first.id]);
    assert.equal(certificates[0].titular, "Cadastro vigente");
    assert.equal(certificates[0].cnpj, "00000000003602");
    assert.equal(certificates[0].validFrom, "2000-01-01");
    assert.equal(certificates[0].validUntil, "2099-01-01");
    assert.ok(Number.isFinite(Date.parse(certificates[0].createdAt)));
    assert.equal(certificates[0].status, "Válido");
    assert.equal(certificates[1].status, "Vencido");
    assert.equal(Object.hasOwn(certificates[0], "vault_reference"), false);
    await request(path, 404, "GET", otherOwner);
    const audit = await one(`SELECT count(*)::int AS total FROM audit_logs
      WHERE entity_table = 'digital_certificates' AND action = 'insert' AND entity_id IN ($1,$2)`,
    [first.id, second.id]);
    assert.equal(audit.total, 2);
  });

  await t.test("only the platform administrator can read consolidated dashboard data", async () => {
    const { id: secondFirmId } = await one(`INSERT INTO firms (name,cnpj,email)
      VALUES ('Segundo escritório','00000000003604',$1) RETURNING id`, [`${randomUUID()}@example.test`]);
    const { id: secondCompanyId } = await one(`INSERT INTO companies
      (firm_id,razao_social,nome_fantasia,cnpj,cnae,regime,responsavel,data_abertura)
      VALUES ($1,'Segunda empresa','Segunda empresa','00000000003605','6920601','simples_nacional','Fixture',CURRENT_DATE)
      RETURNING id`, [secondFirmId]);
    const secondOwner = await actor("firm_owner", secondFirmId);
    const companies = [[firmId, companyId], [secondFirmId, secondCompanyId]];
    for (const [index, [tenantId, targetCompany]] of companies.entries()) {
      await db.query(`INSERT INTO invoices (firm_id,company_id,numero,tipo,status,tomador,tomador_doc,valor_total)
        VALUES ($1,$2,$3,'nfse','emitida','Tomador de teste','00000000000',$4)`,
      [tenantId, targetCompany, `DASHBOARD-${index}`, (index + 1) * 100]);
      await db.query(`INSERT INTO alerts (firm_id,company_id,title,description,severity,category,source_module)
        VALUES ($1,$2,$3,'Descrição restrita','critico','sistema','Fixture')`,
      [tenantId, targetCompany, `Dashboard ${index}`]);
    }
    await db.query(`INSERT INTO clients (firm_id,company_id,nome,tipo,documento,status)
      VALUES ($1,$2,'Cliente restrito','pessoa_juridica','00000000003605','ativo')`, [secondFirmId, secondCompanyId]);
    const path = "/api/admin/firms/dashboard";
    for (const context of [owner, secondOwner, accountant]) {
      await request(path, 403, "GET", context);
    }
    const dashboard = await request(path, 200, "GET", admin);
    const fixtureCompanies = new Set([companyId, secondCompanyId]);
    const displayedCompanies = dashboard.companies.filter((record: { id: string }) => fixtureCompanies.has(record.id));
    assert.deepEqual(new Set(displayedCompanies.map((record: { id: string }) => record.id)), fixtureCompanies);
    const displayedInvoices = dashboard.invoices.filter((invoice: { companyId: string }) => fixtureCompanies.has(invoice.companyId));
    assert.equal(displayedInvoices.reduce((total: number, invoice: { valorTotal: number }) =>
      total + invoice.valorTotal, 0), 300);
    assert.ok(dashboard.clients.some((record: { companyId: string }) => record.companyId === secondCompanyId));
    assert.equal(dashboard.alerts.filter((record: { title: string; companyId: string }) =>
      fixtureCompanies.has(record.companyId) && record.title.startsWith("Dashboard ")).length, 2);
    assert.equal(Object.hasOwn(dashboard.companies[0], "cnpj"), false);
    assert.equal(Object.hasOwn(dashboard.clients[0], "documento"), false);
    assert.equal(Object.hasOwn(dashboard.invoices[0], "tomador_doc"), false);
    assert.equal(Object.hasOwn(dashboard.alerts[0], "description"), false);
    for (const [context, allowedCompany] of [[owner, companyId], [secondOwner, secondCompanyId]] as const) {
      const own = await request("/api/companies", 200, "GET", context);
      assert.deepEqual(own.companies.map((record: { id: string }) => record.id), [allowedCompany]);
      for (const [route, key, companyKey] of [
        ["/api/clients", "clients", "companyId"],
        ["/api/invoices", "invoices", "company_id"],
        ["/api/alerts", "alerts", "company_id"],
      ]) {
        const result = await request(route, 200, "GET", context);
        assert.ok(result[key].length > 0, route);
        assert.ok(result[key].every((record: Record<string, unknown>) => record[companyKey] === allowedCompany), route);
      }
    }
  });
});
