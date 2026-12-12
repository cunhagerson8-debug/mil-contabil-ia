import { apiRequest } from "./apiClient.js";

export interface PortalDocumentDto {
  id: string;
  clientId: string;
  nome: string;
  categoria: string;
  storageKey: string;
  tamanhoBytes?: number;
  dataDisponibilizacao: string;
  validade?: string;
}

export interface PortalGuideDto {
  id: string;
  clientId: string;
  titulo: string;
  descricao?: string;
  tipo: string;
  valor: number;
  vencimento: string;
  codigoBarras?: string;
  pago: boolean;
  paidAt?: string;
  dataDisponibilizacao: string;
}

export interface PortalMessageDto {
  id: string;
  clientId: string;
  assunto: string;
  corpo: string;
  remetente: "escritorio" | "cliente";
  status: "enviada" | "lida" | "respondida" | "aguardando";
  respostaId?: string;
  data: string;
}

type PortalMessageResponse = Omit<PortalMessageDto, "clientId" | "respostaId"> & {
  client_id: string;
  resposta_id: string | null;
};

function messageFromResponse({ id, client_id, assunto, corpo, remetente, status, data, resposta_id }: PortalMessageResponse): PortalMessageDto {
  return { id, clientId: client_id, assunto, corpo, remetente, status, data, respostaId: resposta_id ?? undefined };
}

export const portalApi = {
  // Documents
  async listDocuments(clientId: string) {
    const res = await apiRequest<{ documents: PortalDocumentDto[] }>(`/api/portal/documents/${clientId}`);
    return res.documents;
  },

  async createDocument(data: { clientId: string; nome: string; categoria: string; storageKey: string; tamBytes?: number }) {
    const res = await apiRequest<{ document: PortalDocumentDto }>("/api/portal/documents", { method: "POST", body: data });
    return res.document;
  },

  // Guides
  async listGuides(clientId: string) {
    const res = await apiRequest<{ guides: PortalGuideDto[] }>(`/api/portal/guides/${clientId}`);
    return res.guides;
  },

  async createGuide(data: { clientId: string; titulo: string; descricao?: string; tipo: string; valor: number; vencimento: string; codigoBarras?: string }) {
    const res = await apiRequest<{ guide: PortalGuideDto }>("/api/portal/guides", { method: "POST", body: data });
    return res.guide;
  },

  async markGuidePaid(id: string) {
    const res = await apiRequest<{ guide: PortalGuideDto }>(`/api/portal/guides/${id}/paid`, { method: "PATCH" });
    return res.guide;
  },

  // Messages
  async listMessages(clientId: string) {
    const res = await apiRequest<{ messages: PortalMessageResponse[] }>(`/api/portal/messages/${clientId}`);
    return res.messages.map(messageFromResponse);
  },

  async createMessage(data: { clientId: string; assunto: string; corpo: string; remetente: PortalMessageDto["remetente"]; respostaId?: string }) {
    const res = await apiRequest<{ message: PortalMessageResponse }>("/api/portal/messages", { method: "POST", body: data });
    return messageFromResponse(res.message);
  },

  async updateMessageStatus(id: string, status: "lida") {
    const res = await apiRequest<{ message: PortalMessageResponse }>(`/api/portal/messages/${id}/status`, { method: "PATCH", body: { status } });
    return messageFromResponse(res.message);
  },
};
