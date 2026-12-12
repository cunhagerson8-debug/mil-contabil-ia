import { paymentLock } from "../services/payment-lock.js";
import { Router, type Request, type Response } from "express";
import type { PoolClient } from "pg";
import { z } from "zod";
import { commercialHeartbeatSeconds as intervalSeconds } from "../config/commercial-presence.js";
import { withPlatformContext, type TenantContext } from "../db/withTenantContext.js";
import { requireAuth, requireCommercialAuth } from "../middleware/requireAuth.js";
import { requireRole } from "../middleware/requireRole.js";
import { withVerifiedAdmin } from "../services/commercialLead.service.js";
import { ConflictError, ForbiddenError, NotFoundError, ServiceUnavailableError } from "../utils/errors.js";

const uuid = z.uuid();
const teamName = z.object({ name: z.string().trim().min(2).max(100) }).strict();
const membership = z.object({ status: z.enum(["active", "blocked", "rejected"]) }).strict();
const teamDecision = z.object({ status: z.enum(["approved", "rejected"]) }).strict();
const heartbeat = z.object({ absent: z.boolean() }).strict();

function route(fn: (req: Request, res: Response) => Promise<void>) {
  return (req: Request, res: Response, next: import("express").NextFunction) => {
    res.setHeader("Cache-Control", "no-store");
    void fn(req, res).catch(error => {
      const code: unknown = error?.code;
      if (code === "23505") return next(new ConflictError("O vínculo comercial já existe."));
      if (typeof code === "string" && /^[0-9A-Z]{5}$/.test(code)) {
        console.error("[commercial-central] operation failed", { code });
        return next(new ServiceUnavailableError("Operação comercial indisponível."));
      }
      next(error);
    });
  };
}

async function seller<T>(ctx: TenantContext, fn: (client: PoolClient, firmId: string) => Promise<T>) {
  if (ctx.role !== "commercial_seller" || !ctx.firmId) throw new ForbiddenError("Perfil comercial necessário.");
  const firmId = ctx.firmId;
  return withPlatformContext(async client => {
    const check = await client.query(
      "SELECT 1 FROM commercial_lead_sellers s JOIN users u ON u.id = s.user_id AND u.firm_id = s.firm_id WHERE s.user_id = $1 AND s.firm_id = $2 AND s.active AND u.status = 'active' AND u.role = 'commercial_seller' AND u.deleted_at IS NULL",
      [ctx.userId, firmId],
    );
    if (!check.rowCount) throw new ForbiddenError("Acesso comercial indisponível.");
    return fn(client, firmId);
  });
}

async function audit(client: PoolClient, team: string, actor: string, action: string, member?: string) {
  await client.query("INSERT INTO commercial_team_events(team_id,actor_id,action,seller_id) VALUES ($1,$2,$3,$4)",
    [team, actor, action, member ?? null]);
}

async function teamOwner(client: PoolClient, id: string, ctx: TenantContext, firm: string) {
  const result = await client.query(
    "SELECT 1 FROM commercial_teams WHERE id=$1 AND leader_id=$2 AND firm_id=$3 AND status='approved' FOR SHARE",
    [id, ctx.userId, firm],
  );
  if (!result.rowCount) throw new NotFoundError("Equipe", id);
}

