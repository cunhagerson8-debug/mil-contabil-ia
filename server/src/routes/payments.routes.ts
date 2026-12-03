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
paymentsRouter.get("/orders/:id", requireRole("platform_admin"), paymentController.getOrder);
paymentsRouter.get("/partners", requireRole("platform_admin"), paymentController.listPartners);
paymentsRouter.put("/partners", requireRole("platform_admin"), paymentController.upsertPartner);
paymentsRouter.post("/orders/:id/fulfill", requireRole("platform_admin"), paymentController.fulfillOrder);

paymentsRouter.get("/", requireRole("firm_owner", "accountant"), paymentController.listPayments);
paymentsRouter.get("/:id", requireRole("firm_owner", "accountant"), paymentController.getPayment);

export const webhooksRouter = Router();
webhooksRouter.post(
  "/mercadopago",
  rateLimit({ windowMs: 60_000, limit: 300, standardHeaders: true, legacyHeaders: false }),
  paymentController.webhook,
);

// Venda pública de certificados: sem login e sem assinatura. Dados sensíveis só no POST,
// com limite agressivo por IP. O preço nunca vem do corpo da requisição.
export const publicCertificatesRouter = Router();
const light = rateLimit({ windowMs: 60_000, limit: 120, standardHeaders: "draft-8", legacyHeaders: false });
const checkoutLimit = rateLimit({
  windowMs: 15 * 60_000, limit: 15, standardHeaders: "draft-8", legacyHeaders: false,
  message: { error: "Muitas tentativas. Aguarde alguns minutos e tente novamente." },
});
publicCertificatesRouter.get("/products", light, paymentController.publicProducts);
publicCertificatesRouter.post("/checkout", checkoutLimit, paymentController.publicCheckout);
publicCertificatesRouter.get("/orders/:id", light, paymentController.publicOrderStatus);
