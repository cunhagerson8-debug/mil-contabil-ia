import { paymentsAvailable } from "../../../../services/paymentAvailability";
import { useCallback, useEffect, useRef, useState } from "react";
import {
  AlertCircle,
  CheckCircle2,
  Clock3,
  Loader2,
  RefreshCw,
  Wallet,
} from "lucide-react";
import { useAuth } from "../../../auth/AuthContext";
import { ApiError } from "../../../../services/apiClient";
import {
  companyBillingApi,
  type CompanyBillingHistoryEntry,
  type CompanyBillingPayment,
  type CompanyBillingPricing,
  type CompanyBillingSubscription,
  type CompanyPlanCode,
} from "../../../../services/companyBillingApi";
import type { Company } from "../../types";

interface Props {
  company: Company;
}

const PLANS: Array<{ code: CompanyPlanCode; name: string }> = [
  { code: "essential", name: "Essencial" },
  { code: "professional", name: "Profissional" },
  { code: "enterprise", name: "Empresarial" },
];

const STATUS_LABELS: Record<string, string> = {
  pending: "Aguardando pagamento",
  trialing: "Período de avaliação",
  active: "Ativa",
  past_due: "Pagamento em atraso",
  paused: "Suspensa pelo Mercado Pago",
  cancelled: "Cancelada",
  expired: "Avaliação encerrada",
};

const PAYMENT_LABELS: Record<string, string> = {
  approved: "Aprovado",
  pending: "Pendente",
  rejected: "Recusado",
  cancelled: "Cancelado",
  refunded: "Estornado",
  charged_back: "Contestado",
};

function formatCurrency(amountCents: number): string {
  return new Intl.NumberFormat("pt-BR", {
    style: "currency",
    currency: "BRL",
  }).format(amountCents / 100);
}

function formatDate(value: string | null): string {
  if (!value) return "Não definido";
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) return "Não definido";
  return new Intl.DateTimeFormat("pt-BR", { dateStyle: "medium" }).format(date);
}

function messageFor(error: unknown): string {
  return error instanceof ApiError
    ? error.message
    : "Não foi possível carregar as informações financeiras. Tente novamente.";
}

function trustedCheckoutUrl(value: string): string {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error("O Mercado Pago retornou um endereço de checkout inválido.");
  }
  if (
    url.protocol !== "https:"
    || !/(^|\.)mercadopago\.com(\.br)?$/i.test(url.hostname)
  ) {
    throw new Error("O endereço de checkout não pertence ao Mercado Pago.");
  }
  return url.toString();
}

