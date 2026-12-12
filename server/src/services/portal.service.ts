import { TenantContext, withTenantContext } from "../db/withTenantContext.js";
import { portalRepository } from "../repositories/portal.repository.js";
import { clientRepository } from "../repositories/client.repository.js";
import { ForbiddenError, NotFoundError } from "../utils/errors.js";

export const portalService = {
  async listDocuments(ctx: TenantContext, clientId: string) {
    return withTenantContext(ctx, (client) => portalRepository.findDocuments(client, clientId));
  },

  async createDocument(ctx: TenantContext, data: { clientId: string; nome: string; categoria: string; storageKey: string; tamBytes?: number }) {
    return withTenantContext(ctx, (client) =>
      portalRepository.createDocument(client, { ...data, uploadedBy: ctx.userId })
    );
  },

  async listGuides(ctx: TenantContext, clientId: string) {
    return withTenantContext(ctx, (client) => portalRepository.findGuides(client, clientId));
  },

  async createGuide(ctx: TenantContext, data: { clientId: string; titulo: string; descricao?: string; tipo: string; valor: number; vencimento: string; codigoBarras?: string; taxObligationId?: string }) {
    return withTenantContext(ctx, (client) => portalRepository.createGuide(client, data));
  },

  async markGuidePaid(ctx: TenantContext, id: string) {
    return withTenantContext(ctx, async (client) => {
      const guide = await portalRepository.markGuidePaid(client, id);
      if (!guide) throw new NotFoundError("Guia", id);
      return guide;
    });
  },

  async listMessages(ctx: TenantContext, clientId: string) {
    return withTenantContext(ctx, (client) => portalRepository.findMessages(client, clientId));
  },

  async createMessage(ctx: TenantContext, data: { clientId: string; assunto: string; corpo: string; remetente: string; respostaId?: string }) {
    const allowedRoles = data.remetente === "escritorio" ? ["firm_owner", "accountant"] : ["company_manager", "company_user"];
    if (!allowedRoles.includes(ctx.role)) throw new ForbiddenError();
    return withTenantContext(ctx, async (client) => {
      if (!await clientRepository.findById(client, data.clientId)) {
        throw new NotFoundError("Cliente", data.clientId);
      }
      if (data.respostaId && !await portalRepository.hasMessageForClient(client, data.respostaId, data.clientId)) {
        throw new NotFoundError("Mensagem original", data.respostaId);
      }
      try {
        return await portalRepository.createMessage(client, { ...data, senderUserId: ctx.userId });
      } catch (error) {
        // The original can be removed or moved between the read and the insert.
        if (data.respostaId && error instanceof Error && "constraint" in error
          && error.constraint === "fk_portal_messages_reply_client") {
          throw new NotFoundError("Mensagem original", data.respostaId);
        }
        throw error;
      }
    });
  },

  async markMessageRead(ctx: TenantContext, id: string) {
    return withTenantContext(ctx, async (client) => {
      const msg = await portalRepository.markMessageRead(client, id);
      if (!msg) throw new NotFoundError("Mensagem", id);
      return msg;
    });
  },
};
