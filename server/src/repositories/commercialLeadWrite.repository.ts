import { createHash } from "node:crypto";
import type { PoolClient } from "pg";
import type { LeadIntent, LeadOrigin, LeadProduct } from "../validators/commercialLead.validators.js";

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
