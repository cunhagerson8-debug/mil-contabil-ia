import { Router, type Request, type Response, type RequestHandler } from "express";
import rateLimit from "express-rate-limit";
import { z } from "zod";
import { Payment } from "mercadopago";
import { createSandboxCertificateCheckout } from "../services/certificate-test-checkout.js";
import { CertificateWebhookSignatureError, getCertificateTestSeller, verifyCertificateWebhook } from "../services/certificate-mercadopago-sandbox.js";
import { withPlatformContext, withPlatformReadOnlyContext, withTenantContext } from "../db/withTenantContext.js";
import { requireAuth } from "../middleware/requireAuth.js";
import { requireRole } from "../middleware/requireRole.js";
import {
  audit, certificateOrderStatus, certificateProduct, createCertificateOrder,
  issuanceInput, orderInput, partnerCode, recordCertificatePayment, updateCertificateIssuance,
} from "../services/certificate-commerce.js";
import { NotFoundError, ServiceUnavailableError, UnauthorizedError } from "../utils/errors.js";

function handle(handler: (req: Request, res: Response) => Promise<void>): RequestHandler {
  return (req, res, next) => {
    void handler(req, res).catch((error: unknown) => {
      if (error && typeof error === "object" && "code" in error && typeof error.code === "string"
        && /^[0-9A-Z]{5}$/.test(error.code) && error.code !== "23505") {
        next(new ServiceUnavailableError("Operação de certificados indisponível."));
        return;
      }
      next(error);
    });
  };
}

function publicSalesEnabled(): boolean {
  return process.env.CERTIFICATE_SALES_ENABLED === "true";
}

export const publicCertificateSales = Router();
publicCertificateSales.use(rateLimit({ windowMs: 60_000, limit: 15, standardHeaders: "draft-8", legacyHeaders: false }));
publicCertificateSales.use((_req, res, next) => {
  res.setHeader("Cache-Control", "no-store");
  next();
});
publicCertificateSales.get("/catalog", handle(async (_req, res) => {
  const products = await withPlatformReadOnlyContext(async client => (await client.query(
    "SELECT code, price_cents FROM certificate_sale_products ORDER BY code",
  )).rows);
  res.json({ products: publicSalesEnabled() ? products : products.map(product => ({
    code: product.code,
    price_cents: null,
  })) });
}));
publicCertificateSales.post("/orders", handle(async (req, res) => {
  if (!publicSalesEnabled()) throw new ServiceUnavailableError("Solicite atendimento para confirmar as condições comerciais.");
  const input = orderInput.parse(req.body);
  const result = await withPlatformContext(client => createCertificateOrder(client, input));
  res.status(201).json(result);
}));
publicCertificateSales.get("/orders/:id", handle(async (req, res) => {
  const id = z.uuid().parse(req.params.id);
  const key = z.string().regex(/^[a-f0-9]{64}$/).parse(req.get("X-Certificate-Access"));
  res.json(await withPlatformReadOnlyContext(client => certificateOrderStatus(client, id, key)));
}));

export const certificateSalesWebhook = Router();
certificateSalesWebhook.post("/mercadopago", rateLimit({ windowMs: 60_000, limit: 300 }), handle(async (req, res) => {
  const secret = process.env.CERTIFICATE_SALES_MP_WEBHOOK_SECRET;
  if (!secret || process.env.NODE_ENV === "production") {
    throw new ServiceUnavailableError("Conciliação de certificados indisponível.");
  }
  const queryId = z.string().regex(/^\d{1,30}$/).safeParse(req.query["data.id"]);
  const bodyId: unknown = req.body?.data?.id;
  const signature = req.get("x-signature");
  const requestId = req.get("x-request-id");
  let failure: CertificateWebhookSignatureError["diagnosticCode"]
    | "payment_lookup_failed" | "payment_id_mismatch" | "payment_live_mode_mismatch" | "payment_seller_mismatch" | undefined;
  let signatureValid = false;
  if (process.env.NODE_ENV === "test" && process.env.CERTIFICATE_SALES_WEBHOOK_DIAGNOSTICS === "true") {
    const start = process.hrtime.bigint();
    res.once("finish", () => {
      if (!failure) return;
      console.info(JSON.stringify({
        codigo: failure,
        horario: new Date().toISOString(),
        statusHttp: res.statusCode,
        duracaoMs: Number(process.hrtime.bigint() - start) / 1e6,
        assinaturaPresente: Boolean(signature),
        requestIdPresente: Boolean(requestId),
        idQueryValido: queryId.success,
        idCorpoPresente: bodyId !== undefined,
        idsCoincidem: queryId.success && (bodyId === queryId.data
          || (typeof bodyId === "number" && String(bodyId) === queryId.data)),
        assinaturaValida: signatureValid,
      }));
    });
  }
  if (!queryId.success) {
    failure = "notification_id_invalid";
    throw queryId.error;
  }
  const id = queryId.data;
  try {
    verifyCertificateWebhook({ secret, dataId: id, bodyId, signature, requestId });
    signatureValid = true;
  } catch (error) {
    if (error instanceof CertificateWebhookSignatureError) failure = error.diagnosticCode;
    throw error;
  }
  const { client, sellerId } = await getCertificateTestSeller();
  const gateway = new Payment(client);
  const payment = await gateway.get({ id }).catch(() => {
    failure = "payment_lookup_failed";
    throw new ServiceUnavailableError("Não foi possível confirmar o pagamento.");
  });
  if (String(payment.id) !== id) failure = "payment_id_mismatch";
  else if (payment.live_mode !== false) failure = "payment_live_mode_mismatch";
  else if (String(payment.collector_id) !== sellerId) failure = "payment_seller_mismatch";
  if (failure) {
    throw new UnauthorizedError("Notificação inválida.");
  }
  await withPlatformContext(client => recordCertificatePayment(client, {
    id, reference: payment.external_reference ?? "", amount: payment.transaction_amount ?? 0,
    currency: payment.currency_id ?? "", status: payment.status ?? "", method: payment.payment_method_id ?? "",
    updatedAt: payment.date_last_updated,
  }));
  res.sendStatus(204);
}));

