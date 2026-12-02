/**
 * Sends one test email with the SMTP settings in .env.
 *   npm run mail:test                  -> sends to SMTP_USER (your own inbox)
 *   npm run mail:test -- you@example.com
 */
import 'dotenv/config';
import { createMailer, describeMailError } from '../src/integrations/email/mailer.js';

const env = process.env;
const blank = (value: string | undefined) => (value && value.trim() ? value : undefined);
const port = blank(env.SMTP_PORT) ? Number(env.SMTP_PORT) : undefined;
const secure = blank(env.SMTP_SECURE) ? env.SMTP_SECURE === 'true' : undefined;
const mailer = createMailer({
  nodeEnv: 'production', host: blank(env.SMTP_HOST), port, secure,
  user: blank(env.SMTP_USER), pass: blank(env.SMTP_PASS), from: blank(env.MAIL_FROM),
});
if (!mailer) {
  console.error('Email is not configured yet. Fill in SMTP_HOST, SMTP_USER and SMTP_PASS in .env, then run this again.');
  process.exit(1);
}
const to = process.argv[2] || blank(env.SMTP_USER);
if (!to) { console.error('Give an address: npm run mail:test -- you@example.com'); process.exit(1); }
try {
  await mailer.verify?.();
  console.info(`${mailer.notice} Sign-in OK.`);
  await mailer.send({
    to,
    subject: 'PlaySpot PK test email',
    text: 'If you can read this, PlaySpot PK can send password reset codes.\n\n- PlaySpot PK',
    html: '<div style="font-family:Arial,sans-serif;color:#14251c"><h2 style="color:#16803c">It works</h2><p>If you can read this, PlaySpot PK can send password reset codes.</p><p style="color:#5b6b62">PlaySpot PK</p></div>',
  });
  console.info(`Test email sent to ${to}. Check the inbox (and Spam the first time).`);
} catch (error) {
  console.error(`Email failed: ${describeMailError(error, env.SMTP_HOST)}`);
  process.exit(1);
}
