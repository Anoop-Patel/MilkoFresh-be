/**
 * Rate limiting against bots and brute force.
 *
 * Counters live in MongoDB (collection `ratelimits`, fixed windows, TTL-expired), not in memory:
 * on Vercel every request may hit a different instance, so an in-memory counter would never trip.
 *
 * - Every request: per client IP (`global`).
 * - Login and OTP routes: tighter per-IP and per-account limits (see AUTH_LIMITS), so a 6-digit OTP
 *   or an admin password cannot be guessed by retrying.
 *
 * Over the limit the API answers 429 { code: 'rate_limited', retryAfterSeconds } with a Retry-After
 * header. If MongoDB is unreachable the limiter lets the request through (fail open) and logs it.
 */
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { Ctx } from '../context.js';
import { AppError } from '../lib/errors.js';

export interface Limit {
  /** Name of the bucket, part of the counter key */
  name: string;
  max: number;
  windowSeconds: number;
}

export const GLOBAL_LIMIT: Limit = { name: 'global', max: 300, windowSeconds: 60 };

/** Per route: limits keyed by client IP and, where the body names an account, by that account */
export const AUTH_LIMITS: Record<string, { ip: Limit; account?: Limit & { field: 'email' | 'phone' } }> = {
  'POST /api/admin/auth/login': {
    ip: { name: 'admin-login-ip', max: 20, windowSeconds: 15 * 60 },
    account: { name: 'admin-login-acct', max: 8, windowSeconds: 15 * 60, field: 'email' },
  },
  'POST /api/app/auth/otp/request': {
    ip: { name: 'otp-req-ip', max: 20, windowSeconds: 10 * 60 },
    account: { name: 'otp-req-phone', max: 5, windowSeconds: 10 * 60, field: 'phone' },
  },
  'POST /api/rider/auth/otp/request': {
    ip: { name: 'otp-req-ip', max: 20, windowSeconds: 10 * 60 },
    account: { name: 'otp-req-phone', max: 5, windowSeconds: 10 * 60, field: 'phone' },
  },
  'POST /api/app/auth/otp/verify': {
    ip: { name: 'otp-verify-ip', max: 30, windowSeconds: 10 * 60 },
    account: { name: 'otp-verify-phone', max: 8, windowSeconds: 10 * 60, field: 'phone' },
  },
  'POST /api/rider/auth/otp/verify': {
    ip: { name: 'otp-verify-ip', max: 30, windowSeconds: 10 * 60 },
    account: { name: 'otp-verify-phone', max: 8, windowSeconds: 10 * 60, field: 'phone' },
  },
};

interface Counter {
  _id: string;
  n: number;
  expiresAt: Date;
}

export async function registerRateLimit(app: FastifyInstance, ctx: Ctx) {
  if (!ctx.config.rateLimit) return;
  const col = ctx.mongo.conn.collection<Counter>('ratelimits');
  let indexed: Promise<unknown> | null = null;

  /** Counts one hit; returns seconds to wait when over the limit, else 0 */
  async function hit(limit: Limit, id: string): Promise<number> {
    indexed ??= col.createIndex({ expiresAt: 1 }, { expireAfterSeconds: 0 }).catch((e) => {
      indexed = null;
      throw e;
    });
    await indexed;
    const now = ctx.clock.now().getTime();
    const windowMs = limit.windowSeconds * 1000;
    const start = Math.floor(now / windowMs) * windowMs;
    const _id = `${limit.name}:${id}:${start}`;
    const update = { $inc: { n: 1 }, $setOnInsert: { expiresAt: new Date(start + windowMs) } };
    let doc: Counter | null;
    try {
      doc = await col.findOneAndUpdate({ _id }, update, { upsert: true, returnDocument: 'after' });
    } catch (e) {
      // Two first hits in the same window race on the upsert; the loser retries as an update
      if ((e as { code?: number }).code !== 11000) throw e;
      doc = await col.findOneAndUpdate({ _id }, update, { returnDocument: 'after' });
    }
    return doc && doc.n > limit.max ? Math.max(1, Math.ceil((start + windowMs - now) / 1000)) : 0;
  }

  async function check(req: FastifyRequest, checks: [Limit, string][]) {
    let wait = 0;
    try {
      for (const [limit, id] of checks) wait = Math.max(wait, await hit(limit, id));
    } catch (e) {
      req.log.warn({ err: e }, 'rate limit store unavailable; request allowed');
      return;
    }
    if (wait > 0) {
      const err = new AppError(429, 'rate_limited', `Too many requests. Try again in ${wait < 120 ? `${wait} seconds` : `${Math.ceil(wait / 60)} minutes`}.`);
      (err as AppError & { retryAfterSeconds?: number }).retryAfterSeconds = wait;
      throw err;
    }
  }

  // Global limit before the body is read; health checks are exempt
  app.addHook('onRequest', async (req) => {
    if (req.method === 'OPTIONS' || req.url.startsWith('/api/health')) return;
    await check(req, [[GLOBAL_LIMIT, req.ip]]);
  });

  // Login and OTP limits after parsing, so the account in the body can be keyed
  app.addHook('preHandler', async (req) => {
    const rule = AUTH_LIMITS[`${req.method} ${req.routeOptions.url ?? ''}`];
    if (!rule) return;
    const checks: [Limit, string][] = [[rule.ip, req.ip]];
    const raw = rule.account ? (req.body as Record<string, unknown> | undefined)?.[rule.account.field] : undefined;
    if (rule.account && typeof raw === 'string' && raw.trim()) checks.push([rule.account, raw.trim().toLowerCase().slice(0, 100)]);
    await check(req, checks);
  });
}
