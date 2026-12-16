import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createServer } from "node:http";
import { createInterface } from "node:readline";
import test from "node:test";
import { stripVTControlCharacters } from "node:util";

test("proxy preserva autenticação, webhook, status da API e healthcheck", { timeout: 15000 }, async (t) => {
  const api = createServer(async (req, res) => {
    res.setHeader("Content-Type", "application/json");

    if (req.url === "/health") {
      res.end(JSON.stringify({ ok: true }));
      return;
    }

    if (req.url === "/api/company-billing/webhooks/mercadopago?data.id=123&type=payment") {
      let data = "";
      for await (const chunk of req) data += String(chunk);

      res.end(JSON.stringify({
        method: req.method,
        signature: req.headers["x-signature"],
        requestId: req.headers["x-request-id"],
        payload: data,
      }));
      return;
    }

    if (req.url === "/api/public/certificate-sales/catalog") {
      res.statusCode = 404;
      res.end(JSON.stringify({
        error: `Rota não encontrada: ${req.method} ${req.url}`,
      }));
      return;
    }

    res.statusCode = req.url === "/api/auth/me" ? 401 : 404;
    res.end(JSON.stringify({
      authorization: req.headers.authorization,
    }));
  }).listen(0, "127.0.0.1");

  await once(api, "listening");
  t.after(() => {
    api.closeAllConnections();
    api.close();
  });

  const address = api.address();
  assert.ok(address && typeof address !== "string");

  const front = spawn(process.execPath, ["scripts/serve-frontend.mjs"], {
    env: {
      ...process.env,
      PORT: "0",
      FORCE_COLOR: "1",
      API_PROXY_TARGET: "http://127.0.0.1:" + address.port,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });

  t.after(() => {
    front.kill();
  });

  const lines = createInterface({ input: front.stdout });
  t.after(() => lines.close());

  let port = NaN;
  for await (const line of lines) {
    const match = stripVTControlCharacters(line).trim().match(/^Frontend MIL ouvindo na porta\s+(\d+)$/);
    if (!match) continue;
    port = Number(match[1]);
    break;
  }
  assert.ok(Number.isInteger(port) && port >= 1 && port <= 65535, "Frontend sem porta v\u00e1lida");

  const origin = "http://127.0.0.1:" + port;

  const health = await fetch(origin + "/health");
  assert.deepEqual(await health.json(), { ok: true });

  const unknownPage = await fetch(origin + "/pagina-inexistente", {
    headers: { Accept: "text/html" },
  });
  assert.equal(unknownPage.status, 404);

  const auth = await fetch(origin + "/api/auth/me", {
    headers: { Authorization: "Bearer fixture" },
  });
  assert.equal(auth.status, 401);
  assert.deepEqual(await auth.json(), {
    authorization: "Bearer fixture",
  });

  const payload = '{"id":"fixture"}';

  const webhook = await fetch(
    origin + "/api/company-billing/webhooks/mercadopago?data.id=123&type=payment",
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-signature": "fixture",
        "x-request-id": "req-fixture",
      },
      body: payload,
    },
  );

  assert.equal(webhook.status, 200);
  assert.deepEqual(await webhook.json(), {
    method: "POST",
    signature: "fixture",
    requestId: "req-fixture",
    payload,
  });

  const missing = await fetch(origin + "/api/ausente", {
    headers: { Accept: "text/html" },
  });

  assert.equal(missing.status, 404);
  assert.match(
    missing.headers.get("content-type") ?? "",
    /application\/json/,
  );

  const legacyCatalog = await fetch(
    origin + "/api/public/certificate-sales/catalog",
  );

  assert.equal(legacyCatalog.status, 404);
  assert.deepEqual(await legacyCatalog.json(), {
    error: "Rota não encontrada: GET /api/public/certificate-sales/catalog",
  });
});
