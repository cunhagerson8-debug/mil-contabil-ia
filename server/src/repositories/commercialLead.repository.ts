import { insertCommercialLead, type PublicCommercialLeadRowInput } from "./commercialLeadWrite.repository.js";
import type { PoolClient } from "pg";
import type { CommercialLeadRow, CommercialLeadStatusDb } from "../types/db.js";
import type { CommercialLeadListQuery } from "../validators/commercialLead.validators.js";
import { withPublicLeadContext } from "../db/withTenantContext.js";

export type { PublicCommercialLeadRowInput } from "./commercialLeadWrite.repository.js";

export const commercialLeadRepository = {
  async insertIfNew(input: PublicCommercialLeadRowInput): Promise<void> {
    await withPublicLeadContext(client => insertCommercialLead(client, input));
  },

  async list(
    client: PoolClient,
    query: CommercialLeadListQuery,
  ): Promise<{ rows: CommercialLeadRow[]; total: number }> {
    const conditions: string[] = [];
    const params: unknown[] = [];
    if (query.status) {
      params.push(query.status);
      conditions.push(`status = $${params.length}`);
    }
    if (query.search) {
      params.push(`%${query.search.replace(/[\\%_]/g, "\\$&")}%`);
      conditions.push(
        `(name ILIKE $${params.length} ESCAPE '\\' OR whatsapp_e164 ILIKE $${params.length} ESCAPE '\\' OR email ILIKE $${params.length} ESCAPE '\\')`,
      );
    }

    for (const [column, value] of [
      ["origin", query.origin], ["intent", query.intent], ["product", query.product],
      ["seller_id", query.seller === "unassigned" || query.seller === "assigned" ? undefined : query.seller],
    ] as const) {
      if (value) conditions.push(column + " = $" + params.push(value));
    }
    if (query.seller === "unassigned") conditions.push("seller_id IS NULL");
    if (query.seller === "assigned") conditions.push("seller_id IS NOT NULL");
    if (query.from) conditions.push("created_at >= ($" + params.push(query.from) + "::date::timestamp AT TIME ZONE 'America/Sao_Paulo')");
    if (query.to) conditions.push("created_at < (($" + params.push(query.to) + "::date + 1)::timestamp AT TIME ZONE 'America/Sao_Paulo')");

    const where = conditions.length ? `WHERE ${conditions.join(" AND ")}` : "";
    const pageParams = [...params, query.limit, (query.page - 1) * query.limit];
    const [listResult, countResult] = await Promise.all([
      client.query<CommercialLeadRow>(
        `SELECT * FROM commercial_leads ${where}
         ORDER BY created_at DESC, id DESC
         LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
        pageParams,
      ),
      client.query<{ total: string }>(
        `SELECT count(*)::text AS total FROM commercial_leads ${where}`,
        params,
      ),
    ]);

    return {
      rows: listResult.rows,
      total: Number(countResult.rows[0]?.total ?? 0),
    };
  },

  async updateStatus(
    client: PoolClient,
    id: string,
    status: CommercialLeadStatusDb,
    userId: string,
  ): Promise<CommercialLeadRow | null> {
    const result = await client.query<CommercialLeadRow>(
      `UPDATE commercial_leads
       SET status = $2,
           updated_by = $3,
           updated_at = now(),
           last_contacted_at = CASE
             WHEN $2 = 'contacting' AND status IS DISTINCT FROM $2 THEN now()
             ELSE last_contacted_at
           END
       WHERE id = $1
       RETURNING *`,
      [id, status, userId],
    );
    return result.rows[0] ?? null;
  },
};
