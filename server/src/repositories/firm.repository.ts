import type { PoolClient } from "pg";

export async function readPlatformDashboard(client: PoolClient) {
  const { rows: [row] } = await client.query(`
    WITH visible_firms AS (
      SELECT id FROM firms WHERE deleted_at IS NULL
    ), visible_companies AS (
      SELECT c.id, c.firm_id, c.nome_fantasia, c.status
      FROM companies c JOIN visible_firms f ON f.id = c.firm_id
      WHERE c.deleted_at IS NULL
    )
    SELECT
      COALESCE((
        SELECT jsonb_agg(jsonb_build_object(
          'id', c.id, 'nomeFantasia', c.nome_fantasia,
          'status', CASE c.status WHEN 'ativa' THEN 'Ativa' WHEN 'inativa' THEN 'Inativa'
            WHEN 'em_abertura' THEN 'Em Abertura' ELSE 'Em Encerramento' END,
          'certificadoDigitalValidade', cert.valid_until
        ) ORDER BY c.nome_fantasia, c.id)
        FROM visible_companies c
        LEFT JOIN LATERAL (
          SELECT valid_until FROM digital_certificates
          WHERE company_id = c.id AND revoked_at IS NULL
          ORDER BY valid_until DESC LIMIT 1
        ) cert ON true
      ), '[]'::jsonb) AS companies,
      COALESCE((
        SELECT jsonb_agg(jsonb_build_object(
          'companyId', cl.company_id,
          'status', CASE cl.status WHEN 'ativo' THEN 'Ativo' WHEN 'inativo' THEN 'Inativo' ELSE 'Prospecto' END
        ))
        FROM clients cl JOIN visible_firms f ON f.id = cl.firm_id
        WHERE cl.deleted_at IS NULL AND (cl.company_id IS NULL OR EXISTS (
          SELECT 1 FROM visible_companies c WHERE c.id = cl.company_id AND c.firm_id = cl.firm_id
        ))
      ), '[]'::jsonb) AS clients,
      COALESCE((
        SELECT jsonb_agg(jsonb_build_object(
          'id', o.id, 'companyId', o.company_id, 'nome', o.nome,
          'competencia', o.competencia, 'vencimento', o.vencimento, 'valor', o.valor,
          'status', CASE o.status WHEN 'vencida' THEN 'Vencida' WHEN 'em_dia' THEN 'Em Dia'
            WHEN 'proxima_vencimento' THEN 'Próxima do Vencimento' ELSE 'Não Aplicável' END
        ) ORDER BY o.vencimento, o.id)
        FROM tax_obligations o JOIN visible_companies c ON c.id = o.company_id AND c.firm_id = o.firm_id
        WHERE o.deleted_at IS NULL
      ), '[]'::jsonb) AS obligations,
      COALESCE((
        SELECT jsonb_agg(jsonb_build_object(
          'companyId', i.company_id, 'status', 'Emitida',
          'dataEmissao', i.data_emissao, 'valorTotal', i.valor_total
        ))
        FROM invoices i JOIN visible_companies c ON c.id = i.company_id AND c.firm_id = i.firm_id
        WHERE i.status = 'emitida' AND i.data_emissao >= date_trunc('month', CURRENT_DATE) - interval '6 months'
      ), '[]'::jsonb) AS invoices,
      COALESCE((
        SELECT jsonb_agg(jsonb_build_object(
          'id', a.id, 'companyId', a.company_id, 'title', a.title,
          'severity', a.severity, 'category', a.category, 'read', a.read
        ) ORDER BY a.created_at DESC, a.id)
        FROM alerts a JOIN visible_firms f ON f.id = a.firm_id
        WHERE a.company_id IS NULL OR EXISTS (
          SELECT 1 FROM visible_companies c WHERE c.id = a.company_id AND c.firm_id = a.firm_id
        )
      ), '[]'::jsonb) AS alerts
  `);
  return row;
}

export interface FirmRow {
  id: string;
  name: string;
  trade_name: string | null;
  cnpj: string;
  status: string;
  email: string | null;
  phone: string | null;
  logo_url: string | null;
  primary_color: string | null;
  timezone: string | null;
  trial_ends_at: Date | null;
  created_at: Date;
  updated_at: Date;
  deleted_at: Date | null;
}

export interface FirmIdentityRow {
  id: string;
  name: string;
  trade_name: string | null;
  logo_url: string | null;
  primary_color: string | null;
}

export interface CreateFirmInput {
  name: string;
  trade_name?: string | null;
  cnpj: string;
  status?: string;
  email?: string | null;
  phone?: string | null;
  logo_url?: string | null;
  primary_color?: string | null;
  timezone?: string | null;
  trial_ends_at?: Date | null;
}

export interface UpdateFirmInput {
  name?: string;
  trade_name?: string | null;
  cnpj?: string;
  status?: string;
  email?: string | null;
  phone?: string | null;
  logo_url?: string | null;
  primary_color?: string | null;
  timezone?: string | null;
  trial_ends_at?: Date | null;
}

