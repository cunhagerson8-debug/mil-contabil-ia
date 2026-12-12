import { test } from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { sendMilaMessage } from "../../services/publicMilaApi.js";

process.env.DATABASE_URL = "postgres://test:test@localhost:5432/test";
process.env.ADMIN_DATABASE_URL = "postgres://admin-test:admin-test@localhost:5432/test";
process.env.JWT_SECRET = "test-jwt-secret";
process.env.RLS_CONTEXT_SECRET = "test-rls-context-secret-0123456789abcdef";
process.env.GEMINI_API_KEY = "test-gemini-key-not-used";

const { createMilaService, milaService } = await import("../src/services/mila.service.js");
const { createApp } = await import("../src/app.js");

async function captureFailureMetadata(error: unknown): Promise<Record<string, unknown>> {
  const originalError = console.error;
  const logs: unknown[][] = [];
  console.error = (...args: unknown[]) => { logs.push(args); };
  try {
    const service = createMilaService(async () => { throw error; });
    await assert.rejects(
      service.chat({ message: "Oi" }),
      (caught: unknown) => caught instanceof Error
        && caught.name === "ServiceUnavailableError"
        && caught.message === "A Mila está indisponível neste momento. Tente novamente mais tarde.",
    );
  } finally {
    console.error = originalError;
  }

  assert.equal(logs.length, 1);
  assert.equal(logs[0][0], "[mila] Falha ao gerar resposta");
  assert.ok(logs[0][1] && typeof logs[0][1] === "object");
  return logs[0][1] as Record<string, unknown>;
}

test("Mila service forwards bounded session context to its generator", async () => {
  let received: { message: string; historyLength: number } | undefined;
  const service = createMilaService(async (message, history) => {
    received = { message, historyLength: history.length };
    return "Olá! Posso ajudar com informações gerais.";
  });

  const response = await service.chat({
    message: " Conhecer os planos ",
    history: [{ role: "assistant", content: "Olá!" }],
  });

  assert.equal(response, "Olá! Posso ajudar com informações gerais.");
  assert.deepEqual(received, { message: "Conhecer os planos", historyLength: 1 });
});

for (const product of ["e-CPF", "e-CNPJ"] as const) {
  test(`Mila keeps the ${product} sales policy across a simulated conversation`, async (t) => {
    const replies = [
      `O ${product} custa R$ 150,00. Para que você precisa do certificado?`,
      `O preço anunciado do ${product} é R$ 150,00. Modelo, validade, documentação e emissão dependem das condições da certificadora.`,
      "Você pode registrar o interesse pelo formulário de contato nesta conversa, com seu consentimento. Evite enviar senhas ou dados de cartão.",
    ];
    let turn = 0;
    t.mock.method(globalThis, "fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
      const body = init?.body ? JSON.parse(String(init.body)) : await (input as Request).json();
      const instruction = body.systemInstruction.parts[0].text;
      assert.match(instruction, /O catálogo em \/certificados é a fonte oficial de preços/);
      assert.doesNotMatch(instruction, /R\$\s*\d/);
      assert.ok(instruction.includes(`produto selecionado na vitrine para esta conversa é ${product}`));
      assert.match(instruction, /modelo, da validade, da documentação exigida e da emissão/);
      assert.match(instruction, /Não solicite no chat dados de cartão/);
      return Response.json({ candidates: [{ content: { role: "model", parts: [{ text: replies[turn++] }] } }] });
    });

    const history: Array<{ role: "user" | "assistant"; content: string }> = [];
    for (const message of ["Quero contratar.", "Preciso assinar documentos. O preço muda se for A3?", "Como deixo meu interesse?"]) {
      const response = await milaService.chat({ message, history, certificateProduct: product });
      if (history.length < 4) {
        assert.match(response, /vitrine de certificados \(\/certificados\)/);
        assert.doesNotMatch(response, /R\$\s*\d/);
      } else {
        assert.equal(response, replies[history.length / 2]);
      }
      history.push({ role: "user", content: message }, { role: "assistant", content: response });
    }
    assert.equal(turn, replies.length);

    const outdated = createMilaService(async () => "Clique no botão “Solicitar certificado” para continuar.");
    const corrected = await outdated.chat({ message: "Quero prosseguir", history, certificateProduct: product });
    assert.ok(corrected.includes("O preço oficial está na vitrine de certificados (/certificados)."));
    assert.match(corrected, /formulário de contato na conversa/);
    assert.doesNotMatch(corrected, /solicitar certificado/i);
  });
}

test("Mila service rejects invalid messages before invoking its generator", async () => {
  let generatorCalled = false;
  const service = createMilaService(async () => {
    generatorCalled = true;
    return "Não deveria ser chamado.";
  });

  await assert.rejects(
    service.chat({ message: "   ", history: [] }),
    (error: unknown) => error instanceof Error && error.name === "ZodError",
  );
  await assert.rejects(
    service.chat({ message: "x".repeat(1201), history: [] }),
    (error: unknown) => error instanceof Error && error.name === "ZodError",
  );
  await assert.rejects(
    service.chat({ message: "Oi", certificateProduct: "A3" }),
    (error: unknown) => error instanceof Error && error.name === "ZodError",
  );
  assert.equal(generatorCalled, false);
});

test("Mila service logs provider HTTP status and nested codes without response content", async () => {
  const error = Object.assign(new Error("private provider response body"), {
    status: 504,
    error: {
      error: {
        code: 504,
        status: "DEADLINE_EXCEEDED",
        message: "private conversation details",
      },
    },
  });
  const metadata = await captureFailureMetadata(error);

  assert.equal(metadata.failureType, "provider_http");
  assert.equal(metadata.providerHttpStatus, 504);
  assert.equal(metadata.providerErrorCode, 504);
  assert.equal(metadata.providerErrorStatus, "DEADLINE_EXCEEDED");
  assert.equal(typeof metadata.durationMs, "number");
  assert.equal(JSON.stringify(metadata).includes("private"), false);
});

