import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import bcrypt from "bcryptjs";
import jwt from "jsonwebtoken";

process.env.DATABASE_URL = "postgres://test:test@localhost:5432/test";
process.env.ADMIN_DATABASE_URL = "postgres://admin-test:admin-test@localhost:5432/test";
process.env.JWT_SECRET = "password-reset-test-jwt-secret";
process.env.RLS_CONTEXT_SECRET = "password-reset-test-rls-secret-0123456789abcdef";
process.env.GEMINI_API_KEY = "test-gemini-key-not-used";
process.env.RESEND_API_KEY = "re_test_key_not_real";
process.env.NODE_ENV = "development";
process.env.DISABLE_BACKGROUND_JOBS = "false";
process.env.ENABLE_PASSWORD_RESET_JOB = "true";
process.env.ENABLE_OBLIGATION_STATUS_JOB = "false";
process.env.ENABLE_COMPANY_BILLING_JOB = "false";
process.env.PASSWORD_RESET_APP_URL = "http://localhost:3001";

const { createPasswordResetService } = await import("../src/services/passwordReset.service.js");
const { EmailDeliveryError, emailService } = await import("../src/services/email.service.js");
const { authService } = await import("../src/services/auth.service.js");
const { authController } = await import("../src/controllers/auth.controller.js");
const { env } = await import("../src/config/env.js");
const { adminPool } = await import("../src/db/pool.js");
const { startPasswordResetJob } = await import("../src/jobs/password-reset.job.js");
const { passwordResetRepository } = await import("../src/repositories/passwordReset.repository.js");
import type { Request, Response as ExpressResponse } from "express";

const TOKEN = "a".repeat(43);
const EMAIL = "ana@example.com";
const USER = { id: "user-1", email: EMAIL, full_name: "Ana Exemplo" };
const REQUEST = { id: "request-1", email: EMAIL, attempts: 1 };
const hashToken = (token: string) => createHash("sha256").update(token).digest("hex");

