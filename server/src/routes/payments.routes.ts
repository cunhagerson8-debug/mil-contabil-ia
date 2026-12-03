import { Router } from "express";
import rateLimit from "express-rate-limit";
import { paymentController } from "../controllers/payment.controller.js";
import { requireAuth } from "../middleware/requireAuth.js";
import { requireRole } from "../middleware/requireRole.js";

export const paymentsRouter = Router();
paymentsRouter.use(requireAuth);

paymentsRouter.get("/products", requireRole("platform_admin", "firm_owner", "accountant"), paymentController.listProducts);
paymentsRouter.post("/products", requireRole("platform_admin"), paymentController.upsertProduct);
paymentsRouter.put("/products/:id", requireRole("platform_admin"), paymentController.upsertProduct);

paymentsRouter.post("/subscriptions/checkout", requireRole("firm_owner"), paymentController.subscriptionCheckout);
paymentsRouter.post("/certificates/checkout", requireRole("firm_owner", "accountant"), paymentController.certificateCheckout);

paymentsRouter.get("/orders", requireRole("platform_admin", "firm_owner", "accountant"), paymentController.listOrders);
paymentsRouter.post("/orders/:id/fulfill", requireRole("platform_admin"), paymentController.fulfillOrder);

paymentsRouter.get("/", requireRole("firm_owner", "accountant"), paymentController.listPayments);
paymentsRouter.get("/:id", requireRole("firm_owner", "accountant"), paymentController.getPayment);

export const webhooksRouter = Router();
webhooksRouter.post(
  "/mercadopago",
  rateLimit({ windowMs: 60_000, limit: 300, standardHeaders: true, legacyHeaders: false }),
  paymentController.webhook,
);
