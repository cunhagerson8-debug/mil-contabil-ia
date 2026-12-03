import { apiRequest } from "./apiClient";

export interface CertificateProduct {
  id: string; code: string; kind: "e-cpf" | "e-cnpj"; name: string; description: string | null;
  price_amount: string; validity_months: number; is_active?: boolean;
}

export interface CustomerPayload {
  type: "pf" | "pj"; name: string; document: string; email: string; phone: string;
  birthDate?: string; companyName?: string; responsibleName?: string; responsibleCpf?: string;
  address: { zip: string; street: string; number: string; complement?: string; district: string; city: string; state: string };
}

export interface PublicCheckoutResult {
  orderId: string; accessToken: string; checkoutUrl: string; sandboxCheckoutUrl: string | null;
}

export interface PublicOrderStatus {
  status: "pending_payment" | "paid" | "fulfilled" | "cancelled";
  paymentStatus: string | null; productName: string; amount: string; paidAt: string | null; fulfilledAt: string | null;
}

export type OrderOrigin = "firm" | "public" | "partner";
export type OrderStatus = "pending_payment" | "paid" | "fulfilled" | "cancelled";

export interface AdminOrder {
  id: string; origin: OrderOrigin; firm_id: string | null; partner_firm_id: string | null; status: OrderStatus;
  amount: string; customer_type: "pf" | "pj"; customer_name: string; customer_document: string;
  customer_email: string; customer_phone: string; commission_rate: string | null; commission_amount: string | null;
  commission_status: string; paid_at: string | null; fulfilled_at: string | null; created_at: string;
  product_name: string; product_kind: string; payment_status: string | null;
}

export interface Partner {
  id: string; firm_id: string; firm_name: string; code: string; commission_rate: string; is_active: boolean;
}

export const publicCertificatesApi = {
  products: () => apiRequest<{ products: CertificateProduct[] }>("/api/public/certificates/products"),
  checkout: (body: { productId: string; customer: CustomerPayload; partnerCode?: string; acceptTerms: true }) =>
    apiRequest<PublicCheckoutResult>("/api/public/certificates/checkout", { method: "POST", body }),
  async orderStatus(orderId: string, token: string): Promise<PublicOrderStatus> {
    const base = (import.meta as any).env?.VITE_API_URL ?? window.location.origin;
    const r = await fetch(`${base}/api/public/certificates/orders/${orderId}`, { headers: { "x-order-token": token } });
    if (!r.ok) throw new Error("Pedido não encontrado.");
    return r.json();
  },
};

export const certificatesAdminApi = {
  products: () => apiRequest<{ products: CertificateProduct[] }>("/api/payments/products"),
  saveProduct: (p: { id?: string; code: string; kind: "e-cpf" | "e-cnpj"; name: string; description?: string; priceAmount: number; validityMonths: number; isActive: boolean }) =>
    apiRequest<{ product: CertificateProduct }>(p.id ? `/api/payments/products/${p.id}` : "/api/payments/products", { method: p.id ? "PUT" : "POST", body: p }),
  orders: (f: { origin?: string; status?: string }) => apiRequest<{ orders: AdminOrder[] }>("/api/payments/orders", { query: f }),
  order: (id: string) => apiRequest<{ order: Record<string, any>; payments: Record<string, any>[] }>(`/api/payments/orders/${id}`),
  fulfill: (id: string, note?: string) => apiRequest(`/api/payments/orders/${id}/fulfill`, { method: "POST", body: { note } }),
  partners: () => apiRequest<{ partners: Partner[] }>("/api/payments/partners"),
  savePartner: (p: { firmId: string; code: string; commissionRate: number; isActive: boolean }) =>
    apiRequest("/api/payments/partners", { method: "PUT", body: p }),
};
