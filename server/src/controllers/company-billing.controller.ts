import type { NextFunction, Request, Response } from "express";
import { companyBillingService } from "../services/company-billing.service.js";
import { receiveMercadoPagoWebhook } from "../services/company-billing-webhook.service.js";

function companyPayload(req: Request): unknown {
  return { ...req.body, companyId: req.params.companyId };
}

function stringQuery(value: unknown): string | string[] | undefined {
  if (typeof value === "string") return value;
  if (!Array.isArray(value)) return undefined;
  const values: string[] = [];
  for (const item of value) {
    if (typeof item !== "string") return undefined;
    values.push(item);
  }
  return values;
}

export const companyBillingController = {
  async mercadoPagoWebhook(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      res.status(200).json(await receiveMercadoPagoWebhook({
        signature: req.headers["x-signature"],
        requestId: req.headers["x-request-id"],
        dataId: stringQuery(req.query["data.id"]),
        queryType: stringQuery(req.query.type),
        queryTopic: stringQuery(req.query.topic),
        body: req.body,
      }));
    } catch (error) {
      next(error);
    }
  },

  async preview(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      res.json({
        preview: await companyBillingService.preview(
          req.tenantContext!,
          companyPayload(req),
        ),
      });
    } catch (error) {
      next(error);
    }
  },

  async getByCompany(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      res.json({
        subscription: await companyBillingService.getByCompany(
          req.tenantContext!,
          req.params.companyId,
        ),
      });
    } catch (error) {
      next(error);
    }
  },

  async getHistory(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      res.json({
        history: await companyBillingService.getHistory(
          req.tenantContext!,
          req.params.companyId,
        ),
      });
    } catch (error) {
      next(error);
    }
  },

  async getPayments(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      res.json({
        payments: await companyBillingService.getPayments(
          req.tenantContext!,
          req.params.companyId,
        ),
      });
    } catch (error) {
      next(error);
    }
  },

  async startCheckout(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      res.status(201).json({
        checkout: await companyBillingService.startCheckout(
          req.tenantContext!,
          companyPayload(req),
        ),
      });
    } catch (error) {
      next(error);
    }
  },

  async registerPending(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const subscription = await companyBillingService.registerPending(
        req.tenantContext!,
        companyPayload(req),
      );
      res.status(201).json({ subscription });
    } catch (error) {
      next(error);
    }
  },

  async startTrial(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const subscription = await companyBillingService.startTrial(
        req.tenantContext!,
        companyPayload(req),
      );
      res.status(201).json({ subscription });
    } catch (error) {
      next(error);
    }
  },

  async schedulePlanChange(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      res.json({
        subscription: await companyBillingService.schedulePlanChange(
          req.tenantContext!,
          req.params.id,
          req.body,
        ),
      });
    } catch (error) {
      next(error);
    }
  },

  async prepareRenewal(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      res.json({
        renewal: await companyBillingService.prepareRenewal(
          req.tenantContext!,
          req.params.id,
        ),
      });
    } catch (error) {
      next(error);
    }
  },

  async cancel(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      res.json({
        subscription: await companyBillingService.cancel(
          req.tenantContext!,
          req.params.id,
          req.body,
        ),
      });
    } catch (error) {
      next(error);
    }
  },

  async getTrialSettings(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      res.json({ settings: await companyBillingService.getTrialSettings(req.tenantContext!) });
    } catch (error) {
      next(error);
    }
  },

  async configureTrialDuration(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      res.json({
        settings: await companyBillingService.configureTrialDuration(
          req.tenantContext!,
          req.body,
        ),
      });
    } catch (error) {
      next(error);
    }
  },

  async processDueTransitions(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      res.json({
        transitions: await companyBillingService.processDueTransitions(
          req.tenantContext!,
        ),
      });
    } catch (error) {
      next(error);
    }
  },

  async findFailedJobs(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      res.json({
        jobs: await companyBillingService.findFailedJobs(req.tenantContext!),
      });
    } catch (error) {
      next(error);
    }
  },

  async reprocessFailedJob(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      res.json({
        job: await companyBillingService.reprocessFailedJob(
          req.tenantContext!,
          req.params.id,
        ),
      });
    } catch (error) {
      next(error);
    }
  },
};
