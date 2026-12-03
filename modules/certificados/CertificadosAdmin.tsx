import React, { useCallback, useEffect, useState } from "react";
import { Loader2, RefreshCw } from "lucide-react";
import {
  certificatesAdminApi as api, AdminOrder, CertificateProduct, Partner, OrderOrigin, OrderStatus,
} from "../../services/certificatesApi";
import { firmsApi, Firm } from "../../services/firmsApi";

const brl = (v: string | number | null) => (v === null ? "-" : Number(v).toLocaleString("pt-BR", { style: "currency", currency: "BRL" }));
const ORIGIN: Record<OrderOrigin, string> = { public: "Público", partner: "Parceiro", firm: "Escritório" };
const STATUS: Record<OrderStatus, string> = { pending_payment: "Aguardando pagamento", paid: "Pago, a emitir", fulfilled: "Emitido", cancelled: "Cancelado" };
const input = "rounded-lg border border-slate-300 px-2 py-1.5 text-sm";

function Orders() {
  const [orders, setOrders] = useState<AdminOrder[]>([]);
  const [origin, setOrigin] = useState(""); const [status, setStatus] = useState("");
  const [detail, setDetail] = useState<{ order: Record<string, any>; payments: Record<string, any>[] } | null>(null);
  const [busy, setBusy] = useState(false); const [err, setErr] = useState<string | null>(null);

  const load = useCallback(async () => {
    setBusy(true); setErr(null);
    try { setOrders((await api.orders({ origin: origin || undefined, status: status || undefined })).orders); }
    catch (e) { setErr(e instanceof Error ? e.message : "Erro ao carregar."); } finally { setBusy(false); }
  }, [origin, status]);
  useEffect(() => { load(); }, [load]);

  async function fulfill(id: string) {
    const note = window.prompt("Observação da emissão (opcional):") ?? undefined;
    try { await api.fulfill(id, note || undefined); await load(); setDetail(null); } catch (e) { setErr(e instanceof Error ? e.message : "Erro."); }
  }

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center gap-2">
        <select className={input} value={origin} onChange={(e) => setOrigin(e.target.value)}>
          <option value="">Todas as origens</option>{Object.entries(ORIGIN).map(([k, v]) => <option key={k} value={k}>{v}</option>)}
        </select>
        <select className={input} value={status} onChange={(e) => setStatus(e.target.value)}>
          <option value="">Todos os status</option>{Object.entries(STATUS).map(([k, v]) => <option key={k} value={k}>{v}</option>)}
        </select>
        <button onClick={load} className="flex items-center gap-1 text-sm text-blue-600">{busy ? <Loader2 size={14} className="animate-spin" /> : <RefreshCw size={14} />}Atualizar</button>
      </div>
      {err && <div className="text-sm text-red-600">{err}</div>}
      <div className="overflow-x-auto rounded-xl border border-slate-200 bg-white">
        <table className="w-full text-sm">
          <thead className="bg-slate-50 text-left text-xs uppercase text-slate-500"><tr>
            <th className="p-2">Data</th><th>Produto</th><th>Cliente</th><th>Origem</th><th>Valor</th><th>Comissão</th><th>Status</th><th></th></tr></thead>
          <tbody>{orders.map((o) => (
            <tr key={o.id} className="border-t border-slate-100">
              <td className="p-2">{new Date(o.created_at).toLocaleString("pt-BR")}</td>
              <td>{o.product_name}</td><td>{o.customer_name}<div className="text-xs text-slate-400">{o.customer_email}</div></td>
              <td>{ORIGIN[o.origin]}</td><td>{brl(o.amount)}</td>
              <td>{brl(o.commission_amount)} <span className="text-xs text-slate-400">{o.commission_status}</span></td>
              <td>{STATUS[o.status]}{o.payment_status ? <div className="text-xs text-slate-400">pgto: {o.payment_status}</div> : null}</td>
              <td className="space-x-2 pr-2 text-right">
                <button className="text-blue-600" onClick={async () => setDetail(await api.order(o.id))}>Dados</button>
                {o.status === "paid" && <button className="text-emerald-600" onClick={() => fulfill(o.id)}>Marcar emitido</button>}
              </td></tr>))}
            {orders.length === 0 && <tr><td className="p-4 text-slate-400" colSpan={8}>Nenhum pedido.</td></tr>}
          </tbody>
        </table>
      </div>
      {detail && (
        <div className="rounded-xl border border-slate-200 bg-white p-4 text-sm">
          <div className="mb-2 flex justify-between"><b>Dados para emissão</b><button className="text-slate-400" onClick={() => setDetail(null)}>fechar</button></div>
          <pre className="whitespace-pre-wrap text-xs text-slate-700">{JSON.stringify({
            titular: detail.order.customer_name, documento: detail.order.customer_document, tipo: detail.order.customer_type,
            email: detail.order.customer_email, telefone: detail.order.customer_phone, nascimento: detail.order.customer_birth_date,
            razaoSocial: detail.order.customer_company_name, responsavel: detail.order.customer_responsible_name,
            cpfResponsavel: detail.order.customer_responsible_cpf, endereco: detail.order.customer_address,
            escritorio: detail.order.firm_name, parceiro: detail.order.partner_name, pagamentos: detail.payments,
          }, null, 2)}</pre>
        </div>
      )}
    </div>
  );
}

