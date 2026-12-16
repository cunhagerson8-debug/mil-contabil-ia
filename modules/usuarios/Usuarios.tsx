import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  Users, Plus, Search, X, ShieldCheck, Mail, Phone,
  ChevronRight, Clock, Ban, CheckCircle2, MoreVertical, Building2, Loader2,
} from "lucide-react";
import { ManagedUser } from "./types";
import { ApiError } from "../../services/apiClient";
import { usersApi, type PendingInvitation } from "../../services/usersApi";
import { companiesApi } from "../../services/companiesApi";
import { firmsApi, type Firm } from "../../services/firmsApi";
import { Company } from "../empresas/types";
import {
  HR_PERMISSION_LABELS,
  ROLE_LABELS,
  USER_STATUS_LABELS,
  HrPermission,
  UserRole,
  UserStatus,
} from "../auth/types";
import { useAuth } from "../auth/AuthContext";

const STATUS_BADGE: Record<UserStatus, string> = {
  active:      "bg-emerald-50 text-emerald-700 border-emerald-200",
  invited:     "bg-blue-50 text-blue-700 border-blue-200",
  suspended:   "bg-amber-50 text-amber-700 border-amber-200",
  deactivated: "bg-slate-100 text-slate-500 border-slate-200",
};

const ROLE_BADGE: Record<UserRole, string> = {
  commercial_seller: "bg-blue-100 text-blue-800",
  platform_admin:  "bg-violet-50 text-violet-700",
  firm_owner:      "bg-blue-50 text-blue-700",
  accountant:      "bg-teal-50 text-teal-700",
  company_manager: "bg-amber-50 text-amber-700",
  company_user:    "bg-slate-100 text-slate-600",
};

function fmtDate(iso?: string) {
  if (!iso) return "—";
  return new Date(iso).toLocaleDateString("pt-BR", { day: "2-digit", month: "short", year: "numeric" });
}

// Adapter: backend DTO -> frontend ManagedUser shape
function adaptUser(dto: any): ManagedUser {
  return {
    id: dto.id,
    fullName: dto.fullName ?? dto.full_name ?? `${dto.firstName ?? ""} ${dto.lastName ?? ""}`.trim(),
    email: dto.email,
    phone: dto.phone,
    role: dto.role as UserRole,
    status: dto.status as UserStatus,
    mfaEnabled: dto.mfaEnabled ?? false,
    lastLoginAt: dto.lastLoginAt,
    createdAt: dto.createdAt,
    invitedAt: dto.invitedAt,
    invitedBy: dto.invitedBy,
    companyAccess: dto.companyAccess ?? [],
    canManageCompanies: dto.canManageCompanies,
    hrPermissions: dto.hrPermissions ?? [],
  };
}

