import type { PoolClient } from "pg";

export interface CertificateCreateInput {
  companyId: string;
  titular: string;
  cnpj: string;
  vaultReference: string;
  validFrom: string;
  validUntil: string;
}

export const certificateRepository = {
  async listByCompany(client: PoolClient, companyId: string) {
    const { rows } = await client.query(
      `SELECT id, titular, cnpj, valid_from::text AS "validFrom", valid_until::text AS "validUntil",
              created_at AS "createdAt",
              CASE
                WHEN revoked_at IS NOT NULL THEN 'Revogado'
                WHEN CURRENT_DATE < valid_from THEN 'Ainda não vigente'
                WHEN CURRENT_DATE > valid_until THEN 'Vencido'
                WHEN valid_until <= CURRENT_DATE + 30 THEN 'Próximo do vencimento'
                ELSE 'Válido'
              END AS status
       FROM digital_certificates WHERE company_id = $1
       ORDER BY created_at DESC, id DESC`,
      [companyId],
    );
    return rows;
  },

  async create(client: PoolClient, data: CertificateCreateInput) {
    const result = await client.query(
      `
      INSERT INTO digital_certificates (
        company_id,
        titular,
        cnpj,
        vault_reference,
        valid_from,
        valid_until
      )
      VALUES ($1, $2, $3, $4, $5, $6)
      RETURNING
        id,
        company_id,
        titular,
        cnpj,
        valid_from,
        valid_until,
        created_at
      `,
      [
        data.companyId,
        data.titular,
        data.cnpj,
        data.vaultReference,
        data.validFrom,
        data.validUntil,
      ]
    );

    return result.rows[0];
  },
};
