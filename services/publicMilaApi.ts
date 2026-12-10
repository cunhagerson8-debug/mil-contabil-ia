export interface PublicMilaMessage {
  role: "user" | "assistant";
  content: string;
}

export type MilaCertificateProduct = "e-CPF" | "e-CNPJ";

export interface PublicMilaChatInput {
  message: string;
  history: PublicMilaMessage[];
  certificateProduct?: MilaCertificateProduct;
}

export const MILA_MAX_MESSAGE_LENGTH = 1200;
const MILA_MAX_HISTORY_ITEMS = 10;
const API_BASE_URL = (import.meta as ImportMeta & { env?: { VITE_API_URL?: string } })
  .env?.VITE_API_URL?.trim().replace(/\/+$/, "") ?? "";
const UNAVAILABLE = "A Mila está indisponível neste momento. Tente novamente mais tarde.";

export async function sendMilaMessage(input: PublicMilaChatInput): Promise<{ response: string }> {
  const message = input.message.trim();
  if (!message || message.length > MILA_MAX_MESSAGE_LENGTH) {
    throw new Error(`Digite uma mensagem de até ${MILA_MAX_MESSAGE_LENGTH} caracteres.`);
  }

  const history = input.history.slice(-MILA_MAX_HISTORY_ITEMS).map(({ role, content }) => ({
    role,
    content: content.trim().slice(0, MILA_MAX_MESSAGE_LENGTH).replace(/[\uD800-\uDBFF]$/, "").trimEnd(),
  })).filter(({ content }) => content.length > 0);

  let response: Response;
  try {
    response = await fetch(`${API_BASE_URL}/api/public/mila/chat`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      credentials: "omit",
      body: JSON.stringify({ message, history, certificateProduct: input.certificateProduct }),
    });
  } catch {
    throw new Error("Não foi possível conectar com a Mila agora. Tente novamente mais tarde.");
  }

  if (!response.ok) {
    if (response.status === 429) {
      throw new Error("Muitas mensagens em pouco tempo. Aguarde um momento e tente novamente.");
    }
    if (response.status === 400 || response.status === 413) {
      throw new Error("A Mila não conseguiu ler sua mensagem. Revise o texto e tente novamente.");
    }
    throw new Error(UNAVAILABLE);
  }

  const data: unknown = await response.json().catch(() => null);
  if (!data || typeof data !== "object" || !("response" in data) ||
      typeof data.response !== "string" || !data.response.trim()) {
    throw new Error("A Mila não conseguiu responder agora. Tente novamente mais tarde.");
  }

  return { response: data.response.trim() };
}
