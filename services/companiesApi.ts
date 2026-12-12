import { apiRequest } from "./apiClient";
import { Company } from "../modules/empresas/types";

// =============================================================================
// Cliente de API para o módulo Empresas.
// Substitui o uso direto de modules/empresas/mockData.ts pelos componentes.
// =============================================================================

export interface CompanyCreateInput {
  razaoSocial: string;
  nomeFantasia: string;
  cnpj: string;
  cnae: string;
  cnaeDescricao?: string;
  regime: Company["regime"];
  responsavel: string;
  contadorResponsavelId?: string;
  dataAbertura: string;
  email?: string;
  telefone?: string;
  endereco?: string;
  // Contexto administrativo: escritório escolhido explicitamente por um
  // platform_admin no formulário "Nova Empresa". Ignorado pelo backend para
  // qualquer outro role — ver server/src/services/company.service.ts.
  firmId?: string;
}

export type CompanyUpdateInput = Partial<CompanyCreateInput> & { status?: Company["status"] };

export interface CertificateRegistration {
  id: string;
  titular: string;
  cnpj: string;
  validFrom: string;
  validUntil: string;
  createdAt: string;
  status: "Revogado" | "Ainda não vigente" | "Vencido" | "Próximo do vencimento" | "Válido";
}

export const companiesApi = {
  async listCertificateRegistrations(companyId: string): Promise<CertificateRegistration[]> {
    const { certificates } = await apiRequest<{ certificates: CertificateRegistration[] }>(
      `/api/certificates/companies/${companyId}`,
    );
    return certificates;
  },

  async list(filters: { status?: string; search?: string } = {}): Promise<Company[]> {
    const { companies } = await apiRequest<{ companies: Company[] }>("/api/companies", { query: filters });
    return companies;
  },

  async getById(id: string): Promise<Company> {
    const { company } = await apiRequest<{ company: Company }>(`/api/companies/${id}`);
    return company;
  },

  async create(input: CompanyCreateInput): Promise<Company> {
    const { company } = await apiRequest<{ company: Company }>("/api/companies", {
      method: "POST",
      body: input,
    });
    return company;
  },

  async update(id: string, input: CompanyUpdateInput): Promise<Company> {
    const { company } = await apiRequest<{ company: Company }>(`/api/companies/${id}`, {
      method: "PUT",
      body: input,
    });
    return company;
  },

  async remove(id: string): Promise<void> {
    await apiRequest<void>(`/api/companies/${id}`, { method: "DELETE" });
  },
};