// -----------------------------------------------------------------------------
// Drawer de detalhe / edição
// -----------------------------------------------------------------------------
const UserDrawer = ({
  pending,
  onResend,
  resending,
  managedUser,
  companies,
  onClose,
  canManage,
  canManageHrPermissions,
  detailError,
  detailLoading,
}: {
  pending?: PendingInvitation;
  onResend: (invitation: PendingInvitation) => void;
  resending: boolean;
  managedUser: ManagedUser;
  companies: Company[];
  onClose: () => void;
  canManage: boolean;
  canManageHrPermissions: boolean;
  detailError: string | null;
  detailLoading: boolean;
}) => {
  const [permissionsByCompany, setPermissionsByCompany] = useState<Record<string, HrPermission[]>>(
    () => Object.fromEntries(
      (managedUser.hrPermissions ?? []).map((grant) => [grant.companyId, grant.permissions]),
    ),
  );
  const [savingCompanyId, setSavingCompanyId] = useState<string | null>(null);
  const [permissionError, setPermissionError] = useState<string | null>(null);
  const [permissionSaved, setPermissionSaved] = useState(false);
  useEffect(() => {
    setPermissionsByCompany(Object.fromEntries(
      (managedUser.hrPermissions ?? []).map((grant) => [grant.companyId, grant.permissions]),
    ));
  }, [managedUser.id, managedUser.hrPermissions]);

  const userCompanies = (managedUser.companyAccess ?? [])
    .map((id) => companies.find((c) => c.id === id))
    .filter(Boolean);

  async function saveHrPermissions(companyId: string) {
    setSavingCompanyId(companyId);
    setPermissionError(null);
    setPermissionSaved(false);
    try {
      const result = await usersApi.replaceHrPermissions(
        managedUser.id,
        companyId,
        permissionsByCompany[companyId] ?? [],
      );
      setPermissionsByCompany((current) => ({ ...current, [companyId]: result.permissions }));
      setPermissionSaved(true);
    } catch (error) {
      setPermissionError(error instanceof Error ? error.message : "Não foi possível salvar as permissões de RH.");
    } finally {
      setSavingCompanyId(null);
    }
  }

  function togglePermission(companyId: string, permission: HrPermission) {
    setPermissionSaved(false);
    setPermissionsByCompany((current) => {
      const selected = new Set(current[companyId] ?? []);
      if (selected.has(permission)) {
        selected.delete(permission);
        if (permission === "employee.read") {
          selected.delete("employee.sensitive.read");
          selected.delete("employee.documents.read");
          selected.delete("employee.manage");
          selected.delete("employee.documents.manage");
        } else if (permission === "employee.sensitive.read") {
          selected.delete("employee.manage");
        } else if (permission === "employee.documents.read") {
          selected.delete("employee.documents.manage");
        }
      } else {
        selected.add(permission);
        if (permission !== "employee.read") selected.add("employee.read");
        if (permission === "employee.manage") selected.add("employee.sensitive.read");
        if (permission === "employee.documents.manage") selected.add("employee.documents.read");
      }
      return { ...current, [companyId]: [...selected] };
    });
  }

  return (
    <div className="fixed inset-0 z-50 flex justify-end bg-slate-900/40 backdrop-blur-sm" onClick={onClose}>
      <div className="w-full max-w-md h-full bg-white shadow-2xl overflow-y-auto animate-in slide-in-from-right duration-300" onClick={(e) => e.stopPropagation()}>
        <div className="p-6 border-b border-slate-100 flex items-start justify-between sticky top-0 bg-white">
          <div className="flex items-center gap-3">
            <div className="w-12 h-12 rounded-xl bg-blue-50 text-blue-600 flex items-center justify-center font-black text-lg">
              {managedUser.fullName.charAt(0)}
            </div>
            <div>
              <h3 className="text-lg font-bold text-slate-900">{managedUser.fullName}</h3>
              <p className="text-sm text-slate-500">{managedUser.email}</p>
              {pending?.firmName && <p className="text-sm text-slate-600">{pending.firmName}</p>}
            </div>
          </div>
          <button onClick={onClose} className="p-2 text-slate-400 hover:bg-slate-100 rounded-lg"><X size={18} /></button>
        </div>

        <div className="p-6 space-y-6">
          <div className="flex items-center gap-2 flex-wrap">
            <span className={`text-[10px] font-black uppercase px-2 py-1 rounded-lg ${ROLE_BADGE[managedUser.role]}`}>
              {ROLE_LABELS[managedUser.role]}
            </span>
            <span className={`text-[10px] font-black uppercase px-2 py-1 rounded-lg border ${STATUS_BADGE[managedUser.status]}`}>
              {USER_STATUS_LABELS[managedUser.status]}
            </span>
            {managedUser.mfaEnabled && (
              <span className="text-[10px] font-black uppercase px-2 py-1 rounded-lg bg-emerald-50 text-emerald-700 flex items-center gap-1">
                <ShieldCheck size={11} /> MFA ativo
              </span>
            )}
          </div>

          <div className="space-y-2">
            {managedUser.phone && (
              <div className="flex items-center gap-2 text-sm text-slate-600"><Phone size={14} className="text-slate-400" /> {managedUser.phone}</div>
            )}
            <div className="flex items-center gap-2 text-sm text-slate-600"><Mail size={14} className="text-slate-400" /> {managedUser.email}</div>
          </div>

          <div className="grid grid-cols-2 gap-4 pt-2 border-t border-slate-100">
            <div>
              <p className="text-[10px] font-black text-slate-400 uppercase tracking-widest mb-1">Último acesso</p>
              <p className="text-sm font-semibold text-slate-800">{fmtDate(managedUser.lastLoginAt)}</p>
            </div>
            <div>
              <p className="text-[10px] font-black text-slate-400 uppercase tracking-widest mb-1">
                {managedUser.status === "invited" ? "Convidado em" : "Na plataforma desde"}
              </p>
              <p className="text-sm font-semibold text-slate-800">{fmtDate(managedUser.invitedAt ?? managedUser.createdAt)}</p>
            </div>
            {managedUser.invitedBy && (
              <div className="col-span-2">
                <p className="text-[10px] font-black text-slate-400 uppercase tracking-widest mb-1">Convidado por</p>
                <p className="text-sm font-semibold text-slate-800">{managedUser.invitedBy}</p>
              </div>
            )}
          </div>

          {(managedUser.role === "company_manager" || managedUser.role === "company_user" || userCompanies.length > 0) && (
            <div className="pt-2 border-t border-slate-100">
              <p className="text-[10px] font-black text-slate-400 uppercase tracking-widest mb-3 flex items-center gap-1.5">
                <Building2 size={12} /> Acesso a empresas
              </p>
              {userCompanies.length > 0 ? (
                <div className="space-y-2">
                  {userCompanies.map((c) => (
                    <div key={c!.id} className="flex items-center justify-between bg-slate-50 rounded-xl p-3">
                      <p className="text-sm font-semibold text-slate-800">{c!.nomeFantasia}</p>
                      {managedUser.canManageCompanies !== undefined && (
                        <span className={`text-[10px] font-black uppercase px-2 py-0.5 rounded-lg ${managedUser.canManageCompanies ? "bg-emerald-50 text-emerald-700" : "bg-slate-100 text-slate-500"}`}>
                          {managedUser.canManageCompanies ? "Gestão" : "Leitura"}
                        </span>
                      )}
                    </div>
                  ))}
                </div>
              ) : (
                <p className="text-sm text-slate-400">
                  {managedUser.role === "company_manager" || managedUser.role === "company_user"
                    ? "Nenhuma empresa vinculada."
                    : "Sem restrição — acesso a todas as empresas do escritório."}
                </p>
              )}
            </div>
          )}

          {canManageHrPermissions
            && (managedUser.role === "company_manager" || managedUser.role === "company_user")
            && (
              <section className="pt-4 border-t border-slate-100">
                <h4 className="text-[10px] font-black text-slate-400 uppercase tracking-widest mb-2">
                  Permissões específicas de RH
                </h4>
                <p className="text-xs text-slate-500 mb-3">
                  Vínculo com a empresa não concede acesso ao RH. As permissões abaixo valem somente para a empresa escolhida.
                </p>
                {detailError && <p className="text-sm text-red-600 mb-2">{detailError}</p>}
                {permissionError && <p className="text-sm text-red-600 mb-2">{permissionError}</p>}
                {permissionSaved && (
                  <p className="text-sm text-emerald-700 mb-2">Permissões salvas. O usuário deverá entrar novamente para atualizar a navegação.</p>
                )}
                <div className="space-y-3">
                  {companies.map((company) => {
                    const selected = new Set(permissionsByCompany[company.id] ?? []);
                    return (
                      <div key={company.id} className="rounded-xl border border-slate-200 p-3">
                        <p className="text-sm font-bold text-slate-800 mb-2">
                          {company.nomeFantasia || company.razaoSocial}
                        </p>
                        <div className="space-y-2">
                          {(Object.entries(HR_PERMISSION_LABELS) as [HrPermission, string][]).map(([permission, label]) => (
                            <label key={permission} className="flex items-center gap-2 text-xs text-slate-600">
                              <input
                                type="checkbox"
                                checked={selected.has(permission)}
                                disabled={!!detailError || detailLoading || savingCompanyId !== null}
                                onChange={() => togglePermission(company.id, permission)}
                              />
                              {label}
                            </label>
                          ))}
                        </div>
                        <button
                          type="button"
                          className="mt-3 w-full rounded-lg bg-blue-600 px-3 py-2 text-xs font-bold text-white disabled:opacity-50"
                          disabled={!!detailError || detailLoading || savingCompanyId !== null}
                          onClick={() => saveHrPermissions(company.id)}
                        >
                          {savingCompanyId === company.id ? "Salvando..." : "Salvar permissões"}
                        </button>
                      </div>
                    );
                  })}
                </div>
              </section>
            )}

          {canManage && (
            <div className="pt-4 border-t border-slate-100 flex flex-col gap-2">
              {managedUser.status === "active" && (
                <button className="w-full py-3 border border-amber-200 text-amber-700 rounded-xl font-bold text-sm hover:bg-amber-50 transition-colors flex items-center justify-center gap-2">
                  <Ban size={15} /> Suspender acesso
                </button>
              )}
              {managedUser.status === "suspended" && (
                <button className="w-full py-3 bg-blue-600 text-white rounded-xl font-bold text-sm hover:bg-blue-700 transition-colors flex items-center justify-center gap-2">
                  <CheckCircle2 size={15} /> Reativar acesso
                </button>
              )}
              {pending && (
                <>
                  <p className="text-sm text-slate-600">O reenvio invalida o link anterior.</p>
                  <button type="button" disabled={resending} onClick={() => onResend(pending)}
                    className="w-full py-3 bg-blue-600 text-white rounded-xl font-bold text-sm hover:bg-blue-700 disabled:opacity-50 flex items-center justify-center gap-2">
                    <Mail size={15} /> {resending ? "Reenviando..." : "Reenviar convite"}
                  </button>
                </>
              )}
            </div>
          )}
        </div>
      </div>
    </div>
  );
};

