import {
  ConflictError,
  ForbiddenError,
  ValidationError,
} from "../utils/errors.js";
import { z } from "zod";
import type { TenantContext } from "../db/withTenantContext.js";
import type { CompanyPlanCode } from "./company-billing-pricing.service.js";

const DAY_IN_MILLISECONDS = 24 * 60 * 60 * 1000;
const uuid = z.uuid();

export function requireBillingReader(ctx: TenantContext): string {
  if (!ctx.firmId || !["firm_owner", "accountant"].includes(ctx.role)) {
    throw new ForbiddenError();
  }
  return ctx.firmId;
}

export function requireFirmOwner(ctx: TenantContext): string {
  if (ctx.role !== "firm_owner" || !ctx.firmId) {
    throw new ForbiddenError();
  }
  return ctx.firmId;
}

export function requirePlatformAdmin(ctx: TenantContext): string {
  if (ctx.role !== "platform_admin" || ctx.firmId !== null) {
    throw new ForbiddenError();
  }
  return uuid.parse(ctx.userId);
}

export function createTrialWindow(start: Date, durationDays: number) {
  if (!Number.isInteger(durationDays) || durationDays <= 0) {
    throw new ValidationError("A duração do período de teste deve ser positiva.");
  }

  const end = new Date(start.getTime() + durationDays * DAY_IN_MILLISECONDS);
  if (!Number.isFinite(end.getTime())) {
    throw new ValidationError("A duração configurada para o teste é inválida.");
  }
  return { start, end };
}

export function getRenewalPlan(
  currentPlan: string,
  pendingPlan: string | null,
): CompanyPlanCode {
  const plan = pendingPlan ?? currentPlan;
  if (plan === "essential" || plan === "professional" || plan === "enterprise") {
    return plan;
  }
  throw new ValidationError("O plano agendado para renovação é inválido.");
}

export function getPlanChangeEffectiveAt(
  status: string,
  currentPeriodEnd: string | null,
  cancelAtPeriodEnd: boolean,
): string {
  if (!["active", "trialing"].includes(status) || !currentPeriodEnd) {
    throw new ConflictError(
      "A alteração de plano exige uma assinatura ativa ou em teste com próximo vencimento definido.",
    );
  }
  if (cancelAtPeriodEnd) {
    throw new ConflictError(
      "Não é possível agendar alteração de plano para uma assinatura em cancelamento.",
    );
  }
  return currentPeriodEnd;
}

export function assertCanCancel(
  status: string,
  hasPeriodEnd: boolean,
  atPeriodEnd: boolean,
): void {
  if (["cancelled", "expired"].includes(status)) {
    throw new ConflictError("A assinatura já foi encerrada.");
  }
  if (atPeriodEnd && !hasPeriodEnd) {
    throw new ConflictError(
      "A assinatura ainda não possui período confirmado; solicite cancelamento imediato.",
    );
  }
}

export function dueTransitionStatus(
  previousStatus: string,
  previousCancelAtPeriodEnd: boolean,
  previousProviderStatus?: string | null,
): "cancelled" | "expired" | "pending" {
  if (previousStatus === "trialing" && !previousCancelAtPeriodEnd) {
    return previousProviderStatus === "authorized" ? "pending" : "expired";
  }
  return "cancelled";
}
