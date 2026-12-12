import type { PoolClient } from "pg";
import { z } from "zod";
import { withPlatformReadOnlyContext, type TenantContext } from "../db/withTenantContext.js";
import { userManagementRepository } from "../repositories/user.management.repository.js";
import { userRepository } from "../repositories/user.repository.js";
import { ConflictError, ForbiddenError, NotFoundError } from "../utils/errors.js";
import { normalizeBrazilianWhatsApp } from "../validators/commercialLead.validators.js";
import { withVerifiedAdmin, withVerifiedSeller } from "./commercialLead.service.js";
import { createInvitationCredentials } from "./user.management.service.js";

export const sellerInput = z.object({
  firmId: z.uuid(),
  fullName: z.string().trim().min(2).max(120),
  email: z.string().trim().pipe(z.email().max(254)).transform(value => value.toLowerCase()),
  whatsapp: z.string().trim().max(24).transform(value => normalizeBrazilianWhatsApp(value))
    .refine(value => value !== null, "Informe um WhatsApp comercial válido."),
  notes: z.string().trim().max(1000).optional(),
}).strict();

export const sellerFilters = z.object({
  search: z.string().trim().max(120).optional(),
  status: z.enum(["invited", "active", "suspended"]).optional(),
}).strict();

async function audit(client: PoolClient, id: string, actor: string, action: string) {
  await client.query("INSERT INTO commercial_seller_events(seller_id, actor_id, action) VALUES ($1, $2, $3)", [id, actor, action]);
}

async function lockAccount(client: PoolClient, id: string) {
  const { rows } = await client.query<{ status: string; has_password: boolean }>(
    `SELECT u.status, u.password_hash IS NOT NULL AS has_password
     FROM users u JOIN commercial_lead_sellers s ON s.user_id = u.id AND s.firm_id = u.firm_id
     WHERE u.id = $1 AND u.role = 'commercial_seller' AND u.deleted_at IS NULL
     FOR UPDATE OF u, s`, [id],
  );
  if (!rows[0]) throw new NotFoundError("Vendedor", id);
  return rows[0];
}

export async function createSellerInTransaction(client: PoolClient, actor: string, input: z.infer<typeof sellerInput>) {
  const firm = await client.query("SELECT id FROM firms WHERE id = $1 AND deleted_at IS NULL", [input.firmId]);
  if (!firm.rowCount) throw new NotFoundError("Escritório", input.firmId);
  if (await userRepository.findByEmailAnyFirm(client, input.email)) {
    throw new ConflictError("Já existe uma conta com este e-mail.");
  }
  const credentials = createInvitationCredentials();
  const user = await userManagementRepository.invite(client, {
    ...input, role: "commercial_seller", invitedBy: actor,
    tokenHash: credentials.tokenHash, expiresAt: credentials.expiresAt,
  });
  await client.query("UPDATE users SET phone = $2 WHERE id = $1", [user.id, input.whatsapp]);
  await client.query(
    "INSERT INTO commercial_lead_sellers(user_id, firm_id, admin_notes) VALUES ($1, $2, $3)",
    [user.id, input.firmId, input.notes || null],
  );
  await audit(client, user.id, actor, "created");
  await audit(client, user.id, actor, "invited");
  return { id: user.id, invitation: { token: credentials.token, expiresAt: credentials.expiresAt } };
}

