import React, { useEffect, useState } from "react";
import { Receipt, TrendingUp, AlertTriangle, CheckCircle, Filter } from "lucide-react";
import { taxObligationsApi } from "../../services/taxObligationsApi";
import type { TaxObligation } from "../obrigacoes-fiscais/types";

const filterOptions = ["Todos", "Pendente", "Pago", "Vencido"] as const;
type FilterOption = typeof filterOptions[number];
const currency = new Intl.NumberFormat("pt-BR", { style: "currency", currency: "BRL" });
const dateFormat = new Intl.DateTimeFormat("pt-BR", { timeZone: "UTC" });

function paymentStatus(obligation: TaxObligation) {
  if (obligation.paidAt) return "Pago";
  if (obligation.status === "Não Aplicável") return obligation.status;
  if (obligation.paidAt === undefined) return "Pagamento indisponível";
  return obligation.status === "Vencida" ? "Vencido" : "Pendente";
}

function totalFor(obligations: TaxObligation[] | null, status: "Pendente" | "Vencido") {
  if (!obligations || obligations.some((item) => paymentStatus(item) === "Pagamento indisponível")) {
    return "Indisponível";
  }
  let cents = 0;
  for (const obligation of obligations) {
    if (paymentStatus(obligation) !== status) continue;
    if (typeof obligation.valor !== "number" || !Number.isFinite(obligation.valor)) return "Indisponível";
    cents += Math.round(obligation.valor * 100);
  }
  return currency.format(cents / 100);
}

