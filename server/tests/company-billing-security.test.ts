import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test, type TestContext } from "node:test";
import type { PoolClient } from "pg";

import { companyRepository } from "../src/repositories/company.repository.js";
import { employeeRepository } from "../src/repositories/employee.repository.js";
import { previewCompanyBilling } from "../src/services/company-billing-quote.service.js";

const migration = await readFile(
  new URL("../../database/migrations/024_company_billing.sql", import.meta.url),
  "utf8",
);
const mercadoPagoMigration = await readFile(
  new URL("../../database/migrations/025_mercado_pago_company_billing.sql", import.meta.url),
  "utf8",
);

test("company billing enforces same-firm company and subscription relationships", () => {
  assert.match(
    migration,
    /CREATE TABLE company_billing_settings[\s\S]*?trial_duration_days integer NOT NULL CHECK \(trial_duration_days > 0\)/,
  );
  assert.doesNotMatch(migration, /trial_duration_days integer[^,\n]*DEFAULT/);
  assert.match(
    migration,
    /ALTER TABLE companies\s+ADD CONSTRAINT uq_companies_id_firm\s+UNIQUE \(id, firm_id\)/,
  );
  assert.match(
    migration,
    /CONSTRAINT fk_company_subscriptions_company_firm\s+FOREIGN KEY \(company_id, firm_id\)\s+REFERENCES companies\(id, firm_id\)/,
  );
  assert.match(
    migration,
    /CONSTRAINT fk_company_billing_events_company_firm\s+FOREIGN KEY \(company_id, firm_id\)\s+REFERENCES companies\(id, firm_id\)/,
  );
  assert.match(migration, /subscription_id uuid NOT NULL/);
  assert.match(
    migration,
    /CONSTRAINT fk_company_billing_events_subscription_identity\s+FOREIGN KEY \(subscription_id, firm_id, company_id\)\s+REFERENCES company_subscriptions\(id, firm_id, company_id\)/,
  );
  assert.match(
    migration,
    /CREATE UNIQUE INDEX uq_company_subscription_single_trial\s+ON company_subscriptions\(company_id\)\s+WHERE trial_started_at IS NOT NULL/,
  );
  assert.match(
    migration,
    /CONSTRAINT fk_company_subscription_history_subscription\s+FOREIGN KEY \(subscription_id, firm_id, company_id\)\s+REFERENCES company_subscriptions\(id, firm_id, company_id\)/,
  );
});

test("company billing RLS scopes financial reads and keeps mil_app read-only", () => {
  assert.match(
    migration,
    /CREATE POLICY company_subscriptions_select_scoped[\s\S]*?FOR SELECT\s+TO mil_app[\s\S]*?firm_id = app_current_firm_id\(\)[\s\S]*?app_current_role\(\) IN \('firm_owner', 'accountant'\)[\s\S]*?c\.firm_id = company_subscriptions\.firm_id[\s\S]*?app_user_can_access_company\(c\.id\)/,
  );
  assert.match(
    migration,
    /CREATE POLICY company_billing_events_select_scoped[\s\S]*?FOR SELECT\s+TO mil_app[\s\S]*?firm_id = app_current_firm_id\(\)[\s\S]*?app_current_role\(\) IN \('firm_owner', 'accountant'\)[\s\S]*?c\.firm_id = company_billing_events\.firm_id[\s\S]*?s\.firm_id = company_billing_events\.firm_id[\s\S]*?s\.company_id = company_billing_events\.company_id/,
  );
  assert.match(
    migration,
    /CREATE POLICY company_subscription_history_select_scoped[\s\S]*?FOR SELECT\s+TO mil_app[\s\S]*?firm_id = app_current_firm_id\(\)[\s\S]*?app_user_can_access_company\(c\.id\)[\s\S]*?s\.company_id = company_subscription_history\.company_id/,
  );
  assert.match(
    migration,
    /REVOKE ALL PRIVILEGES ON TABLE[\s\S]*?FROM PUBLIC, mil_app/,
  );
  assert.match(
    migration,
    /GRANT SELECT ON TABLE[\s\S]*?TO mil_app/,
  );
  assert.doesNotMatch(
    migration,
    /GRANT\s+(?:INSERT|UPDATE|DELETE|ALL)\b[^;]*\bTO\s+mil_app\s*;/i,
  );
  assert.match(
    migration,
    /GRANT ALL ON TABLE[\s\S]*?TO mil_platform_admin/,
  );
  assert.match(
    migration,
    /GRANT ALL ON TABLE company_billing_settings TO mil_platform_admin/,
  );
});