export async function createFirm(
  client: PoolClient,
  input: CreateFirmInput
): Promise<FirmRow> {
  const result = await client.query<FirmRow>(
    `
      INSERT INTO firms (
        name,
        trade_name,
        cnpj,
        status,
        email,
        phone,
        logo_url,
        primary_color,
        timezone,
        trial_ends_at
      )
      VALUES (
        $1, $2, $3, $4, $5,
        $6, $7, $8, $9, $10
      )
      RETURNING
        id,
        name,
        trade_name,
        cnpj,
        status,
        email,
        phone,
        logo_url,
        primary_color,
        timezone,
        trial_ends_at,
        created_at,
        updated_at,
        deleted_at
    `,
    [
      input.name,
      input.trade_name ?? null,
      input.cnpj,
      input.status ?? "trial",
      input.email ?? null,
      input.phone ?? null,
      input.logo_url ?? null,
      input.primary_color ?? null,
      input.timezone ?? "America/Sao_Paulo",
      input.trial_ends_at ?? null,
    ]
  );

  return result.rows[0];
}

export async function findFirmById(
  client: PoolClient,
  firmId: string
): Promise<FirmRow | null> {
  const result = await client.query<FirmRow>(
    `
      SELECT
        id,
        name,
        trade_name,
        cnpj,
        status,
        email,
        phone,
        logo_url,
        primary_color,
        timezone,
        trial_ends_at,
        created_at,
        updated_at,
        deleted_at
      FROM firms
      WHERE id = $1
        AND deleted_at IS NULL
      LIMIT 1
    `,
    [firmId]
  );

  return result.rows[0] ?? null;
}

export async function findFirmIdentity(
  client: PoolClient,
  firmId: string,
): Promise<FirmIdentityRow | null> {
  const result = await client.query<FirmIdentityRow>(
    `
      SELECT id, name, trade_name, logo_url, primary_color
      FROM firms
      WHERE id = $1
        AND deleted_at IS NULL
      LIMIT 1
    `,
    [firmId]
  );

  return result.rows[0] ?? null;
}

export async function findFirmByCnpj(
  client: PoolClient,
  cnpj: string
): Promise<FirmRow | null> {
  const result = await client.query<FirmRow>(
    `
      SELECT
        id,
        name,
        trade_name,
        cnpj,
        status,
        email,
        phone,
        logo_url,
        primary_color,
        timezone,
        trial_ends_at,
        created_at,
        updated_at,
        deleted_at
      FROM firms
      WHERE cnpj = $1
        AND deleted_at IS NULL
      LIMIT 1
    `,
    [cnpj]
  );

  return result.rows[0] ?? null;
}

export async function listFirms(
  client: PoolClient
): Promise<FirmRow[]> {
  const result = await client.query<FirmRow>(
    `
      SELECT
        id,
        name,
        trade_name,
        cnpj,
        status,
        email,
        phone,
        logo_url,
        primary_color,
        timezone,
        trial_ends_at,
        created_at,
        updated_at,
        deleted_at
      FROM firms
      WHERE deleted_at IS NULL
      ORDER BY name ASC
    `
  );

  return result.rows;
}

export async function updateFirm(
  client: PoolClient,
  firmId: string,
  input: UpdateFirmInput
): Promise<FirmRow | null> {
  const fields: string[] = [];
  const values: unknown[] = [];

  const addField = (column: string, value: unknown) => {
    values.push(value);
    fields.push(`${column} = $${values.length}`);
  };

  if (input.name !== undefined) {
    addField("name", input.name);
  }

  if (input.trade_name !== undefined) {
    addField("trade_name", input.trade_name);
  }

  if (input.cnpj !== undefined) {
    addField("cnpj", input.cnpj);
  }

  if (input.status !== undefined) {
    addField("status", input.status);
  }

  if (input.email !== undefined) {
    addField("email", input.email);
  }

  if (input.phone !== undefined) {
    addField("phone", input.phone);
  }

  if (input.logo_url !== undefined) {
    addField("logo_url", input.logo_url);
  }

  if (input.primary_color !== undefined) {
    addField("primary_color", input.primary_color);
  }

  if (input.timezone !== undefined) {
    addField("timezone", input.timezone);
  }

  if (input.trial_ends_at !== undefined) {
    addField("trial_ends_at", input.trial_ends_at);
  }

  if (fields.length === 0) {
    return findFirmById(client, firmId);
  }

  values.push(firmId);

  const result = await client.query<FirmRow>(
    `
      UPDATE firms
      SET
        ${fields.join(", ")},
        updated_at = now()
      WHERE id = $${values.length}
        AND deleted_at IS NULL
      RETURNING
        id,
        name,
        trade_name,
        cnpj,
        status,
        email,
        phone,
        logo_url,
        primary_color,
        timezone,
        trial_ends_at,
        created_at,
        updated_at,
        deleted_at
    `,
    values
  );

  return result.rows[0] ?? null;
}

export async function softDeleteFirm(
  client: PoolClient,
  firmId: string
): Promise<boolean> {
  const result = await client.query(
    `
      UPDATE firms
      SET
        deleted_at = now(),
        updated_at = now()
      WHERE id = $1
        AND deleted_at IS NULL
    `,
    [firmId]
  );

  return (result.rowCount ?? 0) > 0;
}
