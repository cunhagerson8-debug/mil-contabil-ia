import { useEffect, useRef, useState } from "react";
import type { FormEvent, ReactNode } from "react";
import {
  ArrowDown,
  ArrowRight,
  BadgeCheck,
  BarChart3,
  Bot,
  Building2,
  CheckCircle2,
  FileBadge,
  FileText,
  Handshake,
  LockKeyhole,
  Loader2,
  Menu,
  MessageCircle,
  Play,
  Send,
  Sparkles,
  Users,
  User,
  WalletCards,
  X,
  Zap,
} from "lucide-react";
import { MILA_MAX_MESSAGE_LENGTH, sendMilaMessage as requestMilaResponse, type MilaCertificateProduct } from "../../services/publicMilaApi";
import { leadSiteOrigin, submitPublicCommercialLead } from "../../services/publicCommercialLeadApi";
import MilaLeadCapture from "./MilaLeadCapture";
import "./certificate-hero-orb.css";
import CertificateSales, { CertificateHighlight, CertificateOrderForm, certificateSalesPath, formatCertificatePrice, loadCertificateCatalog, type CertificateCatalog, type CertificateContactIntent, type CertificateOrigin, type CertificateProduct } from "./CertificateSales";

interface PublicLandingPageProps {
  onLogin: () => void;
  onRegister: () => void;
  certificatesPage?: boolean;
}

interface MilaChatMessage {
  role: "user" | "assistant";
  content: string;
}

interface DemoLeadForm {
  name: string;
  company: string;
  email: string;
  whatsapp: string;
  message: string;
  consent: boolean;
  website: string;
}

const initialDemoLeadForm: DemoLeadForm = {
  name: "",
  company: "",
  email: "",
  whatsapp: "",
  message: "",
  consent: false,
  website: "",
};

const MILA_OPTIONS = [
  "Conhecer os planos",
  "Contratar serviços contábeis",
  "Já sou cliente",
];

const commercialPhone = import.meta.env.VITE_PUBLIC_COMMERCIAL_WHATSAPP?.trim();
const commercialWhatsApp = typeof commercialPhone === "string" && /^\+55[1-9]\d{9,10}$/.test(commercialPhone)
  ? "https://wa.me/" + commercialPhone.slice(1)
  : undefined;

const navigation = [
  { label: "Funcionalidades", href: "#funcionalidades" },
  { label: "Planos", href: "#planos" },
  { label: "Certificados", href: certificateSalesPath },
  { label: "Vídeos", href: "#videos" },
  { label: "Parceiros", href: "#parceiros" },
  { label: "Novidades", href: "#novidades" },
  { label: "Contato", href: "#contato" },
];

const features = [
  {
    icon: Building2,
    title: "Escritórios e empresas",
    description: "Organize os cadastros e as informações das empresas atendidas.",
    status: "Gestão disponível",
  },
  {
    icon: Users,
    title: "Clientes e obrigações",
    description: "Gerencie clientes e acompanhe obrigações registradas na plataforma.",
    status: "Acompanhamento disponível",
  },
  {
    icon: BarChart3,
    title: "Indicadores operacionais",
    description: "Consulte visões construídas a partir dos dados cadastrados.",
    status: "Visões operacionais",
  },
  {
    icon: Sparkles,
    title: "MIL IA",
    description: "Assistente de apoio informacional, com revisão profissional das respostas.",
    status: "Disponível conforme configuração",
  },
  {
    icon: LockKeyhole,
    title: "Acessos e permissões",
    description: "Controles de acesso por perfil e empresa, conforme a configuração da plataforma.",
    status: "Controles da plataforma",
  },
  {
    icon: Users,
    title: "Gestão de equipes",
    description: "Cadastre e consulte colaboradores. Folha integrada e eventos oficiais estão em desenvolvimento.",
    status: "Gestão cadastral disponível",
  },
  {
    icon: WalletCards,
    title: "Gestão financeira",
    description: "Cobranças, pagamentos e histórico financeiro ainda não estão disponíveis.",
    status: "Em desenvolvimento",
    upcoming: true,
  },
  {
    icon: FileText,
    title: "Documentos e certificados",
    description: "Armazenamento, assinatura e renovação integrada ainda não estão disponíveis.",
    status: "Em desenvolvimento",
    upcoming: true,
  },
  {
    icon: Zap,
    title: "Integrações e automações oficiais",
    description: "Conexões com órgãos e automações contábeis oficiais ainda não estão disponíveis.",
    status: "Em desenvolvimento",
    upcoming: true,
  },
];

const videoCategories = [
  "Institucional",
  "Demonstrações da plataforma",
  "Tutoriais e novidades",
];

function buildDemoLeadDetails(company: string, message: string): string | undefined {
  const details = [
    company.trim() ? `Empresa: ${company.trim()}` : "",
    message.trim() ? `Mensagem: ${message.trim()}` : "",
  ].filter(Boolean).join("\n");
  return details || undefined;
}

function isValidBrazilianWhatsApp(value: string): boolean {
  if (!/^[+\d\s().-]+$/.test(value)) return false;
  const digits = value.replace(/\D/g, "");
  const nationalNumber = digits.startsWith("55") && (digits.length === 12 || digits.length === 13)
    ? digits.slice(2)
    : digits;
  return nationalNumber.length === 10 || nationalNumber.length === 11;
}

function formatMilaInline(text: string): ReactNode[] {
  return text.split(/(https:\/\/milcontabilia\.com\.br\/certificados|https:\/\/wa\.me\/5511964444343|\*\*[^*\n]+?\*\*|__[^_\n]+?__)/g).map((part, index) => {
    if (part === "https://milcontabilia.com.br/certificados" || part === "https://wa.me/5511964444343") {
      return <a key={index} href={part} className="font-semibold text-blue-800 underline">
        {part.includes("wa.me") ? "Atendimento pelo WhatsApp" : "Catálogo oficial de certificados"}
      </a>;
    }
    const isBold = (part.startsWith("**") && part.endsWith("**"))
      || (part.startsWith("__") && part.endsWith("__"));
    return isBold
      ? <strong key={index}>{part.slice(2, -2)}</strong>
      : part;
  });
}

