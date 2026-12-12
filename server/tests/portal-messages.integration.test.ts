import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import test from "node:test";
import jwt from "jsonwebtoken";
import pg from "pg";

const fixtureUrl = process.env.PORTAL_INTEGRATION_DATABASE_URL;

test("portal valida conversas e leitura por cliente, escritório e perfil", { skip: !fixtureUrl }, async (t) => {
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
  assert.equal((await db.query(
    "SELECT id FROM schema_migrations WHERE filename='032_portal_message_reply_and_read_access.sql'",
  )).rowCount, 1);
  const { createApp } = await import("../src/app.js");
  const { closePool } = await import("../src/db/pool.js");
  const { withTenantContext } = await import("../src/db/withTenantContext.js");
  const server = createApp().listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await closePool();
  });
  const address = server.address();
  assert.ok(address && typeof address !== "string");

  async function insertedId(sql: string, args: unknown[]): Promise<string> {
    const { rows: [row] } = await db.query(sql, args);
    return row.id;
  }
  const key = randomUUID();
  const officeA = await insertedId("INSERT INTO firms (name,cnpj,email) VALUES ($1,$2,$3) RETURNING id",
    ["Escritório A fixture", "00000000003401", "a-" + key + "@example.test"]);
  const officeB = await insertedId("INSERT INTO firms (name,cnpj,email) VALUES ($1,$2,$3) RETURNING id",
    ["Escritório B fixture", "00000000003402", "b-" + key + "@example.test"]);
  async function createClient(firmId: string, cnpj: string) {
    const company = await insertedId(
      "INSERT INTO companies (firm_id,razao_social,nome_fantasia,cnpj,cnae,regime,responsavel,data_abertura) VALUES ($1,'Fixture','Fixture',$2,'6920601','simples_nacional','Fixture',CURRENT_DATE) RETURNING id",
      [firmId, cnpj],
    );
    const client = await insertedId(
      "INSERT INTO clients (firm_id,company_id,nome,tipo,documento) VALUES ($1,$2,'Fixture','pessoa_juridica',$3) RETURNING id",
      [firmId, company, cnpj],
    );
    return { company, client };
  }
  const a = await createClient(officeA, "00000000003403");
  const a2 = await createClient(officeA, "00000000003404");
  const b = await createClient(officeB, "00000000003405");

  async function actor(firmId: string, role: string, company?: string) {
    const userId = await insertedId(
      "INSERT INTO users (firm_id,role,status,full_name,email,password_hash) VALUES ($1,$2,'active','Fixture',$3,'fixture') RETURNING id",
      [firmId, role, role + "-" + randomUUID() + "@example.test"],
    );
    if (company) {
      await db.query("INSERT INTO user_company_access (user_id,company_id,can_manage) VALUES ($1,$2,$3)", [
        userId, company, role === "company_manager",
      ]);
    }
    return { userId, role, firmId };
  }
  const owner = await actor(officeA, "firm_owner");
  const accountant = await actor(officeA, "accountant", a.company);
  const manager = await actor(officeA, "company_manager", a.company);
  const user = await actor(officeA, "company_user", a.company);

  async function request(path: string, context: typeof owner, expected: number, method = "GET", body?: object) {
    const token = jwt.sign({
      sub: context.userId, role: context.role, firmId: context.firmId, sessionVersion: 0,
    }, process.env.JWT_SECRET!);
    const response = await fetch("http://127.0.0.1:" + address.port + "/api/portal/messages" + path, {
      method,
      headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" },
      body: body && JSON.stringify(body),
    });
    const json = await response.json();
    assert.equal(response.status, expected, path + " " + JSON.stringify(json.error));
    return json;
  }
  async function original(clientId: string, sender = "cliente", status = "enviada") {
    return insertedId(
      "INSERT INTO portal_messages (client_id,assunto,corpo,remetente,status) VALUES ($1,'Original','Histórico',$2,$3) RETURNING id",
      [clientId, sender, status],
    );
  }
  const same = await original(a.client);
  const sameFirm = await original(a2.client);
  const foreign = await original(b.client);

  await t.test("mesmo cliente aceita resposta e mantém o vínculo no histórico", async () => {
    const { message } = await request("", owner, 201, "POST", {
      clientId: a.client, assunto: "Resposta", corpo: "Histórico", remetente: "escritorio", respostaId: same,
    });
    assert.equal(message.resposta_id, same);
    const { messages } = await request("/" + a.client, user, 200);
    assert.ok(messages.some((item: { id: string; resposta_id: string }) =>
      item.id === message.id && item.resposta_id === same));
    await request("", manager, 201, "POST", {
      clientId: a.client, assunto: "Resposta", corpo: "Histórico", remetente: "cliente", respostaId: message.id,
    });
  });

  await t.test("outra empresa, outro escritório e mensagem inexistente são recusados", async () => {
    for (const respostaId of [sameFirm, foreign, randomUUID()]) {
      await request("", owner, 404, "POST", {
        clientId: a.client, assunto: "Resposta", corpo: "Fixture", remetente: "escritorio", respostaId,
      });
    }
    for (const client of [a2.client, b.client]) {
      const { messages } = await request("/" + client, user, 200);
      assert.deepEqual(messages, []);
      await request("", user, 404, "POST", {
        clientId: client, assunto: "Fora do escopo", corpo: "Fixture", remetente: "cliente",
      });
      assert.equal((await withTenantContext(user, (connection) =>
        connection.query("SELECT id FROM portal_messages WHERE client_id=$1", [client]))).rowCount, 0);
    }
    await request("", user, 403, "POST", {
      clientId: a.client, assunto: "Remetente inválido", corpo: "Fixture", remetente: "escritorio",
    });
  });

  await t.test("chave estrangeira rejeita vínculo cruzado também no SQL tenant", async () => {
    for (const reply of [sameFirm, foreign]) {
      await assert.rejects(withTenantContext(owner, (connection) => connection.query(
        "INSERT INTO portal_messages (client_id,assunto,corpo,remetente,sender_user_id,resposta_id) VALUES ($1,'Fixture','Fixture','escritorio',$2,$3)",
        [a.client, owner.userId, reply],
      )), { code: "23503", constraint: "fk_portal_messages_reply_client" });
    }
  });

  await t.test("os quatro papéis marcam mensagens recebidas no próprio escopo", async () => {
    for (const context of [owner, accountant, manager, user]) {
      const incoming = await original(a.client, context === owner || context === accountant ? "cliente" : "escritorio");
      const path = "/" + incoming + "/status";
      assert.equal((await request(path, context, 200, "PATCH", { status: "lida" })).message.status, "lida");
      assert.equal((await request(path, context, 200, "PATCH", { status: "lida" })).message.status, "lida");
      const { rows: [message] } = await db.query("SELECT corpo,client_id FROM portal_messages WHERE id=$1", [incoming]);
      assert.deepEqual(message, { corpo: "Histórico", client_id: a.client });
    }
  });

  await t.test("status não muda fora do escopo, na mensagem enviada ou após resposta", async () => {
    const outgoing = await original(a.client, "cliente");
    const answered = await original(a.client, "cliente", "respondida");
    for (const [context, id] of [[owner, foreign], [accountant, sameFirm], [user, sameFirm], [user, outgoing], [owner, answered]] as const) {
      await request("/" + id + "/status", context, 404, "PATCH", { status: "lida" });
    }
    await request("/" + same + "/status", owner, 400, "PATCH", { status: "respondida" });
    await assert.rejects(withTenantContext(owner, (connection) => connection.query(
      "UPDATE portal_messages SET status='respondida' WHERE id=$1", [same],
    )), { code: "42501" });
    await assert.rejects(withTenantContext(owner, (connection) => connection.query(
      "UPDATE portal_messages SET status='lida',corpo='editado' WHERE id=$1", [same],
    )), { code: "42501" });
    assert.equal((await withTenantContext(user, (connection) => connection.query(
      "UPDATE portal_messages SET status='lida' WHERE id=$1", [sameFirm],
    ))).rowCount, 0);
  });

  await t.test("excluir original em fixture mantém a resposta sem o vínculo", async () => {
    const parent = await original(a.client);
    const { message } = await request("", owner, 201, "POST", {
      clientId: a.client, assunto: "Resposta", corpo: "Preservado", remetente: "escritorio", respostaId: parent,
    });
    await db.query("BEGIN");
    try {
      await db.query("DELETE FROM portal_messages WHERE id=$1", [parent]);
      const { rows: [reply] } = await db.query("SELECT resposta_id,corpo FROM portal_messages WHERE id=$1", [message.id]);
      assert.deepEqual(reply, { resposta_id: null, corpo: "Preservado" });
    } finally {
      await db.query("ROLLBACK");
    }
  });
});
