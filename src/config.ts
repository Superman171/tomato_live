import { z } from 'zod';

const flag = z.enum(['true', 'false']).default('false').transform((v) => v === 'true');
const optional = z.string().optional().transform((v) => v || undefined);

const schema = z.object({
  PORT: z.coerce.number().int().default(3000),
  LOG_LEVEL: z.string().default('info'),
  DATABASE_URL: z.string().min(1),
  DATABASE_SSL: flag,
  DATABASE_POOL_MAX: z.coerce.number().int().min(2).default(10),
  REDIS_URL: z.string().min(1),
  JWT_SECRET: z.string().min(32, 'JWT_SECRET must be at least 32 characters'),
  PAYMENT_WEBHOOK_SECRET: z.string().min(1),
  EVAL_ENABLED: flag,
  ADMIN_EMAIL: optional,
  ADMIN_PASSWORD: optional,
  AI_BASE_URL: optional,
  AI_API_KEY: optional,
  AI_MODEL: optional,
  OFFER_TTL_SECONDS: z.coerce.number().positive().default(30),
  RIDER_OFFLINE_SECONDS: z.coerce.number().positive().default(60),
  IDLE_POLL_SECONDS: z.coerce.number().min(1).default(30),
  RATE_LIMIT_PER_MINUTE: z.coerce.number().int().default(3000),
  PING_LIMIT_PER_MINUTE: z.coerce.number().int().default(600),
  SUPPORT_LIMIT_PER_MINUTE: z.coerce.number().int().default(60),
});

export type Config = z.infer<typeof schema>;

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const parsed = schema.safeParse(env);
  if (!parsed.success) {
    throw new Error(`Invalid configuration:\n${z.prettifyError(parsed.error)}`);
  }
  return parsed.data;
}
