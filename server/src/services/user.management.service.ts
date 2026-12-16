import type { PoolClient } from "pg";
import { createHash, randomBytes } from "node:crypto";
import { TenantContext, withPlatformContext, withTenantContext } from "../db/withTenantContext.js";
import { userManagementRepository, UserFilters } from "../repositories/user.management.repository.js";
import { aiContextRepository } from "../repositories/ai-context.repository.js";
import { findFirmById } from "../repositories/firm.repository.js";
import { toManagedUserDto } from "../mappers/user.mapper.js";
import { ConflictError, ForbiddenError, NotFoundError, ValidationError } from "../utils/errors.js";
import { env } from "../config/env.js";
import { emailService } from "./email.service.js";
import type { HrPermission } from "../types/hr-permissions.js";

// Nesta etapa, platform_admin só pode convidar diretamente para o comando do
// escritório; company_manager/company_user exigem vínculo de empresa e serão
// tratados em etapa separada.
const PLATFORM_ADMIN_INVITE_ROLES = new Set(["firm_owner", "accountant"]);

const OWNER_INVITE_ROLES = new Set(["accountant", "company_manager", "company_user"]);

function withInvitationScope<T>(
  ctx: TenantContext,
  run: (client: PoolClient, firmId: string | null, roles: string[]) => Promise<T>,
) {
  if (ctx.role === "platform_admin" && !ctx.firmId) {
    return withPlatformContext(async client => {
      if (!await aiContextRepository.assertPlatformAdmin(client, ctx.userId)) {
        throw new ForbiddenError("Acesso não autorizado.");
      }
      return run(client, null, [...PLATFORM_ADMIN_INVITE_ROLES]);
    });
  }
  const firmId = ctx.firmId;
  if (ctx.role !== "firm_owner" || !firmId) throw new ForbiddenError("Acesso não autorizado.");
  return withTenantContext(ctx, client => run(client, firmId, [...OWNER_INVITE_ROLES]));
}

// A transação já terminou. Não repetir o envio em caso de resposta incerta.
async function deliverInvitation(data: Parameters<typeof emailService.sendInvitationEmail>[0]) {
  try {
    await emailService.sendInvitationEmail(data);
    return true;
  } catch {
    console.error("[invite] Não foi possível confirmar o envio do convite.");
    return false;
  }
}

export function createInvitationCredentials() {
  const token = randomBytes(32).toString("base64url");
  return {
    token,
    tokenHash: createHash("sha256").update(token).digest("hex"),
    expiresAt: new Date(Date.now() + env.inviteTokenTtlHours * 60 * 60 * 1000),
  };
}

