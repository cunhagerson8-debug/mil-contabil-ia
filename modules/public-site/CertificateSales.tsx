import './certificate-sales.css';
import { ArrowRight, MessageCircle, FileCheck2, Headset, RefreshCw } from "lucide-react";
import { useRef, useState, type FormEvent } from "react";
import { leadSiteOrigin } from "../../services/publicCommercialLeadApi";
import type { MilaCertificateProduct } from "../../services/publicMilaApi";

export type CertificateProduct = "e-cpf" | "e-cnpj";
export type CertificateCatalog = Partial<Record<CertificateProduct, number>>;

export async function loadCertificateCatalog(signal: AbortSignal): Promise<CertificateCatalog> {
  const response = await fetch(`${apiBase}/api/public/certificate-sales/catalog`, { signal, credentials: "omit" });
  if (!response.ok) throw new Error("Catálogo indisponível.");
  const { products } = await response.json();
  const catalog: CertificateCatalog = {};
  for (const { code, price_cents } of products) {
    if ((code === "e-cpf" || code === "e-cnpj") && Number.isSafeInteger(price_cents) && price_cents > 0) {
      catalog[code as CertificateProduct] = price_cents;
    }
  }
  return catalog;
}

export function formatCertificatePrice(cents: number) {
  return new Intl.NumberFormat("pt-BR", { style: "currency", currency: "BRL" }).format(cents / 100);
}

export type CertificateContactIntent = "issue" | "renewal" | "consultation";
export type CertificateOrigin = "mil_contabil_site" | "mil_contabil_mila";
const apiBase = import.meta.env.VITE_API_URL ?? window.location.origin;

export function CertificateOrderForm({ initialProduct, origin, price }: {
  initialProduct: CertificateProduct;
  origin: CertificateOrigin;
  price: number | undefined;
}) {
  const product = initialProduct;
  const [partner, setPartner] = useState(() => new URLSearchParams(window.location.search).get("parceiro") ?? "");
  const [accepted, setAccepted] = useState(false);
  const [error, setError] = useState("");
  const [pending, setPending] = useState(false);
  const attempt = useRef<{ requestId: string; accessKey: string } | null>(null);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (pending || price === undefined) return;
    const data = new FormData(event.currentTarget);
    if (!attempt.current) {
      const accessKey = Array.from(crypto.getRandomValues(new Uint8Array(32)),
        byte => byte.toString(16).padStart(2, "0")).join("");
      attempt.current = { requestId: crypto.randomUUID(), accessKey };
    }
    setError("");
    setPending(true);
    try {
      const response = await fetch(`${apiBase}/api/public/certificate-sales/orders`, {
        method: "POST", credentials: "omit", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          ...attempt.current, product, origin, quotedPriceCents: price, name: data.get("name"), email: data.get("email"),
          whatsapp: data.get("whatsapp"), leadOrigin: origin === "mil_contabil_site" ? leadSiteOrigin("certificates_page") : "mila",
          partner: partner.trim() || undefined, consent: data.get("consent") === "on",
        }),
      });
      const result = await response.json();
      if (!response.ok || result.accepted !== true) throw new Error(result.error ?? "Não foi possível registrar.");
      setAccepted(true);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Não foi possível registrar.");
    } finally {
      setPending(false);
    }
  }

  if (accepted) return <p role="status">Solicitação recebida. A equipe usará o e-mail informado para atendimento.</p>;
  return (
    <form onSubmit={submit} className="grid gap-3 rounded-xl border border-slate-200 bg-white p-4 text-slate-900">
      <p className="font-bold">{product === "e-cpf" ? "e-CPF" : "e-CNPJ"} · {price === undefined ? "Preço indisponível" : formatCertificatePrice(price)}</p>
      <label className="grid gap-1">Nome <input className="rounded border p-2" name="name" autoComplete="name" required minLength={2} maxLength={120} /></label>
      <label className="grid gap-1">WhatsApp <input className="rounded border p-2" name="whatsapp" type="tel" autoComplete="tel" required minLength={10} maxLength={24} /></label>
      <label className="grid gap-1">E-mail <input className="rounded border p-2" name="email" type="email" autoComplete="email" required maxLength={254} /></label>
      <label className="grid gap-1">Código do parceiro (opcional)
        <input className="rounded border p-2" value={partner} onChange={event => setPartner(event.target.value)} maxLength={40} />
      </label>
      <label className="flex gap-2"><input type="checkbox" name="consent" required /> Autorizo o uso dos dados para atendimento desta solicitação.</label>
      {error && <p role="alert" className="text-red-700">{error}</p>}
      <button type="submit" disabled={pending || price === undefined} className="rounded-lg bg-blue-800 px-4 py-2 font-semibold text-white disabled:opacity-60">
        {pending ? "Registrando…" : "Registrar solicitação"}
      </button>
    </form>
  );
}

