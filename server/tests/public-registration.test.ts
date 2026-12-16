import assert from "node:assert/strict";
import { once } from "node:events";
import test from "node:test";
import express from "express";

// Exercise the real HTTP route without a database, credentials, or an outbound request.
test("public registration requires explicit approval outside isolated tests", async t => {
  Object.assign(process.env, {
    NODE_ENV: "production", DISABLE_BACKGROUND_JOBS: "true",
    DATABASE_URL: "postgresql://fixture@127.0.0.1:1/fixture",
    ADMIN_DATABASE_URL: "postgresql://fixture_admin@127.0.0.1:1/fixture",
    JWT_SECRET: "unused-local-jwt", GEMINI_API_KEY: "unused",
    RLS_CONTEXT_SECRET: "unused-local-context-0000000000000000",
  });
  delete process.env.ENABLE_PUBLIC_REGISTRATION;
  const { authRouter } = await import("../src/routes/auth.routes.js");
  const { authController } = await import("../src/controllers/auth.controller.js");
  const handler = t.mock.method(authController, "register", async (_req, res) => {
    res.sendStatus(204);
  });
  const server = express().use("/api/auth", authRouter).listen(0, "127.0.0.1");
  t.after(() => { server.closeAllConnections(); server.close(); });
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const endpoint = "http://127.0.0.1:" + address.port + "/api/auth/register";
  const post = async () => (await fetch(endpoint, { method: "POST" })).status;
  assert.equal(await post(), 403);
  delete process.env.NODE_ENV;
  for (const setting of ["false", "1", "TRUE", ""]) {
    process.env.ENABLE_PUBLIC_REGISTRATION = setting;
    assert.equal(await post(), 403);
  }
  assert.equal(handler.mock.callCount(), 0);
  process.env.ENABLE_PUBLIC_REGISTRATION = "true";
  assert.equal(await post(), 204);
  assert.equal(handler.mock.callCount(), 1);
});
