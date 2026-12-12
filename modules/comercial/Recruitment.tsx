import { useEffect, useState, type FormEvent } from "react";
import { Copy, MessageCircle, Users } from "lucide-react";
import { apiRequest } from "../../services/apiClient";

const button = "inline-flex min-h-11 items-center justify-center gap-2 rounded-lg bg-[#123d68] px-4 py-2 font-semibold text-white disabled:opacity-50";
const panel = "space-y-4 rounded-2xl border border-slate-200 bg-white p-5 text-slate-900 shadow-sm";
const field = "mt-1 block w-full rounded-lg border border-slate-300 px-3 py-3 font-normal";
const when = (value: string) => new Date(value).toLocaleString("pt-BR");
const labels = { pending: "Em análise", approved: "Aprovada", rejected: "Rejeitada" };
const movements: Record<string,string> = {
  member_active: "Vínculo ativo", member_blocked: "Vínculo bloqueado",
  member_transferred_in: "Entrada por transferência", member_transferred_out: "Saída por transferência",
  member_invited: "Convite para equipe", member_rejected: "Vínculo rejeitado",
};
type Entry = { id: string; status: keyof typeof labels; consented_at: string; decided_at: string | null };
type Candidate = Entry & {
  full_name: string; email: string; whatsapp: string; recruiter: string; team: string; firm: string; reviewer: string;
  movements: {action: string; at: string; team: string}[] | null;
};
type Link = { code: string | null; team: string };
type Invitation = { token: string; expiresAt: string };
const seller = "/api/seller/recruitment";
const admin = "/api/admin/recruitment";
const publicPath = "/api/public/recruitment";

export function RecruitmentForm({ code }: {code:string}) {
  const [state,setState] = useState<"checking"|"ready"|"invalid"|"done">("checking");
  const [error,setError] = useState("");
  const [busy,setBusy] = useState(false);
  useEffect(() => {
    let active = true;
    apiRequest(publicPath+"/check",{method:"POST",body:{code}})
      .then(()=>{if(active)setState("ready");})
      .catch(()=>{if(active)setState("invalid");});
    return ()=>{active=false;};
  },[code]);
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const data = new FormData(event.currentTarget);
    setBusy(true);
    setError("");
    try {
      await apiRequest(publicPath,{method:"POST",body:{
        code,fullName:data.get("fullName"),email:data.get("email"),whatsapp:data.get("whatsapp"),consent:data.has("consent"),
      }});
      setState("done");
    } catch {
      setError("Confira seus dados e tente novamente. Se o convite expirou, solicite outro link.");
    } finally {setBusy(false);}
  }
  return <main className="min-h-screen bg-slate-100 pb-12">
    <div className="bg-[#0b2340] px-5 pb-20 pt-10 text-white">
      <div className="mx-auto max-w-lg">
        <p className="text-sm font-bold uppercase tracking-widest text-amber-300">MIL Contábil IA</p>
        <h1 className="mt-4 text-3xl font-bold">Faça parte da equipe comercial</h1>
      </div>
    </div>
    <section className={panel+" mx-auto -mt-12 w-[92%] max-w-lg sm:p-8"} aria-live="polite">
      {state==="checking" && <p>Verificando o convite…</p>}
      {state==="invalid" && <p>Convite indisponível. Tente novamente ou peça um novo link a quem convidou você.</p>}
      {state==="done" && <><h2 className="text-xl font-semibold">Solicitação recebida</h2>
        <p>Novas candidaturas passam pela diretoria. Se aprovada, você receberá um convite individual para definir sua senha. Cadastros existentes não são duplicados.</p></>}
      {state==="ready" && <form className="space-y-4" onSubmit={submit}>
        <p className="text-slate-600">A equipe é identificada pelo convite. A diretoria analisará sua candidatura antes de liberar o acesso.</p>
        <label className="block font-semibold">Nome completo<input className={field} name="fullName" autoComplete="name" required minLength={2} maxLength={120}/></label>
        <label className="block font-semibold">E-mail<input className={field} type="email" name="email" autoComplete="email" required maxLength={254}/></label>
        <label className="block font-semibold">WhatsApp com DDD<input className={field} type="tel" name="whatsapp" autoComplete="tel" required maxLength={24} placeholder="(00) 00000-0000"/></label>
        <label className="flex items-start gap-2 text-sm"><input type="checkbox" className="mt-1" name="consent" required/>
          Autorizo a MIL Contábil IA a usar meus dados para avaliar minha candidatura e entrar em contato sobre o recrutamento.</label>
        {error && <p role="alert" className="text-rose-700">{error}</p>}
        <button className={button+" w-full"} disabled={busy}>{busy?"Enviando…":"Enviar candidatura"}</button>
      </form>}
      <a className="block text-center text-sm underline" href="/">Voltar ao site</a>
    </section>
  </main>;
}

