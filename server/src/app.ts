import { recruitment } from "./routes/recruitment.routes.js";
import { adminCentralRouter, sellerCentralRouter } from "./routes/commercialCentral.routes.js";
import { adminSellerRouter, sellerProfileRouter } from "./routes/commercialSeller.routes.js";
// =============================================================================
// Montagem do app Express — middleware global + rotas.
// =============================================================================
import express, { Application, Request, Response } from "express";
import cors from "cors";
import helmet from "helmet";
import { env } from "./config/env.js";
import { withPlatformReadOnlyContext, withPublicLeadContext } from "./db/withTenantContext.js";
import { errorHandler } from "./middleware/errorHandler.js";
import { authRouter } from "./routes/auth.routes.js";
import { companiesRouter } from "./routes/companies.routes.js";
import { clientsRouter } from "./routes/clients.routes.js";
import { certificatesRouter } from "./routes/certificates.routes.js";
import { invoicesRouter } from "./routes/invoices.routes.js";
import { alertsRouter } from "./routes/alerts.routes.js";
import { portalRouter } from "./routes/portal.routes.js";
import { usersRouter } from "./routes/users.routes.js";
import firmsRouter from "./routes/firms.routes.js";
import { taxObligationsRouter } from "./routes/taxObligations.routes.js";
import { employeesRouter } from "./routes/employees.routes.js";
import { milAuditorRoutes } from "./routes/mil-auditor.routes.js";
import { subscriptionsRouter } from "./routes/subscriptions.routes.js";
import { companyBillingRouter } from "./routes/company-billing.routes.js";
import { aiChatRouter } from "./routes/ai-chat.routes.js";
import { adminFirmsRouter } from "./routes/admin-firms.routes.js";
import { milaRouter } from "./routes/mila.routes.js";
import { publicCommercialLeadRouter } from "./routes/publicCommercialLead.routes.js";
import { adminCommercialLeadRouter, sellerCommercialLeadRouter } from "./routes/adminCommercialLead.routes.js";
import { adminCertificateSales, certificateSalesWebhook, partnerCertificateSales, publicCertificateSales } from "./routes/certificate-commerce.routes.js";
import path from "node:path";
import { fileURLToPath } from "node:url";

export function createApp(): Application {
  const app = express();

  app.use(helmet());
  app.use(cors({ origin: env.corsOrigin, credentials: true }));
  app.use(express.json());

  app.get("/health", (_req, res) => {
    res.setHeader("Cache-Control", "no-store");
    res.json({ status: "ok", timestamp: new Date().toISOString() });
  });
  app.get("/ready", async (_req, res) => {
    res.setHeader("Cache-Control", "no-store");
    try {
      await Promise.all([
        withPublicLeadContext(client => client.query("SELECT 1")),
        withPlatformReadOnlyContext(client => client.query(
          "SELECT price_cents FROM certificate_sale_products LIMIT 0",
        )),
      ]);
      res.json({ status: "ready" });
    } catch {
      res.status(503).json({ status: "unavailable" });
    }
  });

  app.use("/api/auth", authRouter);
  app.use("/api/companies", companiesRouter);
  app.use("/api/certificates", certificatesRouter);
  app.use("/api/clients", clientsRouter);  
  app.use("/api/invoices", invoicesRouter);
  app.use("/api/alerts", alertsRouter);
  app.use("/api/portal", portalRouter);
  app.use("/api/users", usersRouter);
  app.use("/api/firms", firmsRouter);
  app.use("/api/admin/firms", adminFirmsRouter);
  app.use("/api/tax-obligations", taxObligationsRouter);
  app.use("/api/employees", employeesRouter);
  app.use("/api/auditor", milAuditorRoutes);
  app.use("/api/subscriptions", subscriptionsRouter);
  app.use("/api/company-billing", companyBillingRouter);
  app.use("/api/ai", aiChatRouter);
  app.use("/api/public/mila", milaRouter);
  app.use("/api/public/mila/leads", publicCommercialLeadRouter);
  app.use("/api/admin/commercial-central", adminCentralRouter);
  app.use("/api/seller/commercial-central", sellerCentralRouter);
  app.use("/api", recruitment);
  app.use("/api/admin/sellers", adminSellerRouter);
  app.use("/api/admin/commercial-leads", adminCommercialLeadRouter);
  app.use("/api/seller/commercial-leads", sellerCommercialLeadRouter);
  app.use("/api/seller", sellerProfileRouter);
  app.use("/api/public/certificate-sales", publicCertificateSales);
  app.use("/api/admin/certificate-sales", adminCertificateSales);
  app.use("/api/partner/certificate-sales", partnerCertificateSales);
  app.use("/api/certificate-sales/webhooks", certificateSalesWebhook);
  const frontendDist = fileURLToPath(new URL("../../dist", import.meta.url));
  app.use(express.static(frontendDist));
  app.get(["/", "/certificados"], (req, res, next) => {
    if (!req.accepts("html")) return next();
    res.sendFile(path.join(frontendDist, "index.html"));
  });

  // 404 para rotas não mapeadas
  app.use((req: Request, res: Response) => {
    res.status(404).json({ error: `Rota não encontrada: ${req.method} ${req.path}` });
  });

  app.use(errorHandler);

  return app;
}
