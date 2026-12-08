/** Environment configuration. Secrets only come from env, never from the repo. */
export interface Config {
  env: string;
  isProduction: boolean;
  port: number;
  host: string;
  corsOrigins: string[];
  databaseUrl: string | null;
  pgliteDir: string | null;
  jwtSecret: string;
  jwtExpiresIn: string;
  razorpay: { keyId: string | null; keySecret: string | null; webhookSecret: string | null };
}

const blank = (v: string | undefined) => (v && v.trim() ? v.trim() : null);

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const nodeEnv = env.NODE_ENV ?? 'development';
  const isProduction = nodeEnv === 'production';
  const jwtSecret = blank(env.JWT_SECRET);
  if (!jwtSecret && isProduction) throw new Error('JWT_SECRET is required in production');
  return {
    env: nodeEnv,
    isProduction,
    port: Number(env.PORT ?? 4000),
    host: env.HOST ?? '0.0.0.0',
    corsOrigins: (env.CORS_ORIGINS ?? 'http://localhost:5173').split(',').map((s) => s.trim()).filter(Boolean),
    databaseUrl: blank(env.DATABASE_URL),
    pgliteDir: blank(env.PGLITE_DIR) ?? './data/pglite',
    // Development-only fallback so `npm run dev` works without a .env
    jwtSecret: jwtSecret ?? 'dev-only-insecure-jwt-secret',
    jwtExpiresIn: env.JWT_EXPIRES_IN ?? '12h',
    razorpay: {
      keyId: blank(env.RAZORPAY_KEY_ID),
      keySecret: blank(env.RAZORPAY_KEY_SECRET),
      webhookSecret: blank(env.RAZORPAY_WEBHOOK_SECRET),
    },
  };
}
