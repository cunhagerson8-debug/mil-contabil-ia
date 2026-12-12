import { paymentLock } from "../src/services/payment-lock.js";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { test } from "node:test";
import jwt from "jsonwebtoken";
import { Client } from "pg";

const port = process.env.COMMERCIAL_CENTRAL_TEST_PORT;
test("central: team approval and isolation, presence, financial eligibility, idempotency and export", { skip: !port }, async t => {
  assert.match(port!, /^\d{1,5}$/);
  const target="127.0.0.1:"+port+"/mil_structured_leads_fixture";
  const pg=new Client({connectionString:"postgresql://postgres@"+target});
  await pg.connect();
  t.after(()=>pg.end());
  const firm=randomUUID(),otherFirm=randomUUID(),director=randomUUID(),a=randomUUID(),b=randomUUID(),c=randomUUID(),d=randomUUID();
  await pg.query("INSERT INTO firms(id,name,cnpj,email) VALUES($1,'Central A','00000000000091','central-a@example.invalid'),($2,'Central B','00000000000092','central-b@example.invalid')",[firm,otherFirm]);
  await pg.query(`INSERT INTO users(id,firm_id,role,status,full_name,email,auth_provider) VALUES
    ($1,NULL,'platform_admin','active','Central director','central-director@example.invalid','fixture'),
    ($2,$6,'commercial_seller','active','Leader A','central-a-seller@example.invalid','fixture'),
    ($3,$6,'commercial_seller','active','Seller B','central-b-seller@example.invalid','fixture'),
    ($4,$7,'commercial_seller','active','Leader C','central-c-seller@example.invalid','fixture'),
    ($5,$6,'commercial_seller','active','Leader D','central-d-seller@example.invalid','fixture')`,[director,a,b,c,d,firm,otherFirm]);
  await pg.query("INSERT INTO commercial_lead_sellers(user_id,firm_id) SELECT id,firm_id FROM users WHERE id=ANY($1::uuid[])",[[a,b,c,d]]);
  process.env.DATABASE_URL="postgresql://mil_app_login@"+target;
  process.env.ADMIN_DATABASE_URL="postgresql://mil_platform_login@"+target;
  process.env.JWT_SECRET="central-tests-jwt-fixture";
  process.env.GEMINI_API_KEY="fixture";
  process.env.CERTIFICATE_SALES_ENABLED="true";
  process.env.NODE_ENV="production";
  const {createApp}=await import("../src/app.js");
  const {closePool}=await import("../src/db/pool.js");
  const {withTenantContext}=await import("../src/db/withTenantContext.js");
  const server=createApp().listen(0,"127.0.0.1");
  await once(server,"listening");
  t.after(async()=>{await new Promise<void>(resolve=>server.close(()=>resolve()));await closePool();});
  const address=server.address();
  assert.ok(address&&typeof address!=="string");
  const base="http://127.0.0.1:"+address.port;
  const token=(sub:string,firmId:string|null,sessionId=randomUUID())=>jwt.sign({sub,firmId,sessionId,
    sessionVersion:0,role:firmId?"commercial_seller":"platform_admin"},process.env.JWT_SECRET!);
  const ad=token(director,null),sid=randomUUID(),ta=token(a,firm,sid),tb=token(b,firm),tc=token(c,otherFirm),td=token(d,firm);
  const admin="/api/admin/commercial-central",seller="/api/seller/commercial-central";
  async function req(path:string,expect:number,auth?:string,method="GET",body?:unknown) {
    const res=await fetch(base+path,{method,headers:{"Content-Type":"application/json",...(auth?{Authorization:"Bearer "+auth}:{})},
      body:body===undefined?undefined:JSON.stringify(body)});
    assert.equal(res.status,expect,method+" "+path);
    if(expect===204)return null;
    return path.includes(".csv")?res.text():res.json();
  }
  const {team:first}=await req(seller+"/teams",201,ta,"POST",{name:"Equipe Solar"});
  assert.deepEqual(await req("/ready",200),{status:"ready"});
  await req("/pagina-inexistente",404);
  const {team:other}=await req(seller+"/teams",201,tc,"POST",{name:"Equipe Lunar"});
  const {team:second}=await req(seller+"/teams",201,td,"POST",{name:"Equipe Norte"});
  await req(admin+"/teams/"+first.id,403,ta,"PATCH",{status:"approved"});
  await req(seller+"/teams/"+first.id+"/members",404,ta,"POST",{email:"central-b-seller@example.invalid"});
  await req(admin+"/teams/"+first.id,204,ad,"PATCH",{status:"approved"});
  await req(admin+"/teams/"+other.id,204,ad,"PATCH",{status:"rejected"});
  await req(admin+"/teams/"+second.id,204,ad,"PATCH",{status:"approved"});
  await req(seller+"/teams/"+first.id,404,tc);
  await req(seller+"/teams/"+first.id,404,tb);
  await req(seller+"/teams/"+first.id,404,td);
  await req(seller+"/teams/"+first.id+"/members",404,ta,"POST",{email:"central-c-seller@example.invalid"});
  await req(seller+"/teams/"+first.id+"/members",204,ta,"POST",{email:"central-b-seller@example.invalid"});
  const member=admin+"/teams/"+first.id+"/members/"+b;
  await req(member,403,ta,"PATCH",{status:"active"});
  for(const status of ["active","blocked","active"]) await req(member,204,ad,"PATCH",{status});
  assert.equal((await req(seller+"/teams/"+first.id,200,ta)).members[0].id,b);
  const isolated=await withTenantContext({userId:c,firmId:otherFirm,role:"commercial_seller"},p=>p.query("SELECT id FROM commercial_teams WHERE id=$1",[first.id]));
  assert.equal(isolated.rowCount,0);

  await req(seller+"/presence",200,ta,"POST",{absent:false});
  assert.equal((await req(admin+"/report?seller="+a,200,ad)).online,1);
  await req(seller+"/presence",200,ta,"POST",{absent:true});
  assert.equal((await req(admin+"/report?seller="+a,200,ad)).absent,1);
  await pg.query("UPDATE commercial_presence SET opened_at=now()-interval '1 hour',last_seen_at=now()-interval '30 minutes' WHERE session_id=$1",[sid]);
  assert.equal((await req(admin+"/report?seller="+a,200,ad)).offline,1);
  assert.equal((await req(seller+"/presence",200,ta)).sessions[0].estimated,true);
  await req(seller+"/presence",204,ta,"DELETE");
  await req(seller+"/presence",409,ta,"POST",{absent:false});

  const requestId=randomUUID();
  await req("/api/public/certificate-sales/orders",201,undefined,"POST",{
    requestId,accessKey:"b".repeat(64),product:"e-cpf",origin:"mil_contabil_site",name:"Central customer",
    email:"central-customer@example.invalid",whatsapp:"11987650090",consent:true,
  });
  const {rows:[lead]}=await pg.query("SELECT id FROM commercial_leads WHERE request_id=$1",[requestId]);
  const {rows:[order]}=await pg.query("SELECT id FROM certificate_sale_orders WHERE request_id=$1",[requestId]);
  await req("/api/admin/commercial-leads/"+lead.id+"/assignment",200,ad,"PATCH",{sellerId:a});
  await req(seller+"/teams/"+first.id+"/leads/"+lead.id,204,ta,"PATCH",{sellerId:b});
  await req(seller+"/teams/"+first.id+"/leads/"+lead.id,404,ta,"PATCH",{sellerId:c});
  await req(admin+"/rules",403,tb,"POST",{sellerId:b,product:"e-cpf",fixedCents:5000,enabled:true});
  await req(admin+"/rules",400,ad,"POST",{sellerId:b,product:"e-cpf",fixedCents:5000,enabled:true});
  await req(admin+"/rules",201,ad,"POST",{sellerId:b,product:"mil_contabil_ia",rateBasisPoints:300,enabled:false,recurring:true});
  await req(admin+"/rules",400,ad,"POST",{sellerId:b,product:"mil_contabil_ia",rateBasisPoints:300,enabled:true});
  await req(admin+"/sale-candidates",403,tb);
  assert.ok((await req(admin+"/sale-candidates",200,ad)).candidates.some((row:{orderId:string})=>row.orderId===order.id));
  const {sale}=await req(admin+"/sales",201,ad,"POST",{leadId:lead.id,orderId:order.id});
  assert.ok(!(await req(admin+"/sale-candidates",200,ad)).candidates.some((row:{orderId:string})=>row.orderId===order.id));
  await req(admin+"/sales",409,ad,"POST",{leadId:lead.id,orderId:order.id});
  assert.equal((await req(seller+"/sales",200,tb)).sales[0].commission,null);
  assert.equal((await req(seller+"/sales",200,ta)).sales.length,0);
  assert.equal((await req(seller+"/sales",200,ta)).sales.length,0);
  await req(admin+"/sales/"+sale.id+"/payment",503,ad,"POST",{reference:"fixture-blocked"});
  t.mock.method(paymentLock, "assertOpen", () => {});
  await req(admin+"/sales/"+sale.id+"/payment",204,ad,"POST",{reference:"fixture-pix"});
  assert.equal((await req(seller+"/sales",200,tb)).sales[0].commission,null);
  const issuance="/api/admin/certificate-sales/orders/"+order.id+"/issuance";
  await req(issuance,204,ad,"PATCH",{action:"reserve"});
  await req(issuance,204,ad,"PATCH",{action:"confirm",protocol:"fixture-central",evidenceChecked:true});
  await req(issuance,204,ad,"PATCH",{action:"confirm",protocol:"fixture-central",evidenceChecked:true});
  assert.equal((await req(seller+"/sales",200,tb)).sales[0].commission,3500);
  const leaderSale=(await req(seller+"/sales",200,ta)).sales[0];
  assert.equal(leaderSale.commission,1500);
  assert.equal(leaderSale.leadershipCommission,true);
  assert.equal((await req(seller+"/sales",200,tc)).sales.length,0);
  assert.equal((await req(seller+"/sales",200,td)).sales.length,0);
  assert.equal((await pg.query("SELECT count(*)::int AS count FROM commercial_team_commissions WHERE sale_id=$1",[sale.id])).rows[0].count,1);
  const commission=admin+"/sales/"+sale.id+"/commission";
  await req(commission,403,tb,"POST",{action:"approve"});
  await req(commission,204,ad,"POST",{action:"approve"});
  await req(commission,204,ad,"POST",{action:"settle",reference:"fixture-settlement"});
  await req(commission,409,ad,"POST",{action:"settle",reference:"duplicate"});
  assert.deepEqual((await req(seller+"/teams/"+first.id,200,ta)).totals,{sales:1,issued:1,revenue:"18000"});
  assert.equal((await req(seller+"/teams/"+first.id,200,ta)).members[0].sales,1);
  const ownCommission=await withTenantContext({userId:b,firmId:firm,role:"commercial_seller"},p=>p.query("SELECT amount_cents FROM commercial_team_commissions WHERE sale_id=$1",[sale.id]));
  assert.equal(ownCommission.rows[0].amount_cents,3500);
  const excludedCommission=await withTenantContext({userId:a,firmId:firm,role:"commercial_seller"},p=>p.query("SELECT amount_cents FROM commercial_team_commissions WHERE sale_id=$1",[sale.id]));
  assert.equal(excludedCommission.rowCount,0);
  await req(member+"/transfer",204,ad,"POST",{teamId:second.id});
  assert.equal((await req(seller+"/sales",200,ta)).sales[0].commission,1500);
  assert.equal((await req(seller+"/sales",200,td)).sales.length,0);
  const current=await req(admin+"/report?team="+first.id+"&product=e-cpf",200,ad);
  assert.equal(current.sales,1);
  assert.equal(current.paid,"5000");
  assert.equal(current.revenue,"18000");
  assert.equal(current.customers,1);
  assert.equal((await req(admin+"/sales?seller="+b+"&team="+first.id,200,ad)).sales[0].leaderCommission,1500);
  assert.equal((await req(admin+"/sales?team="+second.id,200,ad)).sales.length,0);
  assert.equal((await req(admin+"/sales?to=2020-01-01",200,ad)).sales.length,0);
  await req(admin+"/customers",403,tb);
  const {customers}=await req(admin+"/customers?seller="+b+"&team="+first.id,200,ad);
  assert.equal(customers[0].name,"Central customer");
  assert.equal(customers[0].orders,1);
  assert.equal(customers[0].email,undefined);
  assert.match(await req(admin+"/report.csv?team="+first.id,200,ad),/paid,5000/);
  await req(admin+"/sales/"+sale.id+"/reversal",403,tb,"POST",{reference:"unauthorized"});
  await req(admin+"/sales/"+sale.id+"/reversal",204,ad,"POST",{reference:"fixture-refund"});
  await req(admin+"/sales/"+sale.id+"/reversal",409,ad,"POST",{reference:"duplicate"});
  const {events}=await req(admin+"/sales/"+sale.id+"/history",200,ad);
  assert.equal(events.filter((e:{kind:string;amount:number})=>e.kind==="generated"&&e.amount===5000).length,1);
  assert.ok(events.some((e:{kind:string;amount:number})=>e.kind==="reversal"&&e.amount===-5000));
  assert.ok(events.some((e: {kind:string;reference:string})=>e.kind==="manual_payment_reversed"&&e.reference==="fixture-refund"));
  assert.equal((await req(seller+"/sales",200,tb)).sales[0].status,"paid");

  // A seller with no approved team earns the whole amount on a new eligible sale.
  const independentRequest=randomUUID();
  await req("/api/public/certificate-sales/orders",201,undefined,"POST",{
    requestId:independentRequest,accessKey:"c".repeat(64),product:"e-cnpj",quotedPriceCents:24000,
    origin:"mil_contabil_mila",name:"Independent customer",
    email:"central-independent@example.invalid",whatsapp:"11987650091",consent:true,
  });
  const {rows:[independent]}=await pg.query(`
    SELECT l.id AS lead,o.id AS "order",o.price_cents
    FROM commercial_leads l JOIN certificate_sale_orders o ON o.request_id=l.request_id WHERE l.request_id=$1
  `,[independentRequest]);
  assert.equal(independent.price_cents,24000);
  await req("/api/admin/commercial-leads/"+independent.lead+"/assignment",200,ad,"PATCH",{sellerId:c});
  const {sale:solo}=await req(admin+"/sales",201,ad,"POST",{leadId:independent.lead,orderId:independent.order});
  await req(admin+"/sales/"+solo.id+"/payment",204,ad,"POST",{reference:"fixture-pix-independent"});
  const soloIssuance="/api/admin/certificate-sales/orders/"+independent.order+"/issuance";
  await req(soloIssuance,204,ad,"PATCH",{action:"reserve"});
  await req(soloIssuance,204,ad,"PATCH",{action:"confirm",protocol:"fixture-independent",evidenceChecked:true});
  const soloLedger=await pg.query("SELECT amount_cents,leader_amount_cents FROM commercial_team_commissions WHERE sale_id=$1",[solo.id]);
  assert.deepEqual(soloLedger.rows,[{amount_cents:5000,leader_amount_cents:0}]);
  assert.equal((await req(seller+"/sales",200,tc)).sales[0].commission,5000);

  const distributor=token(a,firm);
  await req(seller+"/presence",200,distributor,"POST",{absent:false});
  await req(seller+"/presence",200,tb,"POST",{absent:false});
  await req(seller+"/presence",200,tc,"POST",{absent:false});
  await req(seller+"/presence",200,td,"POST",{absent:true});
  const distribution="/api/admin/commercial-leads/distribution";
  await req(distribution,403,tb,"POST",{firmId:firm,limit:2});
  const incoming=Array.from({length:4},()=>randomUUID());
  for (const [index, requestId] of incoming.entries()) {
    await req("/api/public/mila/leads",202,undefined,"POST",{
      requestId, name:"Lead de rodízio", whatsapp:"1198765090"+index,
      intent:"commercial_contact", origin:"mila", serviceInterest:"undecided", consent:true,
    });
  }
  const batches=await Promise.all(incoming.slice(0,2).map(()=>req(distribution,200,ad,"POST",{firmId:firm,limit:2})));
  assert.deepEqual(batches,[{assigned:2,available:2},{assigned:2,available:2}]);
  const {rows: assigned}=await pg.query(`
    SELECT l.id,l.seller_id,l.seller_firm_id,e.actor_id
    FROM commercial_leads l JOIN commercial_lead_events e ON e.lead_id=l.id AND e.kind='assigned'
    WHERE l.request_id=ANY($1::uuid[])`,[incoming]);
  assert.equal(assigned.length,4);
  assert.ok(assigned.every(row=>[a,b].includes(row.seller_id)&&row.seller_firm_id===firm&&row.actor_id===director));
  assert.equal(assigned.filter(row=>row.seller_id===a).length,2);
  assert.equal(assigned.filter(row=>row.seller_id===b).length,2);
  const assignedLead=assigned[0];
  await req("/api/admin/commercial-leads/"+assignedLead.id+"/assignment",200,ad,"PATCH",{sellerId:null});
  assert.deepEqual(await req(distribution,200,ad,"POST",{firmId:firm,limit:2}),{assigned:0,available:2});
  const {rows:[original]}=await pg.query("SELECT seller_id FROM commercial_leads WHERE id=$1",[lead.id]);
  assert.equal(original.seller_id,b);
  await req(seller+"/presence",204,distributor,"DELETE");
  await req(seller+"/presence",204,tb,"DELETE");
  assert.deepEqual(await req(distribution,200,ad,"POST",{firmId:firm,limit:2}),{assigned:0,available:0});
});
