import { apiRequest } from "./apiClient";
import { normalizeAlert, type AlertDto } from "./alertsApi";
import type { Company } from "../modules/empresas/types";
import type { Client } from "../modules/clientes/types";
import type { TaxObligation } from "../modules/obrigacoes-fiscais/types";
import type { InvoiceDto } from "./invoicesApi";

export interface PlatformDashboard {
  companies: Pick<Company, "id" | "nomeFantasia" | "status" | "certificadoDigitalValidade">[];
  clients: Pick<Client, "companyId" | "status">[];
  obligations: Pick<TaxObligation, "id" | "companyId" | "nome" | "competencia" | "vencimento" | "valor" | "status">[];
  invoices: Pick<InvoiceDto, "companyId" | "status" | "dataEmissao" | "valorTotal">[];
  alerts: AlertDto[];
}

export type FirmStatus = "active" | "trial" | "suspended" | "cancelled";

export interface Firm {
  id: string;
  name: string;
  trade_name: string | null;
  cnpj: string;
  status: FirmStatus;
  email: string;
  phone: string | null;
  timezone: string;
  trial_ends_at: string | null;
  created_at: string;
  updated_at: string;
  deleted_at: string | null;
}

export interface FirmInput {
  name: string;
  trade_name?: string;
  cnpj: string;
  email: string;
  phone?: string;
  timezone?: string;
  status?: FirmStatus;
}

export interface OnboardFirmInput {
  name: string;
  trade_name?: string;
  cnpj: string;
  email: string;
  adminFullName: string;
  phone?: string;
  timezone?: string;
}

export interface OnboardFirmResult {
  firm: Firm;
  user: { id: string; fullName: string; email: string };
  emailSent: boolean;
}

export const firmsApi = {
  async dashboard(): Promise<PlatformDashboard> {
    const data = await apiRequest<Omit<PlatformDashboard, "alerts"> & { alerts: unknown[] }>("/api/admin/firms/dashboard");
    return { ...data, alerts: data.alerts.map(normalizeAlert) };
  },
  async onboard(input: OnboardFirmInput): Promise<OnboardFirmResult> {
    return apiRequest<OnboardFirmResult>("/api/admin/firms/onboarding", { method: "POST", body: input });
  },
  async list(): Promise<Firm[]> {
    const { firms } = await apiRequest<{ firms: Firm[] }>("/api/admin/firms");
    return firms;
  },
  async getById(id: string): Promise<Firm> {
    const { firm } = await apiRequest<{ firm: Firm }>(`/api/admin/firms/${id}`);
    return firm;
  },
  async create(input: FirmInput): Promise<Firm> {
    const { firm } = await apiRequest<{ firm: Firm }>("/api/admin/firms", { method: "POST", body: input });
    return firm;
  },
  async update(id: string, input: Partial<FirmInput>): Promise<Firm> {
    const { firm } = await apiRequest<{ firm: Firm }>(`/api/admin/firms/${id}`, { method: "PUT", body: input });
    return firm;
  },
  async updateStatus(id: string, status: FirmStatus): Promise<Firm> {
    const { firm } = await apiRequest<{ firm: Firm }>(`/api/admin/firms/${id}/status`, { method: "PATCH", body: { status } });
    return firm;
  },
};