function MilaFormattedMessage({ content }: { content: string }) {
  const blocks: Array<{ type: "paragraph"; lines: string[] } | { type: "ul" | "ol"; items: string[] }> = [];
  let paragraphLines: string[] = [];
  let list: { type: "ul" | "ol"; items: string[] } | null = null;

  const flushParagraph = () => {
    if (paragraphLines.length) {
      blocks.push({ type: "paragraph", lines: paragraphLines });
      paragraphLines = [];
    }
  };
  const flushList = () => {
    if (list) {
      blocks.push(list);
      list = null;
    }
  };

  for (const line of content.split(/\r?\n/)) {
    if (!line.trim()) {
      flushList();
      flushParagraph();
      continue;
    }

    const unorderedItem = /^\s*[-*+]\s+(.+)$/.exec(line);
    const orderedItem = /^\s*\d+[.)]\s+(.+)$/.exec(line);
    const item = unorderedItem ?? orderedItem;

    if (item) {
      flushParagraph();
      const type = unorderedItem ? "ul" : "ol";
      if (list?.type !== type) {
        flushList();
        list = { type, items: [] };
      }
      list.items.push(item[1]);
    } else {
      flushList();
      paragraphLines.push(line);
    }
  }

  flushList();
  flushParagraph();

  return (
    <div className="space-y-3 break-words">
      {blocks.map((block, index) => {
        if (block.type === "paragraph") {
          return (
            <p key={index} className="whitespace-pre-wrap">
              {block.lines.map((line, lineIndex) => (
                <span key={lineIndex}>
                  {lineIndex > 0 && <br />}
                  {formatMilaInline(line)}
                </span>
              ))}
            </p>
          );
        }

        const ListTag = block.type;
        return (
          <ListTag key={index} className={`space-y-1 pl-5 ${block.type === "ul" ? "list-disc" : "list-decimal"}`}>
            {block.items.map((item, itemIndex) => (
              <li key={itemIndex}>{formatMilaInline(item)}</li>
            ))}
          </ListTag>
        );
      })}
    </div>
  );
}