export default function Fiscal() {
  const [filter, setFilter] = useState<FilterOption>("Todos");
  const [obligations, setObligations] = useState<TaxObligation[] | null>(null);
  const [loadError, setLoadError] = useState(false);
  useEffect(() => {
    let active = true;
    taxObligationsApi.list().then(
      (rows) => { if (active) setObligations(rows); },
      () => { if (active) setLoadError(true); },
    );
    return () => { active = false; };
  }, []);
  const filteredBills = (obligations ?? []).filter((bill) => filter === "Todos" || paymentStatus(bill) === filter);

  return (
    <div className="p-4 md:p-8 animate-in fade-in duration-500">
      <h1 className="text-2xl font-bold text-slate-800 mb-2 tracking-tight">Fiscal e Contábil</h1>
      <p className="text-slate-500 text-sm mb-6">Gestão de impostos, guias e obrigações fiscais.</p>

      {/* Summary cards */}
      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4 mb-8">
        <div className="bg-white rounded-2xl border border-slate-200 p-5 shadow-sm">
          <div className="flex items-center gap-3 mb-3">
            <div className="p-2 bg-amber-50 rounded-xl"><Receipt size={18} className="text-amber-600" /></div>
            <p className="text-xs font-semibold text-slate-500">A Pagar</p>
          </div>
          <p className="text-2xl font-black text-slate-800">{totalFor(obligations, "Pendente")}</p>
        </div>
        <div className="bg-white rounded-2xl border border-slate-200 p-5 shadow-sm">
          <div className="flex items-center gap-3 mb-3">
            <div className="p-2 bg-emerald-50 rounded-xl"><CheckCircle size={18} className="text-emerald-600" /></div>
            <p className="text-xs font-semibold text-slate-500">Pago no Período</p>
          </div>
          <p className="text-2xl font-black text-emerald-700">Indisponível</p>
        </div>
        <div className="bg-white rounded-2xl border border-slate-200 p-5 shadow-sm">
          <div className="flex items-center gap-3 mb-3">
            <div className="p-2 bg-red-50 rounded-xl"><AlertTriangle size={18} className="text-red-600" /></div>
            <p className="text-xs font-semibold text-slate-500">Vencido</p>
          </div>
          <p className="text-2xl font-black text-red-700">{totalFor(obligations, "Vencido")}</p>
        </div>
        <div className="bg-white rounded-2xl border border-slate-200 p-5 shadow-sm">
          <div className="flex items-center gap-3 mb-3">
            <div className="p-2 bg-blue-50 rounded-xl"><TrendingUp size={18} className="text-blue-600" /></div>
            <p className="text-xs font-semibold text-slate-500">Faturamento Acumulado</p>
          </div>
          <p className="text-2xl font-black text-blue-700">Indisponível</p>
        </div>
      </div>

      {/* Revenue chart (simple bar) */}
      <div className="bg-white rounded-2xl border border-slate-200 p-6 shadow-sm mb-8">
        <h3 className="font-bold text-slate-700 mb-4">Faturamento vs Impostos (últimos 6 meses)</h3>
        <p className="grid min-h-40 place-items-center text-sm text-slate-500">
          Indisponível enquanto os critérios de apuração de faturamento e impostos pagos estiverem indefinidos.
        </p>
      </div>

      {/* Tax bills table */}
      <div className="bg-white rounded-2xl border border-slate-200 shadow-sm overflow-hidden">
        <div className="p-5 border-b border-slate-100 flex items-center justify-between flex-wrap gap-3">
          <h3 className="font-bold text-slate-700">Guias e Impostos</h3>
          <div className="flex items-center gap-2">
            <Filter size={14} className="text-slate-400" />
            <select
              value={filter}
              onChange={(e) => setFilter(e.target.value as FilterOption)}
              className="text-sm border border-slate-200 rounded-lg px-3 py-1.5 focus:outline-none focus:ring-2 focus:ring-blue-500"
            >
              {filterOptions.map((option) => <option key={option}>{option}</option>)}
            </select>
          </div>
        </div>
        <div className="overflow-x-auto">
          <table className="w-full text-sm">
            <thead className="bg-slate-50">
              <tr>
                <th className="text-left px-5 py-3 text-xs font-bold text-slate-500 uppercase">Guia</th>
                <th className="text-left px-5 py-3 text-xs font-bold text-slate-500 uppercase">Tipo</th>
                <th className="text-left px-5 py-3 text-xs font-bold text-slate-500 uppercase">Referência</th>
                <th className="text-right px-5 py-3 text-xs font-bold text-slate-500 uppercase">Valor</th>
                <th className="text-left px-5 py-3 text-xs font-bold text-slate-500 uppercase">Vencimento</th>
                <th className="text-center px-5 py-3 text-xs font-bold text-slate-500 uppercase">Status</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-50">
              {filteredBills.length === 0 && (
                <tr><td colSpan={6} className="px-5 py-8 text-center text-slate-500" role={loadError ? "alert" : "status"}>
                  {loadError ? "Não foi possível carregar as obrigações." : obligations
                    ? "Nenhuma obrigação encontrada para este filtro." : "Carregando obrigações…"}
                </td></tr>
              )}
              {filteredBills.map((bill) => {
                const status = paymentStatus(bill);
                return (
                <tr key={bill.id} className="hover:bg-slate-50 transition-colors">
                  <td className="px-5 py-3 font-semibold text-slate-700">{bill.nome}</td>
                  <td className="px-5 py-3"><span className="px-2 py-0.5 bg-slate-100 rounded text-xs font-mono">{bill.type}</span></td>
                  <td className="px-5 py-3 text-slate-500">{bill.competencia ?? "—"}</td>
                  <td className="px-5 py-3 text-right font-bold text-slate-800">{typeof bill.valor === "number" ? currency.format(bill.valor) : "Não informado"}</td>
                  <td className="px-5 py-3 text-slate-500">{bill.vencimento ? dateFormat.format(new Date(bill.vencimento)) : "Não informado"}</td>
                  <td className="px-5 py-3 text-center">
                    <span className={`px-2.5 py-1 rounded-full text-[10px] font-black uppercase ${
                      status === "Pago" ? "bg-emerald-50 text-emerald-700" :
                      status === "Pendente" ? "bg-amber-50 text-amber-700" :
                      status === "Vencido" ? "bg-red-50 text-red-700" : "bg-slate-100 text-slate-600"
                    }`}>{status}</span>
                  </td>
                </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      </div>
    </div>
  );
}