// -----------------------------------------------------------------------------
// Modal de convite
// -----------------------------------------------------------------------------
const InviteUserModal = ({
  onClose,
  isPlatformAdmin,
  onInvited,
}: {
  onClose: () => void;
  isPlatformAdmin: boolean;
  onInvited: (emailSent: boolean) => void;
}) => {
  const [fullName, setFullName] = useState("");
  const [email, setEmail] = useState("");
  const [role, setRole] = useState<string>(isPlatformAdmin ? "firm_owner" : "accountant");
  const [firmId, setFirmId] = useState("");
  const [firms, setFirms] = useState<Firm[]>([]);
  const [loadingFirms, setLoadingFirms] = useState(isPlatformAdmin);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!isPlatformAdmin) return;
    let cancelled = false;
    async function loadFirms() {
      try {
        const data = await firmsApi.list();
        if (!cancelled) setFirms(data);
      } catch {
        if (!cancelled) setError("Não foi possível carregar os escritórios.");
      } finally {
        if (!cancelled) setLoadingFirms(false);
      }
    }
    loadFirms();
    return () => { cancelled = true; };
  }, [isPlatformAdmin]);

  async function handleSubmit() {
    if (submitting) return;
    if (!fullName.trim() || !email.trim()) {
      setError("Preencha nome completo e e-mail.");
      return;
    }
    // firmId é apenas o dado da operação solicitada; a autorização real é revalidada no backend.
    if (isPlatformAdmin && !firmId) {
      setError("Selecione o escritório contábil.");
      return;
    }

    setError(null);
    setSubmitting(true);
    try {
      const result = await usersApi.invite({
        fullName: fullName.trim(),
        email: email.trim(),
        role,
        ...(isPlatformAdmin ? { firmId } : {}),
      });
      onInvited(result.emailSent);
      onClose();
    } catch (err) {
      setError(err instanceof ApiError && err.status === 409
        ? "Cadastro já existente. Abra o usuário na lista para reenviar um convite pendente."
        : "Não foi possível confirmar o cadastro. Confira a lista antes de tentar novamente.");
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/40 backdrop-blur-sm p-4" onClick={onClose}>
      <div className="w-full max-w-md bg-white rounded-2xl shadow-2xl animate-in fade-in zoom-in-95 duration-200" onClick={(e) => e.stopPropagation()}>
        <div className="p-6 border-b border-slate-100 flex items-center justify-between">
          <h3 className="text-lg font-bold text-slate-900">Convidar usuário</h3>
          <button onClick={onClose} className="p-2 text-slate-400 hover:bg-slate-100 rounded-lg"><X size={18} /></button>
        </div>
        <div className="p-6 space-y-4">
          <div>
            <label className="block text-[10px] font-black text-slate-400 uppercase tracking-widest mb-1.5">Nome completo</label>
            <input
              value={fullName}
              onChange={(e) => setFullName(e.target.value)}
              placeholder="Nome do convidado"
              className="w-full px-3 py-2.5 bg-slate-50 border border-slate-200 rounded-xl text-sm focus:outline-none focus:ring-2 focus:ring-blue-500/40"
            />
          </div>
          <div>
            <label className="block text-[10px] font-black text-slate-400 uppercase tracking-widest mb-1.5">E-mail</label>
            <input
              type="email"
              value={email}
              onChange={(e) => setEmail(e.target.value)}
              placeholder="email@empresa.com.br"
              className="w-full px-3 py-2.5 bg-slate-50 border border-slate-200 rounded-xl text-sm focus:outline-none focus:ring-2 focus:ring-blue-500/40"
            />
          </div>
          <div>
            <label className="block text-[10px] font-black text-slate-400 uppercase tracking-widest mb-1.5">Função</label>
            <select
              value={role}
              onChange={(e) => setRole(e.target.value)}
              className="w-full px-3 py-2.5 bg-slate-50 border border-slate-200 rounded-xl text-sm focus:outline-none focus:ring-2 focus:ring-blue-500/40"
            >
              {isPlatformAdmin ? (
                <>
                  <option value="firm_owner">{ROLE_LABELS.firm_owner}</option>
                  <option value="accountant">{ROLE_LABELS.accountant}</option>
                </>
              ) : (
                <>
                  <option value="accountant">{ROLE_LABELS.accountant}</option>
                  <option value="company_manager">{ROLE_LABELS.company_manager}</option>
                  <option value="company_user">{ROLE_LABELS.company_user}</option>
                </>
              )}
            </select>
          </div>
          {isPlatformAdmin && (
            <div>
              <label className="block text-[10px] font-black text-slate-400 uppercase tracking-widest mb-1.5">Escritório Contábil</label>
              <select
                value={firmId}
                onChange={(e) => setFirmId(e.target.value)}
                disabled={loadingFirms}
                className="w-full px-3 py-2.5 bg-slate-50 border border-slate-200 rounded-xl text-sm focus:outline-none focus:ring-2 focus:ring-blue-500/40"
              >
                <option value="">{loadingFirms ? "Carregando escritórios..." : "Selecione um escritório"}</option>
                {firms.map((firm) => (
                  <option key={firm.id} value={firm.id}>{firm.trade_name || firm.name}</option>
                ))}
              </select>
            </div>
          )}
          {error && <p className="text-xs font-semibold text-red-600">{error}</p>}
          <p className="text-xs text-slate-400">
            Após o cadastro, o sistema tentará enviar as instruções para criar a senha.
          </p>
        </div>
        <div className="p-6 border-t border-slate-100 flex gap-3">
          <button onClick={onClose} className="flex-1 py-3 bg-slate-100 text-slate-700 rounded-xl font-bold text-sm hover:bg-slate-200 transition-colors">
            Cancelar
          </button>
          <button
            onClick={handleSubmit}
            disabled={submitting || (isPlatformAdmin && loadingFirms)}
            className="flex-1 py-3 bg-blue-600 text-white rounded-xl font-bold text-sm hover:bg-blue-700 transition-colors disabled:opacity-60 disabled:cursor-not-allowed"
          >
            {submitting ? "Enviando..." : "Enviar convite"}
          </button>
        </div>
      </div>
    </div>
  );
};

