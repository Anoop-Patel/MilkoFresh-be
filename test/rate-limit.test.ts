import { afterEach, describe, expect, it } from 'vitest';
import { ist, setup, TODAY, type TestEnv } from './helpers.js';

let env: TestEnv;
afterEach(async () => env?.close());

describe('rate limiting', () => {
  it('blocks OTP guessing for one phone after 8 tries and says when to retry', async () => {
    env = await setup(ist(TODAY, '10:00'), { rateLimit: true });
    const tries = [];
    for (let i = 0; i < 9; i++) tries.push(await env.req('POST', '/api/app/auth/otp/verify', { body: { phone: '9111111111', otp: '000000' } }));
    expect(tries.slice(0, 8).every((r) => r.status !== 429)).toBe(true);
    expect(tries[8].status).toBe(429);
    expect(tries[8].body).toMatchObject({ code: 'rate_limited', retryAfterSeconds: expect.any(Number) });
    // another phone is not affected
    const other = await env.req('POST', '/api/app/auth/otp/verify', { body: { phone: '9222222222', otp: '000000' } });
    expect(other.status).not.toBe(429);
  });

  it('opens again in the next window', async () => {
    env = await setup(ist(TODAY, '10:00'), { rateLimit: true });
    for (let i = 0; i < 9; i++) await env.req('POST', '/api/admin/auth/login', { body: { email: 'x@y.test', password: 'nope' } });
    expect((await env.req('POST', '/api/admin/auth/login', { body: { email: 'x@y.test', password: 'nope' } })).status).toBe(429);
    env.clock.advance(16 * 60_000);
    expect((await env.req('POST', '/api/admin/auth/login', { body: { email: 'x@y.test', password: 'nope' } })).status).toBe(401);
  });

  it('caps requests per IP across all routes', async () => {
    env = await setup(ist(TODAY, '10:00'), { rateLimit: true });
    let last = 0;
    for (let i = 0; i < 301; i++) last = (await env.req('GET', '/api/app/products')).status;
    expect(last).toBe(429);
    expect((await env.req('GET', '/api/health')).status).toBe(200);
  });
});
