import { Router, type Request, type Response, type RequestHandler } from "express";
import { z } from "zod";
import { requireAuth, requireCommercialAuth } from "../middleware/requireAuth.js";
import { requireRole } from "../middleware/requireRole.js";
import { commercialSellerService, sellerFilters, sellerInput } from "../services/commercialSeller.service.js";
import { ServiceUnavailableError } from "../utils/errors.js";
import { commercialLeadContactSchema } from "../validators/commercialLead.validators.js";

function handle(handler: (req: Request, res: Response) => Promise<void>): RequestHandler {
  return (req, res, next) => {
    res.setHeader("Cache-Control", "no-store");
    void handler(req, res).catch(error => {
      const code: unknown = error?.code;
      if (code !== "23505" && typeof code === "string" && /^[0-9A-Z]{5}$/.test(code)) {
        console.error("[commercial-sellers] operation failed", { code });
        next(new ServiceUnavailableError("Operação comercial indisponível."));
      } else next(error);
    });
  };
}

const id = (req: Request) => z.uuid().parse(req.params.id);
const access = z.object({ enabled: z.boolean() }).strict();

export const adminSellerRouter = Router();
adminSellerRouter.use(requireAuth, requireRole("platform_admin"));
adminSellerRouter.get("/", handle(async (req, res) => {
  res.json(await commercialSellerService.list(req.tenantContext!, sellerFilters.parse(req.query)));
}));
adminSellerRouter.get("/firms", handle(async (req, res) => {
  res.json(await commercialSellerService.firms(req.tenantContext!));
}));
adminSellerRouter.post("/", handle(async (req, res) => {
  res.status(201).json(await commercialSellerService.create(req.tenantContext!, sellerInput.parse(req.body)));
}));
adminSellerRouter.get("/:id", handle(async (req, res) => {
  res.json(await commercialSellerService.detail(req.tenantContext!, id(req)));
}));
adminSellerRouter.patch("/:id/access", handle(async (req, res) => {
  res.json(await commercialSellerService.setAccess(req.tenantContext!, id(req), access.parse(req.body).enabled));
}));
adminSellerRouter.post("/:id/invitation", handle(async (req, res) => {
  res.status(201).json(await commercialSellerService.invite(req.tenantContext!, id(req)));
}));

export const sellerProfileRouter = Router();
sellerProfileRouter.use(requireCommercialAuth, requireRole("commercial_seller"));
sellerProfileRouter.get("/profile", handle(async (req, res) => {
  res.json(await commercialSellerService.profile(req.tenantContext!));
}));
sellerProfileRouter.get("/commercial-leads/:id/contacts", handle(async (req, res) => {
  res.json(await commercialSellerService.contacts(req.tenantContext!, id(req)));
}));
sellerProfileRouter.post("/commercial-leads/:id/contacts", handle(async (req, res) => {
  const { note } = commercialLeadContactSchema.parse(req.body);
  await commercialSellerService.recordContact(req.tenantContext!, id(req), note);
  res.sendStatus(204);
}));
