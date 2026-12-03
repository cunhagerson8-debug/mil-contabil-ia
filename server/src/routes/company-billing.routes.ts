import { Router } from "express";
import { companyBillingController } from "../controllers/company-billing.controller.js";
import { requireAuth } from "../middleware/requireAuth.js";
import { requireRole } from "../middleware/requireRole.js";

export const companyBillingRouter = Router();

companyBillingRouter.post(
  "/webhooks/mercadopago",
  companyBillingController.mercadoPagoWebhook,
);

companyBillingRouter.use(requireAuth);

companyBillingRouter.post(
  "/companies/:companyId/preview",
  requireRole("firm_owner", "accountant"),
  companyBillingController.preview,
);

companyBillingRouter.get(
  "/companies/:companyId/subscription",
  requireRole("firm_owner", "accountant"),
  companyBillingController.getByCompany,
);

companyBillingRouter.get(
  "/companies/:companyId/history",
  requireRole("firm_owner", "accountant"),
  companyBillingController.getHistory,
);

companyBillingRouter.get(
  "/companies/:companyId/payments",
  requireRole("firm_owner", "accountant"),
  companyBillingController.getPayments,
);

companyBillingRouter.post(
  "/companies/:companyId/checkout",
  requireRole("firm_owner"),
  companyBillingController.startCheckout,
);

companyBillingRouter.post(
  "/companies/:companyId/subscription",
  requireRole("firm_owner"),
  companyBillingController.registerPending,
);

companyBillingRouter.post(
  "/companies/:companyId/trial",
  requireRole("firm_owner"),
  companyBillingController.startTrial,
);

companyBillingRouter.patch(
  "/subscriptions/:id/plan",
  requireRole("firm_owner"),
  companyBillingController.schedulePlanChange,
);

companyBillingRouter.post(
  "/subscriptions/:id/renewal/prepare",
  requireRole("firm_owner"),
  companyBillingController.prepareRenewal,
);

companyBillingRouter.post(
  "/subscriptions/:id/cancel",
  requireRole("firm_owner"),
  companyBillingController.cancel,
);

companyBillingRouter.get(
  "/admin/trial-settings",
  requireRole("platform_admin"),
  companyBillingController.getTrialSettings,
);

companyBillingRouter.put(
  "/admin/trial-settings",
  requireRole("platform_admin"),
  companyBillingController.configureTrialDuration,
);

companyBillingRouter.post(
  "/admin/process-due-transitions",
  requireRole("platform_admin"),
  companyBillingController.processDueTransitions,
);

companyBillingRouter.get(
  "/admin/jobs/failed",
  requireRole("platform_admin"),
  companyBillingController.findFailedJobs,
);

companyBillingRouter.post(
  "/admin/jobs/:id/reprocess",
  requireRole("platform_admin"),
  companyBillingController.reprocessFailedJob,
);