export const sellerCentralRouter = Router();
sellerCentralRouter.use(requireCommercialAuth, requireRole("commercial_seller"));
sellerCentralRouter.get("/teams", route(async (req, res) => {
  const ctx = req.tenantContext!;
  res.json(await seller(ctx, async (client, firm) => {
    const { rows: teams } = await client.query(
      "SELECT id,name,status FROM commercial_teams WHERE leader_id=$1 AND firm_id=$2 ORDER BY created_at DESC", [ctx.userId, firm]);
    return { teams };
  }));
}));
sellerCentralRouter.post("/teams", route(async (req, res) => {
  const ctx = req.tenantContext!;
  const { name } = teamName.parse(req.body);
  const team = await seller(ctx, async (client, firm) => {
    const { rows: [created] } = await client.query(
      "INSERT INTO commercial_teams(firm_id,leader_id,name) VALUES ($1,$2,$3) RETURNING id,name,status", [firm,ctx.userId,name]);
    await audit(client, created.id, ctx.userId, "team_requested");
    return created;
  });
  res.status(201).json({ team });
}));
sellerCentralRouter.get("/teams/:id", route(async (req,res) => {
  const ctx=req.tenantContext!, id=uuid.parse(req.params.id);
  res.json(await seller(ctx, async (client,firm) => {
    await teamOwner(client,id,ctx,firm);
    const { rows: members } = await client.query(
      `SELECT m.seller_id AS id,u.full_name AS name,m.status,
        (SELECT count(*)::int FROM commercial_leads l WHERE l.seller_id=m.seller_id AND l.seller_firm_id=m.firm_id) AS leads,
        (SELECT count(*)::int FROM commercial_team_sales s WHERE s.team_id=m.team_id AND s.seller_id=m.seller_id) AS sales
      FROM commercial_team_members m JOIN users u ON u.id=m.seller_id WHERE m.team_id=$1 ORDER BY u.full_name`, [id]);
    const { rows: leads } = await client.query(
      "SELECT l.id,l.name,l.status,l.seller_id AS seller FROM commercial_leads l WHERE l.seller_firm_id=$2 AND (l.seller_id=$3 OR EXISTS(SELECT 1 FROM commercial_team_members m WHERE m.team_id=$1 AND m.seller_id=l.seller_id AND m.status='active')) ORDER BY l.created_at DESC LIMIT 100", [id,firm,ctx.userId]);
    const { rows: [totals] } = await client.query(
      "SELECT count(*)::int AS sales,count(*) FILTER(WHERE o.issuance_state='issued')::int AS issued,coalesce(sum(s.amount_cents) FILTER(WHERE o.payment_state='paid'),0)::text AS revenue FROM commercial_team_sales s JOIN certificate_sale_orders o ON o.id=s.order_id WHERE s.team_id=$1", [id],
    );
    return { members, leads, totals };
  }));
}));
sellerCentralRouter.post("/teams/:id/members", route(async (req,res) => {
  const ctx=req.tenantContext!, id=uuid.parse(req.params.id);
  const { email }=z.object({email:z.string().trim().pipe(z.email().max(254))}).strict().parse(req.body);
  await seller(ctx, async (client,firm) => {
    await teamOwner(client,id,ctx,firm);
    const result=await client.query(
      "INSERT INTO commercial_team_members(team_id,firm_id,seller_id) SELECT $1,s.firm_id,s.user_id FROM commercial_lead_sellers s JOIN users u ON u.id=s.user_id AND u.firm_id=s.firm_id WHERE u.email=$2 AND s.firm_id=$3 AND s.active AND u.role='commercial_seller' AND u.status IN ('active','invited') AND u.deleted_at IS NULL AND s.user_id<>$4 RETURNING seller_id",
      [id,email,firm,ctx.userId]);
    if(!result.rowCount) throw new NotFoundError("Vendedor elegível", email);
    await audit(client,id,ctx.userId,"member_invited",result.rows[0].seller_id);
  });
  res.sendStatus(204);
}));
sellerCentralRouter.patch("/teams/:id/leads/:lead", route(async (req,res) => {
  const ctx=req.tenantContext!, id=uuid.parse(req.params.id), lead=uuid.parse(req.params.lead);
  const { sellerId }=z.object({sellerId:uuid}).strict().parse(req.body);
  await seller(ctx, async(client,firm) => {
    await teamOwner(client,id,ctx,firm);
    const member=await client.query(
      "SELECT 1 FROM commercial_team_members m JOIN commercial_lead_sellers s ON s.user_id=m.seller_id JOIN users u ON u.id=s.user_id WHERE m.team_id=$1 AND m.seller_id=$2 AND m.status='active' AND s.active AND u.status='active' FOR SHARE OF m,s,u", [id,sellerId]);
    if(!member.rowCount) throw new NotFoundError("Integrante ativo",sellerId);
    const changed=await client.query(
      "UPDATE commercial_leads l SET seller_id=$2,updated_by=$3,updated_at=now() WHERE l.id=$1 AND l.seller_firm_id=$4 AND (l.seller_id=$3 OR EXISTS(SELECT 1 FROM commercial_team_members m WHERE m.team_id=$5 AND m.seller_id=l.seller_id AND m.status='active'))",
      [lead,sellerId,ctx.userId,firm,id]);
    if(!changed.rowCount) throw new NotFoundError("Lead",lead);
    await audit(client,id,ctx.userId,"lead_assigned",sellerId);
  });
  res.sendStatus(204);
}));