export const adminCertificateSales = Router();
adminCertificateSales.use(requireAuth, requireRole("platform_admin"));
adminCertificateSales.get("/", handle(async (_req, res) => {
  res.json(await withPlatformReadOnlyContext(async client => ({
    products: (await client.query("SELECT * FROM certificate_sale_products ORDER BY code")).rows,
    partners: (await client.query("SELECT id, code, name, kind, active FROM certificate_sale_partners ORDER BY code LIMIT 100")).rows,
    stock: (await client.query("SELECT total, reserved, consumed, total - reserved - consumed AS available FROM certificate_sale_stock")).rows[0],
    orders: (await client.query(
      `SELECT o.id, o.product, o.origin, o.price_cents, o.payment_state, o.issuance_state,
        o.commission_cents, o.commission_state, o.created_at, p.method, p.status AS payment_status, partner.code AS partner
       FROM certificate_sale_orders o LEFT JOIN certificate_sale_payments p ON p.order_id = o.id
       LEFT JOIN certificate_sale_partners partner ON partner.id = o.partner_id
       ORDER BY o.created_at DESC LIMIT 100`,
    )).rows,
    totals: (await client.query(
      `SELECT count(*)::int AS orders, coalesce(sum(price_cents) FILTER (WHERE payment_state = 'paid'), 0)::text AS paid_cents,
       count(*) FILTER (WHERE issuance_state = 'issued')::int AS issued,
       coalesce(sum(commission_cents) FILTER (WHERE payment_state = 'paid' AND commission_state = 'held'), 0)::text AS held_cents
       FROM certificate_sale_orders`,
    )).rows[0],
    history: (await client.query(
      "SELECT order_id, action, created_at FROM certificate_sale_audit ORDER BY id DESC LIMIT 100",
    )).rows,
  })));
}));
adminCertificateSales.put("/prices/:product", handle(async (req, res) => {
  const product = certificateProduct.parse(req.params.product);
  const { cents } = z.object({ cents: z.number().int().positive().max(100000000).nullable() }).strict().parse(req.body);
  await withPlatformContext(async client => {
    await client.query("UPDATE certificate_sale_products SET price_cents = $2 WHERE code = $1", [product, cents]);
    await audit(client, "price_changed:" + product, undefined, req.tenantContext!.userId);
  });
  res.sendStatus(204);
}));
adminCertificateSales.get("/orders/:id/contact", handle(async (req, res) => {
  const id = z.uuid().parse(req.params.id);
  const contact = await withPlatformContext(async client => {
    const { rows: [customer] } = await client.query(
      `SELECT c.name, c.email FROM certificate_sale_customers c
       JOIN certificate_sale_orders o ON o.customer_id = c.id WHERE o.id = $1`, [id],
    );
    if (!customer) throw new NotFoundError("Pedido", id);
    await audit(client, "contact_accessed", id, req.tenantContext!.userId);
    return customer;
  });
  res.setHeader("Cache-Control", "no-store");
  res.json(contact);
}));
adminCertificateSales.put("/partners/:code", handle(async (req, res) => {
  const code = partnerCode.parse(req.params.code);
  const common = { name: z.string().trim().min(2).max(120), active: z.boolean() };
  const input = z.discriminatedUnion("kind", [
    z.object({ ...common, kind: z.literal("firm"), firmId: z.uuid() }).strict(),
    z.object({ ...common, kind: z.literal("independent") }).strict(),
  ]).parse(req.body);
  await withPlatformContext(async client => {
    const changed = await client.query(
      `INSERT INTO certificate_sale_partners (code, name, active, kind, firm_id) VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (code) DO UPDATE SET name = EXCLUDED.name, active = EXCLUDED.active
       WHERE certificate_sale_partners.kind = EXCLUDED.kind
         AND certificate_sale_partners.firm_id IS NOT DISTINCT FROM EXCLUDED.firm_id`,
      [code, input.name, input.active, input.kind, input.kind === "firm" ? input.firmId : null],
    );
    if (!changed.rowCount) throw new UnauthorizedError("O vínculo de um código existente não pode ser trocado.");
    await audit(client, "partner_changed:" + code, undefined, req.tenantContext!.userId);
  });
  res.sendStatus(204);
}));
adminCertificateSales.patch("/orders/:id/issuance", handle(async (req, res) => {
  const id = z.uuid().parse(req.params.id);
  const input = issuanceInput.parse(req.body);
  await withPlatformContext(client => updateCertificateIssuance(client, id, input, req.tenantContext!.userId));
  res.sendStatus(204);
}));
adminCertificateSales.post("/orders/:id/sandbox-checkout", handle(async (req, res) => {
  const id = z.uuid().parse(req.params.id);
  res.json(await createSandboxCertificateCheckout(id, req.tenantContext!.userId));
}));

export const partnerCertificateSales = Router();
partnerCertificateSales.use(requireAuth, requireRole("firm_owner"));
partnerCertificateSales.get("/", handle(async (req, res) => {
  const context = req.tenantContext!;
  const result = await withTenantContext(context, async client => (await client.query(
    "SELECT id, product, origin, payment_state, issuance_state, commission_cents, created_at FROM certificate_sale_orders ORDER BY created_at DESC LIMIT 100",
  )).rows);
  res.json({ orders: result });
}));
