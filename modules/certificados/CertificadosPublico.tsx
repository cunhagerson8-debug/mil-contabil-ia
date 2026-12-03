import React, { useEffect, useState } from "react";
import { Loader2, ShieldCheck, CheckCircle2, AlertCircle } from "lucide-react";
import { publicCertificatesApi, CertificateProduct, CustomerPayload } from "../../services/certificatesApi";

const brl = (v: string | number) => Number(v).toLocaleString("pt-BR", { style: "currency", currency: "BRL" });
const STORAGE_KEY = "mil_cert_order";
const field = "w-full rounded-lg border border-slate-300 px-3 py-2 text-sm focus:border-blue-500 focus:outline-none";

const STATUS_TEXT: Record<string, string> = {
  pending_payment: "Aguardando confirmação do pagamento",
  paid: "Pagamento confirmado. Nossa equipe fará a emissão e entrará em contato.",
  fulfilled: "Certificado emitido.",
  cancelled: "Pedido cancelado.",
};

function OrderTracker() {
  const [text, setText] = useState<string | null>(null);
  const [paid, setPaid] = useState(false);
  useEffect(() => {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return;
    const { orderId, token } = JSON.parse(raw);
    let stop = false;
    const tick = async () => {
      try {
        const s = await publicCertificatesApi.orderStatus(orderId, token);
        if (stop) return;
        setText(`${s.productName} (${brl(s.amount)}): ${STATUS_TEXT[s.status] ?? s.status}`);
        setPaid(s.status === "paid" || s.status === "fulfilled");
        if (s.status === "pending_payment") setTimeout(tick, 5000);
      } catch { /* pedido antigo ou inválido */ }
    };
    tick();
    return () => { stop = true; };
  }, []);
  if (!text) return null;
  return (
    <div className={`mb-6 flex items-start gap-2 rounded-xl border p-4 text-sm ${paid ? "border-emerald-200 bg-emerald-50 text-emerald-800" : "border-blue-200 bg-blue-50 text-blue-800"}`}>
      {paid ? <CheckCircle2 size={18} /> : <Loader2 size={18} className="animate-spin" />}
      <span>{text}</span>
    </div>
  );
}

