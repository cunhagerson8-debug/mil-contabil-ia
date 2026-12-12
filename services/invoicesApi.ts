import { apiRequest } from "./apiClient.js";

export interface InvoiceDto {
  id: string;
  companyId: string;
  numero: string;
  tipo: string;
  status: string;
  dataEmissao: string;
  tomador: string;
  tomadorDoc: string;
  valorTotal: number;
  impostos?: { iss?: number; pis?: number; cofins?: number; csll?: number; irrf?: number };
  chaveAcesso?: string;
  motivoCancelamento?: string;
  items?: InvoiceItemDto[];
}

export interface InvoiceItemDto {
  id: string;
  descricao: string;
  quantidade: number;
  valorUnitario: number;
  valorTotal: number;
  ordem: number;
}

export interface InvoiceCreateInput {
  companyId: string;
  numero: string;
  tipo: string;
  dataEmissao: string;
  tomador: string;
  tomadorDoc: string;
  valorTotal: number;
  iss?: number;
  pis?: number;
  cofins?: number;
  csll?: number;
  irrf?: number;
  items?: Omit<InvoiceItemDto, "id">[];
}

const invoiceTypes = { nfse: "NFS-e", nfe: "NF-e", nfce: "NFC-e" } as const;
const invoiceStatuses = {
  emitida: "Emitida", cancelada: "Cancelada", rejeitada: "Rejeitada",
  pendente: "Pendente", em_processo: "Em Processo",
} as const;

interface InvoiceApiRow {
  id: string;
  company_id: string;
  numero: string;
  tipo: keyof typeof invoiceTypes;
  status: keyof typeof invoiceStatuses;
  data_emissao: string;
  tomador: string;
  tomador_doc: string;
  valor_total: string | number;
  iss: string | null;
  pis: string | null;
  cofins: string | null;
  csll: string | null;
  irrf: string | null;
  chave_acesso: string | null;
  motivo_cancelamento: string | null;
  items?: Array<{
    id: string;
    descricao: string;
    quantidade: string | number;
    valor_unitario: string | number;
    valor_total: string | number;
    ordem: number;
  }>;
}

function toInvoice(row: InvoiceApiRow): InvoiceDto {
  return {
    id: row.id,
    companyId: row.company_id,
    numero: row.numero,
    tipo: invoiceTypes[row.tipo],
    status: invoiceStatuses[row.status],
    dataEmissao: row.data_emissao.slice(0, 10),
    tomador: row.tomador,
    tomadorDoc: row.tomador_doc,
    valorTotal: Number(row.valor_total),
    impostos: {
      iss: row.iss == null ? undefined : Number(row.iss),
      pis: row.pis == null ? undefined : Number(row.pis),
      cofins: row.cofins == null ? undefined : Number(row.cofins),
      csll: row.csll == null ? undefined : Number(row.csll),
      irrf: row.irrf == null ? undefined : Number(row.irrf),
    },
    chaveAcesso: row.chave_acesso ?? undefined,
    motivoCancelamento: row.motivo_cancelamento ?? undefined,
    items: row.items?.map((item) => ({
      id: item.id, descricao: item.descricao, quantidade: Number(item.quantidade),
      valorUnitario: Number(item.valor_unitario), valorTotal: Number(item.valor_total), ordem: item.ordem,
    })),
  };
}

export const invoicesApi = {
  async list(filters?: { companyId?: string; status?: string; search?: string }) {
    const query: Record<string, string | undefined> = {};
    if (filters?.companyId) query.companyId = filters.companyId;
    if (filters?.status) query.status = filters.status;
    if (filters?.search) query.search = filters.search;
    const res = await apiRequest<{ invoices: InvoiceApiRow[] }>("/api/invoices", { query });
    return res.invoices.map(toInvoice);
  },

  async getById(id: string) {
    const res = await apiRequest<{ invoice: InvoiceApiRow }>(`/api/invoices/${id}`);
    return toInvoice(res.invoice);
  },

  async create(data: InvoiceCreateInput) {
    const res = await apiRequest<{ invoice: InvoiceApiRow }>("/api/invoices", { method: "POST", body: data });
    return toInvoice(res.invoice);
  },

  async updateStatus(id: string, status: string, motivoCancelamento?: string) {
    const res = await apiRequest<{ invoice: InvoiceApiRow }>(`/api/invoices/${id}/status`, {
      method: "PATCH",
      body: { status, motivoCancelamento },
    });
    return toInvoice(res.invoice);
  },
};
