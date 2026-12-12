import { aiContextRepository } from "../repositories/ai-context.repository.js";
import { commercialLeadRepository } from "../repositories/commercialLead.repository.js";
import { insertCommercialLead, type PublicCommercialLeadRowInput } from "../repositories/commercialLeadWrite.repository.js";
import { withPlatformContext, withPlatformReadOnlyContext, withTenantContext, type TenantContext } from "../db/withTenantContext.js";
import type { CommercialLeadDto, CommercialLeadStatus } from "../types/dto.js";
import type { CommercialLeadRow } from "../types/db.js";
import {
  normalizeBrazilianWhatsApp,
  publicCommercialLeadSchema,
  type CommercialLeadListQuery,
  type PublicCommercialLeadInput,
} from "../validators/commercialLead.validators.js";
import { ForbiddenError, NotFoundError, ServiceUnavailableError, ValidationError } from "../utils/errors.js";
import { commercialHeartbeatSeconds } from "../config/commercial-presence.js";

const CONSENT_VERSION = "mila-lead-v1";

interface PublicLeadRepository {
  insertIfNew(input: PublicCommercialLeadRowInput): Promise<void>;
}

function safeDatabaseCode(error: unknown): string {
  if (typeof error !== "object" || error === null || !("code" in error)) return "unknown";
  const code = error.code;
  return typeof code === "string" && /^[A-Z0-9_]{2,30}$/.test(code)
    ? code
    : "unknown";
}

function assertPlatformAdmin(ctx: TenantContext): void {
  if (ctx.role !== "platform_admin") {
    throw new ForbiddenError("Acesso restrito a administradores da plataforma.");
  }
}

