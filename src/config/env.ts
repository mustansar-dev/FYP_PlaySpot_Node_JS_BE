import 'dotenv/config';
import { z } from 'zod';

const optionalUrl = z.preprocess(
  value => value === '' ? undefined : value,
  z.string().url().optional(),
);
const optionalPostgresUrl = z.preprocess(
  value => value === '' ? undefined : value,
  z.string().url().refine(
    value => value.startsWith('postgresql://') || value.startsWith('postgres://'),
    'The connection URL must use PostgreSQL',
  ).optional(),
);

const envSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PORT: z.coerce.number().int().min(1).max(65535).default(4000),
  API_PREFIX: z.string().startsWith('/').default('/api/v1'),
  APP_ORIGINS: z.string().default('http://localhost:5173,http://127.0.0.1:5173,http://localhost:8081'),
  DATABASE_URL: z.string().url().refine(
    value => value.startsWith('postgresql://') || value.startsWith('postgres://'),
    'DATABASE_URL must be a PostgreSQL connection URL',
  ),
  MIGRATOR_DATABASE_URL: optionalPostgresUrl,
  SHADOW_DATABASE_URL: optionalPostgresUrl,
  JWT_ACCESS_SECRET: z.string().optional(),
  JWT_REFRESH_SECRET: z.string().optional(),
  SUPABASE_URL: optionalUrl,
  SUPABASE_SERVICE_ROLE_KEY: z.string().optional(),
  SUPABASE_STORAGE_BUCKET: z.string().default('venue-media'),
  SUPABASE_PROFILE_PHOTOS_BUCKET: z.string().trim().min(1).max(100).default('profile-photos'),
  SUPABASE_CHAT_ATTACHMENTS_BUCKET: z.string().trim().min(1).max(100).default('chat-attachments'),
  GEOAPIFY_API_KEY: z.string().optional(),
  SAFEPAY_ENV: z.enum(['sandbox', 'production']).default('sandbox'),
  PAYMENT_PROVIDER: z.enum(['safepay', 'development_mock']).default('safepay'),
  PAYMENT_RECEIPTS_BUCKET: z.string().trim().min(1).max(100).default('receipts'),
  PAYMENT_RECEIPTS_LOCAL_DIR: z.string().trim().min(1).default('./.data/payment-receipts'),
  SAFEPAY_SECRET_KEY: z.string().optional(),
  SAFEPAY_API_KEY: z.string().optional(),
  SAFEPAY_WEBHOOK_SECRET: z.string().optional(),
  SAFEPAY_RETURN_URL: optionalUrl,
  SAFEPAY_CANCEL_URL: optionalUrl,
  // Password-reset email. Any SMTP provider works (Gmail app password, Brevo, Resend, Mailtrap, ...).
  // Without SMTP_HOST, development and test print reset emails to the server console instead.
  RESEND_API_KEY: z.preprocess(value => value === '' ? undefined : value, z.string().trim().min(1).optional()),
  SMTP_HOST: z.preprocess(value => value === '' ? undefined : value, z.string().trim().min(1).optional()),
  SMTP_PORT: z.preprocess(value => value === '' ? undefined : value, z.coerce.number().int().min(1).max(65535).optional()),
  SMTP_SECURE: z.preprocess(value => value === '' ? undefined : value, z.enum(['true', 'false']).optional()),
  SMTP_USER: z.preprocess(value => value === '' ? undefined : value, z.string().optional()),
  SMTP_PASS: z.preprocess(value => value === '' ? undefined : value, z.string().optional()),
  MAIL_FROM: z.preprocess(value => value === '' ? undefined : value, z.string().trim().min(3).optional()),
  // Web sessions keep the rotating refresh token in an HttpOnly cookie.
  REFRESH_COOKIE_SAMESITE: z.preprocess(
    value => value === '' ? undefined : value,
    z.enum(['lax', 'strict', 'none']).optional(),
  ),
  REFRESH_COOKIE_SECURE: z.preprocess(value => value === '' ? undefined : value, z.enum(['true', 'false']).optional()),
});

export type AppConfig = Omit<z.infer<typeof envSchema>, 'REFRESH_COOKIE_SAMESITE'> & {
  allowedOrigins: string[];
  REFRESH_COOKIE_SAMESITE: 'lax' | 'strict' | 'none';
};

export function loadConfig(source: NodeJS.ProcessEnv = process.env): AppConfig {
  const result = envSchema.safeParse(source);
  if (!result.success) {
    const fields = result.error.issues.map(issue => issue.path.join('.') || 'environment');
    throw new Error(`Invalid environment configuration: ${[...new Set(fields)].join(', ')}`);
  }

  const allowedOrigins = result.data.APP_ORIGINS.split(',')
    .map(origin => origin.trim())
    .filter(Boolean);

  if (result.data.NODE_ENV !== 'test') {
    const missing = (['JWT_ACCESS_SECRET', 'JWT_REFRESH_SECRET'] as const).filter(key =>
      !result.data[key] || result.data[key]!.length < 32,
    );
    if (missing.length) throw new Error(`Invalid environment configuration: ${missing.join(', ')} must each contain at least 32 characters`);
  }

  if (result.data.SAFEPAY_ENV !== 'sandbox') {
    throw new Error('Invalid environment configuration: SAFEPAY_ENV must be sandbox; live transactions are disabled.');
  }
  if (result.data.NODE_ENV === 'production' && result.data.PAYMENT_PROVIDER === 'development_mock') {
    throw new Error('Invalid environment configuration: PAYMENT_PROVIDER=development_mock is not allowed in production.');
  }

  const refreshCookieSameSite = result.data.REFRESH_COOKIE_SAMESITE
    ?? (result.data.NODE_ENV === 'production' ? 'none' : 'lax');
  if (refreshCookieSameSite === 'none' && result.data.REFRESH_COOKIE_SECURE === 'false') {
    throw new Error('Invalid environment configuration: REFRESH_COOKIE_SAMESITE=none requires a secure cookie.');
  }

  if (result.data.MIGRATOR_DATABASE_URL && result.data.DATABASE_URL === result.data.MIGRATOR_DATABASE_URL) {
    throw new Error('Invalid environment configuration: DATABASE_URL and MIGRATOR_DATABASE_URL must use separate database roles.');
  }

  return { ...result.data, REFRESH_COOKIE_SAMESITE: refreshCookieSameSite, allowedOrigins };
}