function Catalog() {
  const [items, setItems] = useState<CertificateProduct[]>([]);
  const [err, setErr] = useState<string | null>(null);
  const load = useCallback(() => api.products().then((r) => setItems(r.products)).catch((e) => setErr(e.message)), []);
  useEffect(() => { load(); }, [load]);
  async function save(p: CertificateProduct, price: string, active: boolean) {
    try {
      await api.saveProduct({ id: p.id, code: p.code, kind: p.kind, name: p.name, description: p.description ?? undefined,
        priceAmount: Number(price.replace(",", ".")), validityMonths: p.validity_months, isActive: active });
      await load();
    } catch (e) { setErr(e instanceof Error ? e.message : "Erro."); }
  }
  return (
    <div className="space-y-2">
      {err && <div className="text-sm text-red-600">{err}</div>}
      {items.map((p) => <ProductRow key={p.id + p.price_amount} p={p} onSave={save} />)}
      <p className="text-xs text-slate-400">Produtos inativos deixam de aparecer no catálogo público.</p>
    </div>
  );
}
function ProductRow({ p, onSave }: { p: CertificateProduct; onSave: (p: CertificateProduct, price: string, active: boolean) => void }) {
  const [price, setPrice] = useState(String(p.price_amount));
  return (
    <div className="flex items-center gap-3 rounded-xl border border-slate-200 bg-white p-3 text-sm">
      <div className="flex-1"><b>{p.name}</b> <span className="text-xs text-slate-400">{p.code}</span></div>
      R$ <input className={`${input} w-24`} value={price} onChange={(e) => setPrice(e.target.value)} />
      <button className="text-blue-600" onClick={() => onSave(p, price, true)}>Salvar preço</button>
      <button className="text-red-600" onClick={() => onSave(p, price, false)}>Desativar</button>
    </div>
  );
}

function Partners() {
  const [partners, setPartners] = useState<Partner[]>([]);
  const [firms, setFirms] = useState<Firm[]>([]);
  const [form, setForm] = useState({ firmId: "", code: "", rate: "0" });
  const [err, setErr] = useState<string | null>(null);
  const load = useCallback(() => api.partners().then((r) => setPartners(r.partners)).catch((e) => setErr(e.message)), []);
  useEffect(() => { load(); firmsApi.list().then((r: any) => setFirms(Array.isArray(r) ? r : r.firms ?? [])).catch(() => undefined); }, [load]);
  async function add(e: React.FormEvent) {
    e.preventDefault(); setErr(null);
    try { await api.savePartner({ firmId: form.firmId, code: form.code, commissionRate: Number(form.rate.replace(",", ".")), isActive: true }); await load(); }
    catch (x) { setErr(x instanceof Error ? x.message : "Erro."); }
  }
  return (
    <div className="space-y-3">
      {err && <div className="text-sm text-red-600">{err}</div>}
      <form onSubmit={add} className="flex flex-wrap items-center gap-2">
        <select className={input} required value={form.firmId} onChange={(e) => setForm({ ...form, firmId: e.target.value })}>
          <option value="">Escritório...</option>{firms.map((f) => <option key={f.id} value={f.id}>{f.name}</option>)}</select>
        <input className={input} placeholder="código (ex: contabil-x)" required value={form.code} onChange={(e) => setForm({ ...form, code: e.target.value })} />
        <input className={`${input} w-20`} value={form.rate} onChange={(e) => setForm({ ...form, rate: e.target.value })} /> %
        <button className="rounded-lg bg-blue-600 px-3 py-1.5 text-sm text-white">Salvar parceiro</button>
      </form>
      {partners.map((p) => (
        <div key={p.id} className="rounded-xl border border-slate-200 bg-white p-3 text-sm">
          <b>{p.firm_name}</b> · {p.commission_rate}% · {p.is_active ? "ativo" : "inativo"}
          <div className="text-xs text-slate-400">Link: {window.location.origin}/certificados?parceiro={p.code}</div>
        </div>))}
    </div>
  );
}

export default function CertificadosAdmin() {
  const [tab, setTab] = useState<"orders" | "catalog" | "partners">("orders");
  const tabs = { orders: "Pedidos", catalog: "Catálogo e preços", partners: "Parceiros" } as const;
  return (
    <div className="space-y-4">
      <div><h1 className="text-xl font-bold text-slate-900">Certificados Digitais</h1>
        <p className="text-sm text-slate-500">Pedidos, pagamentos, emissão, catálogo e parceiros. Página pública: <code>/certificados</code></p></div>
      <div className="flex gap-4 border-b border-slate-200">
        {(Object.keys(tabs) as (keyof typeof tabs)[]).map((k) => (
          <button key={k} onClick={() => setTab(k)} className={`pb-2 text-sm ${tab === k ? "border-b-2 border-blue-600 font-semibold text-blue-700" : "text-slate-500"}`}>{tabs[k]}</button>))}
      </div>
      {tab === "orders" && <Orders />}{tab === "catalog" && <Catalog />}{tab === "partners" && <Partners />}
    </div>
  );
}
