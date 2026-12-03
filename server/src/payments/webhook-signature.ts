// =============================================================================
// Validação da assinatura de webhooks do Mercado Pago.
// Header x-signature: "ts=<epoch>,v1=<hmac sha256 hex>".
// Manifest assinado: "id:<data.id minúsculo>;request-id:<x-request-id>;ts:<ts>;"
// =============================================================================
import { createHmac, timingSafeEqual } from "node:crypto";

export interface SignatureInput {
  signatureHeader: string | undefined;
  requestId: string | undefined;
  dataId: string | undefined;
  secret: string;
  /** Tolerância de relógio em ms (anti-replay). 0 desativa. */
  toleranceMs?: number;
  now?: number;
}

export function validateWebhookSignature(i: SignatureInput): boolean {
  if (!i.signatureHeader || !i.requestId || !i.dataId || !i.secret) return false;

  let ts: string | undefined;
  let v1: string | undefined;
  for (const part of i.signatureHeader.split(",")) {
    const [k, ...rest] = part.trim().split("=");
    const v = rest.join("=");
    if (k === "ts") ts = v;
    else if (k === "v1") v1 = v;
  }
  if (!ts || !v1 || !/^[0-9a-f]{64}$/i.test(v1) || !/^\d+$/.test(ts)) return false;

  const manifest = `id:${i.dataId.toLowerCase()};request-id:${i.requestId};ts:${ts};`;
  const expected = createHmac("sha256", i.secret).update(manifest).digest();
  const received = Buffer.from(v1, "hex");
  if (received.length !== expected.length || !timingSafeEqual(received, expected)) return false;

  const tolerance = i.toleranceMs ?? 10 * 60_000;
  if (tolerance > 0) {
    // ts pode vir em segundos ou milissegundos.
    const tsMs = ts.length <= 10 ? Number(ts) * 1000 : Number(ts);
    if (Math.abs((i.now ?? Date.now()) - tsMs) > tolerance) return false;
  }
  return true;
}