export default function PublicLandingPage({
  onLogin,
  onRegister,
  certificatesPage = false,
}: PublicLandingPageProps) {
  const [menuOpen, setMenuOpen] = useState(false);
  const [milaOpen, setMilaOpen] = useState(false);
  const [certificateIntent, setCertificateIntent] = useState<CertificateContactIntent>();
  const [certificateContactProduct, setCertificateContactProduct] = useState<CertificateProduct>();
  const milaDialogRef = useRef<HTMLDialogElement>(null);
  const [milaMessages, setMilaMessages] = useState<MilaChatMessage[]>([]);
  const [milaInput, setMilaInput] = useState("");
  const [milaLoading, setMilaLoading] = useState(false);
  const [milaError, setMilaError] = useState<string | null>(null);
  const [milaCertificateProduct, setMilaCertificateProduct] = useState<MilaCertificateProduct>();
  const [certificateCatalog, setCertificateCatalog] = useState<CertificateCatalog | null>(null);
  const [certificateOrigin, setCertificateOrigin] = useState<CertificateOrigin>("mil_contabil_mila");
  const certificateCode = milaCertificateProduct === "e-CPF" ? "e-cpf" : "e-cnpj";
  const certificatePrice = certificateCatalog?.[certificateCode];
  useEffect(() => {
    if (!certificatesPage) return;
    const controller = new AbortController();
    loadCertificateCatalog(controller.signal).then(setCertificateCatalog).catch(() => {
      if (!controller.signal.aborted) setCertificateCatalog({});
    });
    return () => controller.abort();
  }, [certificatesPage]);

  const [milaLeadCaptureOpen, setMilaLeadCaptureOpen] = useState(false);
  const milaChatMessagesRef = useRef<HTMLDivElement>(null);
  const demoSubmitInProgressRef = useRef(false);
  const demoWhatsAppInputRef = useRef<HTMLInputElement>(null);
  const [demoLeadForm, setDemoLeadForm] = useState(initialDemoLeadForm);
  const [demoLeadSubmitting, setDemoLeadSubmitting] = useState(false);
  const [demoLeadSubmitted, setDemoLeadSubmitted] = useState(false);
  const [demoLeadError, setDemoLeadError] = useState<string | null>(null);
  const demoLeadDetails = buildDemoLeadDetails(demoLeadForm.company, demoLeadForm.message);
  const demoLeadDetailsLength = demoLeadDetails?.length ?? 0;

  const demoRequestId = useRef<string | null>(null);

  function updateDemoLeadForm<K extends keyof DemoLeadForm>(
    key: K,
    value: DemoLeadForm[K],
  ) {
    demoRequestId.current = null;
    setDemoLeadForm((current) => ({ ...current, [key]: value }));
    setDemoLeadError(null);
  }

  function closeMenu() {
    setMenuOpen(false);
  }

  useEffect(() => {
    const sectionId = window.location.hash.slice(1);
    if (sectionId) document.getElementById(sectionId)?.scrollIntoView();
  }, []);

  useEffect(() => {
    if (milaOpen && milaChatMessagesRef.current) {
      milaChatMessagesRef.current.scrollTo({
        top: milaChatMessagesRef.current.scrollHeight,
        behavior: "smooth",
      });
    }
  }, [milaMessages, milaLoading, milaOpen, milaLeadCaptureOpen]);

  async function sendMilaMessage(text: string) {
    const message = text.trim();
    if (!message || milaLoading) return;

    setMilaInput("");
    setMilaError(null);
    if (milaCertificateProduct) {
      if (/^(?:sim|quero prosseguir|sim,? quero prosseguir|quero falar com (?:a equipe|um atendente)|atendimento humano)[.!]?$/i.test(message)) {
        setMilaMessages((current) => [...current, { role: "user", content: message }]);
        openMilaLeadCapture();
        return;
      }
      setMilaMessages((current) => [...current, { role: "user", content: message }, {
        role: "assistant",
        content: `${certificatePrice === undefined ? "O preço está indisponível no momento." : `O ${milaCertificateProduct} custa ${formatCertificatePrice(certificatePrice)}.`} A confirmação do modelo, da validade, da documentação e da emissão depende das condições da certificadora. Para falar com a equipe, use o formulário de solicitação nesta conversa.`,
      }]);
      return;
    }

    setMilaLoading(true);
    setMilaMessages((current) => [...current, { role: "user", content: message }]);

    try {
      const { response } = await requestMilaResponse({ message, history: milaMessages });
      setMilaMessages((current) => [...current, { role: "assistant", content: response }]);
    } catch (error) {
      setMilaError(
        error instanceof Error
          ? error.message
          : "Não foi possível conectar com a Mila agora. Tente novamente mais tarde.",
      );
    } finally {
      setMilaLoading(false);
    }
  }

  function handleMilaSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    void sendMilaMessage(milaInput);
  }

  useEffect(() => {
    const dialog = milaDialogRef.current;
    if (milaOpen && dialog && !dialog.open) dialog.showModal();
  }, [milaOpen]);

  function closeMila() {
    milaDialogRef.current?.close();
    setMilaOpen(false);
  }

  function startCertificateContact(intent: CertificateContactIntent, product?: CertificateProduct) {
    setCertificateContactProduct(product);
    setCertificateIntent(intent);
    setMilaCertificateProduct(undefined);
    setMilaInput("");
    setMilaError(null);
    setMilaMessages([]);
    setMilaLeadCaptureOpen(true);
    setMilaOpen(true);
  }

  function startCertificateConversation(product: MilaCertificateProduct) {
    setMilaOpen(true);
    setCertificateIntent(undefined);
    setMilaCertificateProduct(product);
    setCertificateOrigin("mil_contabil_site");
    setMilaInput("");
    setMilaError(null);
    setMilaLeadCaptureOpen(true);
    setMilaMessages([{
      role: "assistant",
      content: `Você selecionou o ${product}. Envie a solicitação abaixo para que a equipe confirme a documentação e oriente a contratação e a emissão.`,
    }]);
  }

  function openMilaLeadCapture() {
    setCertificateOrigin("mil_contabil_mila");
    setMilaLeadCaptureOpen(true);
    if (!milaCertificateProduct) return;

    setMilaMessages((current) => [...current, {
      role: "assistant",
      content: "Você pode deixar seu contato no formulário abaixo e autorizar o retorno da equipe. Esse envio registra seu interesse comercial. Compartilhe apenas seus dados de contato no formulário e evite enviar documentos, senhas ou dados de cartão no chat.",
    }]);
  }

  async function handleDemoLeadSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (demoSubmitInProgressRef.current) return;

    if (demoLeadForm.name.trim().length < 2) {
      setDemoLeadError("Informe seu nome (pelo menos 2 caracteres).");
      return;
    }
    if (!isValidBrazilianWhatsApp(demoLeadForm.whatsapp)) {
      setDemoLeadError("Informe um WhatsApp brasileiro válido com DDD.");
      demoWhatsAppInputRef.current?.focus();
      return;
    }
    if (demoLeadDetailsLength > 500) {
      setDemoLeadError("Empresa e mensagem juntas devem ter no máximo 500 caracteres.");
      return;
    }
    if (!demoLeadForm.consent) {
      setDemoLeadError("É necessário autorizar o armazenamento dos dados e o contato.");
      return;
    }

    demoSubmitInProgressRef.current = true;
    setDemoLeadSubmitting(true);
    setDemoLeadError(null);
    try {
      await submitPublicCommercialLead({
        requestId: demoRequestId.current ??= crypto.randomUUID(),
        origin: leadSiteOrigin("institutional_site"),
        intent: "demo",
        product: "mil_contabil_ia",
        name: demoLeadForm.name.trim(),
        whatsapp: demoLeadForm.whatsapp.trim(),
        email: demoLeadForm.email.trim() || undefined,
        serviceInterest: "software_subscription",
        voluntaryDetails: demoLeadDetails,
        consent: true,
        website: demoLeadForm.website,
      });
      setDemoLeadSubmitted(true);
    } catch (submitError) {
      setDemoLeadError(
        submitError instanceof Error
          ? submitError.message
          : "Não foi possível enviar agora. Tente novamente mais tarde.",
      );
    } finally {
      demoSubmitInProgressRef.current = false;
      setDemoLeadSubmitting(false);
    }
  }

  return (
    <div className="flex h-dvh flex-col overflow-hidden bg-[#071426] text-white">
      <div className="min-h-0 flex-1 overflow-y-auto overflow-x-hidden">
      <div id="inicio" />
      <header className="sticky top-0 z-50 border-b border-white/10 bg-[#071426]/90 backdrop-blur-xl">
        <div className="mx-auto flex max-w-7xl items-center justify-between px-4 py-3 sm:px-6 lg:px-8">
          <a
            href={certificatesPage ? "/#inicio" : "#inicio"}
            className="flex min-w-0 flex-1 items-center gap-2 rounded-lg focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-amber-300 sm:gap-3 lg:flex-none"
            aria-label="MIL Contábil IA — início"
            onClick={closeMenu}
          >
            <img
              src="/images/logo-mil-contabil-ia.png"
              alt="MIL Contábil IA"
              className="h-12 w-20 shrink-0 object-contain sm:h-14 sm:w-24"
            />
            <span className="min-w-0">
              <span className="block text-[13px] font-extrabold leading-tight tracking-wide text-white sm:text-base">
                MIL CONTÁBIL IA
              </span>
              <span className="mt-1 block text-[10px] leading-tight text-amber-300 sm:text-xs">
                O futuro da contabilidade começa aqui.
              </span>
            </span>
          </a>

          <nav aria-label="Navegação principal" className="hidden items-center gap-7 lg:flex">
            {navigation.map((item) => (
              <a
                key={item.href}
                href={certificatesPage && item.href.startsWith("#") ? `/${item.href}` : item.href}
                aria-current={certificatesPage && item.href === certificateSalesPath ? "page" : undefined}
                className="text-sm font-medium text-slate-300 transition-colors hover:text-white focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-amber-300"
              >
                {item.label}
              </a>
            ))}
          </nav>

          <div className="hidden items-center gap-3 lg:flex">
            <button
              type="button"
              onClick={onRegister}
              className="rounded-full px-4 py-2 text-sm font-semibold text-slate-200 transition-colors hover:text-white focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-amber-300"
            >
              Como começar
            </button>
            <button
              type="button"
              onClick={onLogin}
              className="rounded-full border border-amber-300/70 bg-amber-300 px-5 py-2.5 text-sm font-bold text-[#101b2a] shadow-lg shadow-amber-500/10 transition hover:bg-amber-200 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white"
            >
              Entrar
            </button>
          </div>

          <button
            type="button"
            className="inline-flex h-11 w-11 items-center justify-center rounded-xl border border-white/15 text-white focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-amber-300 lg:hidden"
            aria-label={menuOpen ? "Fechar menu" : "Abrir menu"}
            aria-expanded={menuOpen}
            aria-controls="mobile-navigation"
            onClick={() => setMenuOpen((open) => !open)}
          >
            {menuOpen ? <X size={21} /> : <Menu size={21} />}
          </button>
        </div>

        {menuOpen && (
          <nav
            id="mobile-navigation"
            aria-label="Navegação móvel"
            className="border-t border-white/10 bg-[#091a2e] px-4 py-4 lg:hidden"
          >
            <div className="mx-auto flex max-w-7xl flex-col gap-1">
              {navigation.map((item) => (
                <a
                  key={item.href}
                  href={certificatesPage && item.href.startsWith("#") ? `/${item.href}` : item.href}
                  aria-current={certificatesPage && item.href === certificateSalesPath ? "page" : undefined}
                  onClick={closeMenu}
                  className="rounded-lg px-3 py-3 text-sm font-medium text-slate-200 hover:bg-white/5 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-amber-300"
                >
                  {item.label}
                </a>
              ))}
              <div className="mt-2 grid grid-cols-2 gap-3 border-t border-white/10 pt-4">
                <button
                  type="button"
                  onClick={() => {
                    closeMenu();
                    onRegister();
                  }}
                  className="rounded-full border border-white/20 px-4 py-3 text-sm font-semibold text-white focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-amber-300"
                >
                  Como começar
                </button>
                <button
                  type="button"
                  onClick={() => {
                    closeMenu();
                    onLogin();
                  }}
                  className="rounded-full bg-amber-300 px-4 py-3 text-sm font-bold text-[#101b2a] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white"
                >
                  Entrar
                </button>
              </div>
            </div>
          </nav>
        )}
      </header>

      <main>
        {certificatesPage ? (
          <CertificateSales
            whatsappUrl={commercialWhatsApp}
            onContact={startCertificateContact}
            milaLoading={milaLoading}
            onContract={startCertificateConversation}
            catalog={certificateCatalog}
          />
        ) : <>


<section className="relative isolate w-full overflow-hidden bg-[#030d20]">
  <div className="relative w-full">
    <img
      src="/images/mil-cidade-tecnologia.png"
      alt="MIL Contábil IA — cidade inteligente e tecnologia conectada"
      className="block h-auto w-full object-contain"
    />


{/* Botão invisível sobre Conheça a Plataforma */}
<a
  href="#funcionalidades"
  aria-label="Conheça a Plataforma"
  className="absolute left-[3%] top-[55%] z-10 h-[9%] w-[20%]"
/>

{/* Botão invisível sobre Solicitar Demonstração */}
<a
  href="#contato"
  aria-label="Solicitar Demonstração"
  className="absolute left-[24%] top-[55%] z-10 h-[9%] w-[22%]"
/>

    <div className="certificate-hero-orb">
      <span className="certificate-hero-orb__connection" aria-hidden="true" />
      <a href="https://milcontabilia.com.br/certificados" className="certificate-hero-orb__link">
        <FileBadge aria-hidden="true" />
        <span>CERTIFICADO<br />DIGITAL</span>
      </a>
    </div>

  </div>

  <a
    href="#funcionalidades"
    aria-label="Conhecer as funcionalidades da plataforma"
    className="absolute bottom-3 left-1/2 z-20 flex h-10 w-10 -translate-x-1/2 items-center justify-center rounded-full border border-white/30 bg-[#071426]/80 text-white shadow-lg transition hover:bg-blue-700 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-amber-300"
  >
    <ArrowDown size={19} />
  </a>
</section>
        <CertificateHighlight />

        <section
          id="funcionalidades"
          aria-labelledby="features-heading"
          className="scroll-mt-20 bg-[#071426] py-20 text-white sm:py-24"
        >
          <div className="mx-auto max-w-7xl px-4 sm:px-6 lg:px-8">
            <div className="mx-auto max-w-3xl text-center">
              <p className="text-xs font-extrabold uppercase tracking-[0.2em] text-amber-300">
                Plataforma
              </p>
              <h2
                id="features-heading"
                className="mt-3 text-3xl font-black tracking-tight text-white sm:text-4xl"
              >
                Tecnologia para uma rotina mais organizada
              </h2>
              <p className="mt-4 text-base leading-7 text-slate-300">
                Conheça os recursos disponíveis e acompanhe com transparência o
                que ainda está em desenvolvimento.
              </p>
            </div>

            <div className="mt-12 grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
              {features.map((feature) => {
                const Icon = feature.icon;
                return (
                  <article
                    className={`rounded-2xl border bg-[#10243b] p-6 shadow-lg shadow-blue-950/30 transition hover:-translate-y-1 hover:border-amber-300/50 hover:shadow-xl ${
  feature.upcoming
    ? "border-dashed border-blue-300/30"
    : "border-blue-300/20"
}`}
                  >
                    <div className="flex items-start justify-between gap-4">
                      <span className="flex h-11 w-11 shrink-0 items-center justify-center rounded-xl bg-blue-400/10 text-amber-300">
                        <Icon size={21} />
                      </span>
                      <span
                        className={`rounded-full px-2.5 py-1 text-[10px] font-bold leading-4 ${
                          feature.upcoming
                            ? "bg-amber-50 text-amber-800"
                            : "bg-emerald-50 text-emerald-800"
                        }`}
                      >
                        {feature.status}
                      </span>
                    </div>
                    <h3 className="mt-5 text-lg font-extrabold text-white">
                      {feature.title}
                    </h3>
                    <p className="mt-2 text-sm leading-6 text-slate-300">
                      {feature.description}
                    </p>
                  </article>
                );
              })}
            </div>
            <p className="mt-6 text-center text-xs leading-5 text-slate-400">
              A disponibilidade dos recursos pode variar conforme a configuração
              do ambiente e as permissões da conta.
            </p>
          </div>
        </section>

        <section
          id="planos"
          aria-labelledby="plans-heading"
          className="scroll-mt-20 bg-[#10243b] px-4 py-16 text-white sm:px-6 lg:px-8"
        >
          <div className="mx-auto max-w-5xl">
            <h2 id="plans-heading" className="text-3xl font-black sm:text-4xl">
              Planos e teste gratuito
            </h2>
            <p className="mt-4 max-w-2xl text-base leading-7 text-slate-200">
              Conheça os planos por empresa. Nossa equipe orienta o cadastro do
              escritório e informa as condições do teste gratuito para empresas elegíveis.
            </p>
            <ul className="mt-6 grid gap-3 sm:grid-cols-3">
              {["Essencial", "Profissional", "Empresarial"].map((plan) => (
                <li key={plan} className="rounded-xl border border-white/20 bg-[#071426] p-5 font-bold">
                  {plan}
                </li>
              ))}
            </ul>
            <div className="mt-8 flex flex-wrap gap-3">
              <a href="#contato" className="rounded-xl bg-amber-300 px-5 py-3 font-bold text-[#071426] hover:bg-amber-200">
                Solicitar demonstração
              </a>
              <button
                type="button"
                onClick={onLogin}
                className="rounded-xl border border-white/40 px-5 py-3 font-bold hover:bg-white/10"
              >
                Entrar para contratar
              </button>
            </div>
          </div>
        </section>

        <section
          aria-labelledby="ai-heading"
          className="relative overflow-hidden bg-white py-16 sm:py-20"
        >
          <div
            aria-hidden="true"
            className="absolute -right-36 top-0 h-96 w-96 rounded-full bg-blue-100/70 blur-3xl"
          />
          <div className="relative mx-auto grid max-w-7xl items-center gap-10 px-4 sm:px-6 lg:grid-cols-2 lg:px-8">
            <div className="order-2 lg:order-1">
              <div className="rounded-3xl border border-blue-100 bg-gradient-to-br from-[#eef5ff] via-white to-[#fffaf0] p-7 sm:p-10">
                <div className="flex items-center gap-4">
                  <span className="flex h-14 w-14 items-center justify-center rounded-2xl bg-[#0b2340] text-amber-200 shadow-lg">
                    <Sparkles size={26} />
                  </span>
                  <div>
                    <p className="text-xs font-bold uppercase tracking-[0.18em] text-blue-700">
                      MIL IA
                    </p>
                    <p className="text-lg font-extrabold text-[#10243b]">
                      Inteligência artificial aplicada à contabilidade
                    </p>
                  </div>
                </div>
                <div className="mt-8 space-y-3">
                  <div className="ml-auto max-w-[88%] rounded-2xl rounded-br-sm bg-[#0b2340] px-4 py-3 text-sm leading-6 text-white">
                    Um apoio para consultar informações e organizar a rotina.
                  </div>
                  <div className="max-w-[88%] rounded-2xl rounded-bl-sm border border-blue-100 bg-white px-4 py-3 text-sm leading-6 text-slate-600 shadow-sm">
                    Use a IA como apoio. A validação profissional continua
                    essencial.
                  </div>
                </div>
                <p className="mt-5 text-xs leading-5 text-slate-500">
                  A disponibilidade depende da configuração do serviço. Não
                  insira informações pessoais ou sigilosas em consultas sem
                  observar as regras da sua organização.
                </p>
              </div>
            </div>
            <div className="order-1 lg:order-2">
              <p className="text-xs font-extrabold uppercase tracking-[0.2em] text-blue-700">
                Inteligência artificial
              </p>
              <h2
                id="ai-heading"
                className="mt-3 text-3xl font-black tracking-tight text-[#0b1b2c] sm:text-4xl"
              >
                Mais contexto para apoiar o trabalho contábil
              </h2>
              <p className="mt-5 text-base leading-7 text-slate-600">
                A MIL IA foi pensada para apoiar consultas e ajudar a organizar
                informações da plataforma, mantendo a análise profissional no
                centro das decisões.
              </p>
              <div className="mt-6 flex items-start gap-3 text-sm leading-6 text-slate-600">
                <CheckCircle2 size={19} className="mt-0.5 shrink-0 text-blue-700" />
                Apoio informacional, sem substituir a avaliação de um contador.
              </div>
              <div className="mt-3 flex items-start gap-3 text-sm leading-6 text-slate-600">
                <CheckCircle2 size={19} className="mt-0.5 shrink-0 text-blue-700" />
                Respostas devem ser conferidas antes de orientar decisões.
              </div>
            </div>
          </div>
        </section>

        <section
          id="videos"
          aria-labelledby="videos-heading"
          className="scroll-mt-20 bg-[#f7f9fc] py-20 sm:py-24"
        >
          <div className="mx-auto max-w-7xl px-4 sm:px-6 lg:px-8">
            <div className="flex flex-col justify-between gap-5 sm:flex-row sm:items-end">
              <div className="max-w-2xl">
                <p className="text-xs font-extrabold uppercase tracking-[0.2em] text-blue-700">
                  Conteúdo em vídeo
                </p>
                <h2
                  id="videos-heading"
                  className="mt-3 text-3xl font-black tracking-tight text-[#0b1b2c] sm:text-4xl"
                >
                  Vídeos e demonstrações
                </h2>
                <p className="mt-4 text-base leading-7 text-slate-600">
                  Este espaço está preparado para receber vídeos institucionais,
                  demonstrações e tutoriais.
                </p>
              </div>
              <span className="inline-flex w-fit items-center gap-2 rounded-full border border-blue-100 bg-white px-4 py-2 text-xs font-bold text-blue-800">
                <Play size={14} /> Publicações em preparação
              </span>
            </div>

            <div className="mt-10 grid gap-5 md:grid-cols-3">
              {videoCategories.map((category, index) => (
                <article
                  key={category}
                  className="overflow-hidden rounded-2xl border border-slate-200 bg-white shadow-sm"
                >
                  <div
                    className={`relative flex aspect-[16/9] items-center justify-center ${
                      index === 1
                        ? "bg-gradient-to-br from-blue-950 via-blue-900 to-slate-800"
                        : index === 2
                          ? "bg-gradient-to-br from-[#172b45] to-[#0a1a2e]"
                          : "bg-gradient-to-br from-slate-800 to-[#0b2340]"
                    }`}
                  >
                    <div
                      aria-hidden="true"
                      className="absolute inset-0 opacity-30 [background-image:linear-gradient(rgba(255,255,255,.12)_1px,transparent_1px),linear-gradient(90deg,rgba(255,255,255,.12)_1px,transparent_1px)] [background-size:28px_28px]"
                    />
                    <span className="relative flex h-14 w-14 items-center justify-center rounded-full border border-white/30 bg-white/10 text-white backdrop-blur">
                      <Play size={22} fill="currentColor" />
                    </span>
                    <span className="absolute bottom-4 left-4 rounded-full border border-white/15 bg-black/20 px-3 py-1 text-[10px] font-bold uppercase tracking-wider text-white/80">
                      Vídeo em preparação
                    </span>
                  </div>
                  <div className="p-5">
                    <p className="text-xs font-bold uppercase tracking-wider text-blue-700">
                      {category}
                    </p>
                    <p className="mt-2 text-sm leading-6 text-slate-600">
                      Nenhum vídeo publicado nesta etapa.
                    </p>
                  </div>
                </article>
              ))}
            </div>
          </div>
        </section>

        <section
          id="parceiros"
          aria-labelledby="partners-heading"
          className="scroll-mt-20 bg-[#091a2e] py-20 sm:py-24"
        >
          <div className="mx-auto max-w-7xl px-4 sm:px-6 lg:px-8">
            <div className="mx-auto max-w-3xl text-center">
              <span className="mx-auto flex h-12 w-12 items-center justify-center rounded-2xl border border-amber-200/20 bg-amber-200/10 text-amber-200">
                <Handshake size={23} />
              </span>
              <p className="mt-5 text-xs font-extrabold uppercase tracking-[0.2em] text-amber-200">
                Conexões com propósito
              </p>
              <h2
                id="partners-heading"
                className="mt-3 text-3xl font-black tracking-tight text-white sm:text-4xl"
              >
                Nossos Parceiros
              </h2>
              <p className="mt-4 text-base leading-7 text-slate-300">
                Marcas e parceiros serão apresentados aqui somente após
                confirmação e autorização de publicação.
              </p>
            </div>

            <div className="mx-auto mt-10 flex min-h-36 max-w-3xl flex-col items-center justify-center rounded-2xl border border-dashed border-white/20 bg-white/[0.03] px-6 py-8 text-center">
              <Handshake size={26} className="text-slate-400" />
              <p className="mt-3 text-sm font-semibold text-slate-200">
                Espaço reservado para parceiros confirmados
              </p>
              <p className="mt-1 text-xs leading-5 text-slate-400">
                Nenhum parceiro institucional está publicado nesta etapa.
              </p>
            </div>
          </div>
        </section>

        <section
          id="novidades"
          aria-labelledby="news-heading"
          className="scroll-mt-20 bg-white py-20 sm:py-24"
        >
          <div className="mx-auto max-w-7xl px-4 sm:px-6 lg:px-8">
            <div className="mx-auto max-w-3xl text-center">
              <p className="text-xs font-extrabold uppercase tracking-[0.2em] text-blue-700">
                Notícias e atualizações
              </p>
              <h2
                id="news-heading"
                className="mt-3 text-3xl font-black tracking-tight text-[#0b1b2c] sm:text-4xl"
              >
                Novidades da MIL Contábil IA
              </h2>
              <p className="mt-4 text-base leading-7 text-slate-600">
                Comunicados institucionais e atualizações serão publicados após
                revisão.
              </p>
            </div>
            <div className="mx-auto mt-10 flex min-h-36 max-w-3xl flex-col items-center justify-center rounded-2xl border border-dashed border-slate-300 bg-[#f7f9fc] px-6 py-8 text-center">
              <Sparkles size={24} className="text-blue-700" />
              <p className="mt-3 text-sm font-semibold text-slate-700">
                Nenhuma novidade publicada nesta etapa
              </p>
              <p className="mt-1 text-xs leading-5 text-slate-500">
                Não exibimos conteúdo de demonstração como notícia atual.
              </p>
            </div>
          </div>
        </section>

        <section
          id="contato"
          aria-labelledby="contact-heading"
          className="scroll-mt-20 bg-gradient-to-br from-[#071426] via-[#0b2340] to-[#102b4b] py-20 sm:py-24"
        >
          <div className="mx-auto grid max-w-7xl gap-10 px-4 sm:px-6 lg:grid-cols-[0.85fr_1.15fr] lg:px-8">
            <div>
              <p className="text-xs font-extrabold uppercase tracking-[0.2em] text-amber-200">
                Vamos conversar
              </p>
              <h2
                id="contact-heading"
                className="mt-3 text-3xl font-black tracking-tight text-white sm:text-4xl"
              >
                Solicite uma demonstração
              </h2>
              <p className="mt-5 max-w-lg text-base leading-7 text-slate-300">
                Preencha os dados para solicitar uma demonstração da assinatura
                da plataforma.
              </p>
              {commercialWhatsApp && (
                <a href={commercialWhatsApp} target="_blank" rel="noopener noreferrer"
                  className="mt-5 inline-flex min-h-11 items-center gap-2 rounded-xl border border-amber-300 px-4 py-2 text-sm font-bold text-amber-200 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-4 focus-visible:outline-amber-300">
                  <MessageCircle size={18} aria-hidden="true" /> Falar no WhatsApp comercial
                </a>
              )}
              <div className="mt-8 rounded-2xl border border-white/10 bg-white/[0.04] p-5">
                <p className="text-sm font-bold text-white">
                  Um espaço para conhecer a plataforma
                </p>
                <p className="mt-2 text-sm leading-6 text-slate-400">
                  A equipe poderá apresentar os recursos disponíveis e
                  esclarecer dúvidas sobre a solução.
                </p>
              </div>
            </div>

            <div className="rounded-3xl border border-white/10 bg-white p-5 text-slate-900 shadow-2xl shadow-black/20 sm:p-8">
              {demoLeadSubmitted ? (
                <div role="status" aria-live="polite" className="flex items-start gap-3 rounded-2xl border border-emerald-200 bg-emerald-50 p-5 text-emerald-950">
                  <CheckCircle2 size={22} className="mt-0.5 shrink-0 text-emerald-600" />
                  <div>
                    <p className="font-bold">Solicitação recebida</p>
                    <p className="mt-1 text-sm leading-6">
                      O envio foi aceito. Nossa equipe poderá entrar em contato pelo WhatsApp informado.
                    </p>
                  </div>
                </div>
              ) : (
                <form onSubmit={handleDemoLeadSubmit} aria-busy={demoLeadSubmitting}>
                  <div aria-hidden="true" className="absolute -left-[10000px] h-px w-px overflow-hidden">
                    <label>
                      Deixe este campo vazio
                      <input
                        name="website"
                        type="text"
                        tabIndex={-1}
                        autoComplete="off"
                        maxLength={200}
                        value={demoLeadForm.website}
                        onChange={(event) => updateDemoLeadForm("website", event.target.value)}
                      />
                    </label>
                  </div>

                  <div className="grid gap-4 sm:grid-cols-2">
                    <label className="text-xs font-bold text-slate-600">
                      Nome <span aria-hidden="true" className="text-rose-600">*</span>
                      <input
                        name="name"
                        type="text"
                        autoComplete="name"
                        required
                        minLength={2}
                        maxLength={120}
                        value={demoLeadForm.name}
                        onChange={(event) => updateDemoLeadForm("name", event.target.value)}
                        placeholder="Seu nome"
                        className="mt-2 w-full rounded-xl border border-slate-200 bg-slate-50 px-4 py-3 text-sm font-normal text-slate-700 outline-none placeholder:text-slate-400 focus:border-blue-400 focus:ring-2 focus:ring-blue-100"
                      />
                    </label>
                    <label className="text-xs font-bold text-slate-600">
                      Empresa ou escritório <span className="font-normal text-slate-400">(opcional)</span>
                      <input
                        name="company"
                        type="text"
                        autoComplete="organization"
                        maxLength={120}
                        value={demoLeadForm.company}
                        onChange={(event) => updateDemoLeadForm("company", event.target.value)}
                        placeholder="Nome da organização"
                        className="mt-2 w-full rounded-xl border border-slate-200 bg-slate-50 px-4 py-3 text-sm font-normal text-slate-700 outline-none placeholder:text-slate-400 focus:border-blue-400 focus:ring-2 focus:ring-blue-100"
                      />
                    </label>
                    <label className="text-xs font-bold text-slate-600">
                      E-mail <span className="font-normal text-slate-400">(opcional)</span>
                      <input
                        name="email"
                        type="email"
                        autoComplete="email"
                        maxLength={254}
                        value={demoLeadForm.email}
                        onChange={(event) => updateDemoLeadForm("email", event.target.value)}
                        placeholder="voce@empresa.com.br"
                        className="mt-2 w-full rounded-xl border border-slate-200 bg-slate-50 px-4 py-3 text-sm font-normal text-slate-700 outline-none placeholder:text-slate-400 focus:border-blue-400 focus:ring-2 focus:ring-blue-100"
                      />
                    </label>
                    <label className="text-xs font-bold text-slate-600">
                      WhatsApp <span aria-hidden="true" className="text-rose-600">*</span>
                      <input
                        ref={demoWhatsAppInputRef}
                        name="whatsapp"
                        type="tel"
                        autoComplete="tel"
                        required
                        maxLength={24}
                        value={demoLeadForm.whatsapp}
                        onChange={(event) => updateDemoLeadForm("whatsapp", event.target.value)}
                        placeholder="(11) 99999-9999"
                        aria-describedby="demo-whatsapp-help"
                        className="mt-2 w-full rounded-xl border border-slate-200 bg-slate-50 px-4 py-3 text-sm font-normal text-slate-700 outline-none placeholder:text-slate-400 focus:border-blue-400 focus:ring-2 focus:ring-blue-100"
                      />
                      <span id="demo-whatsapp-help" className="mt-1 block font-normal text-slate-500">
                        Informe o número com DDD.
                      </span>
                    </label>
                    <label className="text-xs font-bold text-slate-600 sm:col-span-2">
                      Mensagem <span className="font-normal text-slate-400">(opcional)</span>
                      <textarea
                        name="message"
                        rows={4}
                        maxLength={500}
                        value={demoLeadForm.message}
                        onChange={(event) => updateDemoLeadForm("message", event.target.value)}
                        placeholder="Como podemos ajudar?"
                        className="mt-2 w-full resize-y rounded-xl border border-slate-200 bg-slate-50 px-4 py-3 text-sm font-normal text-slate-700 outline-none placeholder:text-slate-400 focus:border-blue-400 focus:ring-2 focus:ring-blue-100"
                      />
                      <span className={`mt-1 block text-right font-normal ${demoLeadDetailsLength > 500 ? "text-rose-700" : "text-slate-500"}`}>
                        Detalhes enviados: {demoLeadDetailsLength}/500 caracteres
                      </span>
                      {demoLeadDetailsLength > 500 && (
                        <span role="alert" className="mt-1 block font-semibold text-rose-700">
                          Reduza empresa ou mensagem para continuar.
                        </span>
                      )}
                    </label>
                  </div>

                  <label className="mt-4 flex items-start gap-3 text-xs leading-5 text-slate-600">
                    <input
                      name="consent"
                      type="checkbox"
                      required
                      checked={demoLeadForm.consent}
                      onChange={(event) => updateDemoLeadForm("consent", event.target.checked)}
                      className="mt-1 h-4 w-4 shrink-0 rounded border-slate-300 text-blue-700 focus:ring-blue-500"
                    />
                    <span>
                      Autorizo o armazenamento destes dados pela MIL Contábil IA e o contato pelo WhatsApp sobre a demonstração da plataforma.
                    </span>
                  </label>

                  {demoLeadError && (
                    <p role="alert" className="mt-4 rounded-lg bg-rose-50 px-3 py-2 text-sm leading-5 text-rose-800">
                      {demoLeadError}
                    </p>
                  )}

                  <p className="mt-4 text-[11px] leading-5 text-slate-500">
                    Não informe senhas, documentos, dados bancários ou informações contábeis sigilosas.
                  </p>

                  <button
                    type="submit"
                    disabled={demoLeadSubmitting || !demoLeadForm.consent || demoLeadDetailsLength > 500}
                    className="mt-5 inline-flex min-h-12 w-full items-center justify-center gap-2 rounded-xl bg-[#0b2340] px-5 py-3.5 text-sm font-extrabold text-white transition hover:bg-[#12345a] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-500 focus-visible:ring-offset-2 disabled:cursor-not-allowed disabled:opacity-60"
                  >
                    {demoLeadSubmitting && <Loader2 size={16} className="animate-spin" aria-hidden="true" />}
                    {demoLeadSubmitting ? "Enviando solicitação..." : "Solicitar demonstração"}
                    {!demoLeadSubmitting && <ArrowRight size={16} aria-hidden="true" />}
                  </button>
                </form>
              )}
            </div>
          </div>
        </section>
        </>}
      </main>

      <footer className="border-t border-white/10 bg-[#050f1d]">
        <div className="mx-auto flex max-w-7xl flex-col gap-6 px-4 py-8 sm:px-6 md:flex-row md:items-center md:justify-between lg:px-8">
          <div className="flex items-center gap-4">
            <img
              src="/images/logo-mil-contabil-ia.png"
              alt=""
              aria-hidden="true"
              className="h-12 w-20 object-contain"
            />
            <div>
              <p className="text-sm font-extrabold text-white">MIL Gestão &amp; Tecnologia</p>
              <p className="mt-1 text-xs text-slate-400">
                Tecnologia a serviço da contabilidade.
              </p>
            </div>
          </div>
          <div className="flex flex-col gap-3 text-xs text-slate-400 sm:flex-row sm:items-center sm:gap-6">
            <span>© {new Date().getFullYear()} MIL Gestão &amp; Tecnologia</span>
            <button
              type="button"
              onClick={onLogin}
              className="w-fit font-semibold text-slate-300 transition hover:text-white focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-amber-300"
            >
              Entrar no sistema
            </button>
          </div>
        </div>
      </footer>
      </div>

      {milaOpen && (
        <dialog
          ref={milaDialogRef}
          id="mila-chat"
          onCancel={event => { event.preventDefault(); closeMila(); }}
          aria-labelledby="mila-chat-title"
          className="fixed inset-2 m-0 w-auto max-w-none open:flex backdrop:bg-slate-950/50 h-[calc(100dvh-1rem)] max-h-[calc(100dvh-1rem)] flex-col overflow-hidden rounded-2xl border border-slate-200 bg-white text-slate-800 shadow-2xl shadow-slate-950/30 sm:inset-y-[6dvh] sm:left-auto sm:right-6 sm:h-[88dvh] sm:max-h-[88dvh] sm:w-[min(460px,calc(100vw-3rem))] sm:rounded-3xl"
        >
          <header className="flex shrink-0 items-center justify-between bg-[#0b2340] px-4 py-4 text-white">
            <div className="flex items-center gap-3">
              <span className="flex h-10 w-10 items-center justify-center rounded-2xl bg-amber-300 text-[#0b2340]">
                <Sparkles size={20} />
              </span>
              <div>
                <h2 id="mila-chat-title" className="font-extrabold">Mila</h2>
                <p className="text-xs text-blue-100">Atendimento Inteligente • MIL Contábil IA</p>
              </div>
            </div>
            <button
              type="button"
              onClick={closeMila}
              aria-label="Fechar conversa com a Mila"
              className="flex h-10 w-10 items-center justify-center rounded-xl text-white/80 transition hover:bg-white/10 hover:text-white focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-amber-300"
            >
              <X size={20} />
            </button>
          </header>

          <div ref={milaChatMessagesRef} className="min-h-0 flex-1 space-y-4 overflow-y-auto overscroll-contain bg-[#f7f9fc] p-4" aria-live="polite">
            <div className="flex items-start gap-2.5">
              <span className="mt-1 flex h-8 w-8 shrink-0 items-center justify-center rounded-xl bg-blue-100 text-blue-800">
                <Sparkles size={16} />
              </span>
              <p className="max-w-[85%] rounded-2xl rounded-tl-md border border-slate-200 bg-white px-4 py-3 text-sm leading-6 shadow-sm">
                Olá! Seja bem-vindo(a) à MIL Contábil IA! Meu nome é Mila e estou aqui para ajudar você.
              </p>
            </div>

            {milaMessages.map((message, index) => (
              <div
                key={`${index}-${message.role}`}
                className={`flex items-start gap-2.5 ${message.role === "user" ? "justify-end" : "justify-start"}`}
              >
                {message.role === "assistant" && (
                  <span className="mt-1 flex h-8 w-8 shrink-0 items-center justify-center rounded-xl bg-blue-100 text-blue-800">
                    <Bot size={16} />
                  </span>
                )}
                {message.role === "user" ? (
                  <p className="max-w-[85%] whitespace-pre-wrap break-words rounded-2xl rounded-br-md bg-[#0b2340] px-4 py-3 text-sm leading-6 text-white shadow-sm">
                    {message.content}
                  </p>
                ) : (
                  <div className="max-w-[85%] rounded-2xl rounded-tl-md border border-slate-200 bg-white px-4 py-3 text-sm leading-6 text-slate-700 shadow-sm">
                    <MilaFormattedMessage content={message.content} />
                  </div>
                )}
                {message.role === "user" && (
                  <span className="mt-1 flex h-8 w-8 shrink-0 items-center justify-center rounded-xl bg-slate-200 text-slate-700">
                    <User size={16} />
                  </span>
                )}
              </div>
            ))}

            {milaLoading && (
              <div className="flex items-center gap-2.5 text-sm text-slate-500" role="status">
                <span className="flex h-8 w-8 items-center justify-center rounded-xl bg-blue-100 text-blue-800">
                  <Bot size={16} />
                </span>
                <span className="flex items-center gap-2 rounded-2xl border border-slate-200 bg-white px-4 py-3">
                  <Loader2 size={16} className="animate-spin text-blue-700" />
                  A Mila está preparando uma resposta...
                </span>
              </div>
            )}

            {milaError && (
              <p role="alert" className="ml-10 rounded-xl border border-rose-200 bg-rose-50 px-3.5 py-3 text-xs leading-5 text-rose-800">
                {milaError}
              </p>
            )}

            {!milaCertificateProduct && <div className="space-y-2 pl-10">
              <p className="text-xs font-bold uppercase tracking-wide text-slate-500">
                Atalhos
              </p>
              {MILA_OPTIONS.map((option) => (
                <button
                  key={option}
                  type="button"
                  disabled={milaLoading}
                  onClick={() => void sendMilaMessage(option)}
                  className="flex min-h-11 w-full items-center justify-between gap-3 rounded-xl border border-blue-100 bg-white px-3.5 py-2.5 text-left text-sm font-semibold text-[#0b2340] shadow-sm transition hover:border-blue-300 hover:bg-blue-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-500 disabled:cursor-not-allowed disabled:opacity-60"
                >
                  {option}
                  <ArrowRight size={15} className="shrink-0 text-blue-700" />
                </button>
              ))}
            </div>}
            {!milaLeadCaptureOpen && <div className="pl-10">
              <button
                type="button"
                onClick={openMilaLeadCapture}
                className="flex min-h-11 w-full items-center justify-between gap-3 rounded-xl border border-amber-200 bg-amber-50 px-3.5 py-2.5 text-left text-sm font-bold text-[#0b2340] transition hover:bg-amber-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-amber-500"
              >
                {milaCertificateProduct ? "Solicitar atendimento humano" : "Quero receber contato"}
                <ArrowRight size={15} className="shrink-0 text-amber-700" />
              </button>
            </div>}
            {milaLeadCaptureOpen && (
              milaCertificateProduct
                ? <CertificateOrderForm key={milaCertificateProduct} initialProduct={certificateCode} origin={certificateOrigin} price={certificatePrice} />
                : <MilaLeadCapture key={certificateIntent} certificateIntent={certificateIntent} initialProduct={certificateContactProduct} onClose={() => setMilaLeadCaptureOpen(false)} />
            )}
            {!certificatesPage && (
              <a href={certificateSalesPath} className="font-semibold text-blue-800 underline">
                Conhecer certificados
              </a>
            )}
          </div>

          <form onSubmit={handleMilaSubmit} className="shrink-0 border-t border-slate-200 bg-white p-3">
            <div className="flex items-center gap-2">
              <input
                type="text"
                value={milaInput}
                onChange={(event) => setMilaInput(event.target.value)}
                maxLength={MILA_MAX_MESSAGE_LENGTH}
                disabled={milaLoading}
                aria-label="Mensagem para a Mila"
                placeholder="Digite sua mensagem..."
                className="min-w-0 flex-1 rounded-xl border border-slate-200 bg-slate-50 px-3.5 py-3 text-sm text-slate-800 outline-none placeholder:text-slate-400 focus:border-blue-400 focus:ring-2 focus:ring-blue-100 disabled:opacity-60"
              />
              <button
                type="submit"
                disabled={milaLoading || !milaInput.trim()}
                aria-label="Enviar mensagem"
                className="flex h-11 w-11 shrink-0 items-center justify-center rounded-xl bg-[#0b2340] text-white transition hover:bg-[#12345a] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-500 disabled:cursor-not-allowed disabled:opacity-50"
              >
                <Send size={17} />
              </button>
            </div>
            <p className="mt-2 text-center text-[10px] leading-4 text-slate-500">
              Não informe senhas, documentos ou dados sigilosos. Respostas fiscais e trabalhistas exigem validação profissional.
            </p>
          </form>
        </dialog>
      )}

      <div className="flex shrink-0 items-end justify-between gap-2 border-t border-white/10 bg-[#071426] px-3 pb-[max(0.75rem,env(safe-area-inset-bottom))] pt-3 sm:px-6">
        {!certificatesPage && (
          <a
            href={certificateSalesPath}
            aria-label="Certificado Digital"
            className="inline-flex min-h-12 items-center gap-2 rounded-full border border-amber-300 bg-[#0b2340] px-3 py-2 text-sm font-bold text-white shadow-lg motion-safe:transition motion-safe:hover:-translate-y-0.5 hover:bg-[#12345a] focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-4 focus-visible:outline-amber-300 sm:px-5"
          >
            <BadgeCheck aria-hidden="true" size={20} className="shrink-0 text-amber-200 motion-safe:animate-[pulse_2s_ease-in-out_2]" />
            Certificado<span className="-ml-1 hidden sm:inline">Digital</span>
          </a>
        )}
        <button
          type="button"
          onClick={() => setMilaOpen(true)}
          aria-expanded={milaOpen}
          aria-haspopup="dialog"
          aria-controls={milaOpen ? "mila-chat" : undefined}
          aria-label="Fale com a Mila"
          className="ml-auto inline-flex min-h-12 items-center gap-2 rounded-full border border-amber-200/70 bg-[#0b2340] px-3 py-2 text-sm font-extrabold text-white shadow-xl shadow-slate-950/25 motion-safe:transition motion-safe:hover:-translate-y-0.5 hover:bg-[#12345a] focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-4 focus-visible:outline-amber-300 sm:px-5"
        >
          <MessageCircle aria-hidden="true" size={19} className="shrink-0 text-amber-200" />
          <span className="hidden sm:inline">Fale com a</span><span className="sm:-ml-1">Mila</span>
        </button>
      </div>
    </div>
  );
}
