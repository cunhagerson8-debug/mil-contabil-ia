// ============================================================
// Controller: Assinaturas / Cobrança
// ============================================================

import {
  Request,
  Response,
  NextFunction,
} from "express";

import { subscriptionService } from "../services/subscription.service.js";

export const subscriptionController = {
  async list(
    req: Request,
    res: Response,
    next: NextFunction
  ): Promise<void> {
    try {
      const ctx = req.tenantContext!;
      const subscriptions = ctx.role === "platform_admin"
        ? await subscriptionService.listAdmin(ctx)
        : await subscriptionService.list(ctx);

      res.json({ subscriptions });
    } catch (err) {
      next(err);
    }
  },

  async getById(
    req: Request,
    res: Response,
    next: NextFunction
  ): Promise<void> {
    try {
      const ctx = req.tenantContext!;
      const subscription = ctx.role === "platform_admin"
        ? await subscriptionService.getByIdAdmin(ctx, req.params.id)
        : await subscriptionService.getById(ctx, req.params.id);

      res.json({ subscription });
    } catch (err) {
      next(err);
    }
  },

  async getCurrent(
    req: Request,
    res: Response,
    next: NextFunction
  ): Promise<void> {
    try {
      const subscription =
        await subscriptionService.getCurrent(
          req.tenantContext!
        );

      res.json({ subscription });
    } catch (err) {
      next(err);
    }
  },

  async create(
    req: Request,
    res: Response,
    next: NextFunction
  ): Promise<void> {
    try {
      const subscription =
        await subscriptionService.create(
          req.tenantContext!,
          req.body
        );

      res.status(201).json({ subscription });
    } catch (err) {
      next(err);
    }
  },

  async listInvoices(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const invoices = await subscriptionService.listInvoices(req.tenantContext!);
      res.json({ invoices });
    } catch (err) {
      next(err);
    }
  },

  async getInvoice(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const invoice = await subscriptionService.getInvoice(req.tenantContext!, req.params.id);
      res.json({ invoice });
    } catch (err) {
      next(err);
    }
  },

  async update(
    req: Request,
    res: Response,
    next: NextFunction
  ): Promise<void> {
    try {
      const subscription =
        await subscriptionService.update(
          req.tenantContext!,
          req.params.id,
          req.body
        );

      res.json({ subscription });
    } catch (err) {
      next(err);
    }
  },

  async cancel(
    req: Request,
    res: Response,
    next: NextFunction
  ): Promise<void> {
    try {
      const subscription =
        await subscriptionService.cancel(
          req.tenantContext!,
          req.params.id,
          req.body
        );

      res.json({ subscription });
    } catch (err) {
      next(err);
    }
  },
};