test("Mila service distinguishes its local request timeout", async () => {
  const error = Object.assign(new Error("private timeout details"), {
    name: "AbortError",
    code: "ABORT_ERR",
  });
  const metadata = await captureFailureMetadata(error);

  assert.equal(metadata.failureType, "local_timeout");
  assert.equal(metadata.providerHttpStatus, undefined);
  assert.equal(typeof metadata.durationMs, "number");
});

test("Mila service distinguishes a network failure", async () => {
  const cause = Object.assign(new Error("private socket details"), { code: "ECONNRESET" });
  const error = Object.assign(new TypeError("private fetch details"), { cause });
  const metadata = await captureFailureMetadata(error);

  assert.equal(metadata.failureType, "network_failure");
  assert.equal(metadata.providerHttpStatus, undefined);
  assert.equal(typeof metadata.durationMs, "number");
});

test("Mila public POST accepts conversation turns without login and enforces validation and rate limits", async (t) => {
  const generator = t.mock.fn(async (message: string) => {
    if (message === "simular indisponibilidade") return "";
    return `Resposta: ${message}`;
  });
  t.mock.method(milaService, "chat", createMilaService(generator).chat);
  const server = createApp().listen(0, "127.0.0.1");
  t.after(() => new Promise<void>((resolve, reject) => {
    server.close((error) => error ? reject(error) : resolve());
  }));
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const post = (body: unknown) => fetch(`http://127.0.0.1:${address.port}/api/public/mila/chat`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    credentials: "omit",
    body: JSON.stringify(body),
  });

  const shortcuts = ["Conhecer os planos", "Contratar serviços contábeis", "Já sou cliente"];
  const history = [{ role: "assistant" as const, content: "Como posso ajudar?" }];
  for (const message of shortcuts) {
    const res = await post({ message, history });
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { response: `Resposta: ${message}` });
  }
  assert.deepEqual(generator.mock.calls[0].arguments, [shortcuts[0], history, undefined]);

  for (const body of [
    { message: " " },
    { message: "x".repeat(1201) },
    { message: "Oi", history: Array(11).fill(history[0]) },
    { message: "Oi", history: [{ role: "assistant", content: "x".repeat(1201) }] },
  ]) {
    const res = await post(body);
    assert.equal(res.status, 400);
    await res.json();
  }
  assert.equal(generator.mock.callCount(), 3);

  t.mock.method(console, "error", () => {});
  const unavailable = await post({ message: "simular indisponibilidade" });
  assert.equal(unavailable.status, 503);
  assert.match((await unavailable.json()).error, /Mila está indisponível/);

  // Eight requests already used this IP's window.
  for (let request = 8; request < 20; request++) {
    const res = await post({ message: "Oi" });
    assert.equal(res.status, 200);
    await res.json();
  }
  const rateLimited = await post({ message: "Oi" });
  assert.equal(rateLimited.status, 429);
  assert.match((await rateLimited.json()).error, /Muitas mensagens/);
  assert.equal(generator.mock.callCount(), 16);
});

test("Mila client sends a public POST with bounded history and reads the answer", async (t) => {
  const request = t.mock.method(globalThis, "fetch", async (_url: string, _options: RequestInit) => Response.json({
    response: "  Posso ajudar.  ",
  }));
  const history = [
    { role: "user" as const, content: "turno antigo" },
    ...Array.from({ length: 9 }, (_, index) => ({ role: "user" as const, content: `turno ${index}` })),
    { role: "assistant" as const, content: "x".repeat(1199) + "🙂" },
  ];
  assert.deepEqual(await sendMilaMessage({ message: " Oi ", history }), { response: "Posso ajudar." });
  const [url, options] = request.mock.calls[0].arguments;
  assert.equal(url, "/api/public/mila/chat");
  assert.ok(options);
  assert.equal(options.method, "POST");
  assert.equal(options.credentials, "omit");
  const payload = JSON.parse(String(options.body));
  assert.equal(payload.message, "Oi");
  assert.equal(payload.history.length, 10);
  assert.equal(payload.history[0].content, "turno 0");
  assert.equal(payload.history[9].content, "x".repeat(1199));

  await assert.rejects(sendMilaMessage({ message: "x".repeat(1201), history: [] }), /1200 caracteres/);
  assert.equal(request.mock.callCount(), 1);
});

test("Mila client shows friendly errors for bad responses, outages and network failures", async (t) => {
  const input = { message: "Oi", history: [] };
  const request = t.mock.method(globalThis, "fetch");
  const cases = [
    [Response.json({ error: "Rota não encontrada: POST /api/public/mila/chat" }, { status: 404 }), /Mila está indisponível/],
    [Response.json({ error: "private provider details" }, { status: 503 }), /Mila está indisponível/],
    [Response.json({ error: "private validation details" }, { status: 400 }), /Revise o texto/],
    [new Response("quota exhausted", { status: 429 }), /Muitas mensagens/],
    [new Response("<html>not JSON</html>"), /não conseguiu responder/],
    [Response.json({ response: " " }), /não conseguiu responder/],
  ] as const;
  for (const [response, error] of cases) {
    request.mock.mockImplementationOnce(async () => response);
    await assert.rejects(sendMilaMessage(input), error);
  }
  request.mock.mockImplementationOnce(async () => { throw new Error("private network details"); });
  await assert.rejects(sendMilaMessage(input), /Não foi possível conectar/);
});
