import { paymentsAvailable } from "../../services/paymentAvailability";
import { useEffect, useState, type FormEvent } from "react";
import { apiRequest } from "../../services/apiClient";

const base = "/api/admin/certificate-sales";
const money = (cents: number | string | null) => cents === null ? "Pendente" :
  new Intl.NumberFormat("pt-BR", { style: "currency", currency: "BRL" }).format(Number(cents) / 100);
const field = "rounded border px-2 py-1";
const button = "rounded bg-blue-800 px-3 py-2 text-white";

interface Report {
  products: { code: string; price_cents: number | null }[];
  partners: { id: string; code: string; name: string; kind: string; active: boolean }[];
  stock: { total: number; reserved: number; consumed: number; available: number };
  totals: { orders: number; paid_cents: string; issued: number; held_cents: string };
  orders: { id: string; product: string; origin: string; price_cents: number | null; payment_state: string;
    issuance_state: string; commission_cents: number | null; payment_status: string | null; method: string | null; partner: string | null }[];
  history: { order_id: string | null; action: string; created_at: string }[];
}

export default function CertificateSalesPanel() {
  const [report, setReport] = useState<Report>();
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [kind, setKind] = useState("firm");
  const [contact, setContact] = useState<{ name: string; email: string }>();
  const [checkout, setCheckout] = useState<{ orderId: string; url: string }>();

  async function refresh() {
    setReport(await apiRequest<Report>(base));
  }
  useEffect(() => {
    void refresh().catch(() => setError("Não foi possível carregar a operação de certificados."));
  }, []);

  async function mutate(url: string, method: "PUT" | "PATCH", body: object) {
    setError("");
    setBusy(true);
    try {
      await apiRequest(base + url, { method, body });
      await refresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Não foi possível salvar.");
    } finally {
      setBusy(false);
    }
  }

  function savePrice(event: FormEvent<HTMLFormElement>, code: string) {
    event.preventDefault();
    const value = String(new FormData(event.currentTarget).get("price")).trim();
    const [whole, decimal = ""] = value.replace(",", ".").split(".");
    void mutate("/prices/" + code, "PUT", {
      cents: value ? Number(whole) * 100 + Number(decimal.padEnd(2, "0")) : null,
    });
  }

  function savePartner(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const data = new FormData(event.currentTarget);
    void mutate("/partners/" + encodeURIComponent(String(data.get("code"))), "PUT", {
      kind, name: data.get("name"), active: data.get("active") === "on",
      ...(kind === "firm" ? { firmId: data.get("firm") } : {}),
    });
  }

  async function showContact(id: string) {
    setContact(undefined);
    try {
      setContact(await apiRequest(base + "/orders/" + id + "/contact"));
    } catch {
      setError("Não foi possível carregar o contato do pedido.");
    }
  }

  async function startTestCheckout(orderId: string) {
    setError("");
    setBusy(true);
    try {
      const { url } = await apiRequest<{ url: string }>(base + "/orders/" + orderId + "/sandbox-checkout", { method: "POST" });
      setCheckout({ orderId, url });
    } catch (err) {
      setError(err instanceof Error ? err.message : "Checkout de teste indisponível.");
    } finally {
      setBusy(false);
    }
  }

  return <section className="space-y-4">
    <h2 className="text-xl font-bold">Operação de certificados digitais</h2>
    {error && <p role="alert" className="text-red-700">{error}</p>}
    {report && <>
      <p>Créditos SAVE ID: {report.stock.available} disponíveis · {report.stock.reserved} reservados · {report.stock.consumed} consumidos de {report.stock.total}.</p>
      <p>{report.totals.orders} pedidos · {report.totals.issued} emitidos · {money(report.totals.paid_cents)} pagos · {money(report.totals.held_cents)} em comissões retidas.</p>
      <h3 className="font-semibold">Preços</h3>
      {report.products.map(product => <form key={product.code + product.price_cents} className="flex flex-wrap gap-2"
        onSubmit={event => savePrice(event, product.code)}>
        <label>{product.code.toUpperCase()} (R$) <input className={field} name="price" inputMode="decimal"
          defaultValue={product.price_cents === null ? "" : (product.price_cents / 100).toFixed(2)}
          placeholder="Pendente" pattern="[0-9]+([.,][0-9]{1,2})?" /></label>
        <button className={button} disabled={busy}>Salvar preço</button>
      </form>)}
      <h3 className="font-semibold">Parceiros</h3>
      <form className="flex flex-wrap gap-2" onSubmit={savePartner}>
        <input className={field} name="code" aria-label="Código do parceiro" placeholder="Código" required minLength={3} maxLength={40} />
        <input className={field} name="name" aria-label="Nome do parceiro" placeholder="Nome" required minLength={2} maxLength={120} />
        <select className={field} aria-label="Tipo de parceiro" value={kind} onChange={event => setKind(event.target.value)}>
          <option value="firm">Escritório</option><option value="independent">Contador autônomo</option>
        </select>
        {kind === "firm" && <input className={field} name="firm" aria-label="Identificador do escritório" placeholder="ID do escritório" required />}
        <label><input name="active" type="checkbox" defaultChecked /> Ativo</label>
        <button className={button} disabled={busy}>Salvar parceiro</button>
      </form>
      <ul>{report.partners.map(partner => <li key={partner.id}>{partner.code} · {partner.name} · {partner.active ? "Ativo" : "Inativo"}</li>)}</ul>
      <h3 className="font-semibold">Pedidos recentes</h3>
      {contact && <p>Contato do pedido: {contact.name} · <a className="underline" href={`mailto:${encodeURIComponent(contact.email)}`}>{contact.email}</a> <button type="button" onClick={() => setContact(undefined)}>Fechar</button></p>}
      {report.orders.map(order => <article key={order.id} className="space-y-1 rounded border p-3">
        <p>{order.id} · {order.product.toUpperCase()} · {order.origin} · {order.partner ?? "Direto"}</p>
        {order.payment_state === "awaiting_payment" && order.issuance_state === "awaiting_payment" &&
          <p>Solicitação para atendimento manual</p>}
        <p>Pagamento: {order.payment_status ?? order.payment_state} {order.method} · Emissão: {order.issuance_state} · {money(order.price_cents)} · Comissão: {money(order.commission_cents)}</p>
        <div className="flex flex-wrap gap-2">
          <button className={button} type="button" onClick={() => void showContact(order.id)}>Ver contato</button>
          {paymentsAvailable && import.meta.env.DEV && order.price_cents !== null && order.issuance_state === "awaiting_payment" &&
            <button className={button} type="button" disabled={busy} onClick={() => void startTestCheckout(order.id)}>
              Preparar checkout de homologação
            </button>}
          {checkout?.orderId === order.id && <a href={checkout.url} target="_blank" rel="noreferrer">Abrir Mercado Pago de teste</a>}
          {order.issuance_state === "ready" && <button className={button} disabled={busy}
            onClick={() => void mutate(`/orders/${order.id}/issuance`, "PATCH", { action: "reserve" })}>Reservar crédito</button>}
          {order.issuance_state === "awaiting_payment" && <button className={button} disabled={busy}
            onClick={() => void mutate(`/orders/${order.id}/issuance`, "PATCH", { action: "cancel" })}>Cancelar solicitação</button>}
          {order.issuance_state === "reserved" && <form className="flex flex-wrap gap-2" onSubmit={event => {
            event.preventDefault();
            const protocol = new FormData(event.currentTarget).get("protocol");
            void mutate(`/orders/${order.id}/issuance`, "PATCH", { action: "confirm", protocol, evidenceChecked: true });
          }}>
            <input className={field} name="protocol" aria-label="Protocolo SAVE ID" placeholder="Protocolo SAVE ID" required />
            <label><input type="checkbox" required /> Conferi a emissão na SAVE ID</label>
            <button className={button} disabled={busy}>Registrar emissão</button>
          </form>}
        </div>
      </article>)}
      <h3 className="font-semibold">Auditoria recente</h3>
      <ul>{report.history.map((event, index) => <li key={index}>
        {new Date(event.created_at).toLocaleString("pt-BR")} · {event.action} {event.order_id}
      </li>)}</ul>
    </>}
  </section>;
}
