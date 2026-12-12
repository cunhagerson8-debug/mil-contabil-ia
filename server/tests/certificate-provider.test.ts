import assert from "node:assert/strict";
import test from "node:test";
import { createCertificateProviderClient } from "../src/services/certificate-provider.client.js";

const options = {
  baseUrl: new URL("http://127.0.0.1:10000"),
  arUrl: new URL("https://ar.example.test"),
  callbackUrl: new URL("https://mil.example.test/cancel"),
  callbackResponseUrl: new URL("https://mil.example.test/return"),
  timeoutMs: 1000,
};

test("solicitação envia o contrato documentado e devolve identificador e checkout", async () => {
  const applicant = {
    document: "00000000000000", name: "Teste", email: "user@example.test",
    cellphone: "00000000000", zipCode: "00000000", address: "Rua Teste", number: "1",
    neighborhood: "Bairro", city: "Cidade", state: "SP",
  };
  const result = { status: "success", utmId: "ref", redirectTo: "https://ar.example.test/checkout" };
  const client = createCertificateProviderClient(options, async (input, init) => {
    assert.equal(String(input), "http://127.0.0.1:10000/request-certificate");
    assert.equal(init?.method, "POST");
    assert.equal(init?.redirect, "error");
    assert.deepEqual(JSON.parse(String(init?.body)), {
      url: options.arUrl.href,
      callBackUrl: options.callbackUrl.href,
      callBackResponseUrl: options.callbackResponseUrl.href,
      utm: { createId: true },
      sku: 123,
      user: applicant,
    });
    return Response.json(result);
  });
  assert.deepEqual(await client.requestCertificate(123, applicant), result);
});

test("consulta preserva ausência de pedido e codifica o identificador", async () => {
  const client = createCertificateProviderClient(options, async (input, init) => {
    assert.equal(init?.method, "GET");
    const url = new URL(String(input));
    assert.equal(url.pathname, "/check-request-certificate");
    assert.equal(url.searchParams.get("utmId"), "ref&target=outro");
    assert.deepEqual(url.searchParams.getAll("target"), ["check-avaiable"]);
    return Response.json({ order: [], protocols: [], protocolMessage: "pendente" });
  });
  assert.deepEqual(await client.checkRequest("ref&target=outro"), {
    order: null, protocols: [], protocolMessage: "pendente",
  });
});

test("consulta normaliza situação e mantém credenciais do protocolo fora do resultado", async () => {
  const client = createCertificateProviderClient(options, async () => Response.json({
    order: { code: 1, status: 1 },
    protocols: [{ code: 2, situation: 3, canIssue: true, username: "privado" }],
  }));
  assert.deepEqual((await client.checkRequest("ref")).protocols, [
    { code: 2, situation: "3", canIssue: true },
  ]);
});

test("erros do transporte e do fornecedor são sanitizados, sem repetição automática", async () => {
  for (const send of [
    async () => Response.json({ secret: "privado" }, { status: 403 }),
    async () => Response.json({ invalid: "privado" }),
    async () => { throw new Error("privado"); },
  ]) {
    let attempts = 0;
    const client = createCertificateProviderClient(options, async () => {
      attempts++;
      return send();
    });
    await assert.rejects(client.checkRequest("ref"), {
      name: "ServiceUnavailableError",
      message: "Não foi possível confirmar a resposta da certificadora.",
    });
    assert.equal(attempts, 1);
  }
});
