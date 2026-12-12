import { RecruiterPanel } from "./Recruitment";
import { apiRequest } from "../../services/apiClient";
import { SellerCommercialCentral } from "./CommercialCentralPanels";
import { useEffect, useRef, useState, type FormEvent } from "react";
import { LogOut, MessageCircle } from "lucide-react";
import { useAuth } from "../auth/AuthContext";
import { sellersApi, whatsappLink, type SellerProfile } from "../../services/commercialSellersApi";
import type { CommercialLead } from "../../services/commercialLeadsApi";
import { leadIntentLabels, leadProductLabels, type LeadIntent, type LeadProduct } from "../../services/publicCommercialLeadApi";

const statusLabels: Record<CommercialLead["status"], string> = {
  new: "Novo", waiting: "Aguardando atendimento", contacting: "Em atendimento", qualified: "Qualificado",
  negotiating: "Em negociação", proposal_sent: "Proposta enviada", converted: "Venda concluída",
  closed: "Encerrado", lost: "Perdido",
};
const button = "inline-flex items-center justify-center gap-2 rounded-lg bg-[#123d68] px-4 py-2 font-semibold text-white disabled:opacity-50";
const field = "rounded-lg border border-slate-300 p-2";

export default function SellerWorkspace() {
  const { user, logout } = useAuth();
  const [profile, setProfile] = useState<SellerProfile>();
  const [leads, setLeads] = useState<CommercialLead[]>([]);
  const [total, setTotal] = useState(0);
  const [page, setPage] = useState(1);
  const [sales, setSales] = useState(false);
  const [status, setStatus] = useState<CommercialLead["status"]>();
  const [showForm, setShowForm] = useState(false);
  const [refresh, setRefresh] = useState(0);
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [detail, setDetail] = useState<{ lead: CommercialLead; history: Awaited<ReturnType<typeof sellersApi.contacts>>["contacts"] }>();
  const [note, setNote] = useState("");
  const requestId = useRef<string | null>(null);

  useEffect(() => {
    let current = true;
    sellersApi.profile().then(result => { if (current) setProfile(result.seller); })
      .catch(() => { if (current) setError("Não foi possível carregar o perfil comercial. Entre novamente se a sessão tiver expirado."); });
    return () => { current = false; };
  }, []);

  useEffect(() => {
    let current = true;
    setLoading(true);
    sellersApi.leads(page, sales, status).then(result => {
      if (current) { setLeads(result.leads); setTotal(result.total); }
    }).catch(() => {
      if (current) { setLeads([]); setTotal(0); setError("Não foi possível carregar a carteira."); }
    }).finally(() => { if (current) setLoading(false); });
    return () => { current = false; };
  }, [page, sales, status, refresh]);

  async function run(action: () => Promise<void>) {
    if (busy) return;
    setBusy(true);
    setError("");
    try { await action(); }
    catch (cause) { setError(cause instanceof Error ? cause.message : "Não foi possível concluir a operação."); }
    finally { setBusy(false); }
  }

  async function create(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    await run(async () => {
      await sellersApi.createLead({
        name: String(form.get("name")), whatsapp: String(form.get("whatsapp")), email: String(form.get("email") || "") || undefined,
        intent: String(form.get("intent")) as LeadIntent, serviceInterest: "undecided",
        product: (String(form.get("product") || "") || undefined) as LeadProduct | undefined,
        voluntaryDetails: String(form.get("details") || "") || undefined, consent: true,
        requestId: requestId.current ??= crypto.randomUUID(),
      });
      requestId.current = null;
      setShowForm(false);
      setSales(false);
      setStatus(undefined);
      setPage(1);
      setRefresh(value => value + 1);
    });
  }

  async function showContacts(lead: CommercialLead) {
    const result = await sellersApi.contacts(lead.id);
    setDetail({ lead, history: result.contacts });
    setNote("");
  }

  return (
    <div className="min-h-dvh bg-slate-100 text-slate-900">
      <header className="bg-[#0b2340] text-white">
        <div className="mx-auto flex max-w-6xl items-center justify-between gap-3 px-4 py-4 sm:px-8">
          <span className="font-bold">MIL Contábil IA</span>
          <button type="button" onClick={() => { void apiRequest("/api/seller/commercial-central/presence", { method: "DELETE" }).catch(() => {}).finally(logout); }} className="inline-flex min-h-11 items-center gap-2 rounded-lg px-3 hover:bg-white/10"><LogOut aria-hidden="true" size={18} /> Sair</button>
        </div>
      </header>
      <main className="mx-auto max-w-6xl space-y-5 p-4 sm:p-8">
        <section className="rounded-xl border border-blue-900 bg-[#0b2340] p-5 text-white">
          <h1 className="text-2xl font-bold sm:text-3xl">Área comercial</h1>
          <p className="mt-2 text-blue-100">{profile?.fullName ?? user?.fullName}</p>
          {profile && <p className="break-all text-sm text-blue-100">{profile.email}</p>}
          {profile?.whatsapp && <a className="mt-3 inline-flex min-h-11 items-center gap-2 rounded-lg bg-amber-300 px-3 font-semibold text-[#0b2340]" href={whatsappLink(profile.whatsapp)} target="_blank" rel="noopener noreferrer">
            <MessageCircle aria-hidden="true" size={18} /> WhatsApp comercial {profile.whatsapp}
          </a>}
          <p className="mt-3 text-sm text-blue-100">O sistema registra o último acesso e os contatos comerciais realizados.</p>
        </section>
        <RecruiterPanel />
        {error && <p role="alert" className="rounded-lg bg-rose-50 p-3 text-rose-800">{error}</p>}
        <section className="space-y-4 rounded-xl border bg-white p-4 sm:p-5">
          <header className="flex flex-wrap items-center justify-between gap-3">
            <h2 className="text-xl font-bold">Minha carteira</h2>
            <button type="button" className={button} onClick={() => setShowForm(!showForm)}>{showForm ? "Fechar cadastro" : "Novo interessado"}</button>
          </header>
          {showForm && <form onSubmit={create} onChange={() => { requestId.current = null; }} className="grid gap-3 rounded-xl border p-3 sm:grid-cols-2">
            <label className="grid gap-1">Nome<input name="name" className={field} required minLength={2} maxLength={120} /></label>
            <label className="grid gap-1">WhatsApp<input name="whatsapp" className={field} type="tel" required maxLength={24} /></label>
            <label className="grid gap-1">E-mail (opcional)<input name="email" className={field} type="email" maxLength={254} /></label>
            <label className="grid gap-1">Intenção<select className={field} name="intent">{Object.entries(leadIntentLabels).map(([value, label]) => <option key={value} value={value}>{label}</option>)}</select></label>
            <label className="grid gap-1">Produto<select className={field} name="product"><option value="">Ainda não definido</option>{Object.entries(leadProductLabels).map(([value, label]) => <option key={value} value={value}>{label}</option>)}</select></label>
            <label className="grid gap-1">Observações<textarea className={field} name="details" maxLength={500} /></label>
            <label className="flex items-center gap-2"><input type="checkbox" required /> Consentimento obtido para o atendimento</label>
            <button className={button} disabled={busy}>Salvar interessado</button>
          </form>}
          <label className="flex flex-wrap items-center gap-2 text-sm">Etapa da oportunidade
            <select className={field} value={status ?? ""} disabled={sales} onChange={event => {
              setStatus((event.target.value || undefined) as CommercialLead["status"] | undefined); setPage(1); setDetail(undefined);
            }}>
              <option value="">Todas</option>
              {Object.entries(statusLabels).map(([value,label]) => <option key={value} value={value}>{label}</option>)}
            </select>
          </label>
          <label className="flex items-center gap-2 text-sm"><input type="checkbox" checked={sales} onChange={event => { setSales(event.target.checked); setPage(1); setDetail(undefined); }} /> Somente vendas concluídas</label>
          {loading ? <p role="status">Carregando carteira…</p> : !leads.length ? <p>Nenhum registro encontrado.</p> :
            <ul className="grid gap-3 md:grid-cols-2">{leads.map(lead => <li key={lead.id} className="space-y-1 rounded-lg border p-3">
              <h3 className="font-bold">{lead.name}</h3><p className="text-sm">{leadIntentLabels[lead.intent]} · {statusLabels[lead.status]}</p>
              <p className="break-all text-sm text-slate-600">{lead.email}</p>
              <div className="flex flex-wrap gap-3 text-sm font-semibold text-blue-800">
                <a className="underline" href={whatsappLink(lead.whatsapp)} target="_blank" rel="noopener noreferrer">WhatsApp {lead.whatsapp}</a>
                <button type="button" disabled={busy} className="underline" onClick={() => void run(() => showContacts(lead))}>Histórico e contato</button>
              </div>
            </li>)}</ul>}
          <nav aria-label="Páginas da carteira" className="flex flex-wrap items-center gap-3 text-sm">
            <span>{total} registros</span>
            <button type="button" className={button} disabled={page <= 1 || loading} onClick={() => setPage(page - 1)}>Anterior</button>
            <span>Página {page}</span>
            <button type="button" className={button} disabled={page * 25 >= total || loading} onClick={() => setPage(page + 1)}>Próxima</button>
          </nav>
        </section>
        {detail && <section aria-label="Histórico de contatos" className="space-y-3 rounded-xl border bg-white p-4">
          <header className="flex justify-between gap-2"><h2 className="font-bold">Contatos com {detail.lead.name}</h2><button type="button" onClick={() => setDetail(undefined)} className="font-semibold text-blue-800">Fechar</button></header>
          <form className="grid gap-2" onSubmit={event => {
            event.preventDefault();
            void run(async () => { await sellersApi.contact(detail.lead.id, note.trim()); await showContacts(detail.lead); });
          }}>
            <label className="grid gap-1">Resumo do atendimento<textarea className={field} value={note} onChange={event => setNote(event.target.value)} required maxLength={500} /></label>
            <button className={button} disabled={busy || !note.trim()}>Registrar contato</button>
          </form>
          {detail.history.length ? <ul className="space-y-2 text-sm">{detail.history.map(entry => <li key={entry.id}><time dateTime={entry.createdAt}>{new Date(entry.createdAt).toLocaleString("pt-BR")}</time> · {entry.note}</li>)}</ul> : <p className="text-sm text-slate-600">Nenhum contato registrado.</p>}
        </section>}
        <SellerCommercialCentral />
      </main>
    </div>
  );
}
