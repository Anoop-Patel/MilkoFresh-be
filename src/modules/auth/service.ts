import bcrypt from 'bcryptjs';
import { eq } from 'drizzle-orm';
import { z } from 'zod';
import { admins, customers, riders } from '../../db/schema.js';
import type { Ctx } from '../../context.js';
import { AppError, notFound } from '../../lib/errors.js';
import { newId } from '../../lib/ids.js';
import { parse } from '../../lib/validate.js';
import { createReferral } from '../loyalty/service.js';
import type { AdminUser } from '../../types/api.js';

/** Fixed OTP for development and tests. There is no SMS provider; production refuses OTP login. */
export const DEV_OTP = '123456';

const invalid = () => new AppError(401, 'invalid_credentials', 'Wrong email or password');

export async function adminLogin(ctx: Ctx, body: unknown): Promise<AdminUser> {
  const b = parse(z.object({ email: z.string().trim().toLowerCase().min(1), password: z.string().min(1) }), body);
  const [a] = await ctx.db.select().from(admins).where(eq(admins.email, b.email));
  if (!a || !(await bcrypt.compare(b.password, a.passwordHash))) throw invalid();
  return { id: a.id, name: a.name, email: a.email };
}

export async function adminMe(ctx: Ctx, id: string): Promise<AdminUser> {
  const [a] = await ctx.db.select().from(admins).where(eq(admins.id, id));
  if (!a) throw new AppError(401, 'unauthorized', 'Sign in required');
  return { id: a.id, name: a.name, email: a.email };
}

const phoneSchema = z.object({ phone: z.string().regex(/^\d{10}$/, 'phone must be 10 digits') });

function assertOtpAvailable(ctx: Ctx) {
  if (ctx.config.isProduction) throw new AppError(501, 'otp_unavailable', 'OTP login needs an SMS provider, which is not configured');
}

export function requestOtp(ctx: Ctx, body: unknown) {
  parse(phoneSchema, body);
  assertOtpAvailable(ctx);
  return { sent: true, devOtp: DEV_OTP, message: 'Development mode: use the fixed OTP' };
}

function checkOtp(ctx: Ctx, otp: string) {
  assertOtpAvailable(ctx);
  if (otp !== DEV_OTP) throw new AppError(401, 'invalid_otp', 'Wrong OTP');
}

export async function riderVerifyOtp(ctx: Ctx, body: unknown) {
  const b = parse(phoneSchema.extend({ otp: z.string() }), body);
  checkOtp(ctx, b.otp);
  const [r] = await ctx.db.select().from(riders).where(eq(riders.phone, b.phone));
  if (!r || !r.isActive) throw new AppError(401, 'unknown_rider', 'No active rider with this phone');
  return { id: r.id, name: r.name, phone: r.phone, routeName: r.routeName };
}

export async function uniqueReferralCode(ctx: Ctx, name: string) {
  const prefix = (name.replace(/[^A-Za-z]/g, '').toUpperCase() + 'MILK').slice(0, 4);
  for (;;) {
    const code = `${prefix}${Math.floor(1000 + ctx.random() * 9000)}`;
    const [hit] = await ctx.db.select({ id: customers.id }).from(customers).where(eq(customers.referralCode, code));
    if (!hit) return code;
  }
}

/** Sign in a customer; a new phone number creates the account (optionally with a referral code) */
export async function customerVerifyOtp(ctx: Ctx, body: unknown) {
  const b = parse(
    phoneSchema.extend({
      otp: z.string(),
      name: z.string().trim().min(1).optional(),
      address: z.string().trim().optional(),
      area: z.string().trim().optional(),
      referralCode: z.string().trim().min(1).optional(),
      deviceId: z.string().trim().min(1).optional(),
    }),
    body,
  );
  checkOtp(ctx, b.otp);
  const [existing] = await ctx.db.select().from(customers).where(eq(customers.phone, b.phone));
  if (existing) return { id: existing.id, name: existing.name, isNew: false };
  const now = ctx.clock.now();
  const id = newId();
  const name = b.name ?? 'New customer';
  const code = await uniqueReferralCode(ctx, name);
  await ctx.db.transaction(async (tx) => {
    await tx.insert(customers).values({
      id,
      name,
      phone: b.phone,
      address: b.address ?? '',
      area: b.area ?? '',
      referralCode: code,
      deviceId: b.deviceId ?? null,
      createdAt: now,
    });
    if (b.referralCode) await createReferral(tx, now, id, b.referralCode);
  });
  return { id, name, isNew: true };
}

export async function getRider(ctx: Ctx, id: string) {
  const [r] = await ctx.db.select().from(riders).where(eq(riders.id, id));
  if (!r) throw notFound('Rider');
  return r;
}
