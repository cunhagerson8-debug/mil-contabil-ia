import { useEffect, useState, type FormEvent } from "react";
import { apiRequest } from "../../services/apiClient";
import { sellersApi, type ManagedSeller } from "../../services/commercialSellersApi";

const admin="/api/admin/commercial-central";
const seller="/api/seller/commercial-central";
const button="rounded-lg bg-[#123d68] px-3 py-2 text-sm font-semibold text-white disabled:opacity-50";
const field="min-w-0 rounded-lg border border-slate-300 bg-white p-2 text-sm text-slate-900";
const card="space-y-3 rounded-xl border border-slate-200 bg-white p-4 text-slate-900";
const products={"e-cpf":"e-CPF","e-cnpj":"e-CNPJ",mil_contabil_ia:"MIL Contábil IA"};
const states: Record<string,string>={pending:"Pendente",approved:"Aprovado",rejected:"Rejeitado",active:"Ativo",blocked:"Bloqueado",transferred:"Transferido",paid:"Pago",online:"Online",absent:"Ausente",offline:"Offline",issued:"Emitido",ready:"Pronto para emissão",awaiting_payment:"Aguardando pagamento",reserved:"Reservado",reversed:"Estornado",cancelled:"Cancelado",converted:"Venda concluída",negotiating:"Em negociação",proposal_sent:"Proposta enviada",new:"Novo",waiting:"Aguardando atendimento"};
const labels:Record<string,string>={teams:"Equipes",leaders:"Líderes ativos",sellers:"Vendedores",online:"Online",absent:"Ausentes",offline:"Offline",leads:"Leads recebidos",negotiations:"Negociações",sales:"Vendas registradas",issued:"Certificados emitidos",revenue:"Receita confirmada",pending:"Comissões pendentes",approved:"Comissões aprovadas",paid:"Comissões pagas"};
const money=(value:number|string)=>new Intl.NumberFormat("pt-BR",{style:"currency",currency:"BRL"}).format(Number(value)/100);
const time=(value:string)=>new Date(value).toLocaleString("pt-BR");
const text=(data:FormData,key:string)=>String(data.get(key)??"");
const patch=(path:string,body:unknown)=>apiRequest<void>(path,{method:"PATCH",body});
const post=(path:string,body:unknown)=>apiRequest<void>(path,{method:"POST",body});

type Team={id:string;name:string;status:string;leader?:string;leaderName?:string};
type Member={team:string;id:string;name:string;status:string;leads?:number;sales?:number};
type Sale={id:string;orderId?:string;product:keyof typeof products;amount:number;payment:string;issuance:string;seller?:string;commission:number|null;status:string|null};
type SaleCandidate={leadId:string;orderId:string;name:string;product:keyof typeof products;orderedAt:string};
type Session={openedAt:string;lastSeenAt:string;endedAt:string|null;estimated:boolean;browser:string|null;durationSeconds:number};
type Lead={id:string;name:string;status:string;seller:string};
type TeamResults={members:Member[];leads:Lead[];totals?:{sales:number;issued:number;revenue:string}};

function PresenceHistory({sessions}:{sessions:Session[]}) {
  return sessions.length ? <ul className="space-y-1 text-sm">{sessions.map(row=><li key={row.openedAt}>
    {time(row.openedAt)} → {row.endedAt ? time(row.endedAt)+(row.estimated?" (estimado)":"") : "Em andamento"} · {Math.floor(row.durationSeconds/60)} min · {row.browser ?? "Navegador não identificado"}
  </li>)}</ul> : <p className="text-sm">Nenhuma sessão registrada.</p>;
}
function Sales({sales,action}:{sales:Sale[];action?:(sale:Sale)=>React.ReactNode}) {
  return sales.length ? <ul className="grid gap-2 md:grid-cols-2">{sales.map(sale=><li key={sale.id} className="space-y-2 rounded-lg border p-3 text-sm">
    <p className="font-semibold">{products[sale.product]} · {money(sale.amount)}{sale.seller?" · "+sale.seller:""}</p>
    <p>Pagamento {states[sale.payment]??sale.payment} · {states[sale.issuance]??sale.issuance}</p>
    <p>{sale.commission!==null ? "Comissão "+money(sale.commission)+" · "+(states[sale.status??""]??"") : "Sem comissão gerada"}</p>
    {action?.(sale)}
  </li>)}</ul> : <p className="text-sm">Nenhuma venda registrada.</p>;
}

