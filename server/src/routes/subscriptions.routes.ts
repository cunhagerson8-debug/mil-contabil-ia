// ============================================================
// Routes: /api/subscriptions
// Assinaturas / Cobrança
// ============================================================

import { Router } from "express";
import { subscriptionController } from "../controllers/subscription.controller.js";
import { requireAuth } from "../middleware/requireAuth.js";
import { requireRole } from "../middleware/requireRole.js";

export const subscriptionsRouter = Router();

subscriptionsRouter.use(requireAuth);

subscriptionsRouter.get(
  "/",
  requireRole("platform_admin", "firm_owner"),
  subscriptionController.list
);

subscriptionsRouter.get(
  "/current",
  requireRole("firm_owner"),
  subscriptionController.getCurrent
);

subscriptionsRouter.get("/invoices", requireRole("firm_owner"), subscriptionController.listInvoices);
subscriptionsRouter.get("/invoices/:id", requireRole("firm_owner"), subscriptionController.getInvoice);

subscriptionsRouter.get(
  "/:id",
  requireRole("platform_admin", "firm_owner"),
  subscriptionController.getById
);

subscriptionsRouter.post(
  "/",
  requireRole("platform_admin"),
  subscriptionController.create
);

subscriptionsRouter.put(
  "/:id",
  requireRole("platform_admin"),
  subscriptionController.update
);

subscriptionsRouter.post(
  "/:id/cancel",
  requireRole("platform_admin"),
  subscriptionController.cancel
);
