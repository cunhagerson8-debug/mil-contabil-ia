import { paymentLock } from "../services/payment-lock.js";
import { Preference } from "mercadopago";
import type { PoolClient } from "pg";
import { ConflictError, ServiceUnavailableError } from "../utils/errors.js";
import { withPlatformContext } from "../db/withTenantContext.js";
import { audit } from "./certificate-commerce.js";
import { certificateTestCheckoutUrl, getCertificateTestSeller } from "./certificate-mercadopago-sandbox.js";

export function certificatePreference(order: { id: string; product: string; price_cents: number }, notificationUrl: string) {
  return {
    external_reference: "certificate-sale:" + order.id,
    notification_url: notificationUrl,
    items: [{
      id: order.product, title: "MIL Certificados Digitais " + order.product.toUpperCase(),
      quantity: 1, unit_price: order.price_cents / 100, currency_id: "BRL",
    }],
  };
}

export async function createSandboxCertificateCheckout(id: string, actorId: string) {
  paymentLock.assertOpen();
  const notification = process.env.CERTIFICATE_SALES_MP_TEST_NOTIFICATION_URL;
  if (!notification) {
    throw new ServiceUnavailableError("Checkout de homologação indisponível.");
  }
  const url = URL.canParse(notification) ? new URL(notification) : null;
  if (!url || url.protocol !== "https:" || url.username || url.password) {
    throw new ServiceUnavailableError("URL de homologação inválida.");
  }
  const { client, sellerId } = await getCertificateTestSeller();
  const order = await withPlatformContext(async client => claimSandboxCheckout(client, id, actorId));
  if (order.sandbox_checkout_url) {
    return { url: certificateTestCheckoutUrl({ sandbox_init_point: order.sandbox_checkout_url, init_point: order.sandbox_checkout_url }) };
  }
  const gateway = new Preference(client);
  const preference = await gateway.create({
    body: certificatePreference(order, url.href), requestOptions: { idempotencyKey: id },
  }).catch(() => { throw new ServiceUnavailableError("Não foi possível confirmar a criação do checkout de teste."); });
  if (String(preference.collector_id) !== sellerId) {
    throw new ServiceUnavailableError("Preferência não pertence ao vendedor de teste configurado.");
  }
  const redirect = certificateTestCheckoutUrl(preference);
  await withPlatformContext(async client => {
    await client.query("UPDATE certificate_sale_orders SET sandbox_checkout_url = $2 WHERE id = $1", [id, redirect]);
    await audit(client, "sandbox_checkout_created", id, actorId);
  });
  return { url: redirect };
}

async function claimSandboxCheckout(client: PoolClient, id: string, actorId: string) {
  const { rows: [order] } = await client.query(
    `SELECT id, product, price_cents, sandbox_checkout_started, sandbox_checkout_url
     FROM certificate_sale_orders WHERE id = $1 AND payment_state = 'awaiting_payment'
     AND issuance_state = 'awaiting_payment' FOR UPDATE`, [id],
  );
  if (!order?.price_cents) throw new ConflictError("Pedido sem preço cadastrado ou indisponível.");
  if (order.sandbox_checkout_url) return order;
  if (order.sandbox_checkout_started) throw new ConflictError("A tentativa anterior exige conciliação.");
  await client.query("UPDATE certificate_sale_orders SET sandbox_checkout_started = true WHERE id = $1", [id]);
  await audit(client, "sandbox_checkout_started", id, actorId);
  return order;
}
