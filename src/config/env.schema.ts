import { z } from 'zod';

const envSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PORT: z.coerce.number().int().min(1).max(65535).default(3000),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).default('info'),
  INSTANCE_ID: z.string().default('local'),
  DATABASE_URL: z.string().url(),
  MV_REFRESH_DATABASE_URL: z.string().url(),
  DB_POOL_MAX: z.coerce.number().int().positive().default(20),
  CONSUMER_COUNT: z.coerce.number().int().min(1).max(4).default(2),
  RABBITMQ_URL: z.string().url(),
  RABBITMQ_MANAGEMENT_URL: z.string().url().default('http://localhost:15672'),
  RABBITMQ_USER: z.string().default('guest'),
  RABBITMQ_PASSWORD: z.string().default('guest'),
  RABBITMQ_METRICS_POLL_MS: z.coerce.number().int().positive().default(10_000),
  QUEUE_SUFFIX: z.string().regex(/^$|^\.[a-z0-9]+$/).default(''),
  REDIS_ENABLED: z.string().default('true').transform((v) => v.toLowerCase() === 'true'),
  REDIS_URL: z.string().url(),
  REDIS_CONNECT_TIMEOUT_MS: z.coerce.number().int().positive().default(500),
  EXCHANGE_RATES_FILE: z.string().default('./config/exchange-rates.yaml'),
  OTEL_EXPORTER_OTLP_ENDPOINT: z.string().optional().default(''),
});

export type AppEnv = z.infer<typeof envSchema>;

export function validateEnv(input: NodeJS.ProcessEnv): AppEnv {
  const parsed = envSchema.safeParse(input);
  if (!parsed.success) {
    throw new Error(`Invalid environment configuration:\n${z.prettifyError(parsed.error)}`);
  }
  return parsed.data;
}