export function AdminCommercialCentral() {
  const [query,setQuery]=useState<Record<string,string|undefined>>({});
  const [report,setReport]=useState<Record<string,unknown>>({});
  const [teams,setTeams]=useState<Team[]>([]);
  const [members,setMembers]=useState<Member[]>([]);
  const [sellers,setSellers]=useState<ManagedSeller[]>([]);
  const [sales,setSales]=useState<Sale[]>([]);
  const [candidates,setCandidates]=useState<SaleCandidate[]>([]);
  const [sessions,setSessions]=useState<Session[]>();
  const [events,setEvents]=useState<{kind:string;occurredAt:string;reference:string|null}[]>();
  const [error,setError]=useState("");
  const [tick,setTick]=useState(0);
  const [busy,setBusy]=useState(false);
  useEffect(()=>{
    let active=true;
    Promise.all([apiRequest<Record<string,unknown>>(admin+"/report",{query}),apiRequest<{teams:Team[];members:Member[]}>(admin+"/teams"),sellersApi.list(),apiRequest<{sales:Sale[]}>(admin+"/sales"),apiRequest<{candidates:SaleCandidate[]}>(admin+"/sale-candidates")]).then(([r,t,u,s,c])=>{
      if(active){setReport(r);setTeams(t.teams);setMembers(t.members);setSellers(u.sellers);setSales(s.sales);setCandidates(c.candidates);}
    }).catch(e=>{if(active)setError(e.message);});
    return ()=>{active=false;};
  },[query,tick]);
  async function run(fn:()=>Promise<unknown>,refresh=true){
    if(busy)return;
    setError("");setBusy(true);
    try {await fn();if(refresh)setTick(value=>value+1);}catch(e){setError(e instanceof Error?e.message:"Falha na operação.");}finally{setBusy(false);}
  }
  function submit(event:FormEvent<HTMLFormElement>, fn:(data:FormData)=>Promise<unknown>){
    event.preventDefault(); const data=new FormData(event.currentTarget); void run(()=>fn(data));
  }
  function filter(key:string,value:string){setQuery(current=>({...current,[key]:value||undefined}));}
  const sellerOptions=sellers.map(row=><option key={row.id} value={row.id}>{row.fullName}</option>);
  return <div className="space-y-5 text-slate-900">
    <h2 className="text-2xl font-bold">Central Comercial da MIL</h2>
    {error&&<p role="alert" className="text-red-800">{error}</p>}
    <section className={card}>
      <h3 className="font-bold">Indicadores</h3>
      <div className="grid gap-2 sm:grid-cols-3">
        <label>Equipe<select className={field+" block w-full"} onChange={e=>filter("team",e.target.value)}><option value="">Todas</option>{teams.map(row=><option key={row.id} value={row.id}>{row.name}</option>)}</select></label>
        <label>Líder<select className={field+" block w-full"} onChange={e=>filter("leader",e.target.value)}><option value="">Todos</option>{sellerOptions}</select></label>
        <label>Vendedor<select className={field+" block w-full"} onChange={e=>filter("seller",e.target.value)}><option value="">Todos</option>{sellerOptions}</select></label>
        <label>Produto<select className={field+" block w-full"} onChange={e=>filter("product",e.target.value)}><option value="">Todos</option>{Object.entries(products).map(([key,label])=><option key={key} value={key}>{label}</option>)}</select></label>
        <label>De<input type="date" className={field+" block w-full"} onChange={e=>filter("from",e.target.value)}/></label>
        <label>Até<input type="date" className={field+" block w-full"} onChange={e=>filter("to",e.target.value)}/></label>
      </div>
      <dl className="grid grid-cols-2 gap-2 sm:grid-cols-4">{Object.entries(labels).map(([key,label])=><div key={key} className="rounded-lg bg-slate-100 p-3"><dt className="text-sm">{label}</dt><dd className="text-lg font-bold">{["revenue","pending","approved","paid"].includes(key)?money(String(report[key]??0)):String(report[key]??0)}</dd></div>)}</dl>
      <button type="button" className={button} disabled={busy} onClick={()=>void run(async()=>{
        const data=await apiRequest<Record<string,unknown>>(admin+"/report",{query});
        const csv="indicador,valor\r\n"+Object.keys(labels).map(key=>labels[key]+","+Number(data[key]??0)).join("\r\n");
        const url=URL.createObjectURL(new Blob(["\uFEFF",csv],{type:"text/csv;charset=utf-8"}));
        const link=document.createElement("a"); link.href=url;link.download="central-comercial.csv";link.click();setTimeout(()=>URL.revokeObjectURL(url),1000);
      },false)}>Exportar indicadores</button>
    </section>
    <section className={card}>
      <h3 className="font-bold">MIL — Gestão de Equipes Comerciais</h3>
      {teams.map(team=><article key={team.id} className="space-y-2 rounded-lg border p-3">
        <h4 className="font-semibold">{team.name} · {states[team.status]??team.status}</h4><p className="text-sm">Líder {team.leaderName}</p>
        {team.status==="pending"&&<div className="flex gap-2">{["approved","rejected"].map(status=><button key={status} disabled={busy} className={button} onClick={()=>void run(()=>patch(admin+"/teams/"+team.id,{status}))}>{status==="approved"?"Aprovar equipe":"Rejeitar equipe"}</button>)}</div>}
        {members.filter(member=>member.team===team.id).map(member=><div key={member.id} className="flex flex-wrap items-end gap-2 border-t pt-2 text-sm">
          <span>{member.name} · {states[member.status]}</span>
          {({pending:["active","rejected"],active:["blocked"],blocked:["active"]} as Record<string,string[]>)[member.status]?.map(status=><button key={status} className={button} disabled={busy} onClick={()=>void run(()=>patch(admin+"/teams/"+team.id+"/members/"+member.id,{status}))}>{status==="rejected"?"Rejeitar":status==="blocked"?"Bloquear":"Ativar"}</button>)}
          {["active","blocked"].includes(member.status)&&<form className="flex gap-2" onSubmit={e=>submit(e,data=>post(admin+"/teams/"+team.id+"/members/"+member.id+"/transfer",{teamId:text(data,"team")}))}><select aria-label="Equipe de destino" name="team" className={field} required defaultValue=""><option value="">Equipe de destino</option>{teams.filter(row=>row.id!==team.id&&row.status==="approved").map(row=><option key={row.id} value={row.id}>{row.name}</option>)}</select><button disabled={busy} className={button}>Transferir</button></form>}
        </div>)}
      </article>)}
      {!teams.length&&<p>Nenhuma equipe solicitada.</p>}
    </section>
    <section className={card}>
      <h3 className="font-bold">Presença</h3><p className="text-sm">A conexão não mede produtividade.</p>
      <ul className="space-y-1">{((report.availability??[]) as {user_id:string;full_name:string;presence:string}[]).map(row=><li key={row.user_id} className="flex flex-wrap gap-2 text-sm">{row.full_name} · {states[row.presence]} <button className="text-blue-800 underline" onClick={()=>void run(async()=>setSessions((await apiRequest<{sessions:Session[]}>(admin+"/presence/"+row.user_id)).sessions),false)}>Histórico</button></li>)}</ul>
      {sessions&&<PresenceHistory sessions={sessions}/>}
    </section>
    <section className={card}>
      <h3 className="font-bold">Vendas e comissões</h3>
      <form className="grid gap-2 sm:grid-cols-3" onSubmit={e=>submit(e,d=>{
        const [leadId,orderId]=text(d,"candidate").split(":");
        return post(admin+"/sales",{leadId,orderId});
      })}>
        <label className="sm:col-span-2">Pedido e oportunidade<select name="candidate" required className={field+" block w-full"} defaultValue="">
          <option value="">{candidates.length?"Selecione um pedido":"Nenhum pedido vinculado a oportunidade atribuída"}</option>
          {candidates.map(item=><option key={item.leadId+":"+item.orderId} value={item.leadId+":"+item.orderId}>
            {item.name} · {products[item.product]} · {time(item.orderedAt)}
          </option>)}
        </select></label>
        <button disabled={busy||!candidates.length} className={button}>Registrar venda</button>
      </form>
      <form className="grid gap-2 sm:grid-cols-3" onSubmit={e=>submit(e,d=>post(admin+"/rules",{
        sellerId:text(d,"seller"),product:text(d,"product"), ...(text(d,"kind")==="fixed"?{fixedCents:Number(text(d,"value"))}:{rateBasisPoints:Number(text(d,"value"))}),enabled:d.has("enabled"),recurring:d.has("recurring")
      }))}>
        <label>Vendedor<select name="seller" required className={field+" block w-full"} defaultValue=""><option value="">Selecione</option>{sellerOptions}</select></label>
        <label>Produto<select name="product" className={field+" block w-full"}>{Object.entries(products).map(([key,label])=><option key={key} value={key}>{label}</option>)}</select></label>
        <label>Tipo<select name="kind" className={field+" block w-full"}><option value="fixed">Fixo em centavos</option><option value="percent">Percentual em pontos-base</option></select></label>
        <label>Valor<input type="number" name="value" min="1" required className={field+" block w-full"}/></label>
        <label><input type="checkbox" name="enabled"/> Habilitada</label><label><input type="checkbox" name="recurring"/> Recorrente (assinatura)</label>
        <button disabled={busy} className={button}>Salvar versão da regra</button>
      </form>
      <Sales sales={sales} action={sale=><>
        {sale.payment==="awaiting_payment"&&<form className="flex flex-wrap gap-2" onSubmit={e=>submit(e,d=>post(admin+"/sales/"+sale.id+"/payment",{reference:text(d,"reference")}))}><input aria-label="Referência do Pix conferido" placeholder="Referência do Pix conferido" name="reference" required maxLength={80} className={field}/><button disabled={busy} className={button}>Confirmar pagamento</button></form>}
        {sale.orderId&&sale.issuance==="ready"&&<button type="button" disabled={busy} className={button} onClick={()=>void run(()=>patch("/api/admin/certificate-sales/orders/"+sale.orderId+"/issuance",{action:"reserve"}))}>Reservar emissão</button>}
        {sale.orderId&&sale.issuance==="reserved"&&<form className="flex flex-wrap gap-2" onSubmit={e=>submit(e,d=>patch("/api/admin/certificate-sales/orders/"+sale.orderId+"/issuance",{action:"confirm",protocol:text(d,"protocol"),evidenceChecked:d.has("checked")}))}>
          <input aria-label="Protocolo de emissão" name="protocol" required minLength={3} maxLength={100} className={field} placeholder="Protocolo de emissão"/>
          <label><input type="checkbox" name="checked" required/> Conferi a emissão</label><button disabled={busy} className={button}>Confirmar emissão</button>
        </form>}
        {sale.status==="pending"&&<button type="button" disabled={busy} className={button} onClick={()=>void run(()=>post(admin+"/sales/"+sale.id+"/commission",{action:"approve"}))}>Aprovar comissão</button>}
        {sale.status==="approved"&&<form className="flex flex-wrap gap-2" onSubmit={e=>submit(e,d=>post(admin+"/sales/"+sale.id+"/commission",{action:"settle",reference:text(d,"reference")}))}><input aria-label="Referência da quitação" name="reference" required maxLength={120} className={field}/><button disabled={busy} className={button}>Registrar quitação</button></form>}
        {sale.payment==="paid"&&<form className="flex flex-wrap gap-2" onSubmit={e=>submit(e,d=>post(admin+"/sales/"+sale.id+"/reversal",{reference:text(d,"reference")}))}><input aria-label="Referência do estorno manual" name="reference" required maxLength={120} className={field} placeholder="Referência do estorno manual"/><button disabled={busy} className={button}>Registrar estorno manual</button></form>}
        <button type="button" className="block text-blue-800 underline" onClick={()=>void run(async()=>setEvents((await apiRequest<{events:{kind:string;occurredAt:string;reference:string|null}[]}>(admin+"/sales/"+sale.id+"/history")).events),false)}>Histórico financeiro</button>
      </>}/>
      {events&&<ul className="text-sm">{events.map((event,index)=><li key={index}>{time(event.occurredAt)} · {event.kind} {event.reference??""}</li>)}</ul>}
    </section>
  </div>;
}