export const commercialSellerService = {
  async create(ctx: TenantContext, input: z.infer<typeof sellerInput>) {
    return withVerifiedAdmin(ctx, client => createSellerInTransaction(client, ctx.userId, input));
  },

  async list(ctx: TenantContext, { search, status }: z.infer<typeof sellerFilters>) {
    return withVerifiedAdmin(ctx, async client => {
      const { rows } = await client.query(
        `SELECT u.id, u.full_name AS "fullName", u.email, u.phone AS whatsapp,
           u.status, u.last_login_at AS "lastAccessAt", s.created_at AS "createdAt", s.admin_notes AS notes,
           f.name AS "firmName", f.id AS "firmId",
           count(l.id)::int AS "leadCount", count(l.id) FILTER (WHERE l.status = 'converted')::int AS "salesCount"
         FROM commercial_lead_sellers s JOIN users u ON u.id = s.user_id AND u.firm_id = s.firm_id
         JOIN firms f ON f.id = s.firm_id
         LEFT JOIN commercial_leads l ON l.seller_id = s.user_id AND l.seller_firm_id = s.firm_id
         WHERE u.role = 'commercial_seller' AND u.deleted_at IS NULL
           AND ($1::text IS NULL OR strpos(lower(u.full_name), lower($1)) > 0 OR strpos(lower(u.email::text), lower($1)) > 0)
           AND ($2::text IS NULL OR u.status::text = $2)
         GROUP BY u.id, s.user_id, f.id ORDER BY u.full_name, u.id LIMIT 200`,
        [search || null, status ?? null],
      );
      return { sellers: rows };
    }, true);
  },

  async firms(ctx: TenantContext) {
    return withVerifiedAdmin(ctx, async client => {
      const { rows } = await client.query("SELECT id, name FROM firms WHERE deleted_at IS NULL ORDER BY name, id");
      return { firms: rows };
    }, true);
  },

  async setAccess(ctx: TenantContext, id: string, enabled: boolean) {
    return withVerifiedAdmin(ctx, async client => {
      const account = await lockAccount(client, id);
      const status = enabled ? (account.has_password ? "active" : "invited") : "suspended";
      if (account.status === status) return { status };
      if (account.status === "deactivated") throw new ConflictError("A conta está desativada.");
      await client.query("UPDATE users SET status = $2, session_version = session_version + 1, updated_at = now() WHERE id = $1", [id, status]);
      await client.query("UPDATE commercial_lead_sellers SET active = $2 WHERE user_id = $1", [id, enabled]);
      if (!enabled) await client.query("UPDATE commercial_recruitment_links SET revoked_at=now() WHERE recruiter_id=$1 AND revoked_at IS NULL", [id]);
      await audit(client, id, ctx.userId, enabled ? "reactivated" : "blocked");
      return { status };
    });
  },

  async invite(ctx: TenantContext, id: string) {
    return withVerifiedAdmin(ctx, async client => {
      // Match the invitation acceptance lock order (invitation, then account).
      await userManagementRepository.revokePendingInvitations(client, id);
      const account = await lockAccount(client, id);
      if (account.status !== "invited" || account.has_password) throw new ConflictError("A conta não está aguardando senha.");
      const credential = createInvitationCredentials();
      await userManagementRepository.createInvitation(client, { userId: id, createdBy: ctx.userId,
        tokenHash: credential.tokenHash, expiresAt: credential.expiresAt });
      await audit(client, id, ctx.userId, "invited");
      return { invitation: { token: credential.token, expiresAt: credential.expiresAt } };
    });
  },

  async detail(ctx: TenantContext, id: string) {
    return withVerifiedAdmin(ctx, async client => {
      const seller = await client.query(
        `SELECT u.id, u.full_name AS "fullName", u.email, u.phone AS whatsapp
         FROM commercial_lead_sellers s JOIN users u ON u.id = s.user_id
         WHERE u.id = $1 AND u.role = 'commercial_seller' AND u.deleted_at IS NULL`, [id],
      );
      if (!seller.rows[0]) throw new NotFoundError("Vendedor", id);
      const { rows: activity } = await client.query(
        `SELECT action, e.created_at AS "createdAt", u.full_name AS "actorName"
         FROM commercial_seller_events e LEFT JOIN users u ON u.id = e.actor_id
         WHERE e.seller_id = $1 ORDER BY e.created_at DESC, e.id DESC LIMIT 100`, [id],
      );
      const { rows: portfolio } = await client.query(
        `SELECT l.id, l.name, l.whatsapp_e164 AS whatsapp, l.status, l.intent, l.product
         FROM commercial_leads l JOIN commercial_lead_sellers s ON s.user_id = l.seller_id AND s.firm_id = l.seller_firm_id
         WHERE s.user_id = $1 ORDER BY l.created_at DESC, l.id DESC LIMIT 100`, [id],
      );
      return { seller: seller.rows[0], activity, portfolio };
    }, true);
  },

  async profile(ctx: TenantContext) {
    if (ctx.role !== "commercial_seller") throw new ForbiddenError("Perfil comercial necessário.");
    return withPlatformReadOnlyContext(async client => {
      const { rows } = await client.query(
        `SELECT u.id, u.full_name AS "fullName", u.email, u.phone AS whatsapp, u.last_login_at AS "lastAccessAt"
         FROM users u JOIN commercial_lead_sellers s ON s.user_id = u.id AND s.firm_id = u.firm_id
         WHERE u.id = $1 AND u.firm_id = $2 AND u.role = 'commercial_seller' AND u.status = 'active'
           AND u.deleted_at IS NULL AND s.active`, [ctx.userId, ctx.firmId],
      );
      if (!rows[0]) throw new ForbiddenError("Acesso comercial indisponível.");
      return { seller: rows[0] };
    });
  },

  async contacts(ctx: TenantContext, leadId: string) {
    return withVerifiedSeller(ctx, async client => {
      const lead = await client.query("SELECT id FROM commercial_leads WHERE id = $1", [leadId]);
      if (!lead.rowCount) throw new NotFoundError("Lead", leadId);
      const { rows } = await client.query(
        `SELECT id, note, created_at AS "createdAt" FROM commercial_lead_events
         WHERE lead_id = $1 AND kind = 'contact' AND actor_id = $2
         ORDER BY created_at DESC, id DESC LIMIT 100`, [leadId, ctx.userId],
      );
      return { contacts: rows };
    });
  },

  async recordContact(ctx: TenantContext, leadId: string, note: string) {
    return withVerifiedSeller(ctx, async client => {
      const result = await client.query(
        `INSERT INTO commercial_lead_events(lead_id, actor_id, kind, note)
         SELECT id, $2, 'contact', $3 FROM commercial_leads WHERE id = $1`, [leadId, ctx.userId, note],
      );
      if (!result.rowCount) throw new NotFoundError("Lead", leadId);
    });
  },
};
