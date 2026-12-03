import { apiRequest } from "./apiClient";

export type CompanyPlanCode = "essential" | "professional" | "enterprise";

export interface CompanyBillingPricing {
  planCode: CompanyPlanCode;
  employees: number;
  includedEmployees: number;
  baseAmountCents: number;
  additionalAmountCents: number;
  totalAmountCents: number | null;
  consultationRequired: boolean;
}

export interface CompanyBillingSubscription {
  id: string;
  company_id: string;
  firm_id: string;
  plan_code: CompanyPlanCode;
  status: string;
  employee_count: number;
  amount_cents: number;
  checkout_url: string | null;
  provider_status: string | null;
  last_payment_status: string | null;
  trial_started_at: string | null;
  trial_ends_at: string | null;
  current_period_end: string | null;
  pending_plan_code: CompanyPlanCode | null;
  pending_amount_cents: number | null;
  renewal_amount_cents: number | null;
  cancel_at_period_end: boolean;
}

export interface CompanyBillingPayment {
  id: string;
  provider_payment_id: string;
  payment_status: string;
  amount_cents: number;
  currency: string;
  paid_at: string | null;
  created_at: string;
}

export interface CompanyBillingHistoryEntry {
  id: string;
  event_type: string;
  new_status: string;
  new_plan_code: CompanyPlanCode;
  effective_at: string | null;
  created_at: string;
}

const companyPath = (companyId: string) =>
  `/api/company-billing/companies/${encodeURIComponent(companyId)}`;

export const companyBillingApi = {
  async getSubscription(companyId: string): Promise<CompanyBillingSubscription | null> {
    const { subscription } = await apiRequest<{
      subscription: CompanyBillingSubscription | null;
    }>(`${companyPath(companyId)}/subscription`);
    return subscription;
  },

  async getPayments(companyId: string): Promise<CompanyBillingPayment[]> {
    const { payments } = await apiRequest<{
      payments: CompanyBillingPayment[];
    }>(`${companyPath(companyId)}/payments`);
    return payments;
  },

  async getHistory(companyId: string): Promise<CompanyBillingHistoryEntry[]> {
    const { history } = await apiRequest<{
      history: CompanyBillingHistoryEntry[];
    }>(`${companyPath(companyId)}/history`);
    return history;
  },

  async preview(companyId: string, planCode: CompanyPlanCode): Promise<CompanyBillingPricing> {
    const { preview } = await apiRequest<{
      preview: { pricing: CompanyBillingPricing };
    }>(`${companyPath(companyId)}/preview`, {
      method: "POST",
      body: { planCode },
    });
    return preview.pricing;
  },

  async startCheckout(companyId: string, planCode: CompanyPlanCode): Promise<string> {
    const { checkout } = await apiRequest<{
      checkout: { checkoutUrl: string };
    }>(`${companyPath(companyId)}/checkout`, {
      method: "POST",
      body: { planCode },
    });
    return checkout.checkoutUrl;
  },

  async startTrial(companyId: string, planCode: CompanyPlanCode): Promise<void> {
    await apiRequest<{ subscription: CompanyBillingSubscription }>(
      `${companyPath(companyId)}/trial`,
      { method: "POST", body: { planCode } },
    );
  },

  async schedulePlanChange(
    subscriptionId: string,
    planCode: CompanyPlanCode,
  ): Promise<void> {
    await apiRequest<{ subscription: CompanyBillingSubscription }>(
      `/api/company-billing/subscriptions/${encodeURIComponent(subscriptionId)}/plan`,
      { method: "PATCH", body: { planCode } },
    );
  },

  async cancel(subscriptionId: string, atPeriodEnd: boolean): Promise<void> {
    await apiRequest<{ subscription: CompanyBillingSubscription }>(
      `/api/company-billing/subscriptions/${encodeURIComponent(subscriptionId)}/cancel`,
      { method: "POST", body: { atPeriodEnd } },
    );
  },
};
