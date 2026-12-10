import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { once } from "node:events";
import { test } from "node:test";
import { Payment, User } from "mercadopago";
import {
  certificateTestCheckoutUrl, getCertificateTestSeller, verifyCertificateWebhook,
} from "../src/services/certificate-mercadopago-sandbox.js";

test("test seller identity is verified independently of the token prefix", async t => {
  const config = { NODE_ENV: "test", CERTIFICATE_SALES_MP_TEST_SELLER_ID: "321" };
  let account = { id: 321, site_id: "MLB", tags: ["test_user"] };
  const identity = t.mock.method(User.prototype, "get", async () => account);
  for (const token of ["TEST-fixture", "APP_USR-fixture"]) {
    assert.equal((await getCertificateTestSeller({ ...config, CERTIFICATE_SALES_MP_TEST_ACCESS_TOKEN: token })).sellerId, "321");
  }
  const credential = { ...config, CERTIFICATE_SALES_MP_TEST_ACCESS_TOKEN: "APP_USR-fixture" };
  await assert.rejects(getCertificateTestSeller({ ...credential, NODE_ENV: "production" }), { name: "ServiceUnavailableError" });
  await assert.rejects(getCertificateTestSeller({ ...credential, CERTIFICATE_SALES_MP_TEST_SELLER_ID: undefined }), { name: "ServiceUnavailableError" });
  assert.equal(identity.mock.callCount(), 2);
  for (const profile of [
    { id: 321, site_id: "MLB", tags: ["normal"] },
    { id: 322, site_id: "MLB", tags: ["test_user"] },
    { id: 321, site_id: "MLA", tags: ["test_user"] },
  ]) {
    account = profile;
    await assert.rejects(getCertificateTestSeller(credential), { name: "ServiceUnavailableError" });
  }
});

test("checkout accepts only documented Brazilian Mercado Pago destinations", () => {
  const init_point = "https://www.mercadopago.com.br/checkout/v1/redirect?pref_id=example";
  const sandbox_init_point = "https://sandbox.mercadopago.com.br/checkout/pay?pref_id=example";
  assert.equal(certificateTestCheckoutUrl({ init_point }), init_point);
  assert.equal(certificateTestCheckoutUrl({ init_point, sandbox_init_point }), sandbox_init_point);
  assert.equal(certificateTestCheckoutUrl({ sandbox_init_point: "https://sandbox.mercadopago.com/mlb/checkout/pay" }),
    "https://sandbox.mercadopago.com/mlb/checkout/pay");
  for (const url of [
    "http://www.mercadopago.com.br/checkout/v1/redirect",
    "https://www.mercadopago.com.br.fake.invalid/checkout/v1/redirect",
    "https://fake.invalid/checkout/v1/redirect",
    "https://www.mercadopago.com.br@fake.invalid/checkout/v1/redirect",
    "https://fixture@www.mercadopago.com.br/checkout/v1/redirect",
    "https://www.mercadopago.com.br:8443/checkout/v1/redirect",
    "https://www.mercadopago.com.br/other",
    "https://sandbox.mercadopago.com/mla/checkout/pay",
  ]) {
    assert.throws(() => certificateTestCheckoutUrl({ init_point: url, sandbox_init_point: url }), { name: "ServiceUnavailableError" });
  }
});

test("webhook checks the original signature and a 300-second window for seconds and milliseconds", () => {
  const now = 1796630400000;
  const input = { now, dataId: "12345", bodyId: 12345, requestId: "request-001", secret: "fixture" };
  const sign = (timestamp: number) => {
    const hash = createHmac("sha256", input.secret)
      .update(`id:${input.dataId};request-id:${input.requestId};ts:${timestamp};`).digest("hex");
    return `ts=${timestamp},v1=${hash}`;
  };
  for (const ts of [now, now / 1000, now - 300000, now / 1000 - 300]) {
    assert.doesNotThrow(() => verifyCertificateWebhook({ ...input, signature: sign(ts) }));
  }
  for (const ts of [now - 300001, now / 1000 - 301, now + 300001]) {
    assert.throws(() => verifyCertificateWebhook({ ...input, signature: sign(ts) }),
      { name: "UnauthorizedError", diagnosticCode: "timestamp_outside_tolerance" });
  }
  const signature = sign(now);
  for (const overrides of [
    { dataId: "12346", bodyId: 12346 },
    { bodyId: 12346 },
    { requestId: "request-002" },
    { requestId: undefined },
    { signature: signature.replace(String(now), String(now - 1)) },
    { signature: `${signature},ts=${now}` },
    { signature: `ts=${now},v1=${"0".repeat(64)}` },
  ]) {
    assert.throws(() => verifyCertificateWebhook({ ...input, signature, ...overrides }), { name: "UnauthorizedError" });
  }
});

