import { z } from "zod";
import { isValidCnpj, isValidCpf, onlyDigits } from "./documents.js";

const address = z.object({
  zip: z.string().transform(onlyDigits).pipe(z.string().length(8, "CEP inválido.")),
  street: z.string().trim().min(2).max(160),
  number: z.string().trim().min(1).max(20),
  complement: z.string().trim().max(80).optional(),
  district: z.string().trim().min(2).max(80),
  city: z.string().trim().min(2).max(80),
  state: z.string().trim().length(2, "UF inválida.").transform((v) => v.toUpperCase()),
});

// Dados do titular necessários para emissão. PF -> e-CPF; PJ -> e-CNPJ.
export const customerSchema = z.object({
  type: z.enum(["pf", "pj"]),
  name: z.string().trim().min(3, "Informe o nome completo.").max(160),
  document: z.string().transform(onlyDigits),
  email: z.string().trim().toLowerCase().email("E-mail inválido.").max(160),
  phone: z.string().transform(onlyDigits).pipe(z.string().min(10, "Telefone inválido.").max(13, "Telefone inválido.")),
  birthDate: z.string().date().optional(),
  companyName: z.string().trim().min(2).max(200).optional(),
  responsibleName: z.string().trim().min(3).max(160).optional(),
  responsibleCpf: z.string().transform(onlyDigits).optional(),
  address,
}).superRefine((c, ctx) => {
  const bad = (path: string, message: string) => ctx.addIssue({ code: "custom", path: [path], message });
  if (c.type === "pf") {
    if (!isValidCpf(c.document)) bad("document", "CPF inválido.");
    if (!c.birthDate) bad("birthDate", "Data de nascimento obrigatória para e-CPF.");
  } else {
    if (!isValidCnpj(c.document)) bad("document", "CNPJ inválido.");
    if (!c.companyName) bad("companyName", "Razão social obrigatória para e-CNPJ.");
    if (!c.responsibleName) bad("responsibleName", "Responsável legal obrigatório para e-CNPJ.");
    if (!c.responsibleCpf || !isValidCpf(c.responsibleCpf)) bad("responsibleCpf", "CPF do responsável inválido.");
  }
});

export type CustomerInput = z.infer<typeof customerSchema>;
