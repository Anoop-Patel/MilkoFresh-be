import { createHmac } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, it } from 'vitest';
import { customers, offers, walletEntries } from '../src/db/schema.js';
import { paymentSignature, verifyPaymentSignature, verifyWebhookSignature, webhookSignature } from '../src/modules/payments/signature.js';
import { fakeRazorpay, ist, RZP, setup, TODAY, type TestEnv } from './helpers.js';

let env: TestEnv;
afterEach(async () => env?.close());

describe('Razorpay signatures', () => {
  it('checkout signature is HMAC-SHA256 of order_id|payment_id with the key secret', () => {
    const expected = createHmac('sha256', 'secret').update('order_1|pay_1').digest('hex');
    expect(paymentSignature('order_1', 'pay_1', 'secret')).toBe(expected);
    expect(verifyPaymentSignature('order_1', 'pay_1', expected, 'secret')).toBe(true);
    expect(verifyPaymentSignature('order_1', 'pay_2', expected, 'secret')).toBe(false);
    expect(verifyPaymentSignature('order_1', 'pay_1', expected, 'other')).toBe(false);
    expect(verifyPaymentSignature('order_1', 'pay_1', 'short', 'secret')).toBe(false);
  });
  it('webhook signature covers the exact raw body', () => {
    const body = '{"event":"payment.captured"}';
    const sig = webhookSignature(body, 'wh');
    expect(verifyWebhookSignature(body, sig, 'wh')).toBe(true);
    expect(verifyWebhookSignature(body + ' ', sig, 'wh')).toBe(false);
  });
});

const webhookBody = (orderId: string, paymentId: string, amount: number) =>
  JSON.stringify({ event: 'payment.captured', payload: { payment: { entity: { id: paymentId, order_id: orderId, method: 'card', amount } } } });

async function recharge(amount: number, offerCode?: string) {
  const token = await env.customerToken();
  const r = await env.req('POST', '/api/app/wallet/recharge', { token, body: { amount, ...(offerCode ? { offerCode } : {}) } });
  expect(r.status).toBe(200);
  return { token, order: r.body as { razorpayOrderId: string; bonus: number; keyId: string } };
}
const balance = async () => (await env.ctx.db.select().from(customers).where(eq(customers.id, env.fx.alice.id)))[0].walletBalance;

