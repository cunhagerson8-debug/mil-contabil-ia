import { z } from "zod";

export const COMMERCIAL_LEAD_STATUSES = [
  "new",
  "contacting",
  "qualified",
  "converted",
  "closed",
  "waiting",
  "negotiating",
  "proposal_sent",
  "lost",
] as const;

export const COMMERCIAL_LEAD_INTERESTS = [
  "software_subscription",
  "accounting_services",
  "both",
  "undecided",
] as const;

export const LEAD_INTENTS = ["certificate_issue", "certificate_renewal", "subscription", "demo", "commercial_contact", "other"] as const;
export const LEAD_PRODUCTS = ["e-cpf", "e-cnpj", "mil_contabil_ia"] as const;
export const LEAD_ORIGINS = ["institutional_site", "certificates_page", "mila", "campaign", "manual", "other"] as const;
export type LeadIntent = typeof LEAD_INTENTS[number];
export type LeadProduct = typeof LEAD_PRODUCTS[number];
export type LeadOrigin = typeof LEAD_ORIGINS[number];

export function normalizeBrazilianWhatsApp(value: string): string | null {
  if (!/^[+\d\s().-]+$/.test(value)) return null;
  const digits = value.replace(/\D/g, "");
  const nationalNumber = digits.startsWith("55") && (digits.length === 12 || digits.length === 13)
    ? digits.slice(2)
    : digits;

  if (nationalNumber.length !== 10 && nationalNumber.length !== 11) return null;
  return `+55${nationalNumber}`;
}

export const publicCommercialLeadSchema = z.object({
  name: z.string().trim().min(2, "Informe seu nome.").max(120, "Nome muito longo."),
  whatsapp: z.string()
    .trim()
    .min(8, "Informe um WhatsApp válido.")
    .max(24, "Informe um WhatsApp válido.")
    .refine((value) => normalizeBrazilianWhatsApp(value) !== null, "Informe um WhatsApp válido."),
  email: z.union([
    z.string().trim().max(254).email("Informe um e-mail válido."),
    z.literal(""),
  ]).optional(),
  serviceInterest: z.enum(COMMERCIAL_LEAD_INTERESTS),
  voluntaryDetails: z.string().trim().max(500, "Use até 500 caracteres.").optional(),
  consent: z.literal(true, { error: "É necessário autorizar o armazenamento e o contato." }),
  website: z.string().max(200).optional(),
  requestId: z.uuid().optional(),
  intent: z.enum(LEAD_INTENTS).optional(),
  product: z.enum(LEAD_PRODUCTS).optional(),
  origin: z.enum(["institutional_site", "certificates_page", "mila", "campaign", "other"]).optional(),
}).strict().superRefine(({ intent, product }, ctx) => {
  if (product && ((product === "mil_contabil_ia" && intent?.startsWith("certificate_"))
    || (product !== "mil_contabil_ia" && (intent === "subscription" || intent === "demo")))) {
    ctx.addIssue({ code: "custom", path: ["product"], message: "Produto incompatível com a intenção." });
  }
});

export const commercialLeadListQuerySchema = z.object({
  status: z.enum(COMMERCIAL_LEAD_STATUSES).optional(),
  origin: z.enum(LEAD_ORIGINS).optional(),
  intent: z.enum(LEAD_INTENTS).optional(),
  product: z.enum(LEAD_PRODUCTS).optional(),
  seller: z.union([z.uuid(), z.enum(["unassigned", "assigned"])]).optional(),
  from: z.iso.date().optional(),
  to: z.iso.date().optional(),
  search: z.string().trim().max(100).optional(),
  page: z.coerce.number().int().min(1).max(10_000).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(25),
}).strict().refine(q => !q.from || !q.to || q.from <= q.to, {
  path: ["to"], message: "Período inválido.",
});

export const commercialLeadAssignmentSchema = z.object({ sellerId: z.uuid().nullable() }).strict();
export const commercialLeadContactSchema = z.object({ note: z.string().trim().min(1).max(500) }).strict();

export const commercialLeadStatusSchema = z.object({
  status: z.enum(COMMERCIAL_LEAD_STATUSES),
}).strict();

export const commercialLeadIdSchema = z.string().uuid();

export type PublicCommercialLeadInput = z.infer<typeof publicCommercialLeadSchema>;
export type CommercialLeadListQuery = z.infer<typeof commercialLeadListQuerySchema>;
