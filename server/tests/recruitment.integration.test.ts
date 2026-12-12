import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { test } from "node:test";
import jwt from "jsonwebtoken";
import { Client } from "pg";

const port = process.env.RECRUITMENT_TEST_PORT;
test("recruitment on a fresh, migrated fixture", { skip: !port }, async t => {
  assert.match(port!, /^\d{1,5}$/);
  const target="127.0.0.1:"+port+"/mil_recruitment_fixture";
  const pg=new Client({connectionString:"postgresql://postgres@"+target});
  await pg.connect();
  t.after(()=>pg.end());
  assert.equal((await pg.query("SELECT current_database()")).rows[0].current_database, "mil_recruitment_fixture");
  assert.equal((await pg.query("SELECT id FROM users LIMIT 1")).rowCount, 0);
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
  process.env.NODE_ENV="test";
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
    if(expect===204||expect===202)return null;
    return path.includes(".csv")?res.text():res.json();
  }

  const mine="/api/seller/recruitment", review="/api/admin/recruitment", apply="/api/public/recruitment";
  const first=(await req(seller+"/teams",201,ta,"POST",{name:"Equipe Solar"})).team;
  await req(mine,409,ta,"POST",{rotate:false});
  await req(admin+"/teams/"+first.id,204,ad,"PATCH",{status:"approved"});
  await req(seller+"/teams/"+first.id+"/members",204,ta,"POST",{email:"central-b-seller@example.invalid"});
  const member=admin+"/teams/"+first.id+"/members/"+b;
  await req(member,204,ad,"PATCH",{status:"active"});
  const data={fullName:"Pessoa fictícia",email:"fixture@example.invalid",whatsapp:"11990000001",consent:true};
  const issue=(auth:string,rotate=false)=>req(mine,200,auth,"POST",{rotate});
  const code=(await issue(tb)).code;
  const input={...data,code};
  await t.test("leader and member links are distinct, stable and revocable",async()=>{
    assert.equal(code.length,43);
    assert.equal((await issue(tb)).code===code,true);
    assert.equal((await issue(ta)).code!==code,true);
    await req(apply+"/check",204,undefined,"POST",{code});
    await req(apply,400,undefined,"POST",{...input,firmId:otherFirm});
    await req(apply,400,undefined,"POST",{...input,consent:false});
    await req(apply,404,undefined,"POST",{...input,code:"x".repeat(43)});
  });
  const send=(body:unknown)=>req(apply,202,undefined,"POST",body);
  const queue=async()=> (await req(review,200,ad)).applications;
  await t.test("concurrent duplicates give a neutral response and never create a user",async()=>{
    await Promise.all([send(input),send(input)]);
    await send({...input,email:data.email.toUpperCase(),whatsapp:"11990000002"});
    await send({...input,email:"alias@example.invalid"});
    assert.equal((await queue()).length,1);
    assert.equal((await pg.query("SELECT 1 FROM users WHERE email=$1",[data.email])).rowCount,0);
    await req(review,403,tb);
  });
  const id=(await queue())[0].id;
  await t.test("RLS isolates the recruiter from peers, other offices and private fields",async()=>{
    const rows=(await req(mine,200,tb)).applications;
    assert.equal(rows.length,1);
    assert.deepEqual(Object.keys(rows[0]).sort(),["consented_at","decided_at","id","status"]);
    for(const auth of [ta,tc,td]) assert.equal((await req(mine,200,auth)).applications.length,0);
    const ctx={userId:b,firmId:firm,role:"commercial_seller" as const};
    await assert.rejects(withTenantContext(ctx,client=>client.query("SELECT email FROM commercial_applications")), {code:"42501"});
    await assert.rejects(withTenantContext(ctx,client=>client.query("SELECT code FROM commercial_recruitment_links")), {code:"42501"});
    await req(review+"/"+id,403,tb,"PATCH",{status:"approved"});
  });
  const decide=(key:string,status:string,expected=200)=>req(review+"/"+key,expected,ad,"PATCH",{status});
  await t.test("approval creates exactly one invited account and preserves the member as recruiter",async()=>{
    const approved=await decide(id,"approved");
    await decide(id,"rejected",409);
    const row=(await pg.query(`SELECT a.recruiter_id,m.team_id,u.firm_id,u.status FROM commercial_applications a
      JOIN users u ON u.id=a.seller_id JOIN commercial_team_members m ON m.seller_id=u.id
      WHERE a.id=$1 AND m.status='active'`,[id])).rows[0];
    assert.deepEqual(row,{recruiter_id:b,team_id:first.id,firm_id:firm,status:"invited"});
    const password=randomUUID();
    await req("/api/auth/invitations/accept",200,undefined,"POST",{token:approved.invitation.token,password});
    assert.equal((await pg.query("SELECT status FROM users WHERE email=$1",[data.email])).rows[0].status,"active");
    assert.equal((await queue())[0].movements[0].action,"member_active");
  });
  await t.test("suspension blocks submission and approval, rejection creates no account",async()=>{
    const second={...input,email:"next@example.invalid",whatsapp:"11990000003"};
    await send(second);
    const pending=(await queue())[0].id;
    await pg.query("UPDATE users SET password_hash='fixture' WHERE id=$1",[b]);
    const access="/api/admin/sellers/"+b+"/access";
    await req(access,200,ad,"PATCH",{enabled:false});
    await req(apply,404,undefined,"POST",second);
    await decide(pending,"approved",409);
    await decide(pending,"rejected");
    assert.equal((await pg.query("SELECT 1 FROM users WHERE email=$1",[second.email])).rowCount,0);
    await req(access,200,ad,"PATCH",{enabled:true});
    await req(apply+"/check",404,undefined,"POST",{code});
  });
  await t.test("rotation and membership changes invalidate stale links",async()=>{
    const before=await issue(ta);
    await issue(ta,true);
    await req(apply+"/check",404,undefined,"POST",{code:before.code});
    const reactivated=jwt.sign({sub:b,firmId:firm,sessionId:randomUUID(),sessionVersion:2,role:"commercial_seller"},process.env.JWT_SECRET!);
    const renewed=await issue(reactivated);
    await send({...data,code:renewed.code,email:"moved@example.invalid",whatsapp:"11990000004"});
    const pending=(await queue())[0].id;
    await req(member,204,ad,"PATCH",{status:"blocked"});
    await req(apply+"/check",404,undefined,"POST",{code:renewed.code});
    const second=(await req(seller+"/teams",201,td,"POST",{name:"Equipe Norte"})).team;
    await req(admin+"/teams/"+second.id,204,ad,"PATCH",{status:"approved"});
    await req(member+"/transfer",204,ad,"POST",{teamId:second.id});
    await decide(pending,"approved",409);
    assert.equal((await issue(reactivated)).team,"Equipe Norte");
    await req(apply+"/check",404,undefined,"POST",{code:renewed.code});
  });
});
