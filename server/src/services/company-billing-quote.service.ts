import type { PoolClient } from "pg";
import { companyRepository } from "../repositories/company.repository.js";
import { employeeRepository } from "../repositories/employee.repository.js";
import { NotFoundError } from "../utils/errors.js";
import {
  calculateCompanyMonthlyPrice,
  type CompanyPlanCode,
} from "./company-billing-pricing.service.js";

export async function getCompanyBillingQuote(
  client: PoolClient,
  firmId: string,
  companyId: string,
  planCode: CompanyPlanCode,
) {
  const company = await companyRepository.findByIdForFirm(
    client,
    companyId,
    firmId,
  );
  if (!company) throw new NotFoundError("Empresa", companyId);

  const employeeCount = await employeeRepository.countBillableEmployees(
    client,
    companyId,
    firmId,
  );
  return {
    employeeCount,
    pricing: calculateCompanyMonthlyPrice(planCode, employeeCount),
  };
}

export async function previewCompanyBilling(
  client: PoolClient,
  firmId: string,
  companyId: string,
  planCode: CompanyPlanCode,
) {
  const { employeeCount, pricing } = await getCompanyBillingQuote(
    client,
    firmId,
    companyId,
    planCode,
  );

  return {
    companyId,
    firmId,
    pricing: {
      ...pricing,
      employees: employeeCount,
    },
  };
}
