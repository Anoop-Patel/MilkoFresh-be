import { randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';
import { paymentSignature, webhookSignature } from '../src/modules/payments/signature.js';
import { ist, RZP, setup, TODAY, type TestEnv } from './helpers.js';

let env: TestEnv;
afterEach(async () => env?.close());

describe.each([
  ['with transactions (replica set)', true],
  ['without transactions (standalone fallback)', false],
])('idempotency under concurrency %s', (_label, transactions) => {
  it('verify and webhook racing credit the wallet once', async () => {
    env = await setup(ist(TODAY, '10:00'), { transactions });
    expect(env.ctx.mongo.transactions).toBe(transactions);
    const token = await env.customerToken();
    const order = (await env.req('POST', '/api/app/wallet/recharge', { token, body: { amount: 100000 } })).body;
    const raw = JSON.stringify({ event: 'payment.captured', payload: { payment: { entity: { id: 'pay_R', order_id: order.razorpayOrderId, method: 'upi', amount: 100000 } } } });
    const verify = () =>
      env.req('POST', '/api/app/wallet/recharge/verify', {
        token,
        body: { razorpayOrderId: order.razorpayOrderId, razorpayPaymentId: 'pay_R', razorpaySignature: paymentSignature(order.razorpayOrderId, 'pay_R', RZP.keySecret) },
      });
    const hook = () => env.req('POST', '/api/webhooks/razorpay', { body: raw, headers: { 'x-razorpay-signature': webhookSignature(raw, RZP.webhookSecret) } });
    const results = await Promise.all([verify(), hook(), verify(), hook()]);
    expect(results.every((r) => r.status === 200)).toBe(true);
    const balance = (await env.ctx.db.Customer.findById(env.fx.alice._id).lean())!.walletBalance;
    expect(balance).toBe(150000);
    expect(await env.ctx.db.WalletEntry.countDocuments({ idempotencyKey: 'razorpay:pay_R' })).toBe(1);
  });

  it('the same rider action sent twice at once is applied and charged once', async () => {
    env = await setup(ist(TODAY, '06:00'), { transactions });
    const token = await env.riderToken();
    const route = await env.req('GET', '/api/rider/route', { token });
    const orderId = route.body.stops.find((s: { customerId: string }) => s.customerId === env.fx.alice._id).orderId;
    const action = { actionId: randomUUID(), orderId, action: 'delivered', deviceTime: ist(TODAY, '06:00').toISOString() };
    const [a, b] = await Promise.all([
      env.req('POST', '/api/rider/actions', { token, body: action }),
      env.req('POST', '/api/rider/actions', { token, body: action }),
    ]);
    expect([a.body.decision, b.body.decision].sort()).toEqual(['accepted', 'duplicate']);
    expect(await env.ctx.db.WalletEntry.countDocuments({ orderId })).toBe(1);
    expect((await env.ctx.db.Customer.findById(env.fx.alice._id).lean())!.walletBalance).toBe(50000 - 3500);
  });
});
