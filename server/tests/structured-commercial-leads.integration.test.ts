import assert from "node:assert/strict";
import { once } from "node:events";
import { randomUUID } from "node:crypto";
import test from "node:test";
import jwt from "jsonwebtoken";
import { Client } from "pg";

const port = process.env.STRUCTURED_LEADS_TEST_PORT;

test("structured leads: intake, retries, assignment, reopening, history and seller isolation", { skip: !port }, async t => {
  assert.match(port!, /^\d{1,5}$/);
  const target = "127.0.0.1:" + port + "/mil_structured_leads_fixture";
  const fixture = new Client({ connectionString: "postgresql://postgres@" + target });
  await fixture.connect();
  t.after(() => fixture.end());
  const firmA = randomUUID(), firmB = randomUUID();
  const director = randomUUID(), sellerA = randomUUID(), sellerB = randomUUID(), sellerC = randomUUID();
  await fixture.query("INSERT INTO firms(id,name,cnpj,email) VALUES ($1,'Fixture A','00000000000001','a@example.invalid'),($2,'Fixture B','00000000000002','b@example.invalid')", [firmA,firmB]);
  await fixture.query(`INSERT INTO users(id,firm_id,role,status,full_name,email,auth_provider) VALUES
    ($1,NULL,'platform_admin','active','Fixture Director','director@example.invalid','test'),
    ($2,$5,'accountant','active','Fixture Seller A','seller-a@example.invalid','test'),
    ($3,$5,'accountant','active','Fixture Seller B','seller-b@example.invalid','test'),
    ($4,$6,'accountant','active','Fixture Seller C','seller-c@example.invalid','test')`, [director,sellerA,sellerB,sellerC,firmA,firmB]);
  const old = await fixture.query("SELECT intent,origin,product,voluntary_details FROM commercial_leads WHERE whatsapp_e164 = '+5511000000000'");
  assert.deepEqual(old.rows, [{ intent:"subscription",origin:"other",product:"mil_contabil_ia",voluntary_details:"legacy fixture" }]);
  process.env.DATABASE_URL = "postgresql://mil_app_login@" + target;
  process.env.ADMIN_DATABASE_URL = "postgresql://mil_platform_login@" + target;
  process.env.JWT_SECRET = "structured-leads-fixture-jwt-secret";
  process.env.GEMINI_API_KEY = "unused";
  process.env.CERTIFICATE_SALES_ENABLED = "true";
  process.env.NODE_ENV = "production";
  const { createApp } = await import("../src/app.js");
  const { commercialLeadRateLimit } = await import("../src/middleware/commercialLeadRateLimit.js");
  const { closePool } = await import("../src/db/pool.js");
  const server = createApp().listen(0, "127.0.0.1");
  await once(server,"listening");
  t.after(async () => { await new Promise<void>(resolve => server.close(() => resolve())); await closePool(); });
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const base = "http://127.0.0.1:" + address.port;
  const admin = jwt.sign({ sub:director, firmId:null, role:"platform_admin" }, process.env.JWT_SECRET);
  const sellerToken = (sub: string, firmId: string) => jwt.sign({sub,firmId,role:"accountant"},process.env.JWT_SECRET!);
  const a = sellerToken(sellerA,firmA), b = sellerToken(sellerB,firmA), c = sellerToken(sellerC,firmB);
  async function request(path: string, expected: number, method = "GET", body?: unknown, token?: string) {
    const res = await fetch(base + path, {
      method, headers: { "Content-Type": "application/json", ...(token ? {Authorization:"Bearer " + token} : {}) },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    assert.equal(res.status, expected, method + " " + path);
    return res.status === 204 ? null : res.json();
  }
  const leadPath = "/api/public/mila/leads";
  const adminPath = "/api/admin/commercial-leads";
  const sellerPath = "/api/seller/commercial-leads";
  const lead = {name:"Fixture customer",whatsapp:"(11) 98765-4321",serviceInterest:"undecided",consent:true};
  await request(leadPath,400,"POST",{...lead,consent:false});
  await request(leadPath,400,"POST",{...lead,sellerId:sellerA});
  const issue = {...lead,intent:"certificate_issue",product:"e-cpf",origin:"certificates_page",requestId:randomUUID()};
  const repeat = {...issue,requestId:randomUUID()};
  await Promise.all([request(leadPath,202,"POST",issue),request(leadPath,202,"POST",repeat)]);
  await request(leadPath,202,"POST",repeat);
  await request(leadPath,429,"POST",issue);
  await commercialLeadRateLimit.resetKey("127.0.0.1");
  await request(leadPath,202,"POST",{...lead,intent:"certificate_renewal",product:"e-cpf",origin:"certificates_page"});
  await request(leadPath,202,"POST",{...lead,intent:"commercial_contact",origin:"mila",voluntaryDetails:"prior note"});
  await request(leadPath,202,"POST",{...lead,serviceInterest:"software_subscription",origin:"institutional_site"});
  const order = { requestId:randomUUID(),accessKey:"a".repeat(64),product:"e-cnpj",origin:"mil_contabil_site",leadOrigin:"campaign",
    name:"Fixture order",email:"order@example.invalid",whatsapp:"(11) 98765-4321",consent:true };
  await request("/api/public/certificate-sales/orders",201,"POST",order);
  await request("/api/public/certificate-sales/orders",201,"POST",order);
  const queue = await request(adminPath+"?seller=unassigned&search=987654321",200,"GET",undefined,admin);
  assert.equal(queue.total,5);
  assert.equal(queue.leads.find((item: { intent:string }) => item.intent === "subscription").product,"mil_contabil_ia");
  assert.equal(queue.leads.find((item: { origin:string }) => item.origin === "campaign").product,"e-cnpj");
  assert.equal(queue.leads.find((item: { origin:string }) => item.origin === "mila").voluntaryDetails,"prior note");
  const rowId = queue.leads.find((item: { intent:string; product:string }) => item.intent === "certificate_issue" && item.product === "e-cpf").id;
  await request(adminPath,401);
  await request(sellerPath,403,"GET",undefined,a);
  for (const id of [sellerA,sellerB,sellerC]) await request(adminPath+"/sellers/"+id,204,"PUT",undefined,admin);
  await request(sellerPath,400,"POST",{...lead,sellerId:sellerB},a);
  await request(sellerPath,202,"POST",{...lead,voluntaryDetails:"manual entry"},a);
  assert.equal((await request(sellerPath,200,"GET",undefined,a)).total,1);
  assert.equal((await request(sellerPath,200,"GET",undefined,b)).total,0);
  assert.equal((await request(sellerPath,200,"GET",undefined,c)).total,0);
  await request(adminPath+"/"+rowId+"/assignment",403,"PATCH",{sellerId:sellerA},a);
  const assigned = await request(adminPath+"/"+rowId+"/assignment",200,"PATCH",{sellerId:sellerA},admin);
  assert.equal(assigned.lead.sellerId,sellerA);
  await request(adminPath+"/"+rowId+"/contacts",204,"POST",{note:"Contact fixture"},admin);
  await request(adminPath+"/"+rowId+"/status",200,"PATCH",{status:"lost"},admin);
  await request(adminPath+"/"+rowId+"/status",200,"PATCH",{status:"negotiating"},admin);
  await request(adminPath+"/"+rowId+"/assignment",200,"PATCH",{sellerId:sellerB},admin);
  assert.equal((await request(sellerPath,200,"GET",undefined,a)).total,1);
  assert.equal((await request(sellerPath,200,"GET",undefined,b)).leads[0].id,rowId);
  assert.equal((await request(sellerPath,200,"GET",undefined,c)).total,0);
  const {events} = await request(adminPath+"/"+rowId+"/history",200,"GET",undefined,admin);
  assert.equal(events.length,5);
  assert.ok(events.some((e: {kind:string; note:string}) => e.kind === "contact" && e.note === "Contact fixture"));
  assert.ok(events.some((e: {previousValue:string; nextValue:string}) => e.previousValue === "lost" && e.nextValue === "negotiating"));
  assert.ok(events.some((e: {previousValue:string; nextValue:string}) => e.previousValue === sellerA && e.nextValue === sellerB));
  assert.equal((await request(adminPath+"?product=e-cpf&origin=certificates_page&seller="+sellerB,200,"GET",undefined,admin)).total,1);
});