test("Mercado Pago payments and jobs preserve tenant identity and least privilege", () => {
  assert.match(
    mercadoPagoMigration,
    /CONSTRAINT fk_company_billing_payments_company_firm\s+FOREIGN KEY \(company_id, firm_id\)\s+REFERENCES companies\(id, firm_id\)/,
  );
  assert.match(
    mercadoPagoMigration,
    /CONSTRAINT fk_company_billing_payments_subscription\s+FOREIGN KEY \(subscription_id, firm_id, company_id\)\s+REFERENCES company_subscriptions\(id, firm_id, company_id\)/,
  );
  assert.match(
    mercadoPagoMigration,
    /CREATE UNIQUE TABLE|UNIQUE \(payment_provider, provider_payment_id\)/,
  );
  assert.match(
    mercadoPagoMigration,
    /CREATE POLICY company_billing_payments_select_scoped[\s\S]*?FOR SELECT\s+TO mil_app[\s\S]*?firm_id = app_current_firm_id\(\)[\s\S]*?app_user_can_access_company\(c\.id\)/,
  );
  assert.match(
    mercadoPagoMigration,
    /CONSTRAINT chk_company_billing_job_tenant_identity[\s\S]*?subscription_id IS NULL AND firm_id IS NULL AND company_id IS NULL[\s\S]*?subscription_id IS NOT NULL AND firm_id IS NOT NULL AND company_id IS NOT NULL/,
  );
  assert.match(
    mercadoPagoMigration,
    /CONSTRAINT fk_company_billing_jobs_subscription\s+FOREIGN KEY \(subscription_id, firm_id, company_id\)\s+REFERENCES company_subscriptions\(id, firm_id, company_id\)/,
  );
  assert.match(
    mercadoPagoMigration,
    /REVOKE ALL PRIVILEGES ON TABLE company_billing_jobs FROM PUBLIC, mil_app/,
  );
  assert.match(
    mercadoPagoMigration,
    /GRANT ALL ON TABLE company_billing_jobs TO mil_platform_admin/,
  );
  assert.doesNotMatch(
    mercadoPagoMigration,
    /GRANT\s+(?:INSERT|UPDATE|DELETE|ALL)\b[^;]*\bTO\s+mil_app\s*;/i,
  );
});

test("billing preview rejects a company outside the requested firm before counting employees", async (t: TestContext) => {
  const firmA = "firm-a";
  const companyB = "company-b";
  const findCompany = t.mock.method(
    companyRepository,
    "findByIdForFirm",
    async (_client, requestedCompanyId, requestedFirmId) => {
      assert.equal(requestedCompanyId, companyB);
      assert.equal(requestedFirmId, firmA);
      return null;
    },
  );
  const countEmployees = t.mock.method(
    employeeRepository,
    "countBillableEmployees",
    async () => 0,
  );

  await assert.rejects(
    previewCompanyBilling({} as PoolClient, firmA, companyB, "essential"),
    { name: "NotFoundError" },
  );
  assert.equal(findCompany.mock.callCount(), 1);
  assert.equal(countEmployees.mock.callCount(), 0);
});

test("billable employee counts include an explicit firm predicate", async () => {
  const queries: Array<{ sql: string; params: unknown[] }> = [];
  const client = {
    async query(sql: string, params: unknown[] = []) {
      queries.push({ sql, params });
      return { rows: [{ total: "2" }] };
    },
  } as unknown as PoolClient;

  const total = await employeeRepository.countBillableEmployees(
    client,
    "company-a",
    "firm-a",
  );

  assert.equal(total, 2);
  assert.deepEqual(queries[0].params, ["company-a", "firm-a"]);
  assert.match(queries[0].sql, /company_id = \$1/);
  assert.match(queries[0].sql, /firm_id = \$2/);
  assert.match(queries[0].sql, /status IN \('active', 'vacation', 'leave'\)/);
  assert.match(queries[0].sql, /deleted_at IS NULL/);
});

test("company lookup binds both company and firm identifiers", async () => {
  const queries: Array<{ sql: string; params: unknown[] }> = [];
  const client = {
    async query(sql: string, params: unknown[] = []) {
      queries.push({ sql, params });
      return { rows: [] };
    },
  } as unknown as PoolClient;

  await companyRepository.findByIdForFirm(client, "company-a", "firm-a");

  assert.deepEqual(queries[0].params, ["company-a", "firm-a"]);
  assert.match(queries[0].sql, /c\.id = \$1/);
  assert.match(queries[0].sql, /c\.firm_id = \$2/);
  assert.match(queries[0].sql, /c\.deleted_at IS NULL/);
});
