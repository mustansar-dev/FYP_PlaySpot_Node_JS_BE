import { createServer } from 'node:http';
import { loadConfig } from './config/env.js';
import { disconnectPrismaClient, getPrismaClient } from './database/prisma.js';
import { createApp } from './app.js';
import { SupabaseVenueStorage } from './modules/venues/storage.js';
import { createPaymentGateway } from './integrations/payments/provider.js';
import { LocalPaymentReceiptStorage, SupabasePaymentReceiptStorage } from './modules/payments/storage.js';
import { RealtimeHub } from './realtime/hub.js';
import { attachSocketServer } from './realtime/socket.js';
import { createMailer, describeMailError } from './integrations/email/mailer.js';
import { SupabaseObjectStorage } from './integrations/storage/supabaseObjectStorage.js';

async function main(): Promise<void> {
  const config = loadConfig();
  const prisma = getPrismaClient(config.DATABASE_URL);
  const gateway = createPaymentGateway({
    paymentProvider: config.PAYMENT_PROVIDER,
    nodeEnv: config.NODE_ENV,
    safepay: {
      environment: 'sandbox',
      ...(config.SAFEPAY_API_KEY ? { apiKey: config.SAFEPAY_API_KEY } : {}),
      ...(config.SAFEPAY_SECRET_KEY ? { secretKey: config.SAFEPAY_SECRET_KEY } : {}),
      ...(config.SAFEPAY_WEBHOOK_SECRET ? { webhookSecret: config.SAFEPAY_WEBHOOK_SECRET } : {}),
      ...(config.SAFEPAY_RETURN_URL ? { returnUrl: config.SAFEPAY_RETURN_URL } : {}),
      ...(config.SAFEPAY_CANCEL_URL ? { cancelUrl: config.SAFEPAY_CANCEL_URL } : {}),
    },
  });
  const realtime = new RealtimeHub();
  const supabaseConfigured = Boolean(config.SUPABASE_URL && config.SUPABASE_SERVICE_ROLE_KEY);
  const profilePhotoStorage = supabaseConfigured
    ? new SupabaseObjectStorage(config.SUPABASE_URL!, config.SUPABASE_SERVICE_ROLE_KEY!, config.SUPABASE_PROFILE_PHOTOS_BUCKET)
    : undefined;
  const chatAttachmentStorage = supabaseConfigured
    ? new SupabaseObjectStorage(config.SUPABASE_URL!, config.SUPABASE_SERVICE_ROLE_KEY!, config.SUPABASE_CHAT_ATTACHMENTS_BUCKET)
    : undefined;
  const mailer = createMailer({
    nodeEnv: config.NODE_ENV, host: config.SMTP_HOST, port: config.SMTP_PORT,
    secure: config.SMTP_SECURE ? config.SMTP_SECURE === 'true' : undefined,
    user: config.SMTP_USER, pass: config.SMTP_PASS, from: config.MAIL_FROM,
    resendApiKey: config.RESEND_API_KEY,
  });
  if (!mailer) console.warn('Email is not configured (SMTP_HOST, SMTP_USER, SMTP_PASS): password reset is unavailable until it is.');
  else if (mailer.mode === 'log' || mailer.mode === 'resend') console.info(mailer.notice);
  else {
    mailer.verify?.()
      .then(() => console.info(`${mailer.notice} Sign-in OK, password reset emails will be delivered.`))
      .catch(error => console.warn(`Email sign-in failed: ${describeMailError(error, config.SMTP_HOST)}`));
  }
  const app = createApp({
    apiPrefix: config.API_PREFIX,
    allowedOrigins: config.allowedOrigins,
    checkDatabase: async () => { await prisma.$queryRaw`SELECT 1`; },
    auth: {
      prisma,
      accessSecret: config.JWT_ACCESS_SECRET!,
      refreshSecret: config.JWT_REFRESH_SECRET!,
      mailer,
      ...(profilePhotoStorage ? { avatarStorage: profilePhotoStorage } : {}),
      refreshCookie: {
        sameSite: config.REFRESH_COOKIE_SAMESITE,
        secure: config.REFRESH_COOKIE_SECURE ? config.REFRESH_COOKIE_SECURE === 'true' : config.NODE_ENV === 'production',
      },
    },
    venues: {
      prisma,
      accessSecret: config.JWT_ACCESS_SECRET!,
      realtime,
      ...(config.SUPABASE_URL && config.SUPABASE_SERVICE_ROLE_KEY ? {
        storage: new SupabaseVenueStorage(config.SUPABASE_URL, config.SUPABASE_SERVICE_ROLE_KEY, config.SUPABASE_STORAGE_BUCKET),
      } : {}),
    },
    bookings: {
      prisma,
      accessSecret: config.JWT_ACCESS_SECRET!,
      realtime,
      onlineProvider: { provider: gateway.provider, environment: gateway.environment },
    },
    payments: {
      prisma,
      accessSecret: config.JWT_ACCESS_SECRET!,
      gateway,
      realtime,
      nodeEnv: config.NODE_ENV,
      ...(config.SUPABASE_URL && config.SUPABASE_SERVICE_ROLE_KEY ? {
        storage: new SupabasePaymentReceiptStorage(
          config.SUPABASE_URL, config.SUPABASE_SERVICE_ROLE_KEY, config.PAYMENT_RECEIPTS_BUCKET,
        ),
      } : config.NODE_ENV === 'development' ? {
        storage: new LocalPaymentReceiptStorage(config.PAYMENT_RECEIPTS_LOCAL_DIR),
      } : {}),
    },
    community: {
      prisma, accessSecret: config.JWT_ACCESS_SECRET!, realtime,
      onlineProvider: { provider: gateway.provider, environment: gateway.environment },
      ...(chatAttachmentStorage ? { attachmentStorage: chatAttachmentStorage } : {}),
    },
    analytics: { prisma, accessSecret: config.JWT_ACCESS_SECRET! },
    notifications: { prisma, accessSecret: config.JWT_ACCESS_SECRET!, realtime },
    maps: config.GEOAPIFY_API_KEY ? { geoapifyApiKey: config.GEOAPIFY_API_KEY } : {},
  });
  const server = createServer(app);
  const socketServer = attachSocketServer({ server, prisma, accessSecret: config.JWT_ACCESS_SECRET!, allowedOrigins: config.allowedOrigins, realtime });

  server.listen(config.PORT, () => {
    console.info(`PlaySpot API listening on port ${config.PORT} (${config.NODE_ENV})`);
  });

  const shutdown = (signal: string) => {
    console.info(`Received ${signal}; closing the HTTP server.`);
    socketServer.close(() => { void disconnectPrismaClient().finally(() => process.exit(0)); });
  };

  process.once('SIGINT', () => shutdown('SIGINT'));
  process.once('SIGTERM', () => shutdown('SIGTERM'));
}

main().catch(error => {
  const message = error instanceof Error ? error.message : 'Unknown startup error';
  console.error(`PlaySpot API startup failed: ${message}`);
  process.exitCode = 1;
});
