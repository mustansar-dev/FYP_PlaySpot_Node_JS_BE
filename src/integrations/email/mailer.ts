import nodemailer from 'nodemailer';

export interface MailMessage { to: string; subject: string; text: string; html?: string }

export interface Mailer {
  /** `smtp` sends real email; `log` prints the message to the server console (development and test only). */
  readonly mode: 'smtp' | 'log' | 'resend';
  /** Human-readable line describing how email is set up, for the startup log. */
  readonly notice?: string;
  /** SMTP host, used to explain delivery failures. */
  readonly host?: string;
  send(message: MailMessage): Promise<void>;
  /** Signs in to the SMTP server without sending anything. Resolves immediately in `log` mode. */
  verify?(): Promise<void>;
}

export interface MailerConfig {
  nodeEnv: 'development' | 'test' | 'production';
  host?: string | undefined;
  port?: number | undefined;
  secure?: boolean | undefined;
  user?: string | undefined;
  pass?: string | undefined;
  from?: string | undefined;
  resendApiKey?: string | undefined;
}

export const isGmailHost = (host: string | undefined): boolean => /(^|\.)(gmail|googlemail)\.com$/i.test(String(host || '').trim());

/** Explains an SMTP failure in plain words, with the fix for the most common Gmail mistakes. */
export function describeMailError(error: unknown, host?: string): string {
  const err = error as { code?: string; responseCode?: number; message?: string } | null;
  const code = err?.code || '';
  if (code === 'EAUTH' || err?.responseCode === 535 || err?.responseCode === 534) {
    return isGmailHost(host)
      ? 'Gmail rejected the sign-in. SMTP_USER must be the full Gmail address and SMTP_PASS must be a 16-letter App Password (Google Account > Security > 2-Step Verification > App passwords), not your normal Gmail password.'
      : 'The SMTP server rejected SMTP_USER / SMTP_PASS.';
  }
  if (code === 'ESOCKET' || code === 'ECONNECTION' || code === 'ETIMEDOUT' || code === 'EDNS') {
    return `Could not reach ${host || 'the SMTP server'}. Check SMTP_HOST, SMTP_PORT (465 with SMTP_SECURE=true, or 587 with SMTP_SECURE=false) and your internet connection.`;
  }
  return err?.message || 'Unknown email error.';
}

function logMailer(nodeEnv: MailerConfig['nodeEnv'], reason: string, log: (line: string) => void): Mailer {
  return {
    mode: 'log',
    notice: `Email: ${reason} Password reset codes will be printed in this console instead of being emailed.`,
    async send(message) {
      log(`[mail:${nodeEnv}] Not emailed (${reason})\nTo: ${message.to}\nSubject: ${message.subject}\n${message.text}`);
    },
    async verify() {},
  };
}

export function createMailer(config: MailerConfig, log: (line: string) => void = line => console.info(line)): Mailer | null {
  const resendApiKey = config.resendApiKey?.trim();
  const resendFrom = config.from?.trim();
  if (resendApiKey) {
    if (!resendFrom) {
      const reason = 'MAIL_FROM must be a verified sender address for the email API.';
      return config.nodeEnv === 'production' ? null : logMailer(config.nodeEnv, reason, log);
    }
    return {
      mode: 'resend',
      notice: 'Email: sending through the Resend HTTPS API.',
      async send(message) {
        const response = await fetch('https://api.resend.com/emails', {
          method: 'POST',
          headers: {
            Authorization: 'Bearer ' + resendApiKey,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            from: resendFrom,
            to: message.to,
            subject: message.subject,
            text: message.text,
            ...(message.html ? { html: message.html } : {}),
          }),
          signal: AbortSignal.timeout(15000),
        }).catch(() => {
          throw Object.assign(new Error('Could not reach the email API. Try again later.'), { code: 'ERESEND' });
        });
        if (!response.ok) {
          const detail = await response.text().catch(() => '');
          throw Object.assign(
            new Error('Email API rejected the message (' + response.status + ')' + (detail ? ': ' + detail.slice(0, 300) : '')),
            { code: 'ERESEND' },
          );
        }
      },
    };
  }
  const host = config.host?.trim();
  if (!host) {
    return config.nodeEnv === 'production' ? null : logMailer(config.nodeEnv, 'SMTP_HOST is not set.', log);
  }
  const gmail = isGmailHost(host);
  const user = config.user?.trim() || undefined;
  // Google shows App Passwords as four groups of letters ("abcd efgh ijkl mnop"); the spaces are not part of it.
  const pass = gmail ? config.pass?.replace(/\s+/g, '') || undefined : config.pass || undefined;
  if ((user && !pass) || (gmail && !(user && pass))) {
    const reason = gmail ? 'Gmail needs SMTP_USER (your Gmail address) and SMTP_PASS (an App Password).' : 'SMTP_USER is set but SMTP_PASS is empty.';
    return config.nodeEnv === 'production' ? null : logMailer(config.nodeEnv, reason, log);
  }
  const port = config.port ?? (gmail ? 465 : 587);
  const transport = nodemailer.createTransport({
    host, port,
    secure: config.secure ?? port === 465,
    ...(user ? { auth: { user, pass: pass ?? '' } } : {}),
  });
  const from = config.from?.trim() || (user && user.includes('@') ? `PlaySpot PK <${user}>` : 'PlaySpot PK <no-reply@playspot.local>');
  return {
    mode: 'smtp',
    host,
    notice: `Email: sending through ${host}:${port}${user ? ` as ${user}` : ''}.`,
    async send(message) { await transport.sendMail({ from, ...message }); },
    async verify() { await transport.verify(); },
  };
}