export const userManagementService = {
  async list(ctx: TenantContext, filters: UserFilters) {
    return withTenantContext(ctx, async (client) => {
      const users = await userManagementRepository.findAll(client, filters);
      return users.map((user) => toManagedUserDto(user));
    });
  },

  async getById(ctx: TenantContext, id: string) {
    return withTenantContext(ctx, async (client) => {
      const user = await userManagementRepository.findById(client, id);
      if (!user) throw new NotFoundError("Usuário", id);
      const access = await userManagementRepository.findCompanyAccess(client, id);
      const hrPermissions = await userManagementRepository.findHrPermissions(client, id);
      return {
        ...toManagedUserDto(user, hrPermissions),
        companyAccess: access.map((item) => item.company_id),
        canManageCompanies: access.length > 0 ? access.some((item) => item.can_manage) : undefined,
      };
    });
  },

  async replaceHrPermissions(
    ctx: TenantContext,
    userId: string,
    companyId: string,
    permissions: HrPermission[],
  ) {
    if (ctx.role !== "firm_owner" || !ctx.firmId) {
      throw new ForbiddenError("Somente o firm_owner pode administrar permissões de RH.");
    }

    return withTenantContext(ctx, async (client) => {
      const user = await userManagementRepository.findById(client, userId);
      if (
        !user
        || user.firm_id !== ctx.firmId
        || !["company_manager", "company_user"].includes(user.role)
      ) {
        throw new NotFoundError("Usuário do portal", userId);
      }

      const companyResult = await client.query<{ id: string }>(
        `SELECT id FROM companies WHERE id = $1 AND firm_id = $2`,
        [companyId, ctx.firmId],
      );
      if (!companyResult.rows[0]) {
        throw new NotFoundError("Empresa", companyId);
      }

      await userManagementRepository.replaceHrPermissions(client, {
        userId,
        companyId,
        grantedBy: ctx.userId,
        permissions,
      });

      return {
        userId,
        companyId,
        permissions,
      };
    });
  },

  async updateStatus(ctx: TenantContext, id: string, status: string) {
    return withTenantContext(ctx, async (client) => {
      const user = await userManagementRepository.updateStatus(client, id, status);
      if (!user) throw new NotFoundError("Usuário", id);
      return toManagedUserDto(user);
    });
  },

  async updateRole(ctx: TenantContext, id: string, role: string) {
    return withTenantContext(ctx, async (client) => {
      const user = await userManagementRepository.updateRole(client, id, role);
      if (!user) throw new NotFoundError("Usuário", id);
      return toManagedUserDto(user);
    });
  },

  async invite(ctx: TenantContext, data: { email: string; fullName: string; role: string; firmId?: string }) {
    const { user, token, expiresAt } = await createInvitedUser(ctx, data);
    const emailSent = await deliverInvitation({ to: user.email, fullName: user.fullName, token, expiresAt });
    return { user, emailSent };
  },

  async pendingInvitations(ctx: TenantContext) {
    return withInvitationScope(ctx, (client, firmId, roles) =>
      userManagementRepository.pendingInvitations(client, firmId, roles));
  },

  async resendInvitation(ctx: TenantContext, invitationId: string) {
    const mail = await withInvitationScope(ctx, async (client, firmId, roles) => {
      // Trava o convite ainda aberto. Uma repetição da mesma versão não pode gerar outro envio.
      const [user] = await userManagementRepository.pendingInvitations(client, firmId, roles, invitationId);
      if (!user) throw new ConflictError("Convite indisponível ou já substituído. Atualize a lista.");
      const { token, tokenHash, expiresAt } = createInvitationCredentials();
      await userManagementRepository.createInvitation(client, {
        userId: user.id, tokenHash, expiresAt, createdBy: ctx.userId,
      });
      return { to: user.email, fullName: user.fullName, token, expiresAt };
    });
    return { emailSent: await deliverInvitation(mail) };
  },
};

async function createInvitedUser(ctx: TenantContext, data: { email: string; fullName: string; role: string; firmId?: string }) {
  {
    if (ctx.role === "platform_admin") {
      return withPlatformContext(async (client) => {
        // firmId veio do frontend como dado solicitado, não como autorização:
        // revalida platform_admin no banco antes de aceitar qualquer coisa do payload.
        const isPlatformAdmin = await aiContextRepository.assertPlatformAdmin(client, ctx.userId);
        if (!isPlatformAdmin) throw new ForbiddenError("Usuário não autorizado como platform_admin.");

        if (!PLATFORM_ADMIN_INVITE_ROLES.has(data.role)) {
          throw new ValidationError("Um administrador da plataforma só pode convidar firm_owner ou accountant nesta etapa.");
        }
        if (!data.firmId) {
          throw new ValidationError("Selecione o escritório contábil para o novo usuário.");
        }

        const firm = await findFirmById(client, data.firmId);
        if (!firm) throw new NotFoundError("Escritório", data.firmId);

        const invitation = createInvitationCredentials();
        const user = await userManagementRepository.invite(client, {
          email: data.email,
          fullName: data.fullName,
          role: data.role,
          firmId: firm.id,
          invitedBy: ctx.userId,
          tokenHash: invitation.tokenHash,
          expiresAt: invitation.expiresAt,
        });
        return { user: toManagedUserDto(user), token: invitation.token, expiresAt: invitation.expiresAt };
      });
    }

    if (ctx.role !== "firm_owner" || !ctx.firmId || !OWNER_INVITE_ROLES.has(data.role)) {
      throw new ForbiddenError("Perfil de convite não autorizado.");
    }
    // Usuário de escritório: firmId externo é ignorado — sempre o próprio ctx.firmId sob RLS.
    return withTenantContext(ctx, async (client) => {
      const invitation = createInvitationCredentials();
      const user = await userManagementRepository.invite(client, {
        email: data.email,
        fullName: data.fullName,
        role: data.role,
        firmId: ctx.firmId!,
        invitedBy: ctx.userId,
        tokenHash: invitation.tokenHash,
        expiresAt: invitation.expiresAt,
      });
      return { user: toManagedUserDto(user), token: invitation.token, expiresAt: invitation.expiresAt };
    });
  }
}
