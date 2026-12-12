import { useEffect, useRef, useState } from "react";
import type { FormEvent } from "react";
import { Inbox, Loader2, Search } from "lucide-react";
import {
  commercialLeadsApi,
  type CommercialLead,
  type CommercialLeadStatus,
  type LeadEvent, type LeadFilters, type CommercialSeller,
} from "../../services/commercialLeadsApi";

import { leadIntentLabels, leadOriginLabels, leadProductLabels, type LeadIntent, type LeadProduct } from "../../services/publicCommercialLeadApi";

const PAGE_SIZE = 25;

const statusLabels: Record<CommercialLeadStatus, string> = {
  new: "Novo", waiting: "Aguardando atendimento", contacting: "Em atendimento", qualified: "Qualificado",
  negotiating: "Em negociação", proposal_sent: "Proposta enviada", converted: "Venda concluída",
  closed: "Encerrado", lost: "Perdido",
};

const statuses = Object.keys(statusLabels) as CommercialLeadStatus[];

function formatDate(value: string): string {
  return new Intl.DateTimeFormat("pt-BR", {
    dateStyle: "short",
    timeStyle: "short",
  }).format(new Date(value));
}

export default function CommercialLeadsPanel() {
  const [leads, setLeads] = useState<CommercialLead[]>([]);
  const [statusFilter, setStatusFilter] = useState<CommercialLeadStatus | "">("");
  const [searchInput, setSearchInput] = useState("");
  const [search, setSearch] = useState("");
  const [page, setPage] = useState(1);
  const [total, setTotal] = useState(0);
  const [loading, setLoading] = useState(true);
  const [updatingId, setUpdatingId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [refreshKey, setRefreshKey] = useState(0);

  const [filters, setFilters] = useState<LeadFilters>({});
  const [sellers, setSellers] = useState<CommercialSeller[]>([]);
  const [distributionFirm, setDistributionFirm] = useState("");
  const [distributing, setDistributing] = useState(false);
  const [distributionStatus, setDistributionStatus] = useState("");
  const distributionFirms = [...new Map(sellers.flatMap(seller =>
    seller.firmId ? [[seller.firmId, seller.firmName] as const] : [],
  ))];

  async function distributePublicQueue() {
    if (!distributionFirm || distributing) return;
    setDistributing(true);
    setDistributionStatus("");
    try {
      const result = await commercialLeadsApi.distribute(distributionFirm, 10);
      setDistributionStatus(result.available
        ? `${result.assigned} interessados atribuídos. ${result.available} vendedores disponíveis.`
        : "Nenhum vendedor disponível. Os interessados seguem na fila.");
      setRefreshKey(value => value + 1);
    } catch (err) {
      setDistributionStatus(err instanceof Error ? err.message : "Não foi possível distribuir a fila.");
    } finally {
      setDistributing(false);
    }
  }
  const [history, setHistory] = useState<{ lead: CommercialLead; events: LeadEvent[] } | null>(null);
  const [note, setNote] = useState("");
  const [showCreate, setShowCreate] = useState(false);
  const manualRequest = useRef<string | null>(null);

  useEffect(() => {
    let active = true;
    commercialLeadsApi.sellers().then(result => { if (active) setSellers(result.sellers); })
      .catch(() => { if (active) setError("Não foi possível carregar os vendedores."); });
    return () => { active = false; };
  }, []);

  function changeFilter<K extends keyof LeadFilters>(key: K, value: LeadFilters[K]) {
    setPage(1);
    setFilters(current => ({ ...current, [key]: value || undefined }));
  }

  useEffect(() => {
    let active = true;
    setLoading(true);
    setError(null);
    void commercialLeadsApi.list({
      ...filters,
      status: statusFilter || undefined,
      search: search || undefined,
      page,
      limit: PAGE_SIZE,
    }).then((result) => {
      if (!active) return;
      setLeads(result.leads);
      setTotal(result.total);
    }).catch((loadError: unknown) => {
      if (!active) return;
      setError(loadError instanceof Error ? loadError.message : "Não foi possível carregar as solicitações.");
    }).finally(() => {
      if (active) setLoading(false);
    });

    return () => { active = false; };
  }, [filters, statusFilter, search, page, refreshKey]);

  function applySearch(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setPage(1);
    setSearch(searchInput.trim());
  }

  async function changeStatus(lead: CommercialLead, status: CommercialLeadStatus) {
    if (lead.status === status) return;
    setUpdatingId(lead.id);
    setError(null);
    try {
      await commercialLeadsApi.updateStatus(lead.id, status);
      setRefreshKey((key) => key + 1);
    } catch (updateError) {
      setError(updateError instanceof Error ? updateError.message : "Não foi possível atualizar o status.");
    } finally {
      setUpdatingId(null);
    }
  }

  async function updateAssignment(lead: CommercialLead, sellerId: string | null) {
    setUpdatingId(lead.id);
    setError(null);
    try {
      await commercialLeadsApi.assign(lead.id, sellerId);
      setRefreshKey(current => current + 1);
      if (history?.lead.id === lead.id) await openHistory(lead);
    } catch {
      setError("Não foi possível atribuir o responsável.");
    } finally {
      setUpdatingId(null);
    }
  }

  async function openHistory(lead: CommercialLead) {
    setError(null);
    try {
      const result = await commercialLeadsApi.history(lead.id);
      setNote("");
      setHistory({ lead, events: result.events });
    } catch {
      setError("Não foi possível carregar o histórico.");
    }
  }

  async function saveContact(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!history || !note.trim() || updatingId) return;
    setUpdatingId(history.lead.id);
    try {
      await commercialLeadsApi.contact(history.lead.id, note.trim());
      await openHistory(history.lead);
    } catch {
      setError("Não foi possível registrar o contato.");
    } finally {
      setUpdatingId(null);
    }
  }

  async function createLead(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (updatingId) return;
    const data = new FormData(event.currentTarget);
    setUpdatingId("create");
    setError(null);
    try {
      await commercialLeadsApi.create({
        name: String(data.get("name")), whatsapp: String(data.get("whatsapp")),
        email: String(data.get("email")) || undefined, serviceInterest: "undecided",
        intent: String(data.get("intent")) as LeadIntent,
        product: String(data.get("product") || "") as LeadProduct || undefined,
        consent: true, requestId: manualRequest.current ??= crypto.randomUUID(),
      });
      manualRequest.current = null;
      setShowCreate(false);
      setRefreshKey(current => current + 1);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Não foi possível cadastrar o lead.");
    } finally {
      setUpdatingId(null);
    }
  }

  const pageCount = Math.max(1, Math.ceil(total / PAGE_SIZE));

  return (
    <div className="space-y-5">
      <header className="flex flex-col justify-between gap-3 sm:flex-row sm:items-end">
        <div>
          <p className="text-xs font-extrabold uppercase tracking-[0.18em] text-blue-700">Central Comercial</p>
          <h2 className="mt-1 text-xl font-black text-slate-900">Solicitações comerciais</h2>
          <p className="mt-1 text-sm leading-6 text-slate-500">
            Acompanhe as oportunidades e distribua os atendimentos.
          </p>
        </div>
        <button type="button" onClick={() => setShowCreate(value => !value)} className="rounded-xl bg-[#0b2340] px-4 py-2 text-sm font-bold text-white">
          {showCreate ? "Fechar cadastro" : "Novo interessado"}
        </button>
      </header>

      <div className="flex flex-col gap-3 sm:flex-row sm:items-end sm:justify-between">
        <form onSubmit={applySearch} className="flex min-w-0 flex-1 gap-2 sm:max-w-lg">
          <label className="sr-only" htmlFor="commercial-lead-search">Buscar por nome, WhatsApp ou e-mail</label>
          <input
            id="commercial-lead-search"
            value={searchInput}
            onChange={(event) => setSearchInput(event.target.value)}
            maxLength={100}
            placeholder="Buscar nome, WhatsApp ou e-mail"
            className="min-w-0 flex-1 rounded-xl border border-slate-200 px-3.5 py-2.5 text-sm outline-none focus:border-blue-400 focus:ring-2 focus:ring-blue-100"
          />
          <button type="submit" className="flex h-11 w-11 shrink-0 items-center justify-center rounded-xl bg-[#0b2340] text-white" aria-label="Buscar solicitações">
            <Search size={17} />
          </button>
        </form>

        <label className="flex items-center gap-2 text-xs font-semibold text-slate-600">
          Status
          <select
            value={statusFilter}
            onChange={(event) => {
              setPage(1);
              const nextStatus = statuses.find((status) => status === event.target.value);
              setStatusFilter(nextStatus ?? "");
            }}
            className="rounded-xl border border-slate-200 bg-white px-3 py-2.5 text-sm"
          >
            <option value="">Todos</option>
            {statuses.map((status) => <option key={status} value={status}>{statusLabels[status]}</option>)}
          </select>
        </label>
      </div>

      {showCreate && (
        <form onSubmit={createLead} onChange={() => { manualRequest.current = null; }} className="flex flex-wrap items-end gap-3 rounded-xl border p-4">
          <label className="grid gap-1 text-sm">Nome<input className="rounded-lg border p-2" name="name" required minLength={2} maxLength={120} /></label>
          <label className="grid gap-1 text-sm">WhatsApp<input className="rounded-lg border p-2" name="whatsapp" type="tel" required maxLength={24} /></label>
          <label className="grid gap-1 text-sm">E-mail (opcional)<input className="rounded-lg border p-2" name="email" type="email" maxLength={254} /></label>
          <label className="grid gap-1 text-sm">Intenção<select className="rounded-lg border p-2" name="intent">
            {Object.entries(leadIntentLabels).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
          </select></label>
          <label className="grid gap-1 text-sm">Produto<select className="rounded-lg border p-2" name="product">
            <option value="">Ainda não definido</option>
            {Object.entries(leadProductLabels).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
          </select></label>
          <label className="flex gap-2 text-sm"><input type="checkbox" required /> Consentimento obtido para este atendimento</label>
          <button type="submit" disabled={updatingId === "create"} className="rounded-lg bg-blue-800 px-3 py-2 text-sm font-semibold text-white">Salvar lead</button>
        </form>
      )}

      <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
        {([
          ["intent", "Intenção", leadIntentLabels], ["origin", "Origem", leadOriginLabels],
          ["product", "Produto", leadProductLabels],
        ] as const).map(([key, title, options]) => (
          <label key={key} className="grid gap-1 text-sm">{title}
            <select className="rounded-lg border border-slate-200 p-2" value={filters[key] ?? ""}
              onChange={event => changeFilter(key, Object.keys(options).find(value => value === event.target.value) as LeadFilters[typeof key])}>
              <option value="">Todos</option>
              {Object.entries(options).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
            </select>
          </label>
        ))}
        <label className="grid gap-1 text-sm">Responsável
          <select className="rounded-lg border border-slate-200 p-2" value={filters.seller ?? ""} onChange={event => changeFilter("seller", event.target.value)}>
            <option value="">Todos</option><option value="unassigned">Sem responsável</option><option value="assigned">Atribuídos</option>
            {sellers.map(seller => <option key={seller.id} value={seller.id}>{seller.name}</option>)}
          </select>
        </label>
        <label className="grid gap-1 text-sm">De<input className="rounded-lg border border-slate-200 p-2" type="date" value={filters.from ?? ""} onChange={event => changeFilter("from", event.target.value)} /></label>
        <label className="grid gap-1 text-sm">Até<input className="rounded-lg border border-slate-200 p-2" type="date" value={filters.to ?? ""} onChange={event => changeFilter("to", event.target.value)} /></label>
      </div>

      <div className="flex flex-wrap items-end gap-3">
        <label className="flex flex-col gap-1 text-sm font-medium">
          Escritório para rodízio da fila pública
          <select className="rounded-lg border border-slate-200 p-2" value={distributionFirm}
            onChange={event => setDistributionFirm(event.target.value)}>
            <option value="">Selecione o escritório</option>
            {distributionFirms.map(([id, name]) => <option key={id} value={id}>{name}</option>)}
          </select>
        </label>
        <button type="button" disabled={!distributionFirm || distributing}
          className="rounded-lg bg-[#0b2340] px-4 py-2 text-sm font-bold text-white disabled:opacity-50"
          onClick={() => void distributePublicQueue()}>Distribuir até 10 interessados</button>
        <p role="status" className="text-sm">{distributionStatus}</p>
      </div>
      {error && <p role="alert" className="rounded-xl border border-rose-200 bg-rose-50 px-4 py-3 text-sm text-rose-800">{error}</p>}

      <div className="overflow-hidden rounded-2xl border border-slate-200">
        <div className="overflow-x-auto">
          <table className="w-full min-w-[980px] text-left text-xs">
            <thead className="bg-slate-50 text-[10px] uppercase tracking-wider text-slate-500">
              <tr>
                <th scope="col" className="px-4 py-3 font-extrabold">Interessado</th>
                <th scope="col" className="px-4 py-3 font-extrabold">WhatsApp / e-mail</th>
                <th scope="col" className="px-4 py-3 font-extrabold">Interesse</th>
                <th scope="col" className="px-4 py-3 font-extrabold">Informações voluntárias</th>
                <th scope="col" className="px-4 py-3 font-extrabold">Recebido</th>
                <th scope="col" className="px-4 py-3 font-extrabold">Acompanhamento</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100 bg-white">
              {loading ? (
                <tr><td colSpan={6} className="px-4 py-12 text-center"><Loader2 className="mx-auto animate-spin text-blue-700" /></td></tr>
              ) : leads.length ? leads.map((lead) => (
                <tr key={lead.id} className="align-top hover:bg-slate-50">
                  <td className="px-4 py-4 font-bold text-slate-800">{lead.name}</td>
                  <td className="space-y-1 px-4 py-4 text-slate-600">
                    <span className="block font-semibold text-slate-700">{lead.whatsapp}</span>
                    {lead.email && <span className="block break-all">{lead.email}</span>}
                  </td>
                  <td className="px-4 py-4 text-slate-700"><span className="block font-semibold">{leadIntentLabels[lead.intent]}</span>
                    <span className="block">{leadOriginLabels[lead.origin]}</span>
                    {lead.product && <span className="block">{leadProductLabels[lead.product]}</span>}</td>
                  <td className="max-w-xs whitespace-pre-wrap break-words px-4 py-4 text-slate-600">{lead.voluntaryDetails || "—"}</td>
                  <td className="px-4 py-4 text-slate-600">
                    <span className="block">{formatDate(lead.createdAt)}</span>
                    <span className="mt-1 block text-[10px] text-slate-400">Consentido em {formatDate(lead.consentedAt)}</span>
                  </td>
                  <td className="px-4 py-4">
                    <label className="sr-only" htmlFor={`lead-status-${lead.id}`}>Status de {lead.name}</label>
                    <select
                      id={`lead-status-${lead.id}`}
                      value={lead.status}
                      disabled={updatingId === lead.id}
                      onChange={(event) => {
                        const nextStatus = statuses.find((status) => status === event.target.value);
                        if (nextStatus) void changeStatus(lead, nextStatus);
                      }}
                      className="rounded-lg border border-slate-200 bg-white px-2.5 py-2 text-xs font-semibold text-slate-700 disabled:opacity-60"
                    >
                      {statuses.map((status) => <option key={status} value={status}>{statusLabels[status]}</option>)}
                    </select>
                    <label className="mt-2 grid gap-1">Responsável
                      <select className="rounded-lg border border-slate-200 p-2" value={lead.sellerId ?? ""}
                        disabled={updatingId === lead.id} onChange={event => void updateAssignment(lead, event.target.value || null)}>
                        <option value="">Sem responsável</option>
                        {lead.sellerId && !sellers.some(seller => seller.id === lead.sellerId) && <option value={lead.sellerId}>Vendedor indisponível</option>}
                        {sellers.map(seller => <option key={seller.id} value={seller.id}>{seller.name}</option>)}
                      </select>
                    </label>
                    <button className="mt-2 font-semibold text-blue-800 underline" type="button" onClick={() => void openHistory(lead)}>Ver histórico</button>
                  </td>
                </tr>
              )) : (
                <tr>
                  <td colSpan={6} className="px-4 py-14 text-center">
                    <Inbox size={24} className="mx-auto text-slate-300" />
                    <p className="mt-3 text-sm font-bold text-slate-700">Nenhuma solicitação encontrada</p>
                    <p className="mt-1 text-xs leading-5 text-slate-500">As oportunidades de todos os canais aparecem aqui após o envio consentido.</p>
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      </div>

      {history && (
        <section aria-label="Histórico de atendimento" className="space-y-3 rounded-xl border p-4">
          <div className="flex justify-between gap-3">
            <h3 className="font-bold">Histórico de {history.lead.name}</h3>
            <button type="button" onClick={() => setHistory(null)} className="text-sm font-semibold text-blue-800">Fechar histórico</button>
          </div>
          <form onSubmit={saveContact} className="flex flex-wrap items-end gap-2">
            <label className="grid flex-1 gap-1 text-sm">Resumo do contato<textarea className="rounded-lg border p-2" maxLength={500} required value={note} onChange={event => setNote(event.target.value)} /></label>
            <button disabled={updatingId === history.lead.id} className="rounded-lg bg-blue-800 p-2 text-sm font-semibold text-white" type="submit">Registrar contato</button>
          </form>
          {history.events.length ? <ul className="space-y-2 text-sm">
            {history.events.map(event => (
              <li key={event.id} className="rounded-lg bg-slate-50 p-2">
                <span className="block font-semibold">{formatDate(event.createdAt)} · {event.actorName || "Sistema"}</span>
                {event.kind === "contact" ? event.note
                  : event.kind === "status" ? (statusLabels[event.previousValue as CommercialLeadStatus] ?? "—") + " → " + (statusLabels[event.nextValue as CommercialLeadStatus] ?? "—")
                  : "Responsável: " + (sellers.find(seller => seller.id === event.previousValue)?.name ?? (event.previousValue ? "Vendedor indisponível" : "Fila")) + " → " + (sellers.find(seller => seller.id === event.nextValue)?.name ?? (event.nextValue ? "Vendedor indisponível" : "Fila"))}
              </li>
            ))}
          </ul> : <p className="text-sm text-slate-600">Nenhuma atividade registrada.</p>}
        </section>
      )}

      <div className="flex items-center justify-between gap-3">
        <p className="text-xs text-slate-500">Página {page} de {pageCount}</p>
        <div className="flex gap-2">
          <button
            type="button"
            disabled={page <= 1 || loading}
            onClick={() => setPage((current) => current - 1)}
            className="rounded-lg border border-slate-200 px-3 py-2 text-xs font-bold text-slate-700 disabled:cursor-not-allowed disabled:opacity-50"
          >
            Anterior
          </button>
          <button
            type="button"
            disabled={page >= pageCount || loading}
            onClick={() => setPage((current) => current + 1)}
            className="rounded-lg border border-slate-200 px-3 py-2 text-xs font-bold text-slate-700 disabled:cursor-not-allowed disabled:opacity-50"
          >
            Próxima
          </button>
        </div>
      </div>
    </div>
  );
}
