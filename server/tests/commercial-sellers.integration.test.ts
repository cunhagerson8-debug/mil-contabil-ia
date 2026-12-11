import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import test from "node:test";
import jwt from "jsonwebtoken";
import { Client } from "pg";

const port = process.env.COMMERCIAL_SELLERS_TEST_PORT;

test("commercial seller lifecycle, invitation, revocation, accounting denial and lead isolation", { skip: !port }, async t => {
  assert.match(port!, /^\d{1,5}$/);
  const target = "127.0.0.1:" + port + "/mil_structured_leads_fixture";
  const fixture = new Client({ connectionString: "postgresql://postgres@" + target });
  await fixture.connect();
  t.after(() => fixture.end());
  const firmA = randomUUID(), firmB = randomUUID(), director = randomUUID(), owner = randomUUID();
  await fixture.query("INSERT INTO firms(id,name,cnpj,email) VALUES ($1,'Commercial A','00000000000011','c-a@example.invalid'),($2,'Commercial B','00000000000012','c-b@example.invalid')", [firmA, firmB]);
  await fixture.query(`INSERT INTO users(id,firm_id,role,status,full_name,email,auth_provider) VALUES
    ($1,NULL,'platform_admin','active','Director','seller-director@example.invalid','test'),
    ($2,$3,'firm_owner','active','Existing owner','existing-owner@example.invalid','test')`, [director, owner, firmA]);
  await fixture.query(`INSERT INTO companies(firm_id,razao_social,nome_fantasia,cnpj,cnae,regime,responsavel,data_abertura) VALUES ($1,'Accounting fixture','Accounting fixture','00000000000021','6920601',enum_first(NULL::regime_tributario),'Fixture',current_date)`, [firmA]);

  process.env.DATABASE_URL = "postgresql://mil_app_login@" + target;
  process.env.ADMIN_DATABASE_URL = "postgresql://mil_platform_login@" + target;
  process.env.JWT_SECRET = "seller-lifecycle-fixture-jwt";
  process.env.GEMINI_API_KEY = "fixture-unused";
  process.env.NODE_ENV = "production";
  const { createApp } = await import("../src/app.js");
  const { closePool } = await import("../src/db/pool.js");
  const { withTenantContext } = await import("../src/db/withTenantContext.js");
  const server = createApp().listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(async () => { await new Promise<void>(resolve => server.close(() => resolve())); await closePool(); });
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const base = "http://127.0.0.1:" + address.port;
  const adminToken = jwt.sign({ sub: director, firmId: null, role: "platform_admin" }, process.env.JWT_SECRET);
  const ownerToken = jwt.sign({ sub: owner, firmId: firmA, role: "firm_owner" }, process.env.JWT_SECRET);

  async function request(path: string, status: number, method = "GET", body?: unknown, token?: string) {
    const response = await fetch(base + path, {
      method, headers: { "Content-Type": "application/json", ...(token ? { Authorization: "Bearer " + token } : {}) },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    assert.equal(response.status, status, method + " " + path);
    if (response.status === 204) return null;
    return response.json();
  }

  const admin = "/api/admin/sellers", auth = "/api/auth", leads = "/api/seller/commercial-leads";
  const input = { fullName: "Commercial seller A", firmId: firmA, email: "commercial-a@example.invalid",
    whatsapp: "11 99999-9999", notes: "Internal fixture note" };
  await request(admin, 401, "POST", input);
  await request(admin, 403, "POST", input, ownerToken);
  await request(admin, 400, "POST", { ...input, role: "accountant" }, adminToken);
  const a = await request(admin, 201, "POST", input, adminToken);
  await request(admin, 409, "POST", { ...input, firmId: firmB }, adminToken);
  await request(admin, 409, "POST", { ...input, email: "existing-owner@example.invalid" }, adminToken);
  const b = await request(admin, 201, "POST", { ...input, email: "commercial-b@example.invalid" }, adminToken);
  const c = await request(admin, 201, "POST", { ...input, firmId: firmB, email: "commercial-c@example.invalid" }, adminToken);
  const renewed = await request(admin + "/" + a.id + "/invitation", 201, "POST", undefined, adminToken);
  const stored = await fixture.query("SELECT token_hash, revoked_at FROM user_invitations WHERE user_id = $1 ORDER BY created_at", [a.id]);
  assert.equal(stored.rows.length, 2);
  assert.ok(stored.rows[0].revoked_at);
  assert.equal(stored.rows[1].token_hash, createHash("sha256").update(renewed.invitation.token).digest("hex"));

  const password = "Fixture-Only-Password-42";
  await request(auth + "/login", 401, "POST", { email: input.email, password });
  await request(auth + "/invitations/accept", 400, "POST", { token: a.invitation.token, password });
  await request(auth + "/invitations/validate", 200, "POST", { token: renewed.invitation.token });
  for (const token of [renewed.invitation.token, b.invitation.token, c.invitation.token]) {
    await request(auth + "/invitations/accept", 200, "POST", { token, password });
  }
  await request(auth + "/invitations/accept", 400, "POST", { token: renewed.invitation.token, password });
  const login = (email: string, expected = 200) => request(auth + "/login", expected, "POST", { email, password });
  const [asA, asB, asC] = await Promise.all([login(input.email), login("commercial-b@example.invalid"), login("commercial-c@example.invalid")]);
  assert.equal(asA.user.role, "commercial_seller");
  assert.deepEqual(asA.user.companyAccess ?? [], []);
  const bearerA = asA.token, bearerB = asB.token, bearerC = asC.token;
  await request(auth + "/me", 200, "GET", undefined, bearerA);
  await request("/api/companies", 403, "GET", undefined, bearerA);
  await request("/api/users", 403, "GET", undefined, bearerA);
  await request(admin + "/" + b.id, 403, "GET", undefined, bearerA);
  await request(admin + "/" + a.id + "/access", 403, "PATCH", { enabled: false }, bearerA);
  const profile = await request("/api/seller/profile", 200, "GET", undefined, bearerA);
  assert.equal(profile.seller.whatsapp, "+5511999999999");
  assert.equal(profile.seller.notes, undefined);
  assert.equal(profile.seller.id, a.id);

  const commercialContext = { firmId: firmA, userId: a.id, role: "commercial_seller" };
  const visibleAccounting = await withTenantContext(commercialContext, client => client.query("SELECT id FROM companies WHERE firm_id = $1", [firmA]));
  assert.equal(visibleAccounting.rowCount, 0);
  await assert.rejects(withTenantContext(commercialContext, client => client.query("SELECT admin_notes FROM commercial_lead_sellers")), { code: "42501" });

  const lead = { name: "Commercial customer", whatsapp: "11 98888-8888", consent: true, serviceInterest: "undecided", intent:"commercial_contact" };
  await request(leads, 400, "POST", { ...lead, sellerId:b.id }, bearerA);
  await request(leads, 202, "POST", lead, bearerA);
  const result = await request(leads, 200, "GET", undefined, bearerA);
  const leadId = result.leads[0].id;
  assert.equal(result.leads[0].sellerId, a.id);
  const contacts = leads + "/" + leadId + "/contacts";
  assert.equal((await request(leads + "?seller=" + a.id, 200, "GET", undefined, bearerB)).total, 0);
  await request(contacts, 404, "GET", undefined, bearerB);
  await request(contacts, 404, "POST", { note: "Other same-firm seller" }, bearerB);
  await request(contacts, 404, "POST", { note: "Other firm seller" }, bearerC);
  await request(contacts, 400, "POST", { note: "Actor spoof", actorId: b.id }, bearerA);
  await request(contacts, 204, "POST", { note: "Commercial contact fixture" }, bearerA);
  assert.equal((await request(contacts, 200, "GET", undefined, bearerA)).contacts[0].note, "Commercial contact fixture");
  const leadAdmin = "/api/admin/commercial-leads/" + leadId;
  await request(leadAdmin + "/status", 200, "PATCH", { status: "converted" }, adminToken);
  const sellers = await request(admin + "?search=Commercial%20seller&status=active", 200, "GET", undefined, adminToken);
  assert.equal(sellers.sellers.find((seller: { id: string }) => seller.id === a.id).salesCount, 1);

  await request(admin + "/" + a.id + "/access", 200, "PATCH", { enabled: false }, adminToken);
  await request(leads, 401, "GET", undefined, bearerA);
  await login(input.email, 401);
  await request(admin + "/" + a.id + "/access", 200, "PATCH", { enabled: true }, adminToken);
  await request(leads, 401, "GET", undefined, bearerA);
  const fresh = await login(input.email);
  assert.equal((await request(leads, 200, "GET", undefined, fresh.token)).total, 1);
  const details = await request(admin + "/" + a.id, 200, "GET", undefined, adminToken);
  assert.equal(details.portfolio[0].id, leadId);
  assert.deepEqual(details.activity.map((event: { action: string }) => event.action).slice(0, 2), ["reactivated", "blocked"]);
  await request(leadAdmin + "/assignment", 200, "PATCH", { sellerId: b.id }, adminToken);
  await request(contacts, 404, "GET", undefined, fresh.token);
  assert.deepEqual((await request(contacts, 200, "GET", undefined, bearerB)).contacts, []);
  const history = await request(leadAdmin + "/history", 200, "GET", undefined, adminToken);
  assert.ok(history.events.some((event: { kind: string; note: string }) => event.kind === "contact" && event.note === "Commercial contact fixture"));
  assert.ok(history.events.some((event: { kind: string; previousValue: string; nextValue: string }) =>
    event.kind === "assigned" && event.previousValue === a.id && event.nextValue === b.id));
  assert.equal((await fixture.query("SELECT role FROM users WHERE id = $1", [owner])).rows[0].role, "firm_owner");
});