describe('wallet recharge crediting', () => {
  it('returns 503 when Razorpay keys are not configured', async () => {
    env = await setup(ist(TODAY, '10:00'), { razorpay: fakeRazorpay(null) });
    const token = await env.customerToken();
    const r = await env.req('POST', '/api/app/wallet/recharge', { token, body: { amount: 100000 } });
    expect(r.status).toBe(503);
    expect(r.body.code).toBe('payments_unavailable');
  });

  it('verify then webhook (twice) credits exactly once', async () => {
    env = await setup(ist(TODAY, '10:00'));
    const { token, order } = await recharge(100000);
    expect(order.keyId).toBe(RZP.keyId);
    const sig = paymentSignature(order.razorpayOrderId, 'pay_A', RZP.keySecret);
    const v1 = await env.req('POST', '/api/app/wallet/recharge/verify', { token, body: { razorpayOrderId: order.razorpayOrderId, razorpayPaymentId: 'pay_A', razorpaySignature: sig } });
    expect(v1.body).toMatchObject({ credited: true, walletBalance: 150000, payment: { status: 'captured', verifiedBy: 'signature' } });
    const v2 = await env.req('POST', '/api/app/wallet/recharge/verify', { token, body: { razorpayOrderId: order.razorpayOrderId, razorpayPaymentId: 'pay_A', razorpaySignature: sig } });
    expect(v2.body.credited).toBe(false);
    const raw = webhookBody(order.razorpayOrderId, 'pay_A', 100000);
    for (let i = 0; i < 2; i++) {
      const w = await env.req('POST', '/api/webhooks/razorpay', { body: raw, headers: { 'x-razorpay-signature': webhookSignature(raw, RZP.webhookSecret) } });
      expect(w.status).toBe(200);
      expect(w.body.credited).toBe(false);
    }
    expect(await balance()).toBe(150000);
    const recharges = await env.ctx.db.select().from(walletEntries).where(eq(walletEntries.type, 'recharge'));
    expect(recharges.filter((r) => r.customerId === env.fx.alice.id)).toHaveLength(2); // opening balance + this one
  });

  it('webhook first then verify also credits once, with the offer bonus once', async () => {
    env = await setup(ist(TODAY, '10:00'));
    await env.ctx.db.insert(offers).values({ id: 'o-2k', code: 'RECHARGE2K', title: '₹100 bonus', type: 'recharge_bonus', value: 10000, minRecharge: 200000, eligibility: 'all_customers', startDate: '2026-12-01', endDate: '2026-12-31', usageLimitPerCustomer: 3, createdAt: ist(TODAY, '09:00') });
    const { token, order } = await recharge(200000, 'recharge2k');
    expect(order.bonus).toBe(10000);
    const raw = webhookBody(order.razorpayOrderId, 'pay_B', 200000);
    const w = await env.req('POST', '/api/webhooks/razorpay', { body: raw, headers: { 'x-razorpay-signature': webhookSignature(raw, RZP.webhookSecret), 'content-type': 'application/json' } });
    expect(w.body.credited).toBe(true);
    const v = await env.req('POST', '/api/app/wallet/recharge/verify', {
      token,
      body: { razorpayOrderId: order.razorpayOrderId, razorpayPaymentId: 'pay_B', razorpaySignature: paymentSignature(order.razorpayOrderId, 'pay_B', RZP.keySecret) },
    });
    expect(v.body).toMatchObject({ credited: false, payment: { verifiedBy: 'webhook', bonus: 10000, offerCode: 'RECHARGE2K', method: 'card' } });
    expect(await balance()).toBe(50000 + 200000 + 10000);
  });

  it('rejects a bad checkout signature and a bad webhook signature without crediting', async () => {
    env = await setup(ist(TODAY, '10:00'));
    const { token, order } = await recharge(100000);
    const v = await env.req('POST', '/api/app/wallet/recharge/verify', { token, body: { razorpayOrderId: order.razorpayOrderId, razorpayPaymentId: 'pay_C', razorpaySignature: 'deadbeef' } });
    expect(v.status).toBe(400);
    expect(v.body.code).toBe('invalid_signature');
    const raw = webhookBody(order.razorpayOrderId, 'pay_C', 100000);
    const w = await env.req('POST', '/api/webhooks/razorpay', { body: raw, headers: { 'x-razorpay-signature': webhookSignature(raw, 'wrong-secret') } });
    expect(w.status).toBe(400);
    expect(await balance()).toBe(50000);
  });

  it('applies percent_off_recharge with its cap on the server', async () => {
    env = await setup(ist(TODAY, '10:00'));
    await env.ctx.db.insert(offers).values({ id: 'o-m10', code: 'MONTH10', title: '10%', type: 'percent_off_recharge', value: 10, minRecharge: 180000, maxDiscount: 20000, eligibility: 'all_customers', startDate: '2026-12-01', endDate: '2026-12-31', usageLimitPerCustomer: 1, createdAt: ist(TODAY, '09:00') });
    expect((await recharge(180000, 'MONTH10')).order.bonus).toBe(18000);
    expect((await recharge(300000, 'MONTH10')).order.bonus).toBe(20000);
    const token = await env.customerToken();
    const low = await env.req('POST', '/api/app/wallet/recharge', { token, body: { amount: 100000, offerCode: 'MONTH10' } });
    expect(low.status).toBe(400);
    expect(low.body.code).toBe('offer_min_recharge');
  });
});
