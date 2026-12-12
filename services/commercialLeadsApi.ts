import type { LeadIntent, LeadOrigin, LeadProduct, PublicCommercialLeadInput } from "./publicCommercialLeadApi";
import { apiRequest } from "./apiClient";

export type CommercialLeadStatus = "new" | "contacting" | "qualified" | "converted" | "closed" | "waiting" | "negotiating" | "proposal_sent" | "lost";
export type CommercialLeadInterest = "software_subscription" | "accounting_services" | "both" | "undecided";

export interface CommercialLead {
  id: string;
  name: string;
  whatsapp: string;
  email: string | null;
  serviceInterest: CommercialLeadInterest;
  voluntaryDetails: string | null;
  consentedAt: string;
  consentVersion: string;
  status: CommercialLeadStatus;
  intent: LeadIntent;
  product: LeadProduct | null;
  origin: LeadOrigin;
  sellerId: string | null;
  lastContactedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface CommercialLeadPage {
  leads: CommercialLead[];
  total: number;
  page: number;
  limit: number;
}

export interface LeadFilters {
  status?: CommercialLeadStatus;
  search?: string;
  intent?: LeadIntent;
  origin?: LeadOrigin;
  product?: LeadProduct;
  seller?: string;
  from?: string;
  to?: string;
  page?: number;
  limit?: number;
}
export interface LeadEvent {
  id: string;
  kind: "assigned" | "status" | "contact";
  previousValue: string | null;
  nextValue: string | null;
  actorName: string | null;
  note: string | null;
  createdAt: string;
}
export interface CommercialSeller { id: string; name: string; firmId: string | null; firmName: string }

const path = "/api/admin/commercial-leads";
export const commercialLeadsApi = {
  list(filters: LeadFilters = {}) {
    const { page, limit, ...query } = filters;
    return apiRequest<CommercialLeadPage>(path, { query: { ...query, page: page?.toString(), limit: limit?.toString() } });
  },
  sellers() {
    return apiRequest<{ sellers: CommercialSeller[] }>(path + "/sellers");
  },
  distribute(firmId: string, limit: number) {
    return apiRequest<{ assigned: number; available: number }>(path + "/distribution", {
      method: "POST", body: { firmId, limit },
    });
  },
  assign(id: string, sellerId: string | null) {
    return apiRequest(path + "/" + encodeURIComponent(id) + "/assignment", { method: "PATCH", body: { sellerId } });
  },
  history(id: string) {
    return apiRequest<{ events: LeadEvent[] }>(path + "/" + encodeURIComponent(id) + "/history");
  },
  contact(id: string, note: string) {
    return apiRequest(path + "/" + encodeURIComponent(id) + "/contacts", { method: "POST", body: { note } });
  },
  create(input: PublicCommercialLeadInput) {
    return apiRequest<{ accepted: true }>(path, { method: "POST", body: input });
  },
  async updateStatus(id: string, status: CommercialLeadStatus): Promise<CommercialLead> {
    const { lead } = await apiRequest<{ lead: CommercialLead }>(
      path + "/" + encodeURIComponent(id) + "/status",
      { method: "PATCH", body: { status } },
    );
    return lead;
  },
};
