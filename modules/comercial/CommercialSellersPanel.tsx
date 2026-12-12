import { RecruitmentReview } from "./Recruitment";
import { useEffect, useState, type FormEvent } from "react";
import { sellersApi, whatsappLink, type ManagedSeller } from "../../services/commercialSellersApi";
import { leadIntentLabels } from "../../services/publicCommercialLeadApi";

const states = { invited: "Convite pendente", active: "Ativo", suspended: "Bloqueado" } as const;
const actions: Record<string, string> = { created: "Conta cadastrada", invited: "Convite emitido", blocked: "Acesso bloqueado", reactivated: "Acesso reativado" };
const field = "rounded-lg border border-slate-300 px-3 py-2";
const button = "rounded-lg bg-[#0b2340] px-4 py-2 font-semibold text-white disabled:opacity-50";
const date = (value?: string | null) => value ? new Date(value).toLocaleString("pt-BR") : "—";

export default function CommercialSellersPanel() {
  const [list, setList] = useState<ManagedSeller[]>([]);
  const [firms, setFirms] = useState<{ id: string; name: string }[]>([]);
  const [search, setSearch] = useState("");
  const [status, setStatus] = useState<ManagedSeller["status"] | "">("");
  const [refresh, setRefresh] = useState(0);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [showForm, setShowForm] = useState(false);
  const [invitation, setInvitation] = useState<{ url: string; recipient?: string; expiresAt: string }>();
  const [detail, setDetail] = useState<Awaited<ReturnType<typeof sellersApi.detail>>>();

  useEffect(() => {
    let current = true;
    setLoading(true);
    sellersApi.list(search.trim() || undefined, status || undefined)
      .then(result => { if (current) setList(result.sellers); })
      .catch(() => { if (current) setError("Não foi possível carregar os vendedores."); })
      .finally(() => { if (current) setLoading(false); });
    return () => { current = false; };
  }, [search, status, refresh]);

  useEffect(() => {
    let current = true;
    sellersApi.firms().then(result => { if (current) setFirms(result.firms); })
      .catch(() => { if (current) setError("Não foi possível carregar os escritórios."); });
    return () => { current = false; };
  }, []);

  async function run(action: () => Promise<void>) {
    if (busy) return;
    setBusy(true);
    setError("");
    try { await action(); }
    catch (cause) { setError(cause instanceof Error ? cause.message : "Não foi possível concluir a operação."); }
    finally { setBusy(false); }
  }

  function showInvitation(next: { token: string; expiresAt: string }, recipient?: string) {
    setInvitation({ recipient, url: window.location.origin + "/#/convite?token=" + encodeURIComponent(next.token), expiresAt: next.expiresAt });
  }

  async function create(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    await run(async () => {
      const result = await sellersApi.create({
        firmId: String(form.get("firmId")), fullName: String(form.get("fullName")),
        email: String(form.get("email")), whatsapp: String(form.get("whatsapp")),
        notes: String(form.get("notes") || "") || undefined,
      });
      showInvitation(result.invitation);
      setShowForm(false);
      setRefresh(value => value + 1);
    });
  }

  return (
    <section className="space-y-5">
      <header className="flex flex-wrap items-center justify-between gap-3">
        <div><h2 className="text-xl font-bold">Vendedores comerciais</h2><p className="text-sm text-slate-600">Gerencie contas individuais, carteiras e convites.</p></div>
        <button type="button" className={button} onClick={() => setShowForm(!showForm)}>{showForm ? "Fechar cadastro" : "Cadastrar vendedor"}</button>
      </header>
      {error && <p role="alert" className="rounded-lg bg-rose-50 p-3 text-rose-800">{error}</p>}
      {showForm && <form onSubmit={create} className="grid gap-3 rounded-xl border p-4 sm:grid-cols-2">
        <label className="grid gap-1">Nome completo<input className={field} name="fullName" autoComplete="name" required minLength={2} maxLength={120} /></label>
        <label className="grid gap-1">E-mail de acesso<input className={field} name="email" autoComplete="email" type="email" required maxLength={254} /></label>
        <label className="grid gap-1">WhatsApp comercial<input className={field} name="whatsapp" autoComplete="tel" type="tel" required maxLength={24} /></label>
        <label className="grid gap-1">Escritório<select className={field} name="firmId" required defaultValue="">
          <option value="" disabled>Selecione um escritório</option>{firms.map(firm => <option key={firm.id} value={firm.id}>{firm.name}</option>)}
        </select></label>
        <label className="grid gap-1 sm:col-span-2">Observações administrativas<textarea className={field} name="notes" maxLength={1000} /></label>
        <button disabled={busy} className={button}>Cadastrar e gerar convite</button>
      </form>}
      {invitation && <section id="seller-invitation" className="space-y-2 rounded-xl border border-amber-300 bg-amber-50 p-4">
        <h3 className="font-bold">Convite de uso único</h3>
        {invitation.recipient && <p className="break-all font-semibold">{invitation.recipient}</p>}
        <p className="text-sm">Expira em {date(invitation.expiresAt)}. Envie pelo canal privado do colaborador.</p>
        <label className="grid gap-1 text-sm">Link do convite<input className={field} readOnly value={invitation.url} onFocus={event => event.target.select()} /></label>
        <button type="button" className="text-sm font-semibold text-blue-800" onClick={() => setInvitation(undefined)}>Ocultar convite</button>
      </section>}
      <RecruitmentReview onApproved={(next, recipient) => {
        showInvitation(next, recipient);
        setRefresh(value => value + 1);
        requestAnimationFrame(() => document.getElementById("seller-invitation")?.scrollIntoView({block:"center"}));
      }}/>
      <div className="grid gap-3 sm:grid-cols-2">
        <label className="grid gap-1">Buscar por nome ou e-mail<input className={field} value={search} maxLength={120} onChange={event => setSearch(event.target.value)} /></label>
        <label className="grid gap-1">Situação<select className={field} value={status} onChange={event => setStatus(event.target.value as typeof status)}>
          <option value="">Todas</option>{Object.entries(states).map(([value, title]) => <option key={value} value={value}>{title}</option>)}
        </select></label>
      </div>
      {loading ? <p role="status">Carregando vendedores…</p> : !list.length ? <p>Nenhuma conta comercial encontrada.</p> :
        <div className="grid gap-3 xl:grid-cols-2">{list.map(seller => <article key={seller.id} className="space-y-3 rounded-xl border p-4">
          <header className="flex flex-wrap items-start justify-between gap-2">
            <div><h3 className="font-bold">{seller.fullName}</h3><p className="break-all text-sm">{seller.email}</p><p className="text-sm text-slate-600">{seller.firmName}</p></div>
            <span className="rounded-full bg-slate-100 px-3 py-1 text-sm font-semibold">{states[seller.status] ?? seller.status}</span>
          </header>
          {seller.whatsapp && <a href={whatsappLink(seller.whatsapp)} target="_blank" rel="noopener noreferrer" className="text-sm font-semibold text-blue-800 underline">WhatsApp {seller.whatsapp}</a>}
          <dl className="grid grid-cols-2 gap-2 text-sm">
            <div><dt className="text-slate-600">Cadastro</dt><dd>{date(seller.createdAt)}</dd></div>
            <div><dt className="text-slate-600">Último acesso</dt><dd>{date(seller.lastAccessAt)}</dd></div>
            <div><dt className="text-slate-600">Leads</dt><dd>{seller.leadCount}</dd></div>
            <div><dt className="text-slate-600">Vendas concluídas</dt><dd>{seller.salesCount}</dd></div>
          </dl>
          {seller.notes && <p className="whitespace-pre-wrap text-sm text-slate-600">{seller.notes}</p>}
          <div className="flex flex-wrap gap-3 text-sm">
            <button type="button" disabled={busy} className="font-semibold text-blue-800 underline" onClick={() => void run(async () => setDetail(await sellersApi.detail(seller.id)))}>Carteira e atividade</button>
            {seller.status === "invited" && <button type="button" disabled={busy} className="font-semibold text-blue-800 underline" onClick={() => void run(async () => showInvitation((await sellersApi.invite(seller.id)).invitation))}>Gerar novo convite</button>}
            <button type="button" disabled={busy} className="font-semibold text-blue-800 underline" onClick={() => void run(async () => {
              await sellersApi.access(seller.id, seller.status === "suspended");
              setInvitation(undefined);
              setRefresh(value => value + 1);
              if (detail?.seller.id === seller.id) setDetail(await sellersApi.detail(seller.id));
            })}>{seller.status === "suspended" ? "Reativar acesso" : "Bloquear acesso"}</button>
          </div>
        </article>)}</div>}
      {detail && <section className="space-y-3 rounded-xl border p-4">
        <header className="flex flex-wrap justify-between gap-2"><h3 className="font-bold">Carteira e atividade de {detail.seller.fullName}</h3>
          <button type="button" className="font-semibold text-blue-800" onClick={() => setDetail(undefined)}>Fechar detalhes</button></header>
        <h4 className="font-semibold">Carteira</h4>
        {detail.portfolio.length ? <ul className="space-y-1 text-sm">{detail.portfolio.map(lead => <li key={lead.id}>{lead.name} · {leadIntentLabels[lead.intent]} · <a className="font-semibold text-blue-800 underline" href={whatsappLink(lead.whatsapp)} target="_blank" rel="noopener noreferrer">WhatsApp</a></li>)}</ul> : <p className="text-sm text-slate-600">Carteira sem leads.</p>}
        <h4 className="font-semibold">Atividade da conta</h4>
        <ul className="space-y-1 text-sm">{detail.activity.map((entry, index) => <li key={entry.createdAt + index}>{date(entry.createdAt)} · {actions[entry.action]} · {entry.actorName ?? "Diretoria"}</li>)}</ul>
      </section>}
    </section>
  );
}
