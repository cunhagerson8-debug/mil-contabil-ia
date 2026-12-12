import { Router, type Request, type Response, type RequestHandler } from "express";
import { z } from "zod";
import { ServiceUnavailableError } from "../utils/errors.js";
import { commercialLeadService } from "../services/commercialLead.service.js";
import { commercialLeadAssignmentSchema, commercialLeadContactSchema, commercialLeadIdSchema,
  commercialLeadListQuerySchema } from "../validators/commercialLead.validators.js";

function handle(fn: (req: Request, res: Response) => Promise<void>): RequestHandler {
  return (req, res, next) => void fn(req, res).catch(error => {
    const code: unknown = error?.code;
    if (typeof code !== "string" || !/^[0-9A-Z]{5}$/.test(code)) return next(error);
    console.error("[commercial-leads] operation failed", { code });
    next(new ServiceUnavailableError("Operação comercial indisponível."));
  });
}
import { adminCommercialLeadController } from "../controllers/adminCommercialLead.controller.js";
import { requireAuth, requireCommercialAuth } from "../middleware/requireAuth.js";
import { requireRole } from "../middleware/requireRole.js";

export const adminCommercialLeadRouter = Router();

adminCommercialLeadRouter.use(requireAuth, requireRole("platform_admin"));
adminCommercialLeadRouter.get("/", adminCommercialLeadController.list);
adminCommercialLeadRouter.patch("/:id/status", adminCommercialLeadController.updateStatus);


adminCommercialLeadRouter.post("/", handle(async (req, res) => {
  res.status(202).json(await commercialLeadService.createManual(req.tenantContext!, req.body, true));
}));
adminCommercialLeadRouter.get("/sellers", handle(async (req, res) => {
  res.json(await commercialLeadService.sellers(req.tenantContext!));
}));
adminCommercialLeadRouter.post("/distribution", handle(async (req, res) => {
  const { firmId, limit } = z.object({ firmId: z.uuid(), limit: z.int().min(1).max(50) }).strict().parse(req.body);
  res.json(await commercialLeadService.distribute(req.tenantContext!, firmId, limit));
}));
adminCommercialLeadRouter.put("/sellers/:id", handle(async (req, res) => {
  await commercialLeadService.registerSeller(req.tenantContext!, commercialLeadIdSchema.parse(req.params.id));
  res.sendStatus(204);
}));
adminCommercialLeadRouter.patch("/:id/assignment", handle(async (req, res) => {
  const { sellerId } = commercialLeadAssignmentSchema.parse(req.body);
  const lead = await commercialLeadService.assign(req.tenantContext!, commercialLeadIdSchema.parse(req.params.id), sellerId);
  res.json({ lead });
}));
adminCommercialLeadRouter.get("/:id/history", handle(async (req, res) => {
  res.json(await commercialLeadService.history(req.tenantContext!, commercialLeadIdSchema.parse(req.params.id)));
}));
adminCommercialLeadRouter.post("/:id/contacts", handle(async (req, res) => {
  const { note } = commercialLeadContactSchema.parse(req.body);
  await commercialLeadService.recordContact(req.tenantContext!, commercialLeadIdSchema.parse(req.params.id), note);
  res.sendStatus(204);
}));

export const sellerCommercialLeadRouter = Router();
sellerCommercialLeadRouter.use(requireCommercialAuth);
sellerCommercialLeadRouter.get("/", handle(async (req, res) => {
  res.json(await commercialLeadService.listForSeller(req.tenantContext!, commercialLeadListQuerySchema.parse(req.query)));
}));
sellerCommercialLeadRouter.post("/", handle(async (req, res) => {
  res.status(202).json(await commercialLeadService.createManual(req.tenantContext!, req.body, false));
}));