test("webhook parser follows SDK field normalization while rejecting ambiguous v1 values", () => {
  const now = 1796630400000;
  const dataId = "12345";
  const requestId = "request-fixture";
  const secret = "parser-fixture";
  const hash = createHmac("sha256", secret).update(`id:${dataId};request-id:${requestId};ts:${now};`).digest("hex");
  const input = { now, dataId, requestId, secret };
  for (const signature of [
    `ts=${now},v1=${hash}`,
    ` ts = ${now} , v1 = ${hash} `,
    `TS=${now},V1=${hash}`,
    `extra=fixture,v1=${hash},ts=${now},v2=fixture`,
  ]) assert.doesNotThrow(() => verifyCertificateWebhook({ ...input, signature }));

  for (const [signature, diagnosticCode] of [
    [`ts=${now},v2=${hash}`, "v1_missing"],
    [`ts=${now},v1`, "v1_malformed"],
    [`ts=${now},v1 = `, "v1_malformed"],
    [`ts=${now},v1=${hash.slice(1)}`, "v1_malformed"],
    [`ts=${now},v1=${"z".repeat(64)}`, "v1_malformed"],
    [`ts=${now},v1=${hash}, V1 = ${hash}`, "v1_duplicate"],
    [`ts=${now},v1=,V1=${hash}`, "v1_duplicate"],
    [`ts=${now},v1=${hash},TS = ${now}`, "timestamp_invalid"],
  ]) {
    assert.throws(() => verifyCertificateWebhook({ ...input, signature }), { name: "UnauthorizedError", diagnosticCode });
  }
  assert.throws(() => verifyCertificateWebhook({
    ...input, secret: "different-fixture", signature: `ts=${now},v1=${hash}`,
  }), { name: "UnauthorizedError", diagnosticCode: "hmac_mismatch" });
});

