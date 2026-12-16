import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import test from "node:test";

test("API closes cleanly after health check and repeated shutdown signals", () => {
  const child = spawnSync(process.execPath, ["--import", "tsx", "--eval", `
    const http = require("node:http");
    const assert = require("node:assert/strict");
    const listen = http.Server.prototype.listen;
    http.Server.prototype.listen = function (options, callback) {
      assert.equal(options.host, "127.0.0.1");
      this.once("listening", async () => {
        const response = await fetch("http://127.0.0.1:" + this.address().port + "/health");
        assert.equal(response.status, 200);
        await response.text();
        this.once("close", () => console.log("HTTP closed"));
        process.emit("SIGTERM", "SIGTERM");
        process.emit("SIGINT", "SIGINT");
      });
      return listen.call(this, { ...options, port: 0 }, callback);
    };
    import("./src/server.ts");
  `], {
    cwd: new URL("../", import.meta.url),
    encoding: "utf8", timeout: 20000, killSignal: "SIGKILL",
    env: {
      ...Object.fromEntries(Object.entries(process.env).filter(([key]) =>
        /^(path|systemroot|temp|tmp|home|userprofile|windir|comspec|pathext|localappdata)$/i.test(key))),
      NODE_ENV: "test", DISABLE_BACKGROUND_JOBS: "true",
      DOTENV_CONFIG_PATH: process.platform === "win32" ? "NUL" : "/dev/null",
      DATABASE_URL: "postgres://fixture@127.0.0.1:1/fixture",
      ADMIN_DATABASE_URL: "postgres://fixture_admin@127.0.0.1:1/fixture",
      JWT_SECRET: "fixture-jwt-only", GEMINI_API_KEY: "unused",
      RLS_CONTEXT_SECRET: "fixture-rls-only-00000000000000000000",
    },
  });
  assert.ifError(child.error);
  assert.equal(child.status, 0, child.stderr);
  assert.match(child.stdout, /HTTP closed/);
  assert.equal(child.stdout.match(/encerrando graciosamente/g)?.length, 1);
});

