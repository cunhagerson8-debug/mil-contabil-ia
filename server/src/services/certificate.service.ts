
import {
  withTenantContext,
  type TenantContext,
} from "../db/withTenantContext.js";

import {
  certificateRepository,
  type CertificateCreateInput,
} from "../repositories/certificate.repository.js";
import { ForbiddenError, NotFoundError, ValidationError } from "../utils/errors.js";
import { companyRepository } from "../repositories/company.repository.js";

export const certificateService = {
  async listByCompany(ctx: TenantContext, companyId: string) {
    return withTenantContext(ctx, async (client) => {
      const company = await companyRepository.findById(client, companyId);
      if (!company) throw new NotFoundError("Empresa", companyId);
      return certificateRepository.listByCompany(client, company.id);
    });
  },

  async create(
    ctx: TenantContext,
    data: CertificateCreateInput
  ) {
    if (!["firm_owner", "accountant"].includes(ctx.role)) {
      throw new ForbiddenError("Sem permissão para cadastrar certificados.");
    }

    if (!ctx.firmId) {
      throw new ForbiddenError("Escritório não identificado.");
    }

    return withTenantContext(ctx, async (client) => {
      const result = await client.query(
        `SELECT cnpj
         FROM companies
         WHERE id = $1
           AND firm_id = $2
           AND deleted_at IS NULL`,
        [data.companyId, ctx.firmId]
      );

      if (result.rows.length === 0) {
        throw new NotFoundError("Empresa", data.companyId);
      }

      const normalize = (value: string) =>
        value.replace(/\D/g, "");

      if (normalize(result.rows[0].cnpj) !== normalize(data.cnpj)) {
        throw new ValidationError("O CNPJ do certificado não corresponde ao da empresa.");
      }

      if (!data.titular.trim() || !data.vaultReference.trim()) {
        throw new ValidationError("Titular e referência do cofre são obrigatórios.");
      }

      const isDate = (value: string) =>
        /^\d{4}-\d{2}-\d{2}$/.test(value) &&
        !Number.isNaN(Date.parse(value));

      if (!isDate(data.validFrom) || !isDate(data.validUntil)) {
        throw new ValidationError("Datas do certificado inválidas.");
      }

      if (data.validUntil < data.validFrom) {
        throw new ValidationError("A validade final não pode ser anterior à inicial.");
      }

      return certificateRepository.create(client, data);
    });
  },
};
