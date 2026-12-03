
export type CompanyPlanCode =
  | "essential"
  | "professional"
  | "enterprise";

export interface CompanyPricingResult {
  planCode: CompanyPlanCode;
  employees: number;
  includedEmployees: number;
  baseAmountCents: number;
  additionalAmountCents: number;
  totalAmountCents: number | null;
  consultationRequired: boolean;
}

const PLANS = {
  essential: {
    included: 3,
    priceCents: 9900,
  },
  professional: {
    included: 10,
    priceCents: 19900,
  },
  enterprise: {
    included: 30,
    priceCents: 34900,
  },
} as const;

export function calculateCompanyMonthlyPrice(
  planCode: CompanyPlanCode,
  employees: number,
): CompanyPricingResult {
  if (!Number.isInteger(employees) || employees < 0) {
    throw new Error("Quantidade de funcionários inválida.");
  }

  const plan = PLANS[planCode];

  if (!plan) {
    throw new Error("Plano comercial inválido.");
  }

  const baseAmountCents = plan.priceCents;

  if (employees > 30) {
    return {
      planCode,
      employees,
      includedEmployees: plan.included,
      baseAmountCents,
      additionalAmountCents: 0,
      totalAmountCents: null,
      consultationRequired: true,
    };
  }

  const additionalAmountCents =
    Math.max(0, Math.min(employees, 10) - plan.included) * 3500
    + Math.max(0, employees - Math.max(plan.included, 10)) * 3000;

  return {
    planCode,
    employees,
    includedEmployees: plan.included,
    baseAmountCents,
    additionalAmountCents,
    totalAmountCents: baseAmountCents + additionalAmountCents,
    consultationRequired: false,
  };
}
