import { createHmac, timingSafeEqual } from 'node:crypto';

function safeEqualHex(expected: string, given: string): boolean {
  const a = Buffer.from(expected, 'utf8');
  const b = Buffer.from(given ?? '', 'utf8');
  return a.length === b.length && timingSafeEqual(a, b);
}

/** Checkout signature: HMAC-SHA256 of "<order_id>|<payment_id>" with the key secret, hex */
export function paymentSignature(orderId: string, paymentId: string, keySecret: string): string {
  return createHmac('sha256', keySecret).update(`${orderId}|${paymentId}`).digest('hex');
}

export function verifyPaymentSignature(orderId: string, paymentId: string, signature: string, keySecret: string): boolean {
  return safeEqualHex(paymentSignature(orderId, paymentId, keySecret), signature);
}

/** Webhook signature: HMAC-SHA256 of the raw request body with the webhook secret, hex */
export function webhookSignature(rawBody: string | Buffer, webhookSecret: string): string {
  return createHmac('sha256', webhookSecret).update(rawBody).digest('hex');
}

export function verifyWebhookSignature(rawBody: string | Buffer, signature: string, webhookSecret: string): boolean {
  return safeEqualHex(webhookSignature(rawBody, webhookSecret), signature);
}
