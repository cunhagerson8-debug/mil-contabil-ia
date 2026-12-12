import { z } from "zod";
import {
  withPlatformContext,
  withPlatformReadOnlyContext,
  withTenantContext,
  type TenantContext,
} from "../db/withTenantContext.js";
import { subscriptionRepository } from "../repositories/subscription.repository.js";
import { ConflictError, ForbiddenError, NotFoundError, ValidationError } from "../utils/errors.js";

const uuid = z.uuid();
const timestamp = z.union([
  z.iso.datetime({ offset: true }),
  z.iso.date().transform((value) => value + "T00:00:00Z"),
]);
const subscriptionFields = {
  planId: uuid,
  status: z.enum(["trialing", "active", "past_due", "cancelled", "paused"]).optional(),
  currentPeriodStart: timestamp.optional(),
  currentPeriodEnd: timestamp,
  cancelAtPeriodEnd: z.boolean().optional(),
  paymentProvider: z.string().trim().min(1).max(100).nullable().optional(),
  paymentProviderRef: z.string().trim().min(1).max(255).nullable().optional(),
};
const createSchema = z.strictObject({ ...subscriptionFields, firmId: uuid });
const updateSchema = z.strictObject({
  ...subscriptionFields,
  cancelledAt: timestamp.nullable().optional(),
}).partial().refine((value) => Object.keys(value).length > 0, "Informe pelo menos um campo.");
const cancelSchema = z.strictObject({ atPeriodEnd: z.boolean().default(true) });

function requireAdmin(ctx: TenantContext): void {
  if (ctx.role !== "platform_admin" || ctx.firmId !== null) {
    throw new ForbiddenError();
  }
}

function requireOwner(ctx: TenantContext): string {
  if (ctx.role !== "firm_owner" || !ctx.firmId) {
    throw new ForbiddenError();
  }
  return ctx.firmId;
}

function requireValidPeriod(start: string | Date, end: string | Date): void {
  if (new Date(end).getTime() <= new Date(start).getTime()) {
    throw new ValidationError("O fim da vigência deve ser posterior ao início.");
  }
}

export const subscriptionService = {
  async listAdmin(ctx: TenantContext) {
    requireAdmin(ctx);
    return withPlatformReadOnlyContext((client) => subscriptionRepository.findAll(client));
  },

  async getByIdAdmin(ctx: TenantContext, subscriptionId: string) {
    requireAdmin(ctx);
    const id = uuid.parse(subscriptionId);
    return withPlatformReadOnlyContext(async (client) => {
      const subscription = await subscriptionRepository.findById(client, id);
      if (!subscription) throw new NotFoundError("Assinatura", id);
      return subscription;
    });
  },

  async list(ctx: TenantContext) {
    const firmId = requireOwner(ctx);
    return withTenantContext(ctx, (client) => subscriptionRepository.findAll(client, firmId));
  },

  async getById(ctx: TenantContext, subscriptionId: string) {
    const firmId = requireOwner(ctx);
    const id = uuid.parse(subscriptionId);
    return withTenantContext(ctx, async (client) => {
      const subscription = await subscriptionRepository.findById(client, id, firmId);
      if (!subscription) throw new NotFoundError("Assinatura", id);
      return subscription;
    });
  },

  async getCurrent(ctx: TenantContext) {
    const firmId = requireOwner(ctx);
    return withTenantContext(ctx, (client) => subscriptionRepository.findCurrentByFirm(client, firmId));
  },

  async listInvoices(ctx: TenantContext) {
    const firmId = requireOwner(ctx);
    return withTenantContext(ctx, (client) => subscriptionRepository.findInvoicesByFirm(client, firmId));
  },

  async getInvoice(ctx: TenantContext, invoiceId: string) {
    const firmId = requireOwner(ctx);
    const id = uuid.parse(invoiceId);
    return withTenantContext(ctx, async (client) => {
      const [invoice] = await subscriptionRepository.findInvoicesByFirm(client, firmId, id);
      if (!invoice) throw new NotFoundError("Fatura", id);
      return invoice;
    });
  },

  async create(ctx: TenantContext, payload: unknown) {
    requireAdmin(ctx);
    const actorId = uuid.parse(ctx.userId);
    const input = createSchema.parse(payload);
    const currentPeriodStart = input.currentPeriodStart ?? new Date().toISOString();
    requireValidPeriod(currentPeriodStart, input.currentPeriodEnd);

    return withPlatformContext(async (client) => {
      if (!await subscriptionRepository.findFirmForCreation(client, input.firmId)) {
        throw new NotFoundError("Escritório", input.firmId);
      }
      if (!await subscriptionRepository.planExists(client, input.planId)) {
        throw new NotFoundError("Plano", input.planId);
      }
      if (input.status !== "cancelled" && await subscriptionRepository.findCurrentByFirm(client, input.firmId)) {
        throw new ConflictError("Este escritório já possui uma assinatura vigente.");
      }

      const subscription = await subscriptionRepository.create(client, { ...input, currentPeriodStart });
      await subscriptionRepository.recordAdminAudit(client, actorId, subscription, "create");
      return subscription;
    });
  },

  async update(ctx: TenantContext, subscriptionId: string, payload: unknown) {
    requireAdmin(ctx);
    const actorId = uuid.parse(ctx.userId);
    const id = uuid.parse(subscriptionId);
    const input = updateSchema.parse(payload);

    return withPlatformContext(async (client) => {
      const existing = await subscriptionRepository.findForUpdate(client, id);
      if (!existing) throw new NotFoundError("Assinatura", id);
      if (input.currentPeriodStart !== undefined || input.currentPeriodEnd !== undefined) {
        requireValidPeriod(
          input.currentPeriodStart ?? existing.current_period_start,
          input.currentPeriodEnd ?? existing.current_period_end
        );
      }
      if (input.planId !== undefined && !await subscriptionRepository.planExists(client, input.planId)) {
        throw new NotFoundError("Plano", input.planId);
      }

      const subscription = await subscriptionRepository.update(client, id, input);
      if (!subscription) throw new NotFoundError("Assinatura", id);
      await subscriptionRepository.recordAdminAudit(client, actorId, subscription, "update");
      return subscription;
    });
  },

  async cancel(ctx: TenantContext, subscriptionId: string, payload: unknown = {}) {
    requireAdmin(ctx);
    const actorId = uuid.parse(ctx.userId);
    const id = uuid.parse(subscriptionId);
    const { atPeriodEnd } = cancelSchema.parse(payload);

    return withPlatformContext(async (client) => {
      const subscription = await subscriptionRepository.cancel(client, id, atPeriodEnd);
      if (!subscription) throw new NotFoundError("Assinatura", id);
      await subscriptionRepository.recordAdminAudit(client, actorId, subscription, "cancel");
      return subscription;
    });
  },
};
