/**
 * Configuration from the environment. Only MONGODB_URI and the Razorpay test keys need to be set;
 * everything else has a safe default.
 */
import { randomBytes } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';

export interface Config {
  env: string;
  isProduction: boolean;
  /** Fixed OTP + demo data. Default on outside production; set DEMO_MODE=true on a hosted demo. */
  demoMode: boolean;
  port: number;
  host: string;
  corsOrigins: string[];
  mongodbUri: string | null;
  jwtSecret: string;
  jwtExpiresIn: string;
  razorpay: { keyId: string | null; keySecret: string | null; webhookSecret: string | null };
  /** Per-IP and per-account request limits (stored in MongoDB so they hold across serverless instances). Off only in tests. */
  rateLimit: boolean;
  /** Read the client IP from X-Forwarded-For. On automatically on Vercel; set TRUST_PROXY=true behind another proxy. */
  trustProxy: boolean;
}

const blank = (v: string | undefined) => (v && v.trim() ? v.trim() : null);

export class ConfigError extends Error {}

/**
 * JWT secret: JWT_SECRET if set. In production it is required. In development one is generated
 * once and kept in `.jwt-secret` (gitignored) so tokens survive restarts.
 */
function jwtSecret(env: NodeJS.ProcessEnv, isProduction: boolean, secretFile: string | null): string {
  const fromEnv = blank(env.JWT_SECRET);
  if (fromEnv) return fromEnv;
  if (isProduction) throw new ConfigError('JWT_SECRET is required when NODE_ENV=production. Set a long random string in the environment.');
  if (!secretFile) return randomBytes(32).toString('hex');
  if (existsSync(secretFile)) {
    const s = readFileSync(secretFile, 'utf8').trim();
    if (s) return s;
  }
  const s = randomBytes(48).toString('hex');
  writeFileSync(secretFile, s + '\n', { mode: 0o600 });
  return s;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env, opts: { secretFile?: string | null } = {}): Config {
  const nodeEnv = blank(env.NODE_ENV) ?? 'development';
  const isProduction = nodeEnv === 'production';
  const secretFile = opts.secretFile === undefined ? resolve(process.cwd(), '.jwt-secret') : opts.secretFile;
  return {
    env: nodeEnv,
    isProduction,
    demoMode: blank(env.DEMO_MODE) ? env.DEMO_MODE!.trim().toLowerCase() === 'true' : !isProduction,
    port: Number(blank(env.PORT) ?? 4000),
    host: blank(env.HOST) ?? '0.0.0.0',
    corsOrigins: (blank(env.CORS_ORIGIN) ?? 'http://localhost:5173').split(',').map((s) => s.trim()).filter(Boolean),
    mongodbUri: blank(env.MONGODB_URI),
    jwtSecret: jwtSecret(env, isProduction, secretFile),
    jwtExpiresIn: blank(env.JWT_EXPIRES_IN) ?? '12h',
    razorpay: {
      keyId: blank(env.RAZORPAY_KEY_ID),
      keySecret: blank(env.RAZORPAY_KEY_SECRET),
      webhookSecret: blank(env.RAZORPAY_WEBHOOK_SECRET),
    },
    rateLimit: blank(env.RATE_LIMIT) ? env.RATE_LIMIT!.trim().toLowerCase() !== 'false' : nodeEnv !== 'test',
    trustProxy: blank(env.TRUST_PROXY) ? env.TRUST_PROXY!.trim().toLowerCase() === 'true' : !!blank(env.VERCEL),
  };
}