export const certificateSalesPath = "/certificados";

const products = [
  { code: "e-cpf", label: "e-CPF", description: "Identificação digital de pessoas físicas." },
  { code: "e-cnpj", label: "e-CNPJ", description: "Identificação digital de empresas." },
] as const;

export function CertificateHighlight() {
  return (
    <section id="certificados" aria-labelledby="certificate-highlight" className="scroll-mt-24 border-y border-white/10 bg-[#050f1d] px-6 py-10">
      <div className="mx-auto flex max-w-7xl flex-col items-start gap-5 sm:flex-row sm:items-center sm:justify-between">
        <div>
          <h2 id="certificate-highlight" className="text-2xl font-black sm:text-3xl">MIL Certificados Digitais</h2>
          <p className="mt-2 text-slate-300">e-CPF para pessoas físicas e e-CNPJ para empresas.</p>
        </div>
        <a href={certificateSalesPath} className="shrink-0 rounded-xl bg-amber-300 px-5 py-3 font-bold text-[#071426] hover:bg-amber-200 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-4 focus-visible:outline-amber-300">
          Conhecer certificados
        </a>
      </div>
    </section>
  );
}

export default function CertificateSales({ onContact, onContract, milaLoading, catalog, whatsappUrl }: {
  onContact: (intent: CertificateContactIntent, product?: CertificateProduct) => void;
  onContract: (productLabel: MilaCertificateProduct) => void;
  milaLoading: boolean;
  catalog: CertificateCatalog | null;
  whatsappUrl: string | null;
}) {
  const [product, setProduct] = useState<CertificateProduct | null>(() => {
    const code = new URLSearchParams(window.location.search).get("produto");
    return products.find(item => item.code === code)?.code ?? null;
  });
  const selectedProduct = products.find(item => item.code === product);

  function selectProduct(code: CertificateProduct) {
    const url = new URL(window.location.href);
    url.searchParams.set("produto", code);
    window.history.replaceState(window.history.state, "", url);
    setProduct(code);
  }

  return (
    <section id="certificados" aria-labelledby="certificate-title" className="scroll-mt-24 bg-[#071426]">
      <header className="mil-cert-hero">
        <div className="mil-cert-copy">
          <img src="/images/logo-mil-certificado-digital.png" alt="MIL Certificado Digital" width="1536" height="1024" />
          <h1 id="certificate-title">Sua identidade digital <span>com segurança e confiança.</span></h1>
          <p>Solicite ou renove seu <strong>e-CPF</strong> ou <strong>e-CNPJ</strong> com orientação da nossa equipe em cada etapa.</p>
          <div className="mil-cert-actions">
            <a href="#catalogo-certificados">Comprar certificado <ArrowRight aria-hidden="true" size={19} /></a>
            {whatsappUrl && <a href={whatsappUrl} target="_blank" rel="noopener noreferrer">
              <MessageCircle aria-hidden="true" size={19} /> Falar no WhatsApp
            </a>}
          </div>
        </div>
      </header>
      <div id="catalogo-certificados" className="mx-auto max-w-5xl scroll-mt-24 space-y-10 px-6 py-12 sm:py-16">
        <h2 className="text-3xl font-bold">Escolha seu certificado digital</h2>
        <fieldset>
          <legend className="mb-4 text-slate-300">Selecione um certificado</legend>
          <div className="grid gap-4 sm:grid-cols-2">
            {products.map(item => (
              <div key={item.code} className="rounded-xl border border-blue-400/40 bg-[#0b2340] p-5 has-[:checked]:border-amber-300">
                <label className="flex cursor-pointer items-start gap-3">
                  <input
                    type="radio"
                    name="certificate-product"
                    value={item.code}
                    checked={product === item.code}
                    onChange={() => selectProduct(item.code)}
                    className="mt-1.5 accent-amber-300"
                  />
                  <span>
                    <span className="block text-xl font-bold">{item.label}</span>
                    <span className="mt-2 block text-slate-300">{item.description}</span>
                  </span>
                </label>
                <p className="my-5 text-3xl font-black text-amber-300">{catalog?.[item.code] !== undefined ? formatCertificatePrice(catalog[item.code]!) : catalog ? "Consulte a equipe" : "Consultando catálogo…"}</p>
                {catalog?.[item.code] !== undefined && <button
                  type="button"
                  aria-label={`Solicitar certificado ${item.label}`}
                  aria-haspopup="dialog"
                  className="w-full rounded-xl bg-blue-600 px-5 py-3 font-extrabold text-white hover:bg-blue-500 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-4 focus-visible:outline-amber-300 disabled:opacity-60"
                  disabled={milaLoading || catalog?.[item.code] === undefined}
                  onClick={() => {
                    selectProduct(item.code);
                    onContract(item.label);
                  }}
                >
                  Solicitar certificado
                </button>}
                <button type="button" aria-haspopup="dialog" aria-label={"Registrar interesse em " + item.label}
                  onClick={() => onContact("issue", item.code)}
                  className="mt-2 min-h-11 w-full rounded-lg px-3 text-sm font-semibold text-blue-100 underline focus-visible:outline focus-visible:outline-2 focus-visible:outline-amber-300">
                  Registrar interesse
                </button>
              </div>
            ))}
          </div>
        </fieldset>
        <p role="status" className="sr-only">{selectedProduct && `${selectedProduct.label} selecionado.`}</p>
        <section aria-labelledby="certificate-process" className="space-y-5 rounded-2xl border border-blue-400/30 bg-[#0b2340] p-5 sm:p-8">
          <h2 id="certificate-process" className="text-2xl font-bold">Como funciona o atendimento</h2>
          <ol className="grid gap-5 text-slate-200 md:grid-cols-3">
            <li><span className="block font-bold text-amber-200">Solicitação</span> Escolha e-CPF ou e-CNPJ e informe seu contato.</li>
            <li><span className="block font-bold text-amber-200">Primeira emissão por videoconferência</span> A equipe confirma se a certificadora permite a validação por vídeo no seu caso e orienta sobre os documentos.</li>
            <li><span className="block font-bold text-amber-200">Renovação simplificada</span> A equipe verifica se seu certificado atende às condições da certificadora para simplificar a renovação.</li>
          </ol>
          <p className="flex items-start gap-3 text-sm text-slate-200">
            <FileCheck2 aria-hidden="true" size={20} className="shrink-0 text-amber-300" />
            Os formatos A1 e A3 têm formas diferentes de armazenamento. Consulte a equipe sobre a opção adequada e a disponibilidade.
          </p>
          <div className="flex flex-col gap-3 sm:flex-row">
            <button type="button" aria-haspopup="dialog" onClick={() => onContact("renewal")} className="inline-flex min-h-11 items-center justify-center gap-2 rounded-xl bg-amber-300 px-5 py-3 font-bold text-[#071426] hover:bg-amber-200 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-4 focus-visible:outline-amber-300">
              <RefreshCw aria-hidden="true" size={18} /> Solicitar renovação
            </button>
            <button type="button" aria-haspopup="dialog" onClick={() => onContact("consultation")} className="inline-flex min-h-11 items-center justify-center gap-2 rounded-xl border border-blue-300 px-5 py-3 font-bold text-white hover:bg-white/10 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-4 focus-visible:outline-amber-300">
              <Headset aria-hidden="true" size={18} /> Falar com um consultor
            </button>
            {whatsappUrl && <a href={whatsappUrl} target="_blank" rel="noopener noreferrer" className="inline-flex min-h-11 items-center justify-center rounded-xl border border-blue-300 px-5 py-3 font-bold text-white hover:bg-white/10 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-4 focus-visible:outline-amber-300">
              Atendimento por WhatsApp
            </a>}
            <a href="/#contato" className="inline-flex min-h-11 items-center justify-center rounded-xl px-5 py-3 font-bold text-blue-100 underline focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-4 focus-visible:outline-amber-300">
              Solicitar demonstração da plataforma
            </a>
          </div>
        </section>
        <img src="/images/logo-mil-gestao-tecnologia.png" alt="MIL Gestão &amp; Tecnologia" loading="lazy" className="mx-auto w-48" />
      </div>
    </section>
  );
}
