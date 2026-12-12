// Run from server/. Keep external credentials and database URLs out of the test process.
import { randomBytes } from "node:crypto";
import { readdirSync } from "node:fs";
import { spawnSync } from "node:child_process";

const files = readdirSync("tests")
  .filter(name => name.endsWith(".test.ts") && !name.endsWith(".integration.test.ts"))
  .filter(name => !["certificate-launch.test.ts", "frontend-proxy.test.ts"].includes(name))
  .map(name => "tests/" + name);
if (!files.length) throw new Error("No isolated tests found");
const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
  /^(path|systemroot|temp|tmp|home|userprofile|windir|comspec|pathext|localappdata)$/i.test(key)
));
Object.assign(env, {
  NODE_ENV: "test",
  DISABLE_BACKGROUND_JOBS: "true",
  DOTENV_CONFIG_PATH: process.platform === "win32" ? "NUL" : "/dev/null",
  DATABASE_URL: "postgres://fixture@127.0.0.1:1/fixture",
  ADMIN_DATABASE_URL: "postgres://fixture_admin@127.0.0.1:1/fixture",
  RLS_CONTEXT_SECRET: randomBytes(32).toString("hex"),
  GEMINI_API_KEY: "offline-test-fixture",
  JWT_SECRET: randomBytes(32).toString("hex"),
});
const result = spawnSync(process.execPath, [
  "--import", "tsx", "--test", "--test-concurrency=3", "--test-reporter=spec", ...files
], { env, stdio: "inherit" });
if (result.error) throw result.error;
process.exitCode = result.status ?? 1;