export default function FinanceiroTab({ company }: Props) {
  const { hasRole } = useAuth();
  const canReadBilling = hasRole("firm_owner", "accountant");
  const canManageBilling = hasRole("firm_owner");
  const [selectedPlan, setSelectedPlan] = useState<CompanyPlanCode>("essential");
  const [subscription, setSubscription] = useState<CompanyBillingSubscription | null>(null);
  const [payments, setPayments] = useState<CompanyBillingPayment[]>([]);
  const [history, setHistory] = useState<CompanyBillingHistoryEntry[]>([]);
  const [quotes, setQuotes] = useState<Partial<Record<CompanyPlanCode, CompanyBillingPricing>>>({});
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [refreshVersion, setRefreshVersion] = useState(0);
  const loadSequence = useRef(0);

  const loadBilling = useCallback(async () => {
    const sequence = ++loadSequence.current;
    if (!canReadBilling) {
      setSubscription(null);
      setPayments([]);
      setHistory([]);
      setQuotes({});
      setLoading(false);
      return;
    }

    setLoading(true);
    setError(null);
    setSubscription(null);
    setPayments([]);
    setHistory([]);
    setQuotes({});
    try {
      const [current, paymentRows, historyRows, ...planQuotes] = await Promise.all([
        companyBillingApi.getSubscription(company.id),
        companyBillingApi.getPayments(company.id),
        companyBillingApi.getHistory(company.id),
        ...PLANS.map(({ code }) => companyBillingApi.preview(company.id, code)),
      ]);
      if (sequence !== loadSequence.current) return;
      setSubscription(current);
      setPayments(paymentRows);
      setHistory(historyRows);
      setQuotes(Object.fromEntries(
        PLANS.map(({ code }, index) => [code, planQuotes[index]]),
      ));
      if (current) setSelectedPlan(current.plan_code);
    } catch (loadError) {
      if (sequence === loadSequence.current) {
        setError(messageFor(loadError));
      }
    } finally {
      if (sequence === loadSequence.current) {
        setLoading(false);
      }
    }
  }, [canReadBilling, company.id]);

  useEffect(() => {
    void loadBilling();
  }, [loadBilling, refreshVersion]);

  async function startCheckout() {
    setBusy(true);
    setError(null);
    try {
      const checkoutUrl = await companyBillingApi.startCheckout(company.id, selectedPlan);
      window.location.assign(trustedCheckoutUrl(checkoutUrl));
    } catch (checkoutError) {
      setError(messageFor(checkoutError));
      setBusy(false);
    }
  }

  async function startTrial() {
    setBusy(true);
    setError(null);
    try {
      await companyBillingApi.startTrial(company.id, selectedPlan);
      setRefreshVersion((version) => version + 1);
    } catch (trialError) {
      setError(messageFor(trialError));
    } finally {
      setBusy(false);
    }
  }

  async function schedulePlanChange() {
    if (!subscription) return;
    setBusy(true);
    setError(null);
    try {
      await companyBillingApi.schedulePlanChange(subscription.id, selectedPlan);
      setRefreshVersion((version) => version + 1);
    } catch (changeError) {
      setError(messageFor(changeError));
    } finally {
      setBusy(false);
    }
  }

  async function cancelSubscription() {
    if (!subscription) return;
    setBusy(true);
    setError(null);
    try {
      await companyBillingApi.cancel(
        subscription.id,
        ["active", "trialing"].includes(subscription.status) && Boolean(subscription.current_period_end),
      );
      setRefreshVersion((version) => version + 1);
    } catch (cancelError) {
      setError(messageFor(cancelError));
    } finally {
      setBusy(false);
    }
  }

  if (!canReadBilling) {
    return (
      <div className="rounded-xl border border-slate-200 p-5 text-sm text-slate-600">
        <Wallet size={18} className="mb-2 text-slate-500" />
        As informações de faturamento estão disponíveis para o responsável e os
        contadores autorizados do escritório.
      </div>
    );
  }

  const hasUsedTrial = history.some((entry) => entry.event_type === "trial_started");
  const needsRegularization = Boolean(subscription
    && ["past_due", "paused", "cancelled", "expired"].includes(subscription.status));
  const canCheckout = !subscription
    || needsRegularization || ["pending", "trialing"].includes(subscription.status);
  const canChangePlan = subscription?.status === "active"
    && !subscription.cancel_at_period_end
    && selectedPlan !== subscription.plan_code
    && selectedPlan !== subscription.pending_plan_code;
  const canCancel = Boolean(
    subscription
    && !["cancelled", "expired"].includes(subscription.status)
    && (["pending", "past_due", "paused"].includes(subscription.status) || subscription.current_period_end)
    && (subscription.status !== "pending" || subscription.provider_status !== "checkout_creating"),
  );
  const amountDue = subscription
    ? subscription.renewal_amount_cents
      ?? subscription.pending_amount_cents
      ?? subscription.amount_cents
    : 0;
  const dueDate = subscription?.status === "trialing"
    ? subscription.trial_ends_at
    : subscription?.current_period_end;

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h3 className="flex items-center gap-2 font-bold text-slate-800">
            <Wallet size={18} />
            Plano e faturamento
          </h3>
          <p className="mt-1 text-sm text-slate-500">
            Preços calculados pelo servidor conforme o número de funcionários faturáveis.
          </p>
        </div>
        <button
          type="button"
          onClick={() => setRefreshVersion((version) => version + 1)}
          disabled={loading || busy}
          className="inline-flex items-center gap-2 rounded-lg border border-slate-200 px-3 py-2 text-sm font-semibold text-slate-600 hover:bg-slate-50 disabled:opacity-50"
        >
          <RefreshCw size={15} />
          Atualizar situação
        </button>
      </div>

      {error && (
        <div role="alert" className="flex items-start gap-2 rounded-lg border border-red-200 bg-red-50 p-3 text-sm text-red-700">
          <AlertCircle size={17} className="mt-0.5 shrink-0" />
          {error}
        </div>
      )}

      {loading ? (
        <div className="flex items-center justify-center gap-2 py-10 text-sm text-slate-500">
          <Loader2 size={18} className="animate-spin" />
          Carregando faturamento...
        </div>
      ) : (
        <>
          {subscription && (
            <section className="rounded-xl border border-slate-200 bg-white p-5">
              <div className="flex flex-wrap items-start justify-between gap-4">
                <div>
                  <p className="text-xs font-bold uppercase tracking-wide text-slate-500">
                    Situação da assinatura
                  </p>
                  <p className="mt-1 text-lg font-bold text-slate-900">
                    {STATUS_LABELS[subscription.status] ?? subscription.status}
                  </p>
                  <p className="mt-1 text-sm text-slate-600">
                    Plano {PLANS.find((plan) => plan.code === subscription.plan_code)?.name}
                    {" · "}
                    {subscription.employee_count} funcionários faturáveis
                  </p>
                  {subscription.pending_plan_code && (
                    <p className="mt-2 text-sm text-blue-700">
                      Próximo plano: {PLANS.find((plan) => plan.code === subscription.pending_plan_code)?.name}
                    </p>
                  )}
                  {subscription.cancel_at_period_end && (
                    <p className="mt-2 text-sm text-amber-700">
                      Cancelamento agendado para o fim do período.
                    </p>
                  )}
                </div>
                <div className="grid gap-3 text-right sm:grid-cols-2 sm:gap-6">
                  <div>
                    <p className="text-xs font-semibold uppercase text-slate-500">Mensalidade</p>
                    <p className="mt-1 text-xl font-bold text-emerald-700">
                      {formatCurrency(amountDue)}
                    </p>
                  </div>
                  <div>
                    <p className="text-xs font-semibold uppercase text-slate-500">
                      Próximo vencimento
                    </p>
                    <p className="mt-1 text-lg font-bold text-blue-700">{formatDate(dueDate)}</p>
                  </div>
                </div>
              </div>
              {subscription.status === "trialing" && (
                <p className="mt-4 rounded-lg bg-blue-50 p-3 text-sm text-blue-800">
                  Avaliação iniciada em {formatDate(subscription.trial_started_at)}.
                  A primeira cobrança está prevista para {formatDate(subscription.trial_ends_at)}.
                </p>
              )}
              {needsRegularization && (
                <p className="mt-4 rounded-lg bg-amber-50 p-3 text-sm text-amber-800">
                  As consultas autorizadas continuam disponíveis. O proprietário pode
                  regularizar a assinatura. As alterações operacionais serão liberadas
                  após a confirmação do pagamento.
                </p>
              )}
            </section>
          )}

          <section>
            <h4 className="mb-3 font-bold text-slate-800">
              {subscription ? "Planos disponíveis" : "Escolha um plano"}
            </h4>
            <div className="grid gap-3 md:grid-cols-3">
              {PLANS.map(({ code, name }) => {
                const quote = quotes[code];
                const selected = selectedPlan === code;
                return (
                  <button
                    key={code}
                    type="button"
                    onClick={() => setSelectedPlan(code)}
                    disabled={busy || Boolean(
                      subscription
                      && ["pending", "trialing"].includes(subscription.status)
                      && code !== subscription.plan_code,
                    )}
                    aria-pressed={selected}
                    className={`rounded-xl border p-4 text-left transition ${
                      selected
                        ? "border-blue-500 bg-blue-50 ring-1 ring-blue-500"
                        : "border-slate-200 bg-white hover:border-slate-300"
                    }`}
                  >
                    <span className="font-bold text-slate-900">{name}</span>
                    {quote ? (
                      <>
                        <span className="mt-2 block text-lg font-bold text-blue-700">
                          {quote.totalAmountCents === null
                            ? "Sob análise comercial"
                            : `${formatCurrency(quote.totalAmountCents)}/mês`}
                        </span>
                        <span className="mt-1 block text-xs text-slate-500">
                          {quote.consultationRequired
                            ? "Mais de 30 funcionários"
                            : `${quote.employees} funcionários · ${quote.includedEmployees} incluídos`}
                        </span>
                      </>
                    ) : (
                      <span className="mt-2 block text-sm text-slate-500">Calculando...</span>
                    )}
                  </button>
                );
              })}
            </div>
          </section>

          {canManageBilling && (
            <div className="flex flex-wrap gap-3">
              {paymentsAvailable && canCheckout && (
                <button
                  type="button"
                  onClick={() => void startCheckout()}
                  disabled={busy || !quotes[selectedPlan] || quotes[selectedPlan]?.totalAmountCents === null}
                  className="inline-flex items-center gap-2 rounded-lg bg-blue-600 px-4 py-2.5 text-sm font-bold text-white hover:bg-blue-700 disabled:cursor-not-allowed disabled:opacity-50"
                >
                  {busy ? <Loader2 size={16} className="animate-spin" /> : <CheckCircle2 size={16} />}
                  {needsRegularization ? "Regularizar assinatura" : "Ir para contratação segura"}
                </button>
              )}
              {!subscription && !hasUsedTrial && (
                <button
                  type="button"
                  onClick={() => void startTrial()}
                  disabled={busy || !quotes[selectedPlan] || quotes[selectedPlan]?.totalAmountCents === null}
                  className="inline-flex items-center gap-2 rounded-lg border border-blue-200 px-4 py-2.5 text-sm font-bold text-blue-700 hover:bg-blue-50 disabled:cursor-not-allowed disabled:opacity-50"
                >
                  <Clock3 size={16} />
                  Iniciar avaliação gratuita
                </button>
              )}
              {canChangePlan && (
                <button
                  type="button"
                  onClick={() => void schedulePlanChange()}
                  disabled={busy || !quotes[selectedPlan] || quotes[selectedPlan]?.totalAmountCents === null}
                  className="rounded-lg bg-blue-600 px-4 py-2.5 text-sm font-bold text-white hover:bg-blue-700 disabled:cursor-not-allowed disabled:opacity-50"
                >
                  Agendar para a próxima renovação
                </button>
              )}
              {canCancel && (
                <button
                  type="button"
                  onClick={() => void cancelSubscription()}
                  disabled={busy}
                  className="rounded-lg border border-red-200 px-4 py-2.5 text-sm font-bold text-red-700 hover:bg-red-50 disabled:opacity-50"
                >
                  Cancelar assinatura
                </button>
              )}
            </div>
          )}

          {quotes[selectedPlan]?.consultationRequired && (
            <p className="text-sm text-amber-700">
              Para mais de 30 funcionários, o checkout automático está bloqueado e é necessária
              uma análise comercial.
            </p>
          )}

          {subscription && payments.length > 0 && (
            <section className="rounded-xl border border-slate-200 bg-white">
              <h4 className="border-b border-slate-100 px-4 py-3 font-bold text-slate-800">
                Histórico de pagamentos
              </h4>
              <div className="divide-y divide-slate-100">
                {payments.map((payment) => (
                  <div key={payment.id} className="flex flex-wrap items-center justify-between gap-2 px-4 py-3 text-sm">
                    <div>
                      <p className="font-semibold text-slate-800">
                        {PAYMENT_LABELS[payment.payment_status] ?? payment.payment_status}
                      </p>
                      <p className="text-xs text-slate-500">
                        {formatDate(payment.paid_at ?? payment.created_at)}
                      </p>
                    </div>
                    <span className="font-bold text-slate-800">
                      {formatCurrency(payment.amount_cents)}
                    </span>
                  </div>
                ))}
              </div>
            </section>
          )}
        </>
      )}
    </div>
  );
}