function browser(value: string | undefined) {
  return value?.match(/Edg\//) ? "Edge" : value?.match(/Firefox\//) ? "Firefox" : value?.match(/Chrome\//) ? "Chrome" : value?.match(/Safari\//) ? "Safari" : null;
}
sellerCentralRouter.post("/presence", route(async (req,res) => {
  const ctx=req.tenantContext!, session=uuid.parse(ctx.sessionId);
  const { absent }=heartbeat.parse(req.body);
  await seller(ctx, async(client,firm) => {
    const result=await client.query(
      "INSERT INTO commercial_presence(session_id,seller_id,firm_id,session_version,absent,browser) VALUES ($1,$2,$3,$4,$5,$6) ON CONFLICT(session_id) DO UPDATE SET last_seen_at=now(),absent=EXCLUDED.absent WHERE commercial_presence.seller_id=$2 AND commercial_presence.ended_at IS NULL",
      [session,ctx.userId,firm,ctx.sessionVersion,absent,browser(req.get("user-agent"))]);
    if(!result.rowCount) throw new ConflictError("Sessão de presença encerrada.");
  });
  res.json({ status: absent ? "absent" : "online", intervalSeconds });
}));
sellerCentralRouter.delete("/presence", route(async(req,res) => {
  const ctx=req.tenantContext!, session=uuid.parse(ctx.sessionId);
  await seller(ctx, client => client.query("UPDATE commercial_presence SET ended_at=now() WHERE session_id=$1 AND seller_id=$2 AND ended_at IS NULL",[session,ctx.userId]));
  res.sendStatus(204);
}));
sellerCentralRouter.get("/presence", route(async(req,res) => {
  const ctx=req.tenantContext!;
  res.json(await seller(ctx, async client => {
    const {rows}=await client.query(presenceHistory,[ctx.userId,intervalSeconds]);
    return { sessions:rows, intervalSeconds };
  }));
}));
const presenceHistory = "SELECT opened_at AS \"openedAt\",last_seen_at AS \"lastSeenAt\",coalesce(ended_at,CASE WHEN last_seen_at<now()-make_interval(secs=>$2::int*3) THEN last_seen_at+make_interval(secs=>$2::int*3) END) AS \"endedAt\",ended_at IS NULL AND last_seen_at<now()-make_interval(secs=>$2::int*3) AS estimated,browser, floor(extract(epoch from (coalesce(ended_at,least(now(),last_seen_at+make_interval(secs=>$2::int*3)))-opened_at)))::int AS \"durationSeconds\" FROM commercial_presence WHERE seller_id=$1 ORDER BY opened_at DESC LIMIT 100";

export const adminCentralRouter=Router();
adminCentralRouter.use(requireAuth,requireRole("platform_admin"));
adminCentralRouter.get("/teams",route(async(req,res)=>{
  res.json(await withVerifiedAdmin(req.tenantContext!,async client=>{
    const {rows:teams}=await client.query("SELECT t.id,t.name,t.status,t.leader_id AS leader,u.full_name AS \"leaderName\" FROM commercial_teams t JOIN users u ON u.id=t.leader_id ORDER BY t.created_at DESC");
    const {rows:members}=await client.query("SELECT m.team_id AS team,m.seller_id AS id,m.status,u.full_name AS name FROM commercial_team_members m JOIN users u ON u.id=m.seller_id ORDER BY u.full_name");
    return {teams,members};
  },true));
}));
adminCentralRouter.patch("/teams/:id",route(async(req,res)=>{
  const ctx=req.tenantContext!,id=uuid.parse(req.params.id),{status}=teamDecision.parse(req.body);
  await withVerifiedAdmin(ctx,async client=>{
    const changed=await client.query("UPDATE commercial_teams SET status=$2 WHERE id=$1 AND status='pending'",[id,status]);
    if(!changed.rowCount) throw new ConflictError("A equipe já foi decidida ou não existe.");
    await audit(client,id,ctx.userId,"team_"+status);
  });
  res.sendStatus(204);
}));
adminCentralRouter.patch("/teams/:id/members/:seller",route(async(req,res)=>{
  const ctx=req.tenantContext!,id=uuid.parse(req.params.id),member=uuid.parse(req.params.seller),{status}=membership.parse(req.body);
  await withVerifiedAdmin(ctx,async client=>{
    const changed=await client.query("UPDATE commercial_team_members m SET status=$3 FROM commercial_teams t WHERE t.id=m.team_id AND t.status='approved' AND m.team_id=$1 AND m.seller_id=$2 AND ((m.status='pending' AND $3 IN ('active','rejected')) OR (m.status='active' AND $3='blocked') OR (m.status='blocked' AND $3='active'))",[id,member,status]);
    if(!changed.rowCount) throw new ConflictError("A transição não se aplica ao integrante.");
    await audit(client,id,ctx.userId,"member_"+status,member);
  });
  res.sendStatus(204);
}));
adminCentralRouter.post("/teams/:id/members/:seller/transfer",route(async(req,res)=>{
  const ctx=req.tenantContext!,from=uuid.parse(req.params.id),member=uuid.parse(req.params.seller),{teamId}=z.object({teamId:uuid}).strict().parse(req.body);
  if (from===teamId) throw new ConflictError("Selecione outra equipe.");
  await withVerifiedAdmin(ctx,async client=>{
    const changed=await client.query("UPDATE commercial_team_members m SET status='transferred' FROM commercial_teams t WHERE m.team_id=$1 AND m.seller_id=$2 AND m.status IN ('active','blocked') AND t.id=$3 AND t.firm_id=m.firm_id AND t.status='approved' AND t.leader_id<>m.seller_id RETURNING m.firm_id",[from,member,teamId]);
    if(!changed.rowCount) throw new ConflictError("Transferência inválida.");
    await client.query("INSERT INTO commercial_team_members(team_id,firm_id,seller_id,status) VALUES ($1,$2,$3,'active') ON CONFLICT(team_id,seller_id) DO UPDATE SET status='active'",[teamId,changed.rows[0].firm_id,member]);
    await audit(client,from,ctx.userId,"member_transferred_out",member);
    await audit(client,teamId,ctx.userId,"member_transferred_in",member);
  });
  res.sendStatus(204);
}));
adminCentralRouter.get("/presence/:seller",route(async(req,res)=>{
  const id=uuid.parse(req.params.seller);
  res.json(await withVerifiedAdmin(req.tenantContext!,async client=>({sessions:(await client.query(presenceHistory,[id,intervalSeconds])).rows}),true));
}));

const reportFilters=z.object({
  team:z.uuid().optional(), leader:z.uuid().optional(), seller:z.uuid().optional(),
  product:z.enum(["e-cpf","e-cnpj","mil_contabil_ia"]).optional(), from:z.iso.date().optional(), to:z.iso.date().optional(),
}).strict().refine(q=>!q.from||!q.to||q.from<=q.to);
type ReportFilters = z.infer<typeof reportFilters>;
const reportParams = (filters: ReportFilters) => [
  filters.team ?? null, filters.leader ?? null, filters.seller ?? null,
  filters.product ?? null, filters.from ?? null, filters.to ?? null,
];
const sellerScope = `
  ($1::uuid IS NULL OR s.team_id=$1)
  AND ($2::uuid IS NULL OR EXISTS (
    SELECT 1 FROM commercial_teams t WHERE t.id=s.team_id AND t.leader_id=$2
  ))
  AND ($3::uuid IS NULL OR s.seller_id=$3)`;
const dateScope = (alias: "s" | "o") => `
  ($4::text IS NULL OR ${alias}.product=$4)
  AND ($5::date IS NULL OR ${alias}.created_at >= ($5::date::timestamp AT TIME ZONE 'America/Sao_Paulo'))
  AND ($6::date IS NULL OR ${alias}.created_at < (($6::date+1)::timestamp AT TIME ZONE 'America/Sao_Paulo'))`;
const customerScope = `
  FROM certificate_sale_orders o
  WHERE ${dateScope("o")}
  AND (($1::uuid IS NULL AND $2::uuid IS NULL AND $3::uuid IS NULL) OR EXISTS (
    SELECT 1 FROM commercial_team_sales s WHERE s.order_id=o.id AND ${sellerScope}
  ))`;

async function report(client: PoolClient, filters:z.infer<typeof reportFilters>) {
  const {rows:[result]}=await client.query(`
    WITH teams AS (
      SELECT t.id,t.leader_id,
        t.status='approved' AND EXISTS(SELECT 1 FROM users u JOIN commercial_lead_sellers s ON s.user_id=u.id WHERE u.id=t.leader_id AND u.status='active' AND u.deleted_at IS NULL AND s.active) AS active_leader
      FROM commercial_teams t WHERE ($1::uuid IS NULL OR t.id=$1) AND ($2::uuid IS NULL OR t.leader_id=$2)
    ), sellers AS (
      SELECT s.user_id,u.full_name,(s.active AND u.status='active') AS active, CASE
       WHEN NOT s.active OR u.status <> 'active' THEN 'offline'
       WHEN EXISTS(SELECT 1 FROM commercial_presence p WHERE p.seller_id=s.user_id AND p.session_version=u.session_version AND p.ended_at IS NULL AND NOT p.absent AND p.last_seen_at>=now()-make_interval(secs=>$7::int*3)) THEN 'online'
       WHEN EXISTS(SELECT 1 FROM commercial_presence p WHERE p.seller_id=s.user_id AND p.session_version=u.session_version AND p.ended_at IS NULL AND p.last_seen_at>=now()-make_interval(secs=>$7::int*3)) THEN 'absent'
       ELSE 'offline' END AS presence
      FROM commercial_lead_sellers s JOIN users u ON u.id=s.user_id
      WHERE u.deleted_at IS NULL AND u.role='commercial_seller' AND ($3::uuid IS NULL OR s.user_id=$3)
       AND (($1::uuid IS NULL AND $2::uuid IS NULL) OR EXISTS(SELECT 1 FROM teams t WHERE t.leader_id=s.user_id
         OR EXISTS(SELECT 1 FROM commercial_team_members m WHERE m.team_id=t.id AND m.seller_id=s.user_id AND m.status='active')))
    ), leads AS (
      SELECT l.status FROM commercial_leads l WHERE
       (($1::uuid IS NULL AND $2::uuid IS NULL AND $3::uuid IS NULL) OR l.seller_id IN (SELECT user_id FROM sellers))
       AND ($4::text IS NULL OR l.product=$4)
       AND ($5::date IS NULL OR l.created_at >= ($5::date::timestamp AT TIME ZONE 'America/Sao_Paulo'))
       AND ($6::date IS NULL OR l.created_at < (($6::date+1)::timestamp AT TIME ZONE 'America/Sao_Paulo'))
    ), sales AS (
      SELECT s.*,o.payment_state,o.issuance_state,c.status AS commission_status,
        c.amount_cents + c.leader_amount_cents AS commission_amount
      FROM commercial_team_sales s JOIN certificate_sale_orders o ON o.id=s.order_id
      LEFT JOIN commercial_team_commissions c ON c.sale_id=s.id
      WHERE ${sellerScope} AND ${dateScope("s")}
    )
    SELECT (SELECT count(*)::int FROM teams) AS teams,
      (SELECT count(*)::int FROM teams WHERE active_leader) AS leaders,
      (SELECT count(*)::int FROM sellers) AS sellers,
      (SELECT count(*)::int FROM sellers WHERE active) AS "activeSellers",
      (SELECT count(DISTINCT o.customer_id)::int ${customerScope}) AS customers,
      (SELECT count(*)::int FROM sellers WHERE presence='online') AS online,
      (SELECT count(*)::int FROM sellers WHERE presence='absent') AS absent,
      (SELECT count(*)::int FROM sellers WHERE presence='offline') AS offline,
      (SELECT count(*)::int FROM leads) AS leads,
      (SELECT count(*)::int FROM leads WHERE status IN ('negotiating','proposal_sent')) AS negotiations,
      (SELECT count(*)::int FROM sales) AS sales,
      (SELECT count(*)::int FROM sales WHERE issuance_state='issued') AS issued,
      (SELECT coalesce(sum(amount_cents) FILTER(WHERE payment_state='paid'),0)::text FROM sales) AS revenue,
      (SELECT coalesce(sum(commission_amount) FILTER(WHERE commission_status='pending' AND payment_state='paid'),0)::text FROM sales) AS pending,
      (SELECT coalesce(sum(commission_amount) FILTER(WHERE commission_status='approved' AND payment_state='paid'),0)::text FROM sales) AS approved,
      (SELECT coalesce(sum(commission_amount) FILTER(WHERE commission_status='paid'),0)::text FROM sales) AS paid,
      (SELECT coalesce(json_agg(sellers ORDER BY full_name),'[]') FROM sellers) AS availability
  `,[...reportParams(filters),intervalSeconds]);
  return result;
}

adminCentralRouter.get("/report",route(async(req,res)=>{
  const filters=reportFilters.parse(req.query);
  res.json(await withVerifiedAdmin(req.tenantContext!,client=>report(client,filters),true));
}));
adminCentralRouter.get("/customers",route(async(req,res)=>{
  const filters=reportFilters.parse(req.query);
  res.json(await withVerifiedAdmin(req.tenantContext!,async client=>({customers:(await client.query(`
    SELECT c.id,c.name,customer_orders.orders,customer_orders."lastOrderAt"
    FROM certificate_sale_customers c JOIN (
      SELECT o.customer_id,count(*)::int AS orders,max(o.created_at) AS "lastOrderAt"
      ${customerScope} GROUP BY o.customer_id
    ) customer_orders ON customer_orders.customer_id=c.id
    ORDER BY customer_orders."lastOrderAt" DESC,c.id LIMIT 50`,reportParams(filters))).rows}),true));
}));
adminCentralRouter.get("/report.csv",route(async(req,res)=>{
  const filters=reportFilters.parse(req.query);
  const {availability, ...metrics}=await withVerifiedAdmin(req.tenantContext!,client=>report(client,filters),true);
  res.type("text/csv").attachment("central-comercial.csv").send("indicador,valor\r\n"+Object.entries(metrics).map(([key,value])=>key+","+value).join("\r\n")+"\r\n");
}));
const ruleInput=z.object({
  sellerId:uuid,product:z.enum(["e-cpf","e-cnpj","mil_contabil_ia"]),fixedCents:z.int().min(1).max(100000000).optional(),
  rateBasisPoints:z.int().min(1).max(10000).optional(), enabled:z.boolean(), recurring:z.boolean().default(false),
}).strict().refine(r=>r.product==="mil_contabil_ia" && r.rateBasisPoints!==undefined
  && r.fixedCents===undefined && !r.enabled);
adminCentralRouter.post("/rules",route(async(req,res)=>{
  const ctx=req.tenantContext!,r=ruleInput.parse(req.body);
  const result=await withVerifiedAdmin(ctx,async client=>{
    const {rows}=await client.query(`INSERT INTO commercial_commission_rules(seller_id,product,fixed_cents,rate_basis_points,recurring,enabled,actor_id)
      SELECT s.user_id,$2,$3,$4,$5,$6,$7 FROM commercial_lead_sellers s JOIN users u ON u.id=s.user_id WHERE s.user_id=$1 AND u.role='commercial_seller' RETURNING id`,
      [r.sellerId,r.product,r.fixedCents??null,r.rateBasisPoints??null,r.recurring,r.enabled,ctx.userId]);
    if(!rows[0]) throw new NotFoundError("Vendedor",r.sellerId);
    return rows[0];
  });
  res.status(201).json({rule:result});
}));
adminCentralRouter.post("/sales",route(async(req,res)=>{
  const ctx=req.tenantContext!;
  const {leadId,orderId}=z.object({leadId:uuid,orderId:uuid}).strict().parse(req.body);
  const sale=await withVerifiedAdmin(ctx,async client=>{
    const {rows:[match]}=await client.query(`SELECT l.seller_id,l.seller_firm_id,o.product,o.price_cents FROM commercial_leads l
      JOIN certificate_sale_orders o ON o.id=$2 AND o.product=l.product
      JOIN certificate_sale_customers c ON c.id=o.customer_id AND c.email=l.email::text
      JOIN commercial_lead_sellers s ON s.user_id=l.seller_id AND s.firm_id=l.seller_firm_id
      JOIN users u ON u.id=s.user_id AND u.firm_id=s.firm_id
      WHERE l.id=$1 AND u.role='commercial_seller' AND u.deleted_at IS NULL AND o.price_cents>0
      AND o.issuance_state<>'cancelled' AND o.payment_state<>'reversed' FOR UPDATE OF l,o`,[leadId,orderId]);
    if(!match) throw new ConflictError("O pedido e o lead devem ter produto, contato e responsável compatíveis.");
    const {rows:[sale]}=await client.query(`INSERT INTO commercial_team_sales
      (lead_id,order_id,seller_id,firm_id,product,amount_cents,team_id,commission_leader_id,actor_id)
      SELECT $1,$2,$3,$4,$5,$6,t.id,NULLIF(t.leader_id,$3),$7
      FROM (SELECT 1) AS entry
      LEFT JOIN LATERAL (
        SELECT t.id,t.leader_id FROM commercial_teams t
        LEFT JOIN commercial_team_members m ON m.team_id=t.id AND m.firm_id=t.firm_id AND m.seller_id=$3 AND m.status='active'
        WHERE t.firm_id=$4 AND t.status='approved' AND (m.seller_id IS NOT NULL OR t.leader_id=$3)
        ORDER BY (m.seller_id IS NOT NULL) DESC LIMIT 1
      ) t ON true RETURNING id`,
      [leadId,orderId,match.seller_id,match.seller_firm_id,match.product,match.price_cents,ctx.userId]);
    await client.query("INSERT INTO commercial_financial_events(sale_id,kind,actor_id) VALUES ($1,'sale_registered',$2)",[sale.id,ctx.userId]);
    return sale;
  });
  res.status(201).json({sale});
}));
adminCentralRouter.get("/sales",route(async(req,res)=>{
  const filters=reportFilters.parse(req.query);
  res.json(await withVerifiedAdmin(req.tenantContext!,async client=>({sales:(await client.query(`
    SELECT s.id,s.order_id AS "orderId",s.product,s.amount_cents AS amount,u.full_name AS seller,c.amount_cents AS commission,c.status,
      c.leader_amount_cents AS "leaderCommission",leader.full_name AS "commissionLeader",
      o.payment_state AS payment,o.issuance_state AS issuance
    FROM commercial_team_sales s JOIN users u ON u.id=s.seller_id JOIN certificate_sale_orders o ON o.id=s.order_id
    LEFT JOIN users leader ON leader.id=s.commission_leader_id
    LEFT JOIN commercial_team_commissions c ON c.sale_id=s.id
    WHERE ${sellerScope} AND ${dateScope("s")}
    ORDER BY s.created_at DESC LIMIT 100`,reportParams(filters))).rows}),true));
}));
adminCentralRouter.post("/sales/:id/commission",route(async(req,res)=>{
  const ctx=req.tenantContext!,id=uuid.parse(req.params.id);
  const input=z.discriminatedUnion("action",[z.object({action:z.literal("approve")}).strict(),
    z.object({action:z.literal("settle"),reference:z.string().trim().min(1).max(120)}).strict()]).parse(req.body);
  await withVerifiedAdmin(ctx,async client=>{
    const eligible=await client.query(`SELECT 1 FROM commercial_team_sales s JOIN certificate_sale_orders o ON o.id=s.order_id
      WHERE s.id=$1 AND o.payment_state='paid' AND o.issuance_state='issued' FOR UPDATE OF o`,[id]);
    if(!eligible.rowCount) throw new ConflictError("O pagamento e a emissão precisam estar confirmados.");
    const approve=input.action==="approve";
    const change=await client.query(approve
      ? "UPDATE commercial_team_commissions SET status='approved',approved_at=now(),approved_by=$2 WHERE sale_id=$1 AND status='pending'"
      : "UPDATE commercial_team_commissions SET status='paid',settled_at=now(),settled_by=$2,settlement_reference=$3 WHERE sale_id=$1 AND status='approved'",
      approve?[id,ctx.userId]:[id,ctx.userId,input.reference]);
    if(!change.rowCount) throw new ConflictError("A comissão não permite essa operação.");
    await client.query("INSERT INTO commercial_financial_events(sale_id,kind,actor_id,reference) VALUES ($1,$2,$3,$4)",[id,approve?"approved":"settled",ctx.userId,approve?null:input.reference]);
  });
  res.sendStatus(204);
}));
sellerCentralRouter.get("/sales",route(async(req,res)=>{
  const ctx=req.tenantContext!;
  res.json(await seller(ctx,async(client,firm)=>({sales:(await client.query(`
    SELECT s.id,s.product,s.amount_cents AS amount,
      CASE WHEN s.seller_id=$1 THEN c.amount_cents ELSE c.leader_amount_cents END AS commission,c.status,
      (s.seller_id<>$1) AS "leadershipCommission",
      o.payment_state AS payment,o.issuance_state AS issuance
    FROM commercial_team_sales s JOIN certificate_sale_orders o ON o.id=s.order_id
    LEFT JOIN commercial_team_commissions c ON c.sale_id=s.id
    WHERE s.firm_id=$2 AND (s.seller_id=$1 OR (s.commission_leader_id=$1 AND c.leader_amount_cents>0))
    ORDER BY s.created_at DESC LIMIT 100`,[ctx.userId,firm])).rows})));
}));

adminCentralRouter.post("/sales/:id/payment",route(async(req,res)=>{
  paymentLock.assertOpen();
  const ctx=req.tenantContext!,id=uuid.parse(req.params.id);
  const { reference }=z.object({reference:z.string().trim().min(1).max(80)}).strict().parse(req.body);
  await withVerifiedAdmin(ctx, async client=>{
    const {rows:[sale]}=await client.query(`SELECT s.order_id,s.amount_cents,o.payment_state,o.issuance_state,o.sandbox_checkout_started
      FROM commercial_team_sales s JOIN certificate_sale_orders o ON o.id=s.order_id WHERE s.id=$1 FOR UPDATE OF o`,[id]);
    if(!sale || sale.payment_state!=="awaiting_payment" || sale.issuance_state!=="awaiting_payment" || sale.sandbox_checkout_started) {
      throw new ConflictError("O pedido não permite confirmação manual de pagamento.");
    }
    await client.query(`INSERT INTO certificate_sale_payments(provider_id,order_id,amount_cents,method,status)
      VALUES ($1,$2,$3,'pix','paid')`,["manual:"+reference,sale.order_id,sale.amount_cents]);
    await client.query("UPDATE certificate_sale_orders SET payment_state='paid',issuance_state='ready' WHERE id=$1",[sale.order_id]);
    await client.query("INSERT INTO commercial_financial_events(sale_id,actor_id,reference,kind) VALUES ($1,$2,$3,'manual_payment_verified')",
      [id,ctx.userId,reference]);
  });
  res.sendStatus(204);
}));
adminCentralRouter.get("/sales/:id/history",route(async(req,res)=>{
  const id=uuid.parse(req.params.id);
  res.json(await withVerifiedAdmin(req.tenantContext!,async client=>({events:(await client.query(
    'SELECT kind,amount_cents AS amount,reference,actor_id AS actor,occurred_at AS "occurredAt" FROM commercial_financial_events WHERE sale_id=$1 ORDER BY occurred_at,id',[id])).rows}),true));
}));

adminCentralRouter.post("/sales/:id/reversal",route(async(req,res)=>{
  const ctx=req.tenantContext!,id=uuid.parse(req.params.id);
  const {reference}=z.object({reference:z.string().trim().min(1).max(120)}).strict().parse(req.body);
  await withVerifiedAdmin(ctx,async client=>{
    const {rows:[sale]}=await client.query(`SELECT s.order_id,s.amount_cents,o.payment_state,o.issuance_state
      FROM commercial_team_sales s JOIN certificate_sale_orders o ON o.id=s.order_id WHERE s.id=$1 FOR UPDATE OF o`,[id]);
    if(!sale || sale.payment_state!=="paid") throw new ConflictError("A venda não tem pagamento confirmado para estornar.");
    const payment=await client.query("UPDATE certificate_sale_payments SET status='reversed',updated_at=now() WHERE order_id=$1 AND provider_id LIKE 'manual:%' AND status='paid'",[sale.order_id]);
    if(!payment.rowCount) throw new ConflictError("Estorne pagamentos integrados no provedor e aguarde a conciliação.");
    if(sale.issuance_state==="reserved") {
      const stock=await client.query("UPDATE certificate_sale_stock SET reserved=reserved-1 WHERE id AND reserved>0");
      if(!stock.rowCount) throw new ConflictError("A reserva do certificado precisa ser conciliada.");
    }
    await client.query(`UPDATE certificate_sale_orders SET payment_state='reversed',commission_state='void',
      issuance_state=CASE WHEN issuance_state='issued' THEN 'issued' ELSE 'cancelled' END WHERE id=$1`,[sale.order_id]);
    await client.query("INSERT INTO commercial_financial_events(sale_id,kind,actor_id,reference,amount_cents) VALUES ($1,'manual_payment_reversed',$2,$3,$4)",
      [id,ctx.userId,reference,-sale.amount_cents]);
  });
  res.sendStatus(204);
}));

adminCentralRouter.get("/sale-candidates",route(async(req,res)=>{
  res.json(await withVerifiedAdmin(req.tenantContext!,async client=>({candidates:(await client.query(`
    SELECT l.id AS "leadId",o.id AS "orderId",l.name,o.product,o.created_at AS "orderedAt"
    FROM commercial_leads l JOIN certificate_sale_customers c ON c.email=l.email::text
    JOIN certificate_sale_orders o ON o.customer_id=c.id AND o.product=l.product
    JOIN commercial_lead_sellers s ON s.user_id=l.seller_id AND s.firm_id=l.seller_firm_id
    JOIN users u ON u.id=s.user_id AND u.firm_id=s.firm_id
    WHERE u.role='commercial_seller' AND u.deleted_at IS NULL AND o.price_cents>0
      AND o.issuance_state<>'cancelled' AND o.payment_state<>'reversed'
      AND NOT EXISTS(SELECT 1 FROM commercial_team_sales sales WHERE sales.order_id=o.id)
    ORDER BY o.created_at DESC,l.created_at DESC,l.id LIMIT 100`)).rows}),true));
}));