export function toCommercialLeadDto(row: CommercialLeadRow): CommercialLeadDto {
  return {
    id: row.id,
    name: row.name,
    whatsapp: row.whatsapp_e164,
    email: row.email,
    serviceInterest: row.service_interest,
    voluntaryDetails: row.voluntary_details,
    consentedAt: row.consented_at,
    consentVersion: row.consent_version,
    status: row.status,
    intent: row.intent,
    product: row.product,
    origin: row.origin,
    sellerId: row.seller_id,
    lastContactedAt: row.last_contacted_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function toInput(input: PublicCommercialLeadInput): PublicCommercialLeadRowInput {
  const whatsappE164 = normalizeBrazilianWhatsApp(input.whatsapp);
  if (!whatsappE164) throw new ValidationError("Informe um WhatsApp válido.");
  const subscription = input.serviceInterest === "software_subscription" || input.serviceInterest === "both";
  const intent = input.intent ?? (subscription ? "subscription" : "other");
  return {
    name: input.name, whatsappE164, email: input.email?.toLowerCase() || null,
    serviceInterest: input.serviceInterest, voluntaryDetails: input.voluntaryDetails || null,
    consentVersion: CONSENT_VERSION, intent, origin: input.origin ?? "other",
    product: input.product ?? (intent === "subscription" || intent === "demo" ? "mil_contabil_ia" : null),
    requestId: input.requestId,
  };
}

export async function withVerifiedAdmin<T>(
  ctx: TenantContext,
  fn: (client: import("pg").PoolClient) => Promise<T>,
  readOnly = false,
): Promise<T> {
  assertPlatformAdmin(ctx);
  const transaction = readOnly ? withPlatformReadOnlyContext : withPlatformContext;
  return transaction(async client => {
    if (!(await aiContextRepository.assertPlatformAdmin(client, ctx.userId))) {
      throw new ForbiddenError("Usuário não autorizado como platform_admin.");
    }
    return fn(client);
  });
}

export async function withVerifiedSeller<T>(ctx: TenantContext, fn: (client: import("pg").PoolClient, firmId: string) => Promise<T>) {
  if (!ctx.firmId || (ctx.role !== "accountant" && ctx.role !== "firm_owner" && ctx.role !== "commercial_seller")) {
    throw new ForbiddenError("Acesso restrito a vendedores cadastrados.");
  }
  const firmId = ctx.firmId;
  return withTenantContext(ctx, async client => {
    const seller = await client.query("SELECT 1 FROM commercial_lead_sellers WHERE user_id = $1 AND firm_id = $2", [ctx.userId, firmId]);
    if (!seller.rowCount) throw new ForbiddenError("Acesso restrito a vendedores cadastrados.");
    return fn(client, firmId);
  });
}

export function createPublicCommercialLeadService(repository: PublicLeadRepository) {
  return {
    async submit(input: unknown): Promise<{ accepted: true }> {
      const validated = publicCommercialLeadSchema.parse(input);
      if (validated.website) return { accepted: true };

      try {
        await repository.insertIfNew(toInput(validated));
      } catch (error) {
        console.error("[commercial-leads] submission failed", { code: safeDatabaseCode(error) });
        throw new ServiceUnavailableError(
          "Não foi possível registrar sua solicitação agora. Tente novamente mais tarde.",
        );
      }

      return { accepted: true };
    },
  };
}

export const publicCommercialLeadService = createPublicCommercialLeadService(commercialLeadRepository);

export const commercialLeadService = {
  async listForPlatformAdmin(ctx: TenantContext, query: CommercialLeadListQuery) {
    return withVerifiedAdmin(ctx, async client => {
      const result = await commercialLeadRepository.list(client, query);
      return { leads: result.rows.map(toCommercialLeadDto), total: result.total, page: query.page, limit: query.limit };
    }, true);
  },

  async listForSeller(ctx: TenantContext, query: CommercialLeadListQuery) {
    return withVerifiedSeller(ctx, async client => {
      const result = await commercialLeadRepository.list(client, { ...query, seller: ctx.userId });
      return { leads: result.rows.map(toCommercialLeadDto), total: result.total, page: query.page, limit: query.limit };
    });
  },

  async createManual(ctx: TenantContext, raw: unknown, admin: boolean) {
    const input = toInput(publicCommercialLeadSchema.parse(raw));
    input.origin = "manual";
    if (admin) await withVerifiedAdmin(ctx, client => insertCommercialLead(client, input));
    else await withVerifiedSeller(ctx, (client, firmId) => insertCommercialLead(client, input, { userId: ctx.userId, firmId }));
    return { accepted: true };
  },

  async updateStatus(ctx: TenantContext, id: string, status: CommercialLeadStatus) {
    return withVerifiedAdmin(ctx, async client => {
      const row = await commercialLeadRepository.updateStatus(client, id, status, ctx.userId);
      if (!row) throw new NotFoundError("Solicitação comercial", id);
      return toCommercialLeadDto(row);
    });
  },

  async sellers(ctx: TenantContext) {
    return withVerifiedAdmin(ctx, async client => {
      const result = await client.query(
        `SELECT s.user_id AS id, u.full_name AS name,
            CASE WHEN u.role='commercial_seller' THEN s.firm_id END AS "firmId",
            f.name AS "firmName"
          FROM commercial_lead_sellers s JOIN users u ON u.id = s.user_id AND u.firm_id = s.firm_id
          JOIN firms f ON f.id=s.firm_id
          WHERE s.active AND u.status = 'active' AND u.deleted_at IS NULL AND u.role IN ('firm_owner', 'accountant', 'commercial_seller')
          ORDER BY u.full_name, s.user_id`,
      );
      return { sellers: result.rows };
    }, true);
  },

  async registerSeller(ctx: TenantContext, sellerId: string) {
    return withVerifiedAdmin(ctx, async client => {
      const result = await client.query(
        `INSERT INTO commercial_lead_sellers(user_id, firm_id)
          SELECT id, firm_id FROM users WHERE id = $1 AND firm_id IS NOT NULL
          AND status = 'active' AND role IN ('firm_owner', 'accountant')
          ON CONFLICT (user_id) DO UPDATE SET firm_id = EXCLUDED.firm_id, active = true`,
        [sellerId],
      );
      if (!result.rowCount) throw new ValidationError("Selecione um usuário ativo de escritório.");
    });
  },

  async assign(ctx: TenantContext, id: string, sellerId: string | null) {
    return withVerifiedAdmin(ctx, async client => {
      const seller = sellerId ? (await client.query(
        `SELECT s.firm_id FROM commercial_lead_sellers s
          JOIN users u ON u.id = s.user_id AND u.firm_id = s.firm_id
          WHERE s.user_id = $1 AND s.active AND u.status = 'active' AND u.role IN ('firm_owner', 'accountant', 'commercial_seller')
          FOR SHARE OF s, u`, [sellerId],
      )).rows[0] : null;
      if (sellerId && !seller) throw new ValidationError("Vendedor indisponível.");
      const { rows } = await client.query<CommercialLeadRow>(
        `UPDATE commercial_leads SET seller_id = $2, seller_firm_id = $3, updated_by = $4, updated_at = now()
          WHERE id = $1 RETURNING *`, [id, sellerId, seller?.firm_id ?? null, ctx.userId],
      );
      if (!rows[0]) throw new NotFoundError("Solicitação comercial", id);
      return toCommercialLeadDto(rows[0]);
    });
  },

  async distribute(ctx: TenantContext, firmId: string, limit: number) {
    return withVerifiedAdmin(ctx, async client => {
      // The public queue is global, so serialize distribution across offices.
      await client.query("SELECT pg_advisory_xact_lock(hashtextextended('mil:commercial-distribution', 0))");
      const { rows: sellers } = await client.query<{ id: string; load: number }>(`
        SELECT s.user_id AS id,
          (SELECT count(*)::int FROM commercial_leads l WHERE l.seller_id=s.user_id
            AND l.seller_firm_id=s.firm_id AND l.status NOT IN ('converted','closed','lost')) AS load
        FROM commercial_lead_sellers s JOIN users u ON u.id=s.user_id AND u.firm_id=s.firm_id
        WHERE s.firm_id=$1 AND s.active AND u.status='active' AND u.role='commercial_seller'
          AND u.deleted_at IS NULL AND EXISTS (
            SELECT 1 FROM commercial_presence p WHERE p.seller_id=s.user_id AND p.firm_id=s.firm_id
              AND p.session_version=u.session_version AND p.ended_at IS NULL AND NOT p.absent
              AND p.last_seen_at >= statement_timestamp()-make_interval(secs=>$2::int*3))
        ORDER BY (SELECT max(e.created_at) FROM commercial_lead_events e
          WHERE e.kind='assigned' AND e.next_value=s.user_id::text) NULLS FIRST, s.user_id
        FOR SHARE OF s,u`, [firmId, commercialHeartbeatSeconds]);
      if (!sellers.length) return { assigned: 0, available: 0 };

      const { rows: leads } = await client.query<{ id: string }>(`
        SELECT l.id FROM commercial_leads l WHERE l.seller_id IS NULL
          AND l.status IN ('new','waiting')
          AND l.origin IN ('institutional_site','certificates_page','mila','campaign')
          AND NOT EXISTS (SELECT 1 FROM commercial_lead_events e
            WHERE e.lead_id=l.id AND e.kind='assigned' AND e.next_value IS NOT NULL)
        ORDER BY l.created_at,l.id LIMIT $1 FOR UPDATE OF l SKIP LOCKED`, [limit]);

      for (const lead of leads) {
        const seller = sellers.reduce((next, item) => item.load < next.load ? item : next);
        await client.query(`UPDATE commercial_leads SET seller_id=$2, seller_firm_id=$3,
          updated_by=$4, updated_at=clock_timestamp() WHERE id=$1`, [lead.id, seller.id, firmId, ctx.userId]);
        seller.load++;
        sellers.splice(sellers.indexOf(seller), 1);
        sellers.push(seller);
      }
      return { assigned: leads.length, available: sellers.length };
    });
  },

  async history(ctx: TenantContext, id: string) {
    return withVerifiedAdmin(ctx, async client => {
      const result = await client.query(
        `SELECT e.id, e.kind, e.previous_value AS "previousValue", e.next_value AS "nextValue",
          e.note, e.created_at AS "createdAt", u.full_name AS "actorName"
          FROM commercial_lead_events e LEFT JOIN users u ON u.id = e.actor_id
          WHERE e.lead_id = $1 ORDER BY e.created_at DESC, e.id DESC LIMIT 100`, [id],
      );
      return { events: result.rows };
    }, true);
  },

  async recordContact(ctx: TenantContext, id: string, note: string) {
    return withVerifiedAdmin(ctx, async client => {
      const updated = await client.query(
        "UPDATE commercial_leads SET last_contacted_at = now(), updated_at = now(), updated_by = $2 WHERE id = $1",
        [id, ctx.userId],
      );
      if (!updated.rowCount) throw new NotFoundError("Solicitação comercial", id);
      await client.query(
        "INSERT INTO commercial_lead_events(lead_id, actor_id, kind, note) VALUES ($1, $2, 'contact', $3)",
        [id, ctx.userId, note],
      );
    });
  },
};
