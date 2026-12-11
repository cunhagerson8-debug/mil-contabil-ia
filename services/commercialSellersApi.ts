import { apiRequest } from "./apiClient";
import type { CommercialLead, CommercialLeadPage } from "./commercialLeadsApi";
import type { PublicCommercialLeadInput } from "./publicCommercialLeadApi";

export interface SellerProfile {
  id: string;
  fullName: string;
  email: string;
  whatsapp: string | null;
  lastAccessAt: string | null;
}

export interface ManagedSeller extends SellerProfile {
  firmId: string;
  firmName: string;
  status: "invited" | "active" | "suspended";
  createdAt: string;
  notes: string | null;
  leadCount: number;
  salesCount: number;
}

interface InvitationResponse {
  invitation: { token: string; expiresAt: string };
}

const admin = "/api/admin/sellers";
const leads = "/api/seller/commercial-leads";

export const sellersApi = {
  list: (search?: string, status?: ManagedSeller["status"]) =>
    apiRequest<{ sellers: ManagedSeller[] }>(admin, { query: { search, status } }),
  firms: () => apiRequest<{ firms: { id: string; name: string }[] }>(admin + "/firms"),
  create: (input: { firmId: string; fullName: string; email: string; whatsapp: string; notes?: string }) =>
    apiRequest<InvitationResponse>(admin, { method: "POST", body: input }),
  invite: (id: string) => apiRequest<InvitationResponse>(admin + "/" + encodeURIComponent(id) + "/invitation", { method: "POST" }),
  access: (id: string, enabled: boolean) => apiRequest(admin + "/" + encodeURIComponent(id) + "/access", { method: "PATCH", body: { enabled } }),
  detail: (id: string) => apiRequest<{
    seller: SellerProfile;
    activity: { action: string; createdAt: string; actorName: string | null }[];
    portfolio: Pick<CommercialLead, "id" | "name" | "whatsapp" | "status" | "intent" | "product">[];
  }>(admin + "/" + encodeURIComponent(id)),
  profile: () => apiRequest<{ seller: SellerProfile }>("/api/seller/profile"),
  leads: (page: number, salesOnly: boolean, status?: CommercialLead["status"]) =>
    apiRequest<CommercialLeadPage>(leads, { query: { page: String(page), status: salesOnly ? "converted" : status } }),
  createLead: (input: PublicCommercialLeadInput) => apiRequest<{ accepted: true }>(leads, { method: "POST", body: input }),
  contacts: (id: string) => apiRequest<{ contacts: { id: string; note: string; createdAt: string }[] }>(leads + "/" + encodeURIComponent(id) + "/contacts"),
  contact: (id: string, note: string) => apiRequest<void>(leads + "/" + encodeURIComponent(id) + "/contacts", { method: "POST", body: { note } }),
};

export function whatsappLink(number: string) {
  return "https://wa.me/" + number.replace(/\D/g, "");
}