export function SellerCommercialCentral() {
  const [teams,setTeams]=useState<Team[]>([]);
  const [details,setDetails]=useState<{team:string} & TeamResults>();
  const [sales,setSales]=useState<Sale[]>([]);
  const [sessions,setSessions]=useState<Session[]>();
  const [presence,setPresence]=useState("offline");
  const [absent,setAbsent]=useState(false);
  const [error,setError]=useState("");
  const [tick,setTick]=useState(0);
  useEffect(()=>{
    let alive=true;
    Promise.all([apiRequest<{teams:Team[]}>(seller+"/teams"),apiRequest<{sales:Sale[]}>(seller+"/sales")])
      .then(([t,s])=>{if(alive){setTeams(t.teams);setSales(s.sales);}}).catch(e=>{if(alive)setError(e.message);});
    return()=>{alive=false;};
  },[tick]);
  useEffect(()=>{
    let active=true;
    let timer:ReturnType<typeof setTimeout>;
    async function beat(){
      let interval=30;
      try{
        const result=await apiRequest<{status:string;intervalSeconds:number}>(seller+"/presence",{method:"POST",body:{absent:absent||document.hidden}});
        interval=result.intervalSeconds;
        if(active)setPresence(result.status);
      }catch{if(active)setPresence("offline");}
      if(active)timer=setTimeout(()=>void beat(),interval*1000);
    }
    void beat();
    return()=>{active=false;clearTimeout(timer);};
  },[absent]);
  async function run(fn:()=>Promise<unknown>){
    setError("");
    try{await fn();setTick(current=>current+1);}catch(e){setError(e instanceof Error?e.message:"Falha na operação.");}
  }
  async function open(team:string){
    const result=await apiRequest<TeamResults>(seller+"/teams/"+team);
    setDetails({team,...result});
  }
  return <div className="space-y-4">
    {error&&<p role="alert" className="rounded-lg bg-red-50 p-3 text-red-800">{error}</p>}
    <section className={card}>
      <h2 className="font-bold">Meu status · {states[presence]}</h2>
      <p className="text-sm">Registramos o horário e os sinais de conexão desta sessão. O status não mede produtividade.</p>
      <div className="flex flex-wrap gap-3"><label className="text-sm"><input type="checkbox" checked={absent} onChange={e=>setAbsent(e.target.checked)}/> Marcar como ausente</label>
      <button className="text-sm text-blue-800 underline" onClick={()=>void run(async()=>setSessions((await apiRequest<{sessions:Session[]}>(seller+"/presence")).sessions))}>Histórico de presença</button></div>
      {sessions&&<PresenceHistory sessions={sessions}/>}
    </section>
    <section className={card}>
      <h2 className="font-bold">Minhas equipes</h2>
      <form className="flex flex-wrap gap-2" onSubmit={e=>{e.preventDefault();const data=new FormData(e.currentTarget);void run(()=>post(seller+"/teams",{name:text(data,"name")}));}}>
        <input aria-label="Nome da equipe" name="name" minLength={2} maxLength={100} required className={field}/><button className={button}>Solicitar equipe</button>
      </form>
      {teams.map(team=><div key={team.id} className="flex gap-2">{team.name} · {states[team.status]} {team.status==="approved"&&<button className="text-blue-800 underline" onClick={()=>void run(()=>open(team.id))}>Ver equipe</button>}</div>)}
      {details&&<div className="space-y-2 border-t pt-2">
        {details.totals && <p className="text-sm">{details.totals.sales} vendas registradas · {details.totals.issued} certificados emitidos · {money(details.totals.revenue)} em pagamentos confirmados</p>}
        <form className="flex flex-wrap gap-2" onSubmit={e=>{e.preventDefault();const data=new FormData(e.currentTarget);void run(async()=>{await post(seller+"/teams/"+details.team+"/members",{email:text(data,"email")});await open(details.team);});}}>
          <input aria-label="E-mail do vendedor" name="email" type="email" required className={field}/><button className={button}>Convidar para equipe</button>
        </form>
        <ul className="text-sm">{details.members.map(member=><li key={member.id}>{member.name} · {states[member.status]} · {member.leads} leads · {member.sales} vendas</li>)}</ul>
        {details.leads.map(lead=><form key={lead.id} className="flex flex-wrap items-center gap-2 text-sm" onSubmit={e=>{e.preventDefault();const data=new FormData(e.currentTarget);void run(async()=>{await patch(seller+"/teams/"+details.team+"/leads/"+lead.id,{sellerId:text(data,"seller")});await open(details.team);});}}><span>{lead.name} · {states[lead.status]??lead.status}</span><select aria-label={"Responsável por "+lead.name} name="seller" className={field} required defaultValue=""><option value="">Distribuir lead</option>{details.members.filter(row=>row.status==="active").map(row=><option key={row.id} value={row.id}>{row.name}</option>)}</select><button className={button}>Atribuir</button></form>)}
      </div>}
    </section>
    <section className={card}><h2 className="font-bold">Minhas vendas, certificados e comissões</h2><Sales sales={sales}/></section>
  </div>;
}