export function RecruiterPanel() {
  const [data,setData] = useState<{link:Link|null;applications:Entry[]}>();
  const [message,setMessage] = useState("");
  const [busy,setBusy] = useState(false);
  async function load() {
    setBusy(true);
    setMessage("");
    try {setData(await apiRequest(seller));}
    catch {setData(undefined);setMessage("Não foi possível consultar os convites.");}
    finally {setBusy(false);}
  }
  useEffect(()=>{void load();},[]);
  const url=data?.link?.code ? window.location.origin+"/#/recrutamento/"+data.link.code : "";
  async function generate() {
    if(url && !window.confirm("Desativar o link anterior? As candidaturas recebidas serão mantidas."))return;
    setBusy(true);
    try {
      const link=await apiRequest<Link>(seller,{method:"POST",body:{rotate:Boolean(url)}});
      setData(current=>current && {...current,link});
      setMessage("Link pronto para compartilhar.");
    } catch {setMessage("Não foi possível gerar o link. Atualize a equipe e tente novamente.");}
    finally {setBusy(false);}
  }
  return <section className={panel}>
    <div className="flex flex-wrap items-center justify-between gap-3">
      <h2 className="flex items-center gap-2 text-lg font-bold"><Users size={20}/> Recrutamento</h2>
      <button disabled={busy} className="text-sm underline" onClick={load}>Atualizar</button>
    </div>
    {data?.link===null && <p>Para compartilhar um convite, participe de uma equipe ativa ou solicite a criação da sua equipe abaixo e aguarde a aprovação da diretoria.</p>}
    {data?.link && <>
      <p>Equipe de destino <strong>{data.link.team}</strong></p>
      {url && <input readOnly value={url} aria-label="Meu link de recrutamento" onFocus={e=>e.target.select()} className={field}/>}
      <div className="flex flex-wrap items-center gap-3">
        {url && <>
          <button className={button} onClick={async()=>{try{await navigator.clipboard.writeText(url);setMessage("Link copiado.");}catch{setMessage("Selecione o endereço acima e copie manualmente.");}}}><Copy size={16}/> Copiar link</button>
          <a className={button+" !bg-emerald-700"} target="_blank" rel="noopener noreferrer" href={"https://wa.me/?text="+encodeURIComponent("Venha fazer parte da equipe comercial da MIL Contábil IA! Candidate-se pelo meu convite: "+url)}><MessageCircle size={16}/> WhatsApp</a>
        </>}
        <button disabled={busy} className={url?"text-sm underline":button} onClick={generate}>{url?"Renovar link":"Gerar meu link"}</button>
      </div>
    </>}
    <p role="status" className="text-sm">{message}</p>
    {data && <details><summary className="cursor-pointer font-semibold">Histórico de candidaturas recentes ({data.applications.length})</summary>
      {data.applications.map(row=><p key={row.id} className="border-b py-2 text-sm">{when(row.consented_at)} · {labels[row.status]} {row.decided_at && "em "+when(row.decided_at)}</p>)}
    </details>}
  </section>;
}

export function RecruitmentReview({onApproved}:{onApproved:(value:Invitation,recipient:string)=>void}) {
  const [page,setPage]=useState(1);
  const [refresh,setRefresh]=useState(0);
  const [data,setData]=useState<{applications:Candidate[];more:boolean}>();
  const [busy,setBusy]=useState(false);
  const [error,setError]=useState("");
  useEffect(()=>{
    let active=true;
    setData(undefined);
    setError("");
    apiRequest<{applications:Candidate[];more:boolean}>(admin,{query:{page:String(page)}})
      .then(result=>{if(active)setData(result);})
      .catch(()=>{if(active)setError("Não foi possível consultar as candidaturas.");});
    return ()=>{active=false;};
  },[page,refresh]);
  async function decide(row:Candidate,status:"approved"|"rejected") {
    const verb=status==="approved"?"Aprovar":"Rejeitar";
    if(!window.confirm(verb+" a candidatura de "+row.full_name+" para "+row.team+"?"))return;
    setBusy(true);
    setError("");
    try {
      const result=await apiRequest<{invitation?:Invitation}>(admin+"/"+row.id,{method:"PATCH",body:{status}});
      if(result.invitation)onApproved(result.invitation,row.email);
      setPage(1);
      setRefresh(v=>v+1);
    } catch(e){setError(e instanceof Error?e.message:"Não foi possível decidir a candidatura.");}
    finally{setBusy(false);}
  }
  return <section className={panel}>
    <div className="flex justify-between gap-2"><h3 className="font-bold">Candidaturas e movimentações</h3>
      <button onClick={()=>setRefresh(v=>v+1)} className="text-sm underline">Atualizar</button></div>
    {error && <p role="alert" className="text-rose-700">{error}</p>}
    {!data && !error && <p>Consultando candidaturas…</p>}
    {data?.applications.length===0 && <p>Nenhuma candidatura nesta página.</p>}
    {data?.applications.map(row=><article key={row.id} className="space-y-2 border-t py-4 text-sm">
      <p className="break-words text-base font-bold">{row.full_name} · {labels[row.status]}</p>
      <p className="break-all">{row.email} · {row.whatsapp}</p>
      <p>Convite de <strong>{row.recruiter}</strong> · {row.team} · {row.firm}</p>
      <p>Recebida em {when(row.consented_at)}</p>
      {row.decided_at && <p>Decisão de {row.reviewer} em {when(row.decided_at)}</p>}
      {row.movements?.map((m,i)=><p key={i}>{when(m.at)} · {m.team} · {movements[m.action]??m.action}</p>)}
      {row.status==="pending" && <div className="flex flex-wrap gap-3">
        <button disabled={busy} className={button} onClick={()=>decide(row,"approved")}>Aprovar e gerar convite</button>
        <button disabled={busy} className="font-semibold text-rose-700" onClick={()=>decide(row,"rejected")}>Rejeitar</button>
      </div>}
    </article>)}
    <div className="flex items-center gap-3 text-sm">
      <button disabled={page===1||busy} onClick={()=>setPage(page-1)} className="underline disabled:opacity-40">Anterior</button>
      Página {page}
      <button disabled={!data?.more||busy} onClick={()=>setPage(page+1)} className="underline disabled:opacity-40">Próxima</button>
    </div>
  </section>;
}
