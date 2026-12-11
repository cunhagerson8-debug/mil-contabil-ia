import { createHash } from "node:crypto";
import type { PoolClient } from "pg";
import type { CommercialLeadRow, CommercialLeadStatusDb } from "../types/db.js";
import type { CommercialLeadListQuery, LeadIntent, LeadOrigin, LeadProduct } from "../validators/commercialLead.validators.js";
import { withPublicLeadContext } from "../db/withTenantContext.js";

export interface PublicCommercialLeadRowInput {
  name: string;
  whatsappE164: string;
  email: string | null;
  serviceInterest: string;
  voluntaryDetails: string | null;
  consentVersion: string;
  intent?: LeadIntent;
  product?: LeadProduct | null;
  origin?: LeadOrigin;
  requestId?: string | null;
}

export async function insertCommercialLead(
  client: PoolClient,
  input: PublicCommercialLeadRowInput,
  seller?: { userId: string; firmId: string },
): Promise<void> {
  const origin = input.origin ?? "other";
  const intent = input.intent ?? "other";
  if (input.requestId) {
    const receipt = createHash("sha256").update(JSON.stringify([
      origin, input.requestId, input.whatsappE164, seller?.userId ?? null,
    ])).digest("hex");
    const result = await client.query(
      "INSERT INTO commercial_lead_receipts(key) VALUES ($1) ON CONFLICT DO NOTHING", [receipt],
    );
    if (!result.rowCount) return;
  }
  // An identical submission is deduplicated only within a short window.
  const submissionKey = createHash("sha256").update(JSON.stringify([
    Math.floor(Date.now() / 300_000), input.name, input.whatsappE164, input.email,
    input.serviceInterest, input.voluntaryDetails, intent, input.product ?? null, origin, seller?.userId ?? null,
  ])).digest("hex");
  await client.query(
    `INSERT INTO commercial_leads (
       name, whatsapp_e164, email, service_interest, voluntary_details, consented_at, consent_version,
       intent, product, origin, request_id, submission_key, seller_id, seller_firm_id
     )
     VALUES ($1, $2, $3, $4, $5, now(), $6, $7, $8, $9, $10, $11, $12, $13)
     ON CONFLICT DO NOTHING`,
    [input.name, input.whatsappE164, input.email, input.serviceInterest, input.voluntaryDetails,
      input.consentVersion, intent, input.product ?? null, origin, input.requestId ?? null, submissionKey,
      seller?.userId ?? null, seller?.firmId ?? null],
  );
}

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
