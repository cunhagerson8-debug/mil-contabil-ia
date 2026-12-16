import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import test from "node:test";
import jwt from "jsonwebtoken";
import { Client } from "pg";

// Somente em um clone vazio com as migrations e as identidades de teste.
// Para o navegador, compile o frontend e disponibilize playwright-core e INVITE_TEST_BROWSER.
const port = process.env.INVITE_ISOLATED_TEST_PORT;
test("convites: falha, reenvio, isolamento e ativação", { skip: !port }, async t => {
  assert.match(port!, /^\d{1,5}$/);
  const target = "127.0.0.1:" + port + "/mil_comercial_fixture";
  const db = new Client({ connectionString: "postgresql://postgres@" + target });
  await db.connect();
  t.after(() => db.end());
  assert.equal((await db.query("SELECT current_database()")).rows[0].current_database, "mil_comercial_fixture");
  assert.equal((await db.query("SELECT 1 FROM users LIMIT 1")).rowCount, 0);
  const server = createServer();
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => { server.closeAllConnections(); server.close(); });
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const origin = "http://127.0.0.1:" + address.port;
  Object.assign(process.env, {
    DATABASE_URL: "postgresql://mil_app_login@" + target,
    ADMIN_DATABASE_URL: "postgresql://mil_platform_login@" + target,
    NODE_ENV: "test", JWT_SECRET: randomUUID(), GEMINI_API_KEY: "unused",
    RESEND_API_KEY: "offline-fixture", INVITE_APP_URL: origin,
  });
  const { createApp } = await import("../src/app.js");
  const { closePool } = await import("../src/db/pool.js");
  t.after(closePool);
  server.on("request", createApp());

  const links: URL[] = [];
  let reject = true;
  const localFetch = globalThis.fetch;
  t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    assert.ok(url === "https://api.resend.com/emails");
    const body = JSON.parse(String(init.body));
    assert.ok(body.to.length === 1 && body.to[0].endsWith("@example.invalid"));
    const link = new URL(/href="([^"]+)"/.exec(body.html)![1]);
    assert.ok(link.origin === origin && !link.search && link.hash.startsWith("#/convite?token="));
    assert.ok(body.text.includes(link.href));
    links.push(link);
    return new Response("{}", { status: reject ? 403 : 200 });
  });
  async function request(path: string, expected: number, auth?: string, body?: object) {
    const res = await localFetch(origin + "/api/" + path, {
      method: body ? "POST" : "GET",
      headers: { "Content-Type": "application/json", ...(auth ? { Authorization: "Bearer " + auth } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
    assert.equal(res.status, expected, path.split("/")[0]);
    const result = await res.json();
    if (path.startsWith("users")) assert.ok(!/token|password|hash/i.test(JSON.stringify(result)));
    return result;
  }
  const register = async (cnpj: string) => {
    const email = randomUUID() + "@example.invalid";
    const password = randomUUID();
    const session = await request("auth/register", 201, undefined, {
      firm: { name: "Escritório teste", email, cnpj }, admin: { fullName: "Responsável", email, password },
    });
    return { email, password, ...session };
  };
  const owner = await register("00000000000091");
  const other = await register("00000000000092");
  const adminId = randomUUID();
  await db.query("INSERT INTO users(id,role,status,full_name,email,auth_provider) VALUES($1,'platform_admin','active','Teste','director@example.invalid','fixture')", [adminId]);
  const admin = jwt.sign({ sub: adminId, firmId: null, role: "platform_admin", sessionVersion: 0 }, process.env.JWT_SECRET!);
  const invite = { email: "staff@example.invalid", fullName: "Equipe teste", role: "accountant" };
  const pending = "users/invitations/pending";
  const resend = (id: string) => "users/invitations/" + id + "/resend";
  const getToken = (i: number) => new URLSearchParams(links[i].hash.split("?")[1]).get("token")!;
  const result = await request("users/invite", 201, owner.token, invite);
  assert.equal(result.emailSent, false);
  await request("users/invite", 409, owner.token, invite);
  assert.equal(links.length, 1);
  assert.equal((await request(pending, 200, other.token)).users.length, 0);
  const version = (await request(pending, 200, owner.token)).users[0].invitationId;
  assert.ok(version);
  await request(resend(version), 409, other.token, {});
  await request("users/invite", 403, owner.token, { ...invite, role: "firm_owner" });
  await request(resend(version), 400, owner.token, { email: other.email });
  assert.equal((await request(pending, 200, admin)).users[0].invitationId, version);
  const retry = await request(resend(version), 200, admin, {});
  assert.equal(retry.emailSent, false);
  await request(resend(version), 409, admin, {});
  const next = (await request(pending, 200, owner.token)).users[0].invitationId;
  reject = false;
  const race = await Promise.all([owner.token, admin].map(token => localFetch(origin + "/api/" + resend(next), {
    method: "POST", headers: { Authorization: "Bearer " + token },
  })));
  assert.deepEqual(race.map(r => r.status).sort(), [200, 409]);
  assert.equal((await race.find(r => r.ok)!.json()).emailSent, true);
  assert.equal(links.length, 3);
  const current = (await request(pending, 200, admin)).users[0].invitationId;
  for (const i of [0, 1]) await request("auth/invitations/validate", 400, undefined, { token: getToken(i) });
  const password = randomUUID();
  const accept = { token: getToken(2), password };
  await request("auth/invitations/accept", 200, undefined, accept);
  await request("auth/invitations/accept", 400, undefined, accept);
  await request(resend(current), 409, owner.token, {});
  const staff = await request("auth/login", 200, undefined, { email: invite.email, password });
  await request(pending, 403, staff.token);
  await request(resend(current), 403, staff.token, {});
  assert.equal((await request(pending, 200, owner.token)).users.length, 0);
  assert.equal(links.length, 3);

  if (process.env.INVITE_TEST_BROWSER) await t.test("navegador: aviso de falha, reenvio e primeiro login", async () => {
    const { chromium } = createRequire(import.meta.url)("playwright-core");
    const browser = await chromium.launch({
      executablePath: process.env.INVITE_TEST_BROWSER, headless: true,
      env: Object.fromEntries(Object.entries(process.env).filter(([k]) =>
        /^(systemroot|windir|temp|tmp|userprofile|appdata|localappdata|path)$/i.test(k))),
      args: ["--disable-background-networking", "--disable-sync", "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1"],
    });
    try {
      const page = await browser.newPage();
      page.setDefaultTimeout(8000);
      await page.route("**/*", (route: any) => route.request().url().startsWith(origin + "/") ? route.continue() : route.abort());
      async function login(email: string, password: string) {
        await page.locator('input[type=email]').fill(email);
        await page.locator('input[type=password]').fill(password);
        await page.locator('button[type=submit]').click();
        await page.getByText("Dashboard", { exact: true }).first().waitFor();
      }
      await page.goto(origin + "/#entrar");
      await login(owner.email, owner.password);
      await page.getByText("Usuários", { exact: true }).first().click();
      await page.getByRole("button", { name: "Convidar Usuário" }).click();
      await page.getByPlaceholder("Nome do convidado").fill("Teste Navegador");
      const address = "ui@example.invalid";
      await page.getByPlaceholder("email@empresa.com.br").fill(address);
      reject = true;
      await page.getByRole("button", { name: "Enviar convite", exact: true }).click();
      await page.getByRole("alert").filter({ hasText: "Cadastro criado. Falha no envio" }).waitFor();
      await page.getByText("Teste Navegador", { exact: true }).first().click();
      page.once("dialog", (dialog: any) => dialog.accept());
      reject = false;
      await page.getByRole("button", { name: "Reenviar convite" }).click();
      await page.getByRole("status").filter({ hasText: "aceitou o convite" }).waitFor();
      assert.equal(links.length, 5);
      await page.evaluate(() => sessionStorage.clear());
      await page.goto("about:blank");
      assert.ok(links[4].origin === origin);
      await page.goto(links[4].href).catch(() => { throw new Error("Falha ao abrir o convite local."); });
      const fields = page.locator('input[type=password]');
      const newPassword = randomUUID();
      await fields.nth(0).fill(newPassword);
      await fields.nth(1).fill(newPassword);
      assert.ok(!page.url().includes(getToken(4)));
      await page.locator('button[type=submit]').click();
      await login(address, newPassword);
      await request("auth/invitations/validate", 400, undefined, { token: getToken(4) });
    } finally {
      await browser.close();
    }
  });
});