test("webhook records sanitized and distinct diagnostics on the isolated HTTP route", async t => {
  const settings = {
    NODE_ENV: "test",
    DATABASE_URL: "postgres://fixture@127.0.0.1:1/fixture",
    ADMIN_DATABASE_URL: "postgres://fixture-admin@127.0.0.1:1/fixture",
    JWT_SECRET: "fixture-jwt",
    RLS_CONTEXT_SECRET: "fixture-rls-secret-0123456789abcdefghijk",
    GEMINI_API_KEY: "fixture-gemini",
    CERTIFICATE_SALES_MP_TEST_ACCESS_TOKEN: "APP_USR-test-fixture",
    CERTIFICATE_SALES_MP_TEST_SELLER_ID: "321",
    CERTIFICATE_SALES_MP_WEBHOOK_SECRET: "fixture-only-webhook-secret",
    CERTIFICATE_SALES_WEBHOOK_DIAGNOSTICS: "true",
  };
  for (const [key, value] of Object.entries(settings)) {
    const previous = process.env[key];
    process.env[key] = value;
    t.after(() => { if (previous === undefined) delete process.env[key]; else process.env[key] = previous; });
  }
  t.mock.method(User.prototype, "get", async () => ({ id: 321, site_id: "MLB", tags: ["test_user"] }));
  const validPayment = { id: 12345, live_mode: false, collector_id: 321 };
  let payment: typeof validPayment | null = null;
  const lookup = t.mock.method(Payment.prototype, "get", async () => {
    if (!payment) throw new Error("private-provider-fixture");
    return payment;
  });
  const records: Record<string, unknown>[] = [];
  t.mock.method(console, "info", (line: string) => records.push(JSON.parse(line)));
  const { createApp } = await import("../src/app.js");
  const server = createApp().listen(0, "127.0.0.1");
  t.after(() => new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve())));
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const endpoint = `http://127.0.0.1:${address.port}/api/certificate-sales/webhooks/mercadopago`;
  const requestId = "fixture-private-request-id";
  const timestamp = Date.now();
  function sign(ts: number) {
    const hash = createHmac("sha256", settings.CERTIFICATE_SALES_MP_WEBHOOK_SECRET)
      .update(`id:12345;request-id:${requestId};ts:${ts};`).digest("hex");
    return `ts=${ts},v1=${hash}`;
  }
  const cases = [
    { name: "missing x-signature", code: "signature_missing", missingSignature: true },
    { name: "missing x-request-id", code: "request_id_missing", missingRequestId: true },
    { name: "missing query ID", code: "notification_id_invalid", missingQuery: true, status: 400 },
    { name: "divergent body ID", code: "notification_id_invalid", bodyId: "98765" },
    { name: "invalid timestamp", code: "timestamp_invalid", signature: sign(timestamp).replace(String(timestamp), "bad") },
    { name: "expired timestamp", code: "timestamp_outside_tolerance", signature: sign(timestamp - 301_000) },
    { name: "missing v1", code: "v1_missing", signature: `ts=${timestamp}` },
    { name: "malformed v1", code: "v1_malformed", signature: `ts=${timestamp},V1 = invalid` },
    { name: "duplicate v1", code: "v1_duplicate", signature: `${sign(timestamp)},V1 = ` },
    { name: "HMAC mismatch", code: "hmac_mismatch", signature: `ts=${timestamp},v1=${"0".repeat(64)}` },
    { name: "provider lookup fails", code: "payment_lookup_failed", verifiedSignature: true, status: 503 },
    { name: "provider ID differs", code: "payment_id_mismatch", verifiedSignature: true, payment: { ...validPayment, id: 98765 } },
    { name: "provider reports live mode", code: "payment_live_mode_mismatch", verifiedSignature: true, payment: { ...validPayment, live_mode: true } },
    { name: "provider seller differs", code: "payment_seller_mismatch", verifiedSignature: true, payment: { ...validPayment, collector_id: 999 } },
  ];
  for (const scenario of cases) {
    await t.test(scenario.name, async () => {
      payment = scenario.payment ?? null;
      const initialCalls = lookup.mock.callCount();
      const headers = new Headers({ "content-type": "application/json" });
      if (!scenario.missingSignature) headers.set("x-signature", scenario.signature ?? sign(timestamp));
      if (!scenario.missingRequestId) headers.set("x-request-id", requestId);
      const count = records.length;
      const response = await fetch(endpoint + (scenario.missingQuery ? "" : "?data.id=12345"), {
        method: "POST", headers, body: JSON.stringify({ data: { id: scenario.bodyId ?? "12345" }, name: "fixture-private-body" }),
      });
      assert.equal(response.status, scenario.status ?? 401);
      const json = await response.json();
      if (response.status === 401) assert.deepEqual(json, { error: "Notificação inválida." });
      assert.equal(records.length, count + 1);
      assert.deepEqual(records.at(-1), {
        codigo: scenario.code, horario: records.at(-1)?.horario, statusHttp: response.status,
        duracaoMs: records.at(-1)?.duracaoMs, assinaturaPresente: !scenario.missingSignature,
        requestIdPresente: !scenario.missingRequestId, idQueryValido: !scenario.missingQuery,
        idCorpoPresente: true, idsCoincidem: !scenario.missingQuery && !scenario.bodyId,
        assinaturaValida: Boolean(scenario.verifiedSignature),
      });
      assert.match(String(records.at(-1)?.horario), /^\d{4}-\d\d-\d\dT/);
      assert.ok(Number(records.at(-1)?.duracaoMs) >= 0);
      assert.equal(lookup.mock.callCount() - initialCalls, scenario.verifiedSignature ? 1 : 0);
    });
  }
  await t.test("logging is disabled by default", async () => {
    const count = records.length;
    delete process.env.CERTIFICATE_SALES_WEBHOOK_DIAGNOSTICS;
    const response = await fetch(endpoint + "?data.id=12345", { method: "POST" });
    assert.equal(response.status, 401);
    await response.json();
    assert.equal(records.length, count);
  });
});
