import { randomBytes } from "node:crypto";
import { Router, type RequestHandler, type Request, type Response } from "express";
import { rateLimit } from "express-rate-limit";
import type { PoolClient } from "pg";
import { z } from "zod";
import { withPlatformContext } from "../db/withTenantContext.js";
import { requireAuth, requireCommercialAuth } from "../middleware/requireAuth.js";
import { requireRole } from "../middleware/requireRole.js";
import { withVerifiedAdmin, withVerifiedSeller } from "../services/commercialLead.service.js";
import { createSellerInTransaction, sellerInput } from "../services/commercialSeller.service.js";
import { ConflictError, NotFoundError, ServiceUnavailableError } from "../utils/errors.js";

const code = z.string().regex(/^[A-Za-z0-9_-]{43}$/);
const application = sellerInput.pick({ fullName: true, email: true, whatsapp: true })
  .extend({ code, consent: z.literal(true) }).strict();
const handle = (fn: (req: Request, res: Response) => Promise<void>): RequestHandler =>
  (req, res, next) => {
    res.setHeader("Cache-Control", "no-store");
    fn(req, res).catch(error => {
      if (error.code === "23505") return next(new ConflictError("Cadastro ou vínculo já existente."));
      if (/^[A-Z0-9]{5}$/.test(error.code ?? "")) {
        console.error("[recruitment]", error.code);
        return next(new ServiceUnavailableError("Recrutamento indisponível."));
      }
      next(error);
    });
  };

type Origin = { recruiter_id: string; team_id: string; firm_id: string };

// A leader recruits for her own approved team. Otherwise use her active membership.
// Serialize issuance with suspension, then lock the team and any membership until commit.
async function origin(client: PoolClient, seller: string, firm: string) {
  const user = await client.query(
    `SELECT 1 FROM users u JOIN commercial_lead_sellers s ON s.user_id=u.id AND s.firm_id=u.firm_id
     JOIN firms f ON f.id=s.firm_id WHERE u.id=$1 AND u.firm_id=$2 AND u.status='active'
     AND u.role='commercial_seller' AND u.deleted_at IS NULL AND s.active AND f.deleted_at IS NULL
     FOR UPDATE OF u,s FOR SHARE OF f`, [seller, firm]);
  if (!user.rowCount) return null;
  const leader = await client.query(
    "SELECT id, name FROM commercial_teams WHERE firm_id=$1 AND leader_id=$2 AND status='approved' FOR SHARE",
    [firm, seller]);
  if (leader.rowCount) return leader.rows[0];
  const member = await client.query(
    `SELECT t.id,t.name FROM commercial_team_members m JOIN commercial_teams t
       ON t.id=m.team_id AND t.firm_id=m.firm_id
     WHERE m.firm_id=$1 AND m.seller_id=$2 AND m.status='active' AND t.status='approved'
     FOR SHARE OF m,t`, [firm, seller]);
  return member.rows[0] ?? null;
}

async function validLink(client: PoolClient, value: string) {
  const { rows: [link] } = await client.query<Origin & { id: string }>(
    "SELECT id,recruiter_id,team_id,firm_id FROM commercial_recruitment_links WHERE code=$1 AND revoked_at IS NULL", [value]);
  if (!link || (await origin(client, link.recruiter_id, link.firm_id))?.id !== link.team_id) return null;
  const current = await client.query(
    "SELECT 1 FROM commercial_recruitment_links WHERE id=$1 AND revoked_at IS NULL FOR SHARE", [link.id]);
  return current.rowCount ? link : null;
}

export const recruitment = Router();
const limit = rateLimit({ windowMs: 15 * 60_000, limit: 30, standardHeaders: true, legacyHeaders: false });
recruitment.post("/public/recruitment/check", limit, handle(async (req, res) => {
  const value = code.parse(req.body?.code);
  if (!await withPlatformContext(client => validLink(client, value))) throw new NotFoundError("Convite", "indisponível");
  res.sendStatus(204);
}));

recruitment.post("/public/recruitment", limit, handle(async (req, res) => {
  const data = application.parse(req.body);
  await withPlatformContext(async client => {
    const link = await validLink(client, data.code);
    if (!link) throw new NotFoundError("Convite", "indisponível");
    // Identical response for new, duplicate and existing accounts.
    await client.query(
      `INSERT INTO commercial_applications(link_id,firm_id,recruiter_id,team_id,full_name,email,whatsapp)
       SELECT $1,$2,$3,$4,$5,$6::citext,$7
       WHERE NOT EXISTS (SELECT 1 FROM users WHERE deleted_at IS NULL AND (email=$6::citext OR phone=$7))
       ON CONFLICT DO NOTHING`,
      [link.id,link.firm_id,link.recruiter_id,link.team_id,data.fullName,data.email,data.whatsapp]);
  });
  res.sendStatus(202);
}));

