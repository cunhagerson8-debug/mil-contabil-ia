import { z } from "zod";
import { ServiceUnavailableError } from "../utils/errors.js";

const requestResult = z.object({
  status: z.literal("success"),
  utmId: z.string().min(1),
  redirectTo: z.url({ protocol: /^https$/ }),
});

const checkResult = z.object({
  order: z.union([
    z.tuple([]).transform(() => null),
    z.object({
      code: z.union([z.string(), z.number()]),
      status: z.union([z.string(), z.number()]),
      statusPayment: z.string().optional(),
    }),
  ]),
  protocols: z.array(z.object({
    code: z.union([z.string(), z.number()]),
    situation: z.union([z.string(), z.number()]).transform(String),
    canIssue: z.boolean(),
  })),
  protocolMessage: z.string().optional(),
});

interface Applicant {
  document: string;
  name: string;
  email: string;
  cellphone: string;
  zipCode: string;
  address: string;
  number: string;
  neighborhood: string;
  addressDetail?: string;
  city: string;
  state: string;
}

interface CertificateProviderOptions {
  baseUrl: URL;
  arUrl: URL;
  callbackUrl: URL;
  callbackResponseUrl: URL;
  timeoutMs: number;
}

export function createCertificateProviderClient(
  options: CertificateProviderOptions,
  fetchImpl: typeof fetch = fetch,
) {
  async function send<T>(url: URL, schema: z.ZodType<T>, body?: string): Promise<T> {
    try {
      const response = await fetchImpl(url, {
        method: body === undefined ? "GET" : "POST",
        headers: { Accept: "application/json", ...(body && { "Content-Type": "application/json" }) },
        body,
        redirect: "error",
        signal: AbortSignal.timeout(options.timeoutMs),
      });
      if (response.ok) {
        const result = schema.safeParse(await response.json());
        if (result.success) return result.data;
      }
    } catch {
      // The upstream error can contain a request URL, personal data or credentials.
    }
    throw new ServiceUnavailableError("Não foi possível confirmar a resposta da certificadora.");
  }

  return {
    requestCertificate(sku: number, applicant: Applicant) {
      return send(new URL("/request-certificate", options.baseUrl), requestResult, JSON.stringify({
        url: options.arUrl.href,
        callBackUrl: options.callbackUrl.href,
        callBackResponseUrl: options.callbackResponseUrl.href,
        utm: { createId: true },
        sku,
        user: applicant,
      }));
    },

    checkRequest(utmId: string) {
      const endpoint = new URL("/check-request-certificate", options.baseUrl);
      endpoint.searchParams.set("utmId", utmId);
      endpoint.searchParams.set("target", "check-avaiable");
      return send(endpoint, checkResult);
    },
  };
}
