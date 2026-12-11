export const leadIntentLabels = {
  certificate_issue: "Certificado digital — emissão",
  certificate_renewal: "Certificado digital — renovação",
  subscription: "MIL Contábil IA — assinatura",
  demo: "Demonstração da plataforma",
  commercial_contact: "Atendimento comercial",
  other: "Outros interesses",
} as const;

export const leadOriginLabels = {
  institutional_site: "Site institucional",
  certificates_page: "Página de certificados",
  mila: "Mila",
  campaign: "Campanhas",
  manual: "Cadastro manual",
  other: "Outros canais",
} as const;

export const leadProductLabels = { "e-cpf": "e-CPF", "e-cnpj": "e-CNPJ", mil_contabil_ia: "MIL Contábil IA" } as const;
export type LeadIntent = keyof typeof leadIntentLabels;
export type LeadOrigin = keyof typeof leadOriginLabels;
export type LeadProduct = keyof typeof leadProductLabels;

export function leadSiteOrigin(page: "institutional_site" | "certificates_page") {
  const query = new URLSearchParams(window.location.search);
  return query.get("utm_campaign")?.trim() ? "campaign" : page;
}

export interface PublicCommercialLeadInput {
  name: string;
  whatsapp: string;
  email?: string;
  serviceInterest: "software_subscription" | "accounting_services" | "both" | "undecided";
  voluntaryDetails?: string;
  consent: true;
  website?: string;
  requestId?: string;
  intent?: LeadIntent;
  product?: LeadProduct;
  origin?: Exclude<LeadOrigin, "manual">;
}

const API_BASE_URL = (import.meta as any).env?.VITE_API_URL ?? window.location.origin;

export async function submitPublicCommercialLead(
  input: PublicCommercialLeadInput,
): Promise<void> {
  let response: Response;
  try {
    response = await fetch(`${API_BASE_URL}/api/public/mila/leads`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      credentials: "omit",
      body: JSON.stringify(input),
    });
  } catch {
    throw new Error("Não foi possível enviar agora. Confira sua conexão e tente novamente.");
  }

  const data: unknown = await response.json().catch(() => null);
  if (!response.ok) {
    const errorMessage = data && typeof data === "object" && "error" in data
      && typeof data.error === "string"
      ? data.error
      : "Não foi possível enviar agora. Tente novamente mais tarde.";
    throw new Error(errorMessage);
  }

  if (!data || typeof data !== "object" || !("accepted" in data) || data.accepted !== true) {
    throw new Error("Não foi possível confirmar o recebimento. Tente novamente mais tarde.");
  }
}