export default function CertificadosPublico() {
  const partnerCode = new URLSearchParams(window.location.search).get("parceiro") ?? undefined;
  const [products, setProducts] = useState<CertificateProduct[] | null>(null);
  const [selected, setSelected] = useState<CertificateProduct | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [terms, setTerms] = useState(false);
  const [f, setF] = useState<Record<string, string>>({ state: "SP" });
  const set = (k: string) => (e: React.ChangeEvent<HTMLInputElement>) => setF((c) => ({ ...c, [k]: e.target.value }));

  useEffect(() => { publicCertificatesApi.products().then((r) => setProducts(r.products)).catch(() => setError("Não foi possível carregar o catálogo.")); }, []);

  const isPf = selected?.kind === "e-cpf";

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    if (!selected) return;
    setSaving(true); setError(null);
    const customer: CustomerPayload = {
      type: isPf ? "pf" : "pj", name: f.name ?? "", document: f.document ?? "", email: f.email ?? "", phone: f.phone ?? "",
      ...(isPf ? { birthDate: f.birthDate } : { companyName: f.companyName, responsibleName: f.responsibleName, responsibleCpf: f.responsibleCpf }),
      address: { zip: f.zip ?? "", street: f.street ?? "", number: f.number ?? "", complement: f.complement || undefined, district: f.district ?? "", city: f.city ?? "", state: f.state ?? "" },
    };
    try {
      const r = await publicCertificatesApi.checkout({ productId: selected.id, customer, partnerCode, acceptTerms: true });
      localStorage.setItem(STORAGE_KEY, JSON.stringify({ orderId: r.orderId, token: r.accessToken }));
      window.location.href = r.checkoutUrl;
    } catch (err) {
      setError(err instanceof Error ? err.message : "Falha ao iniciar o pagamento.");
      setSaving(false);
    }
  }

  return (
    <div className="min-h-screen bg-slate-50">
      <header className="bg-white border-b border-slate-200">
        <div className="mx-auto flex max-w-4xl items-center gap-2 px-4 py-4">
          <ShieldCheck className="text-blue-600" />
          <span className="font-semibold text-slate-800">MIL Contábil IA · Certificados Digitais</span>
        </div>
      </header>
      <main className="mx-auto max-w-4xl px-4 py-8">
        <OrderTracker />
        {error && <div className="mb-4 flex items-center gap-2 rounded-lg border border-red-200 bg-red-50 p-3 text-sm text-red-700"><AlertCircle size={16} />{error}</div>}

        {!selected && (
          <>
            <h1 className="mb-1 text-2xl font-bold text-slate-900">Escolha seu certificado digital</h1>
            <p className="mb-6 text-sm text-slate-500">Compra online, sem cadastro. Pagamento por Pix ou cartão.</p>
            {!products ? <Loader2 className="animate-spin text-slate-400" /> : (
              <div className="grid gap-4 sm:grid-cols-2">
                {products.map((p) => (
                  <button key={p.id} onClick={() => { setSelected(p); setError(null); }} className="rounded-xl border border-slate-200 bg-white p-5 text-left shadow-sm transition hover:border-blue-400">
                    <div className="text-xs font-semibold uppercase text-blue-600">{p.kind === "e-cpf" ? "Pessoa física" : "Pessoa jurídica"}</div>
                    <div className="mt-1 text-lg font-semibold text-slate-900">{p.name}</div>
                    {p.description && <div className="mt-1 text-sm text-slate-500">{p.description}</div>}
                    <div className="mt-4 text-2xl font-bold text-slate-900">{brl(p.price_amount)}</div>
                    <div className="text-xs text-slate-400">Validade: {p.validity_months} meses</div>
                  </button>
                ))}
              </div>
            )}
          </>
        )}

        {selected && (
          <form onSubmit={submit} className="space-y-4 rounded-xl border border-slate-200 bg-white p-6 shadow-sm">
            <div className="flex items-center justify-between">
              <div><div className="font-semibold text-slate-900">{selected.name}</div><div className="text-sm text-slate-500">{brl(selected.price_amount)}</div></div>
              <button type="button" className="text-sm text-blue-600" onClick={() => setSelected(null)}>Trocar</button>
            </div>
            <div className="grid gap-3 sm:grid-cols-2">
              <input className={field} placeholder={isPf ? "Nome completo" : "Nome do contato"} required onChange={set("name")} />
              <input className={field} placeholder={isPf ? "CPF" : "CNPJ"} required onChange={set("document")} />
              <input className={field} type="email" placeholder="E-mail" required onChange={set("email")} />
              <input className={field} placeholder="Telefone com DDD" required onChange={set("phone")} />
              {isPf ? (
                <label className="text-xs text-slate-500">Data de nascimento<input className={field} type="date" required onChange={set("birthDate")} /></label>
              ) : (
                <>
                  <input className={field} placeholder="Razão social" required onChange={set("companyName")} />
                  <input className={field} placeholder="Responsável legal" required onChange={set("responsibleName")} />
                  <input className={field} placeholder="CPF do responsável" required onChange={set("responsibleCpf")} />
                </>
              )}
            </div>
            <div className="grid gap-3 sm:grid-cols-6">
              <input className={`${field} sm:col-span-2`} placeholder="CEP" required onChange={set("zip")} />
              <input className={`${field} sm:col-span-3`} placeholder="Rua" required onChange={set("street")} />
              <input className={field} placeholder="Nº" required onChange={set("number")} />
              <input className={`${field} sm:col-span-2`} placeholder="Complemento" onChange={set("complement")} />
              <input className={`${field} sm:col-span-2`} placeholder="Bairro" required onChange={set("district")} />
              <input className={`${field} sm:col-span-1`} placeholder="Cidade" required onChange={set("city")} />
              <input className={field} placeholder="UF" maxLength={2} value={f.state} required onChange={set("state")} />
            </div>
            <label className="flex items-start gap-2 text-sm text-slate-600">
              <input type="checkbox" className="mt-1" checked={terms} onChange={(e) => setTerms(e.target.checked)} />
              Confirmo que os dados estão corretos e autorizo o uso deles para emissão do certificado.
            </label>
            <button disabled={saving || !terms} className="flex w-full items-center justify-center gap-2 rounded-lg bg-blue-600 px-4 py-3 font-semibold text-white disabled:opacity-50">
              {saving && <Loader2 size={16} className="animate-spin" />} Pagar {brl(selected.price_amount)} (Pix ou cartão)
            </button>
            <p className="text-center text-xs text-slate-400">Pagamento processado pelo Mercado Pago.</p>
          </form>
        )}
      </main>
    </div>
  );
}
