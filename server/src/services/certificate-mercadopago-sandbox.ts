import { InvalidWebhookSignatureError, MercadoPagoConfig, SignatureFailureReason, User, WebhookSignatureValidator } from "mercadopago";
import { ServiceUnavailableError, UnauthorizedError } from "../utils/errors.js";

export async function getCertificateTestSeller(config: NodeJS.ProcessEnv = process.env) {
  const accessToken = config.CERTIFICATE_SALES_MP_TEST_ACCESS_TOKEN;
  const sellerId = config.CERTIFICATE_SALES_MP_TEST_SELLER_ID;
  if (config.NODE_ENV === "production" || !accessToken || !sellerId || !/^[1-9]\d{0,19}$/.test(sellerId)) {
    throw new ServiceUnavailableError("Vendedor de homologação indisponível.");
  }
  const client = new MercadoPagoConfig({ accessToken, options: { timeout: 8000, maxRetries: 0 } });
  const seller = await new User(client).get().catch(() => {
    throw new ServiceUnavailableError("Não foi possível verificar o vendedor de teste.");
  });
  if (String(seller.id) !== sellerId || seller.site_id !== "MLB"
    || !Array.isArray(seller.tags) || !seller.tags.includes("test_user")) {
    throw new ServiceUnavailableError("A credencial não pertence ao vendedor brasileiro de teste configurado.");
  }
  return { client, sellerId };
}

function validCheckoutUrl(candidate: string | undefined, sandbox: boolean): string | undefined {
  if (!candidate || !URL.canParse(candidate)) return undefined;
  const url = new URL(candidate);
  if (url.protocol !== "https:" || url.username || url.password || url.port || url.hash) return undefined;
  if (sandbox ? !["sandbox.mercadopago.com.br", "sandbox.mercadopago.com"].includes(url.hostname)
    : url.hostname !== "www.mercadopago.com.br") return undefined;
  if (url.hostname === "sandbox.mercadopago.com") {
    return url.pathname.startsWith("/mlb/checkout/") ? url.href : undefined;
  }
  return /^\/(?:mlb\/)?checkout\//.test(url.pathname) ? url.href : undefined;
}

export function certificateTestCheckoutUrl(preference: { sandbox_init_point?: string; init_point?: string }): string {
  const redirect = validCheckoutUrl(preference.sandbox_init_point, true)
    ?? validCheckoutUrl(preference.init_point, false);
  if (!redirect) throw new ServiceUnavailableError("Destino de teste inválido.");
  return redirect;
}

type SignatureFailure =
  | "signature_missing" | "request_id_missing" | "request_id_invalid" | "notification_id_invalid"
  | "timestamp_invalid" | "timestamp_outside_tolerance"
  | "v1_missing" | "v1_malformed" | "v1_duplicate" | "hmac_mismatch" | "signature_validation_failed";

export class CertificateWebhookSignatureError extends UnauthorizedError {
  constructor(readonly diagnosticCode: SignatureFailure) {
    super("Notificação inválida.");
  }
}

export function verifyCertificateWebhook(input: {
  signature?: string; requestId?: string; dataId: string; bodyId?: unknown; secret: string; now?: number;
}) {
  const { signature, requestId, dataId, bodyId, secret, now = Date.now() } = input;
  if (!signature) throw new CertificateWebhookSignatureError("signature_missing");
  if (!requestId) throw new CertificateWebhookSignatureError("request_id_missing");
  if (!/^[a-zA-Z0-9._-]{1,128}$/.test(requestId)) throw new CertificateWebhookSignatureError("request_id_invalid");
  const sameBodyId = bodyId === dataId || (typeof bodyId === "number" && String(bodyId) === dataId);
  if (!/^\d{1,30}$/.test(dataId) || (bodyId !== undefined && !sameBodyId)) {
    throw new CertificateWebhookSignatureError("notification_id_invalid");
  }
  const timestamps: string[] = [];
  const versions: string[] = [];
  for (const field of signature.split(",")) {
    const equals = field.indexOf("=");
    const name = (equals === -1 ? field : field.slice(0, equals)).trim().toLowerCase();
    const value = equals === -1 ? "" : field.slice(equals + 1).trim();
    if (name === "ts") timestamps.push(value);
    if (name === "v1") versions.push(value);
  }
  const ts = timestamps[0] ?? "";
  if (timestamps.length !== 1 || !/^(?:[1-9]\d{9}|[1-9]\d{12})$/.test(ts)) {
    throw new CertificateWebhookSignatureError("timestamp_invalid");
  }
  if (versions.length > 1) throw new CertificateWebhookSignatureError("v1_duplicate");
  if (versions.length === 0) throw new CertificateWebhookSignatureError("v1_missing");
  if (!/^[a-f0-9]{64}$/i.test(versions[0])) throw new CertificateWebhookSignatureError("v1_malformed");
  const timestampMs = ts.length === 10 ? Number(ts) * 1000 : Number(ts);
  if (Math.abs(now - timestampMs) > 300_000) throw new CertificateWebhookSignatureError("timestamp_outside_tolerance");
  try {
    // Preserve the raw timestamp in the signed manifest. Freshness was checked above in milliseconds.
    WebhookSignatureValidator.validate({ secret, dataId, xRequestId: requestId, xSignature: signature });
  } catch (error) {
    const mismatch = error instanceof InvalidWebhookSignatureError && error.reason === SignatureFailureReason.SignatureMismatch;
    throw new CertificateWebhookSignatureError(mismatch ? "hmac_mismatch" : "signature_validation_failed");
  }
}
