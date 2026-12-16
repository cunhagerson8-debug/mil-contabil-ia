import { WebhookSignatureValidator } from "mercadopago";
import { ServiceUnavailableError } from "../utils/errors.js";

export function verifyMercadoPagoWebhookSignature(input: {
  signature: string | string[] | undefined;
  requestId: string | string[] | undefined;
  dataId: string | string[] | undefined;
  secret?: string;
  now?: () => number;
}): void {
  if (!input.secret) {
    throw new ServiceUnavailableError(
      "A validação dos webhooks Mercado Pago não está configurada.",
    );
  }

  WebhookSignatureValidator.validate({
    xSignature: input.signature,
    xRequestId: input.requestId,
    dataId: input.dataId,
    secret: input.secret,
    toleranceSeconds: 300,
    ...(input.now ? { now: input.now } : {}),
  });
}