test("the public request queues work and the reset worker delivers it with other jobs disabled", async (t) => {
  assert.equal(env.backgroundJobs.obligationStatus, false);
  assert.equal(env.backgroundJobs.companyBilling, false);
  assert.equal(env.passwordResetJobEnabled, true);
  let queued: typeof REQUEST | null = null;
  let issuedHash: string | undefined;
  let deliveredToken: string | null = null;
  let recipient: string[] | undefined;
  const completed = Promise.withResolvers<string>();
  t.mock.method(passwordResetRepository, "enqueueRequest", async (email: string) => {
    queued = { ...REQUEST, email };
    return true;
  });
  t.mock.method(passwordResetRepository, "claimNextRequest", async () => queued);
  t.mock.method(passwordResetRepository, "findResettableUserByEmail", async (email: string) => {
    assert.equal(email, EMAIL);
    return USER;
  });
  t.mock.method(passwordResetRepository, "replaceActiveToken", async (id: string, hash: string) => {
    assert.equal(id, USER.id);
    issuedHash = hash;
  });
  t.mock.method(passwordResetRepository, "completeRequest", async (id: string) => completed.resolve(id));
  t.mock.method(passwordResetRepository, "cleanup", async () => {});
  t.mock.method(globalThis, "fetch", async (input: string, init: RequestInit) => {
    assert.equal(input, "https://api.resend.com/emails");
    assert.equal(init.method, "POST");
    const payload = JSON.parse(String(init.body)) as { to: string[]; text: string };
    recipient = payload.to;
    const link = payload.text.match(/http:\/\/localhost:3001\/#[^\s]+/)?.[0];
    assert.ok(link);
    deliveredToken = new URLSearchParams(new URL(link).hash.split("?")[1]).get("token");
    return new Response(null, { status: 200 });
  });

  const response = {
    status(code: number) { assert.equal(code, 202); return this; },
    json(body: unknown) { assert.deepEqual(body, { accepted: true }); },
  } as ExpressResponse;
  await authController.forgotPassword({ body: { email: EMAIL } } as Request, response, (error) => {
    throw error;
  });
  assert.ok(queued);

  const interval = startPasswordResetJob();
  try {
    const id = await Promise.race([
      completed.promise,
      import("node:timers/promises").then(({ setTimeout }) =>
        setTimeout(500, undefined, { ref: false }).then(() => { throw new Error("Queue did not complete"); })),
    ]);
    assert.equal(id, REQUEST.id);
    assert.deepEqual(recipient, [EMAIL]);
    assert.ok(deliveredToken && /^[A-Za-z0-9_-]{43}$/.test(deliveredToken));
    assert.equal(issuedHash, hashToken(deliveredToken));
  } finally {
    clearInterval(interval);
  }
});

test("the frontend completes password reset over HTTP and the new password allows login", async (t) => {
  const { createApp } = await import("../src/app.js");
  const { pool } = await import("../src/db/pool.js");
  const { userRepository } = await import("../src/repositories/user.repository.js");
  const expiredToken = "b".repeat(43);
  const oldPassword = "old-fixture-password";
  const newPassword = "new-fixture-password";
  const initialHash = await bcrypt.hash(oldPassword, 4);
  const user = {
    ...USER, firm_id: "firm-a", role: "firm_owner", status: "active",
    session_version: 0, password_hash: initialHash,
  } as const;
  const account = { ...user };
  const tokens = new Map([
    [hashToken(TOKEN), { id: "valid", expiresAt: Date.now() + 60_000, used: false }],
    [hashToken(expiredToken), { id: "expired", expiresAt: 0, used: false }],
  ]);
  t.mock.method(pool, "connect", async () => assert.fail("unexpected operational connection"));
  t.mock.method(adminPool, "connect", async () => ({
    async query(sql: string, values?: unknown[]) {
      if (sql.includes("FROM pg_roles effective_role")) {
        return { rows: [{
          session_user_name: "mil_platform_login", session_can_login: true,
          effective_role: "mil_platform_admin", rolbypassrls: true,
        }] };
      }
      if (sql.includes("FROM password_reset_tokens") && sql.includes("expires_at > now()")) {
        assert.match(sql, /used_at IS NULL/);
        const token = tokens.get(String(values?.[0]));
        const usable = token && !token.used && token.expiresAt > Date.now();
        if (!sql.includes("FOR UPDATE")) return { rowCount: usable ? 1 : 0 };
        return { rows: usable ? [{ id: token.id, user_id: account.id }] : [] };
      }
      if (sql.startsWith("UPDATE users")) {
        assert.equal(values?.[0], account.id);
        account.password_hash = String(values?.[1]);
        account.session_version++;
        return { rowCount: 1 };
      }
      if (sql.includes("SET used_at")) {
        const token = tokens.get(hashToken(TOKEN))!;
        assert.equal(values?.[0], token.id);
        assert.equal(token.used, false);
        token.used = true;
        return { rowCount: 1 };
      }
      if (sql.includes("SET revoked_at")) {
        assert.equal(values?.[0], account.id);
        return { rowCount: 0 };
      }
      assert.match(sql, /^(BEGIN|COMMIT|ROLLBACK|SET LOCAL ROLE mil_platform_admin)$/);
      return { rows: [] };
    },
    release() {},
  }));
  t.mock.method(userRepository, "findByEmailAnyFirm", async (_client, email) => {
    return email === EMAIL ? account : null;
  });
  t.mock.method(userRepository, "findCompanyAccess", async () => []);
  t.mock.method(userRepository, "findHrPermissions", async () => []);
  t.mock.method(userRepository, "updateLastLogin", async () => {});

  const server = createApp().listen(0, "127.0.0.1");
  t.after(() => new Promise<void>((resolve, reject) => {
    server.close((error) => error ? reject(error) : resolve());
  }));
  await once(server, "listening");
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const previousWindow = Object.getOwnPropertyDescriptor(globalThis, "window");
  Object.defineProperty(globalThis, "window", {
    configurable: true,
    value: { location: { origin: `${origin}/` } },
  });
  t.after(() => {
    if (previousWindow) Object.defineProperty(globalThis, "window", previousWindow);
    else Reflect.deleteProperty(globalThis, "window");
  });
  const { realLogin, realResetPassword } = await import("../../modules/auth/realAuth.js");
  const request = (path: string, body: unknown) => fetch(origin + path, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  const resetPath = "/api/auth/reset-password";

  assert.equal((await request(resetPath, {})).status, 400);
  assert.equal((await request(resetPath, { token: expiredToken, password: newPassword })).status, 400);
  assert.equal(account.password_hash === initialHash, true);
  await realResetPassword(TOKEN, newPassword);
  assert.equal(tokens.get(hashToken(TOKEN))?.used, true);
  assert.equal(account.session_version, 1);
  assert.equal((await request(resetPath, { token: TOKEN, password: oldPassword })).status, 400);
  assert.equal(account.session_version, 1);
  assert.equal((await request("/api/auth/login", { email: EMAIL, password: oldPassword })).status, 401);
  assert.equal((await realLogin({ email: EMAIL, password: newPassword })).user.id, account.id);
});

test("the repository rejects ambiguous accounts and scopes password changes to the token owner", async (t) => {
  const accounts = [
    { ...USER, firm_id: "firm-a" },
    { ...USER, id: "user-2", firm_id: "firm-b" },
  ];
  const changedUsers: unknown[] = [];
  const revokedSessions: unknown[] = [];
  t.mock.method(adminPool, "connect", async () => ({
    async query(sql: string, values?: unknown[]) {
      if (sql.includes("FROM pg_roles effective_role")) {
        return { rows: [{
          session_user_name: "mil_platform_login",
          session_can_login: true,
          effective_role: "mil_platform_admin",
          rolbypassrls: true,
        }] };
      }
      if (sql.includes("FROM users")) {
        assert.deepEqual(values, [EMAIL]);
        assert.match(sql, /LIMIT 2/);
        return { rows: accounts };
      }
      if (sql.includes("SELECT id, user_id")) {
        assert.deepEqual(values, [hashToken(TOKEN)]);
        assert.match(sql, /expires_at > now\(\)[\s\S]*FOR UPDATE/);
        return { rows: [{ id: "token-row", user_id: USER.id }] };
      }
      if (sql.includes("UPDATE users")) {
        assert.match(sql, /WHERE id = \$1/);
        changedUsers.push(values?.[0]);
        return { rowCount: 1 };
      }
      if (sql.includes("UPDATE refresh_tokens")) {
        assert.match(sql, /WHERE user_id = \$1/);
        revokedSessions.push(values?.[0]);
        return { rowCount: 1 };
      }
      if (sql.includes("SET used_at")) {
        assert.deepEqual(values, ["token-row"]);
        return { rowCount: 1 };
      }
      if (sql.includes("SET revoked_at")) {
        assert.match(sql, /WHERE user_id = \$1/);
        assert.deepEqual(values, [USER.id, "token-row"]);
        return { rowCount: 0 };
      }
      assert.match(sql, /^(BEGIN|COMMIT|SET LOCAL ROLE mil_platform_admin)$/);
      return { rows: [] };
    },
    release() {},
  }));

  assert.equal(await passwordResetRepository.findResettableUserByEmail(EMAIL), null);
  accounts.pop();
  assert.equal((await passwordResetRepository.findResettableUserByEmail(EMAIL))?.id, USER.id);
  assert.equal(await passwordResetRepository.consumeTokenAndUpdatePassword(hashToken(TOKEN), "test-hash"), true);
  assert.deepEqual(changedUsers, [USER.id]);
  assert.deepEqual(revokedSessions, [USER.id]);
});

function makeRepository(overrides: Record<string, unknown> = {}) {
  const state = {
    enqueued: [] as Array<{ email: string; emailHash: string }>,
    issuedTokens: [] as Array<{ userId: string; tokenHash: string; expiresAt: Date }>,
    revokedTokens: [] as string[],
    completed: [] as string[],
    retries: [] as Array<{ id: string; attempts: number; availableAt: Date | null; errorCode: string }>,
    usableToken: true,
    resetTokenHash: "",
    resetPasswordHash: "",
    request: REQUEST as { id: string; email: string; attempts: number } | null,
    user: USER as { id: string; email: string; full_name: string } | null,
  };

  const repository = {
    async enqueueRequest(email: string, emailHash: string) {
      state.enqueued.push({ email, emailHash });
      return true;
    },
    async claimNextRequest() {
      const request = state.request;
      state.request = null;
      return request;
    },
    async findResettableUserByEmail() {
      return state.user;
    },
    async replaceActiveToken(userId: string, tokenHash: string, expiresAt: Date) {
      state.issuedTokens.push({ userId, tokenHash, expiresAt });
    },
    async revokeToken(tokenHash: string) {
      state.revokedTokens.push(tokenHash);
    },
    async completeRequest(requestId: string) {
      state.completed.push(requestId);
    },
    async retryRequest(id: string, attempts: number, availableAt: Date | null, errorCode: string) {
      state.retries.push({ id, attempts, availableAt, errorCode });
    },
    async cleanup() {},
    async hasUsableToken() {
      return state.usableToken;
    },
    async consumeTokenAndUpdatePassword(tokenHash: string, passwordHash: string) {
      if (!state.usableToken) return false;
      state.usableToken = false;
      state.resetTokenHash = tokenHash;
      state.resetPasswordHash = passwordHash;
      return true;
    },
    ...overrides,
  };

  return { repository, state };
}

function makeService(
  repository: ReturnType<typeof makeRepository>["repository"],
  options: {
    sendPasswordResetEmail?: (data: { to: string; fullName: string; token: string; expiresAt: Date }) => Promise<void>;
    workerEnabled?: boolean;
    logs?: Array<{ message: string; metadata: Record<string, string | number> }>;
  } = {},
) {
  const logs = options.logs ?? [];
  return createPasswordResetService({
    repository,
    sendPasswordResetEmail: options.sendPasswordResetEmail ?? (async () => {}),
    hashEmail: (email) => `email-hash:${email}`,
    createToken: () => TOKEN,
    hashToken,
    hashPassword: async (password) => `hashed:${password}`,
    now: () => 1_800_000_000_000,
    workerEnabled: options.workerEnabled ?? true,
    log: (message, metadata) => logs.push({ message, metadata }),
  });
}

test("password reset requests return the same accepted result without account lookup", async () => {
  const { repository, state } = makeRepository();
  const service = makeService(repository);

  assert.deepEqual(await service.requestPasswordReset(" Ana@Example.COM "), { accepted: true });
  assert.deepEqual(await service.requestPasswordReset("missing@example.com"), { accepted: true });
  assert.deepEqual(state.enqueued, [
    { email: EMAIL, emailHash: `email-hash:${EMAIL}` },
    { email: "missing@example.com", emailHash: "email-hash:missing@example.com" },
  ]);
});

test("password reset requests fail generically when the queue cannot accept work", async () => {
  const { repository } = makeRepository({
    async enqueueRequest() {
      throw new Error("database details");
    },
  });
  const service = makeService(repository);

  await assert.rejects(
    service.requestPasswordReset(EMAIL),
    (error: unknown) => error instanceof Error
      && error.name === "ServiceUnavailableError"
      && !error.message.includes(EMAIL),
  );
});

test("queued reset creates a single-use token hash and sends through the injected mailer", async () => {
  const { repository, state } = makeRepository();
  let email: { to: string; fullName: string; token: string; expiresAt: Date } | null = null;
  const service = makeService(repository, {
    sendPasswordResetEmail: async (data) => { email = data; },
  });

  assert.equal(await service.processNextRequest(), true);
  assert.equal(state.issuedTokens.length, 1);
  assert.equal(state.issuedTokens[0].userId, USER.id);
  assert.equal(state.issuedTokens[0].tokenHash, hashToken(TOKEN));
  assert.notEqual(state.issuedTokens[0].tokenHash, TOKEN);
  assert.equal(state.issuedTokens[0].expiresAt.getTime(), 1_800_000_000_000 + 30 * 60 * 1000);
  assert.deepEqual(email, {
    to: USER.email,
    fullName: USER.full_name,
    token: TOKEN,
    expiresAt: state.issuedTokens[0].expiresAt,
  });
  assert.deepEqual(state.completed, [REQUEST.id]);
});

test("unknown and non-password accounts are completed without sending a message", async () => {
  const { repository, state } = makeRepository();
  state.user = null;
  let sends = 0;
  const service = makeService(repository, {
    sendPasswordResetEmail: async () => { sends += 1; },
  });

  assert.equal(await service.processNextRequest(), true);
  assert.equal(sends, 0);
  assert.deepEqual(state.completed, [REQUEST.id]);
  assert.equal(state.issuedTokens.length, 0);
});

test("Resend failure revokes the token, schedules retry, and logs no sensitive values", async () => {
  const { repository, state } = makeRepository();
  const logs: Array<{ message: string; metadata: Record<string, string | number> }> = [];
  const service = makeService(repository, {
    sendPasswordResetEmail: async () => {
      throw new EmailDeliveryError(`failed for ${EMAIL} ${TOKEN}`, 503);
    },
    logs,
  });

  assert.equal(await service.processNextRequest(), true);
  assert.deepEqual(state.revokedTokens, [hashToken(TOKEN)]);
  assert.equal(state.retries[0].id, REQUEST.id);
  assert.equal(state.retries[0].attempts, REQUEST.attempts);
  assert.equal(state.retries[0].errorCode, "email_delivery");
  assert.equal(JSON.stringify(logs).includes(EMAIL), false);
  assert.equal(JSON.stringify(logs).includes(TOKEN), false);
});

test("password reset consumes the token and stores only a password hash", async () => {
  const { repository, state } = makeRepository();
  const service = makeService(repository);

  await service.resetPassword(TOKEN, "new-secure-password");

  assert.equal(state.resetTokenHash, hashToken(TOKEN));
  assert.notEqual(state.resetTokenHash, TOKEN);
  assert.equal(state.resetPasswordHash, "hashed:new-secure-password");
  await assert.rejects(
    service.resetPassword(TOKEN, "another-secure-password"),
    (error: unknown) => error instanceof Error && error.name === "ValidationError",
  );
});

test("invalid reset tokens use a generic error and do not hash the password", async () => {
  const { repository, state } = makeRepository();
  state.usableToken = false;
  let hashedPassword = false;
  const service = createPasswordResetService({
    repository,
    sendPasswordResetEmail: async () => {},
    hashEmail: (email) => email,
    createToken: () => TOKEN,
    hashToken,
    hashPassword: async () => { hashedPassword = true; return "hash"; },
    now: () => Date.now(),
    workerEnabled: true,
    log: () => {},
  });

  await assert.rejects(
    service.resetPassword(TOKEN, "new-secure-password"),
    (error: unknown) => error instanceof Error
      && error.name === "ValidationError"
      && error.message.includes("inválido ou expirou"),
  );
  assert.equal(hashedPassword, false);
});

test("password recovery refuses requests when its worker is disabled", async () => {
  const { repository, state } = makeRepository();
  const service = makeService(repository, { workerEnabled: false });

  await assert.rejects(
    service.requestPasswordReset(EMAIL),
    (error: unknown) => error instanceof Error && error.name === "ServiceUnavailableError",
  );
  assert.equal(state.enqueued.length, 0);
});

test("reset links use the existing Resend transport without a real network call", async () => {
  const originalFetch = globalThis.fetch;
  let requestUrl = "";
  let requestBody = "";
  globalThis.fetch = async (input, init) => {
    requestUrl = String(input);
    requestBody = String(init?.body);
    return new Response(null, { status: 200 });
  };

  try {
    await emailService.sendPasswordResetEmail({
      to: EMAIL,
      fullName: USER.full_name,
      token: TOKEN,
      expiresAt: new Date(1_800_000_000_000 + 30 * 60 * 1000),
    });
  } finally {
    globalThis.fetch = originalFetch;
  }

  const payload = JSON.parse(requestBody) as { html: string; text: string; to: string[] };
  assert.equal(requestUrl, "https://api.resend.com/emails");
  assert.deepEqual(payload.to, [EMAIL]);
  assert.ok(payload.html.includes(`#/redefinir-senha?token=${TOKEN}`));
  assert.ok(payload.text.includes(`#/redefinir-senha?token=${TOKEN}`));
});

test("Resend rejection is surfaced without including recipient or token", async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response(JSON.stringify({ name: "rate_limit" }), { status: 503 });

  try {
    await assert.rejects(
      emailService.sendPasswordResetEmail({
        to: EMAIL,
        fullName: USER.full_name,
        token: TOKEN,
        expiresAt: new Date(1_800_000_000_000 + 30 * 60 * 1000),
      }),
      (error: unknown) => error instanceof Error
        && error.name === "EmailDeliveryError"
        && !error.message.includes(EMAIL)
        && !error.message.includes(TOKEN),
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("legacy JWTs remain valid at session version zero and carry the version after reset", () => {
  const userId = "11111111-1111-4111-8111-111111111111";
  const firmId = "22222222-2222-4222-8222-222222222222";
  const legacyToken = jwt.sign({ sub: userId, firmId, role: "firm_owner" }, process.env.JWT_SECRET!);
  const currentToken = jwt.sign(
    { sub: userId, firmId, role: "firm_owner", sessionVersion: 3 },
    process.env.JWT_SECRET!,
  );

  assert.equal(authService.verifyToken(legacyToken).sessionVersion, 0);
  assert.equal(authService.verifyToken(currentToken).sessionVersion, 3);
});