// -----------------------------------------------------------------------------
// Página principal
// -----------------------------------------------------------------------------
export default function Usuarios() {
  const { user } = useAuth();
  const [query, setQuery] = useState("");
  const [roleFilter, setRoleFilter] = useState<UserRole | "Todos">("Todos");
  const [selected, setSelected] = useState<ManagedUser | null>(null);
  const [showInvite, setShowInvite] = useState(false);
  const [users, setUsers] = useState<ManagedUser[]>([]);
  const [companies, setCompanies] = useState<Company[]>([]);
  const [loading, setLoading] = useState(true);
  const [detailError, setDetailError] = useState<string | null>(null);
  const [detailLoading, setDetailLoading] = useState(false);
  const detailRequestId = useRef(0);
  const [pending, setPending] = useState<PendingInvitation[]>([]);
  const [resending, setResending] = useState(false);
  const [notice, setNotice] = useState<{ ok: boolean; message: string } | null>(null);
  const [listError, setListError] = useState(false);
  const isDirector = user?.role === "platform_admin";

  const canManage = user?.role === "firm_owner" || user?.role === "platform_admin";
  const canManageHrPermissions = user?.role === "firm_owner";

  async function openUser(user: ManagedUser) {
    if (resending) return;
    if (isDirector) {
      setSelected(user);
      return;
    }
    const requestId = ++detailRequestId.current;
    setDetailError(null);
    setDetailLoading(true);
    setSelected(user);
    try {
      const details = await usersApi.getById(user.id);
      if (requestId === detailRequestId.current) setSelected(adaptUser(details));
    } catch {
      if (requestId === detailRequestId.current) {
        setDetailError("Não foi possível carregar os vínculos e permissões atuais deste usuário.");
      }
    } finally {
      if (requestId === detailRequestId.current) setDetailLoading(false);
    }
  }

  const loadUsers = useCallback(async () => {
    try {
      const [invitations, accounts] = await Promise.all([
        usersApi.pendingInvitations(),
        isDirector ? Promise.resolve(null) : usersApi.list(),
      ]);
      setPending(invitations);
      setUsers((accounts ?? invitations).map(adaptUser));
      setListError(false);
    } catch {
      setPending([]);
      setListError(true);
    } finally {
      setLoading(false);
    }
  }, [isDirector]);

  useEffect(() => {
    void loadUsers();
    if (!isDirector) void companiesApi.list().then(setCompanies).catch(() => setCompanies([]));
  }, [isDirector, loadUsers]);

  function reportDelivery(emailSent: boolean, retry: boolean) {
    const prefix = retry ? "Cadastro mantido. " : "Cadastro criado. ";
    setNotice(emailSent === true
      ? { ok: true, message: prefix + "O serviço de e-mail aceitou o convite para envio. Confirme o recebimento." }
      : { ok: false, message: prefix + "Falha no envio do convite. Não crie outro cadastro. Abra o usuário e selecione “Reenviar convite”." });
    void loadUsers();
  }

  async function resend(invitation: PendingInvitation) {
    const office = invitation.firmName ? " (" + invitation.firmName + ")" : "";
    if (resending || !window.confirm("Reenviar o convite de " + invitation.fullName + office + " para o e-mail cadastrado? O link anterior será invalidado.")) return;
    setNotice(null);
    setResending(true);
    try {
      const result = await usersApi.resendInvitation(invitation.invitationId);
      reportDelivery(result.emailSent, true);
    } catch (err) {
      setNotice({ ok: false, message: err instanceof ApiError && err.status === 409
        ? "Convite indisponível ou já substituído. Confira a situação do cadastro."
        : "Não foi possível confirmar o reenvio. Confira o recebimento antes de tentar novamente." });
      void loadUsers();
    } finally {
      setSelected(null);
      setResending(false);
    }
  }

  const filtered = useMemo(() => {
    const q = query.toLowerCase();
    return users.filter((u) => {
      const matchQ = u.fullName.toLowerCase().includes(q) || u.email.toLowerCase().includes(q);
      const matchRole = roleFilter === "Todos" || u.role === roleFilter;
      return matchQ && matchRole;
    });
  }, [query, roleFilter, users]);

  const roleOptions: (UserRole | "Todos")[] = ["Todos", "firm_owner", "accountant", "company_manager", "company_user"];

  if (loading) {
    return (
      <div className="p-4 md:p-8 flex items-center justify-center min-h-[400px] text-slate-400">
        <Loader2 size={24} className="animate-spin mr-2" /> Carregando usuários...
      </div>
    );
  }

  return (
    <div className="p-4 md:p-8 animate-in fade-in duration-500">
      <div className="flex flex-col md:flex-row md:items-center justify-between gap-4 mb-6">
        <div>
          <h1 className="text-2xl font-bold text-slate-800 tracking-tight">Usuários</h1>
          <p className="text-sm text-slate-500">{isDirector ? "Convites pendentes de proprietários e contadores" : "Gestão de acessos do escritório e do portal do cliente"}</p>
        </div>
        {canManage && (
          <button
            onClick={() => { setNotice(null); setShowInvite(true); }}
            className="flex items-center gap-2 px-5 py-3 bg-blue-600 text-white rounded-xl font-bold text-sm hover:bg-blue-700 transition-colors shadow-lg shadow-blue-200"
          >
            <Plus size={18} /> Convidar Usuário
          </button>
        )}
      </div>

      {notice && (
        <div role={notice.ok ? "status" : "alert"} className={`mb-4 rounded-xl border p-4 text-sm font-semibold ${notice.ok ? "border-emerald-200 bg-emerald-50 text-emerald-900" : "border-amber-300 bg-amber-50 text-amber-950"}`}>
          {notice.message}
        </div>
      )}
      {listError && <p role="alert" className="mb-4 text-red-700">Não foi possível atualizar os convites. <button onClick={loadUsers} className="underline">Tentar novamente</button></p>}
      {!canManage && (
        <div className="mb-6 flex items-center gap-2.5 p-3.5 bg-amber-50 border border-amber-200 rounded-xl">
          <ShieldCheck size={16} className="text-amber-500 shrink-0" />
          <p className="text-sm text-amber-700 font-medium">
            Você tem acesso de visualização. Apenas o dono do escritório pode convidar, suspender ou reativar usuários.
          </p>
        </div>
      )}

      <div className="flex flex-col sm:flex-row gap-3 mb-6">
        <div className="relative flex-1">
          <Search size={18} className="absolute left-4 top-1/2 -translate-y-1/2 text-slate-400" />
          <input
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Buscar por nome ou e-mail..."
            className="w-full pl-12 pr-4 py-3 bg-white border border-slate-200 rounded-xl text-sm focus:outline-none focus:ring-2 focus:ring-blue-500/40"
          />
        </div>
        <div className="flex gap-2 overflow-x-auto">
          {roleOptions.map((r) => (
            <button
              key={r}
              onClick={() => setRoleFilter(r)}
              className={`px-4 py-2.5 rounded-xl text-xs font-bold whitespace-nowrap transition-colors ${
                roleFilter === r ? "bg-blue-600 text-white" : "bg-white border border-slate-200 text-slate-500"
              }`}
            >
              {r === "Todos" ? "Todos" : ROLE_LABELS[r]}
            </button>
          ))}
        </div>
      </div>

      <div className="bg-white rounded-2xl border border-slate-200 overflow-hidden shadow-sm">
        {filtered.map((u, idx) => (
          <button
            key={u.id}
            onClick={() => openUser(u)}
            className={`w-full text-left flex items-center justify-between p-5 hover:bg-slate-50 transition-colors ${idx !== filtered.length - 1 ? "border-b border-slate-100" : ""}`}
          >
            <div className="flex items-center gap-4">
              <div className="w-11 h-11 rounded-xl bg-blue-50 text-blue-600 flex items-center justify-center font-black shrink-0">
                {u.fullName.charAt(0)}
              </div>
              <div>
                <p className="font-bold text-slate-800 text-sm">{u.fullName}</p>
                <p className="text-xs text-slate-500">{u.email}</p>
              </div>
            </div>
            <div className="flex items-center gap-2 shrink-0">
              <span className={`text-[10px] font-black uppercase px-2 py-1 rounded-lg hidden sm:inline-block ${ROLE_BADGE[u.role]}`}>
                {ROLE_LABELS[u.role]}
              </span>
              <span className={`text-[10px] font-black uppercase px-2 py-1 rounded-lg border ${STATUS_BADGE[u.status]}`}>
                {USER_STATUS_LABELS[u.status]}
              </span>
              <ChevronRight size={16} className="text-slate-300" />
            </div>
          </button>
        ))}

        {!listError && filtered.length === 0 && (
          <div className="text-center py-16 text-slate-400">
            <Users size={32} className="mx-auto mb-3 opacity-40" />
            <p className="text-sm font-medium">Nenhum usuário encontrado</p>
          </div>
        )}
      </div>

      {selected && (
        <UserDrawer
          pending={selected.status === "invited" ? pending.find(item => item.id === selected.id) : undefined}
          resending={resending}
          onResend={resend}
          managedUser={selected}
          companies={companies}
          onClose={() => {
            if (resending) return;
            detailRequestId.current += 1;
            setDetailLoading(false);
            setSelected(null);
          }}
          canManage={canManage}
          canManageHrPermissions={canManageHrPermissions}
          detailError={detailError}
          detailLoading={detailLoading}
        />
      )}
      {showInvite && (
        <InviteUserModal
          onClose={() => setShowInvite(false)}
          isPlatformAdmin={user?.role === "platform_admin"}
          onInvited={sent => { setQuery(""); setRoleFilter("Todos"); reportDelivery(sent, false); }}
        />
      )}
    </div>
  );
}
