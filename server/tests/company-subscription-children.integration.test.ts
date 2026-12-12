import assert from "node:assert/strict";
import { randomInt, randomUUID } from "node:crypto";
import { once } from "node:events";
import test from "node:test";
import pg from "pg";

const fixtureUrl = process.env.COMPANY_CHILDREN_INTEGRATION_DATABASE_URL;

test("financial guard covers direct child writes and preserves RLS", {
  skip: !fixtureUrl,
}, async (t) => {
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
  async function request(path: string, expected: number, method = "GET", body?: object, token?: string) {
    const response = await fetch(`http://127.0.0.1:${address.port}${path}`, {
      method,
      headers: {
        "Content-Type": "application/json",
        ...(token && { Authorization: `Bearer ${token}` }),
      },
      body: body && JSON.stringify(body),
    });
    const result = await response.json();
    assert.equal(response.status, expected, JSON.stringify(result));
    return result;
  }
  async function createFirm() {
    const email = `${randomUUID()}@example.test`;
    const { token } = await request("/api/auth/register", 201, "POST", {
      firm: { name: "Child guard firm", email, cnpj: newCnpj() },
      admin: { fullName: "Child guard owner", email, password: randomUUID() },
    });
    const { rows: [owner] } = await fixture.query("SELECT id, firm_id FROM users WHERE email = $1", [email]);
    return { token, role: "firm_owner", userId: owner.id, firmId: owner.firm_id };
  }
  function newCnpj() {
    return String(randomInt(1e13, 1e14));
  }
  async function insertId(sql: string, params: unknown[]) {
    const { rows: [row] } = await fixture.query(sql, params);
    return row.id as string;
  }
  async function createCompany(owner: Awaited<ReturnType<typeof createFirm>>) {
    const cnpj = newCnpj();
    const { company } = await request("/api/companies", 201, "POST", {
      razaoSocial: "Child guard company", nomeFantasia: "Child guard company",
      cnpj, cnae: "6920601", regime: "Simples Nacional", responsavel: "Fixture",
      dataAbertura: "2026-01-01",
    }, owner.token);
    const companyId: string = company.id;
    const scope = [owner.firmId, companyId];
    const clientId = await insertId(`INSERT INTO clients (firm_id, company_id, nome, tipo, documento)
      VALUES ($1, $2, 'Fixture', 'pessoa_juridica', $3) RETURNING id`, [...scope, cnpj]);
    const invoiceId = await insertId(`INSERT INTO invoices (firm_id, company_id, numero, tipo, tomador, tomador_doc, valor_total)
      VALUES ($1, $2, $3, 'nfse', 'Fixture', $4, 10) RETURNING id`, [...scope, randomUUID(), cnpj]);
    const employeeSql = `INSERT INTO hr_employees (firm_id, company_id, name, admission_date)
      VALUES ($1, $2, 'Fixture', CURRENT_DATE) RETURNING id`;
    const employeeId = await insertId(employeeSql, scope);
    const secondEmployeeId = await insertId(employeeSql, scope);
    await fixture.query(`INSERT INTO company_subscriptions
      (firm_id, company_id, plan_code, status, amount_cents, current_period_start, current_period_end,
       last_payment_id, last_payment_status)
      VALUES ($1, $2, 'essential', 'active', 9900, now() - interval '1 day',
              now() + interval '30 days', $3, 'approved')`, [...scope, randomUUID()]);
    return { cnpj, companyId, clientId, invoiceId, employeeId, secondEmployeeId };
  }

  const owner = await createFirm();
  const otherOwner = await createFirm();
  const { companyId, clientId, invoiceId, employeeId, secondEmployeeId, cnpj } = await createCompany(owner);
  const sameFirm = await createCompany(owner);
  const otherFirm = await createCompany(otherOwner);

  const children = [
    { table: "company_partners", columns: "company_id, nome, cpf, participacao",
      values: "$1, 'Fixture', '00000000010', 10", params: [companyId], change: "participacao = 20" },
    { table: "client_contacts", columns: "client_id, nome",
      values: "$1, 'Fixture'", params: [clientId], change: "nome = 'Updated'" },
    { table: "client_documents", columns: "client_id, nome, tipo, storage_key",
      values: "$1, 'Fixture', 'outro', 'fixture/doc'", params: [clientId], change: "nome = 'Updated'" },
    { table: "client_history_entries", columns: "client_id, tipo, descricao",
      values: "$1, 'observacao', 'Fixture'", params: [clientId], change: "descricao = 'Updated'" },
    { table: "invoice_items", columns: "invoice_id, descricao, quantidade, valor_unitario, valor_total",
      values: "$1, 'Fixture', 1, 10, 10", params: [invoiceId], change: "descricao = 'Updated'" },
    { table: "hr_departments", columns: "firm_id, company_id, name",
      values: "$1, $2, 'Fixture'", params: [owner.firmId, companyId], change: "description = 'Updated'" },
    { table: "hr_employee_sensitive_data", columns: "employee_id, firm_id, company_id, cpf, salary",
      values: "$1, $2, $3, $4, 100", params: [employeeId, owner.firmId, companyId, "00000000011"],
      alternateParams: [secondEmployeeId, owner.firmId, companyId, "00000000012"],
      key: "employee_id", change: "salary = 200" },
    { table: "hr_employee_documents", columns: "employee_id, document_type, document_name",
      values: "$1, 'fixture', 'Fixture'", params: [employeeId], change: "document_name = 'Updated'" },
    { table: "hr_vacations", columns: "employee_id, acquisition_start, acquisition_end",
      values: "$1, CURRENT_DATE, CURRENT_DATE + 1", params: [employeeId], change: "notes = 'Updated'" },
    { table: "hr_leaves", columns: "employee_id, leave_type, start_date",
      values: "$1, 'fixture', CURRENT_DATE", params: [employeeId], change: "reason = 'Updated'" },
  ];
  const probes = [];
  for (const child of children) {
    const key = child.key ?? "id";
    const insert = `INSERT INTO ${child.table} (${child.columns}) VALUES (${child.values})`;
    const id = await insertId(`${insert} RETURNING ${key} AS id`, child.params);
    probes.push({
      ...child, id, insert,
      select: `SELECT ${key} FROM ${child.table} WHERE ${key} = $1`,
      update: `UPDATE ${child.table} SET ${child.change} WHERE ${key} = $1`,
      remove: `DELETE FROM ${child.table} WHERE ${key} = $1`,
    });
  }

  async function probe(client: pg.PoolClient, sql: string, params: unknown[]) {
    await client.query("SAVEPOINT child_guard_probe");
    try {
      return (await client.query(sql, params)).rowCount;
    } catch (error) {
      if (error && typeof error === "object" && "code" in error) return error.code;
      throw error;
    } finally {
      await client.query("ROLLBACK TO SAVEPOINT child_guard_probe");
    }
  }
  for (const status of ["active", "past_due", "paused", "cancelled", "expired"]) {
    await t.test(status, async () => {
      await fixture.query("UPDATE company_subscriptions SET status = $1 WHERE company_id = $2", [status, companyId]);
      const active = status === "active";
      const allowed = active ? 1 : "P4020";
      await withTenantContext(owner, async (client) => {
        for (const row of probes) {
          assert.equal(await probe(client, row.select, [row.id]), 1, `SELECT ${row.table}`);
          assert.equal(await probe(client, row.insert, row.alternateParams ?? row.params), allowed, `INSERT ${row.table}`);
          assert.equal(await probe(client, row.update, [row.id]), allowed, `UPDATE ${row.table}`);
          assert.equal(await probe(client, row.remove, [row.id]), row.key ? "42501" : allowed, `DELETE ${row.table}`);
        }
      });
      const numero = randomUUID();
      const result = await request("/api/invoices", active ? 201 : 403, "POST", {
        companyId, numero, tipo: "nfse", dataEmissao: "2026-12-04", tomador: "Fixture",
        tomadorDoc: cnpj, valorTotal: 10,
        items: [{ descricao: "Fixture HTTP", quantidade: 1, valorUnitario: 10, valorTotal: 10, ordem: 0 }],
      }, owner.token);
      const { rowCount } = await fixture.query(`SELECT item.id FROM invoices i JOIN invoice_items item
        ON item.invoice_id = i.id WHERE i.company_id = $1 AND i.numero = $2`, [companyId, numero]);
      assert.equal(rowCount, active ? 1 : 0);
      if (!active) assert.ok(result.error);
      await request(`/api/invoices/${invoiceId}`, 200, "GET", undefined, owner.token);
      await request(`/api/clients/${clientId}`, 200, "GET", undefined, owner.token);
    });
  }
  await t.test("RLS, both sides of a reassignment, and platform administration", async () => {
    for (const row of probes) {
      await withTenantContext(otherOwner, async (client) => {
        assert.equal(await probe(client, row.select, [row.id]), 0, row.table);
        assert.equal(await probe(client, row.update, [row.id]), 0, row.table);
        assert.equal(await probe(client, row.remove, [row.id]), row.key ? "42501" : 0, row.table);
        assert.equal(await probe(client, row.insert, row.alternateParams ?? row.params), "42501", row.table);
      });
      await withPlatformContext(async (client) => {
        assert.equal(await probe(client, row.insert, row.alternateParams ?? row.params), 1, row.table);
        assert.equal(await probe(client, row.update, [row.id]), 1, row.table);
        assert.equal(await probe(client, row.remove, [row.id]), 1, row.table);
      });
    }
    for (const [table, column, blocked, active, foreign] of [
      ["invoice_items", "invoice_id", invoiceId, sameFirm.invoiceId, otherFirm.invoiceId],
      ["client_contacts", "client_id", clientId, sameFirm.clientId, otherFirm.clientId],
    ]) {
      const row = probes.find((item) => item.table === table)!;
      const activeId = await insertId(`${row.insert} RETURNING id`, [active]);
      const update = `UPDATE ${table} SET ${column} = $1 WHERE id = $2`;
      await withTenantContext(owner, async (client) => {
        assert.equal(await probe(client, update, [active, row.id]), "P4020", table);
        assert.equal(await probe(client, update, [blocked, activeId]), "P4020", table);
        assert.equal(await probe(client, update, [foreign, activeId]), "42501", table);
      });
    }
    await request(`/api/invoices/${invoiceId}`, 404, "GET", undefined, otherOwner.token);
    await request(`/api/clients/${clientId}`, 404, "GET", undefined, otherOwner.token);
  });
});
