import type { Request, Response, NextFunction } from "express";
import { z } from "zod";
import { paymentService } from "../payments/payment.service.js";

const subscriptionCheckoutSchema = z.object({ planId: z.string().uuid() });
const certificateCheckoutSchema = z.object({
  productId: z.string().uuid(),
  companyId: z.string().uuid().nullish(),
});
const productSchema = z.object({
  id: z.string().uuid().optional(),
  code: z.string().trim().min(2).max(50),
  kind: z.enum(["e-cpf", "e-cnpj"]),
  name: z.string().trim().min(2).max(120),
  description: z.string().trim().max(500).nullish(),
  priceAmount: z.number().positive().max(100000),
  validityMonths: z.number().int().min(1).max(60).default(12),
  isActive: z.boolean().default(true),
});
const fulfillSchema = z.object({ note: z.string().trim().max(500).nullish() });
const idSchema = z.string().uuid();

const one = (v: unknown): string | undefined => (typeof v === "string" ? v : Array.isArray(v) ? String(v[0]) : undefined);

type H = (req: Request, res: Response) => Promise<void>;
const wrap = (fn: H) => (req: Request, res: Response, next: NextFunction) => { fn(req, res).catch(next); };

export const paymentController = {
  subscriptionCheckout: wrap(async (req, res) => {
    const { planId } = subscriptionCheckoutSchema.parse(req.body);
    res.status(201).json(await paymentService.createSubscriptionCheckout(req.tenantContext!, planId));
  }),
  certificateCheckout: wrap(async (req, res) => {
    const input = certificateCheckoutSchema.parse(req.body);
    res.status(201).json(await paymentService.createCertificateCheckout(req.tenantContext!, input));
  }),
  listPayments: wrap(async (req, res) => { res.json({ payments: await paymentService.listPayments(req.tenantContext!) }); }),
  getPayment: wrap(async (req, res) => {
    res.json({ payment: await paymentService.getPayment(req.tenantContext!, idSchema.parse(req.params.id)) });
  }),
  listProducts: wrap(async (req, res) => { res.json({ products: await paymentService.listProducts(req.tenantContext!) }); }),
  upsertProduct: wrap(async (req, res) => {
    const input = productSchema.parse({ ...req.body, id: req.params.id ?? req.body?.id });
    res.status(req.params.id ? 200 : 201).json({ product: await paymentService.upsertProduct(req.tenantContext!, input) });
  }),
  listOrders: wrap(async (req, res) => { res.json({ orders: await paymentService.listOrders(req.tenantContext!) }); }),
  fulfillOrder: wrap(async (req, res) => {
    const { note } = fulfillSchema.parse(req.body ?? {});
    res.json({ order: await paymentService.fulfillOrder(req.tenantContext!, idSchema.parse(req.params.id), note) });
  }),

  // Webhook público: autenticidade garantida pela assinatura HMAC, não por JWT.
  webhook: wrap(async (req, res) => {
    const dataId = one(req.query["data.id"]) ?? (typeof req.body?.data?.id === "string" || typeof req.body?.data?.id === "number" ? String(req.body.data.id) : undefined);
    const topic = one(req.query.type) ?? one(req.query.topic) ?? (typeof req.body?.type === "string" ? req.body.type : undefined);
    // O id usado na verificação é o da query string (é o que o MP assina).
    const signedId = one(req.query["data.id"]);
    const result = await paymentService.handleWebhook({
      signature: req.header("x-signature"),
      requestId: req.header("x-request-id"),
      dataId: signedId ?? dataId,
      topic,
    });
    res.status(200).json(result);
  }),
};