const sellerAuth = [requireCommercialAuth, requireRole("commercial_seller")];
recruitment.get("/seller/recruitment", ...sellerAuth, handle(async (req, res) => {
  const ctx = req.tenantContext!;
  const applications = await withVerifiedSeller(ctx, async client =>
    (await client.query("SELECT id,status,consented_at,decided_at FROM commercial_applications ORDER BY consented_at DESC LIMIT 100")).rows);
  const link = await withPlatformContext(async client => {
    const team = await origin(client, ctx.userId, ctx.firmId!);
    if (!team) return null;
    const { rows } = await client.query(
      "SELECT code FROM commercial_recruitment_links WHERE recruiter_id=$1 AND team_id=$2 AND revoked_at IS NULL",
      [ctx.userId,team.id]);
    return { team: team.name, code: rows[0]?.code ?? null };
  });
  res.json({ link, applications });
}));

recruitment.post("/seller/recruitment", ...sellerAuth, handle(async (req, res) => {
  const ctx = req.tenantContext!;
  const { rotate } = z.object({ rotate: z.boolean() }).strict().parse(req.body);
  const link = await withPlatformContext(async client => {
    const team = await origin(client, ctx.userId, ctx.firmId!);
    if (!team) throw new ConflictError("É necessário ter uma equipe aprovada.");
    const { rows } = await client.query(
      "SELECT team_id,code FROM commercial_recruitment_links WHERE recruiter_id=$1 AND revoked_at IS NULL", [ctx.userId]);
    if (!rotate && rows[0]?.team_id === team.id) return { code: rows[0].code, team: team.name };
    await client.query("UPDATE commercial_recruitment_links SET revoked_at=now() WHERE recruiter_id=$1 AND revoked_at IS NULL", [ctx.userId]);
    const value = randomBytes(32).toString("base64url");
    await client.query(
      "INSERT INTO commercial_recruitment_links(code,firm_id,recruiter_id,team_id) VALUES($1,$2,$3,$4)",
      [value,ctx.firmId,ctx.userId,team.id]);
    return { code: value, team: team.name };
  });
  res.json(link);
}));

const adminAuth = [requireAuth, requireRole("platform_admin")];
recruitment.get("/admin/recruitment", ...adminAuth, handle(async (req, res) => {
  const page = z.coerce.number().int().min(1).max(100000).parse(req.query.page ?? 1);
  const rows = await withVerifiedAdmin(req.tenantContext!, async client =>
    (await client.query(
      `SELECT a.id,a.full_name,a.email,a.whatsapp,a.status,a.consented_at,a.decided_at,
              u.full_name recruiter,t.name team,f.name firm,d.full_name reviewer,
              (SELECT json_agg(json_build_object('action',e.action,'at',e.occurred_at,'team',et.name)
                       ORDER BY e.occurred_at) FROM commercial_team_events e
               JOIN commercial_teams et ON et.id=e.team_id WHERE e.seller_id=a.seller_id) movements
       FROM commercial_applications a JOIN users u ON u.id=a.recruiter_id
       JOIN firms f ON f.id=a.firm_id JOIN commercial_teams t ON t.id=a.team_id
       LEFT JOIN users d ON d.id=a.decided_by
       ORDER BY (a.status='pending') DESC,a.consented_at DESC,a.id LIMIT 26 OFFSET $1`,
      [(page-1)*25])).rows, true);
  res.json({ applications: rows.slice(0,25), more: rows.length > 25 });
}));

recruitment.patch("/admin/recruitment/:id", ...adminAuth, handle(async (req, res) => {
  const id = z.uuid().parse(req.params.id);
  const { status } = z.object({status: z.enum(["approved","rejected"])}).strict().parse(req.body);
  const ctx = req.tenantContext!;
  const result = await withVerifiedAdmin(ctx, async client => {
    const { rows: [a] } = await client.query(
      "SELECT * FROM commercial_applications WHERE id=$1 AND status='pending' FOR UPDATE", [id]);
    if (!a) throw new ConflictError("Candidatura inexistente ou já decidida.");
    let account;
    if (status === "approved") {
      if ((await origin(client,a.recruiter_id,a.firm_id))?.id !== a.team_id)
        throw new ConflictError("A recrutadora não está ativa na equipe de origem.");
      const existing = await client.query("SELECT 1 FROM users WHERE phone=$1 AND deleted_at IS NULL", [a.whatsapp]);
      if (existing.rowCount) throw new ConflictError("WhatsApp já cadastrado.");
      account = await createSellerInTransaction(client,ctx.userId,{
        firmId:a.firm_id,fullName:a.full_name,email:a.email,whatsapp:a.whatsapp,
      });
      await client.query(
        "INSERT INTO commercial_team_members(team_id,firm_id,seller_id,status) VALUES($1,$2,$3,'active')",
        [a.team_id,a.firm_id,account.id]);
      await client.query(
        "INSERT INTO commercial_team_events(team_id,actor_id,seller_id,action) VALUES($1,$2,$3,'member_active')",
        [a.team_id,ctx.userId,account.id]);
    }
    await client.query(
      "UPDATE commercial_applications SET status=$2,decided_by=$3,decided_at=now(),seller_id=$4 WHERE id=$1",
      [id,status,ctx.userId,account?.id ?? null]);
    return { status, invitation: account?.invitation };
  });
  res.json(result);
}));
