// =============================================================================
// Ponto de entrada do servidor HTTP.
// =============================================================================
import { createApp } from "./app.js";
import { env } from "./config/env.js";
import { closePool } from "./db/pool.js";
import { startObligationStatusJob } from "./jobs/obligation-status.job.js";
import { startPasswordResetJob } from "./jobs/password-reset.job.js";
import { startCompanyBillingJob } from "./jobs/company-billing.job.js";

const app = createApp();
const jobTimers: NodeJS.Timeout[] = [];
if (env.backgroundJobs.obligationStatus) jobTimers.push(startObligationStatusJob());
if (env.backgroundJobs.companyBilling) jobTimers.push(startCompanyBillingJob());
if (env.backgroundJobs.passwordReset) jobTimers.push(startPasswordResetJob());

const server = app.listen({ port: env.port, host: env.host }, () => {
  // eslint-disable-next-line no-console
  console.log(`[MIL Contábil IA API] ouvindo em ${env.host ? `${env.host}:` : ""}${env.port} (${env.nodeEnv})`);
});

let shuttingDown = false;
function shutdown(signal: string) {
  if (shuttingDown) return;
  shuttingDown = true;
  for (const timer of jobTimers) clearInterval(timer);
  // eslint-disable-next-line no-console
  console.log(`[server] recebido ${signal}, encerrando graciosamente...`);
  // Let Node drain pending handles after closing HTTP and both database pools.
  server.close(async (error) => {
    if (error) {
      console.error("[server] HTTP close failed", error.message);
      process.exitCode = 1;
    }
    try {
      await closePool();
    } catch {
      console.error("[server] Database pool close failed");
      process.exitCode = 1;
    }
  });
}

process.on("SIGTERM", () => shutdown("SIGTERM"));
process.on("SIGINT", () => shutdown("SIGINT"));
