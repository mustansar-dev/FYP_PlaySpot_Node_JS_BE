import { describe, expect, it, vi } from 'vitest';
import { createMailer, describeMailError, isGmailHost } from './mailer.js';

describe('createMailer', () => {
  it('prints emails to the console when SMTP is not configured in development', async () => {
    const log = vi.fn();
    const mailer = createMailer({ nodeEnv: 'development' }, log);
    expect(mailer?.mode).toBe('log');
    await mailer?.send({ to: 'a@example.com', subject: 'Code', text: '123456' });
    expect(log.mock.calls[0]?.[0]).toContain('123456');
  });

  it('refuses to run without email in production', () => {
    expect(createMailer({ nodeEnv: 'production' })).toBeNull();
  });

  it('keeps printing codes while the Gmail App Password has not been filled in yet', () => {
    const mailer = createMailer({ nodeEnv: 'development', host: 'smtp.gmail.com', port: 465, user: 'owner@gmail.com' });
    expect(mailer?.mode).toBe('log');
    expect(mailer?.notice).toMatch(/App Password/);
    expect(createMailer({ nodeEnv: 'production', host: 'smtp.gmail.com', user: 'owner@gmail.com' })).toBeNull();
  });

  it('uses SMTP once the Gmail address and App Password are present', () => {
    const mailer = createMailer({ nodeEnv: 'development', host: 'smtp.gmail.com', port: 465, secure: true, user: 'owner@gmail.com', pass: 'abcd efgh ijkl mnop' });
    expect(mailer?.mode).toBe('smtp');
    expect(mailer?.notice).toContain('smtp.gmail.com:465 as owner@gmail.com');
  });

  it('sends production email through the Resend HTTPS API', async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response(null, { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);
    try {
      const mailer = createMailer({
        nodeEnv: 'production', resendApiKey: 're_test_secret', from: 'PlaySpot <no-reply@example.com>',
      });
      expect(mailer?.mode).toBe('resend');
      await mailer?.send({ to: 'player@example.com', subject: 'Reset code', text: '123456' });
      expect(fetchMock).toHaveBeenCalledWith('https://api.resend.com/emails', expect.objectContaining({
        method: 'POST',
        headers: expect.objectContaining({ Authorization: 'Bearer re_test_secret' }),
        body: JSON.stringify({ from: 'PlaySpot <no-reply@example.com>', to: 'player@example.com', subject: 'Reset code', text: '123456' }),
      }));
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('allows an SMTP relay without a login, such as a local test inbox', () => {
    expect(createMailer({ nodeEnv: 'development', host: 'localhost', port: 1025 })?.mode).toBe('smtp');
  });
});

describe('describeMailError', () => {
  it('explains a rejected Gmail login', () => {
    expect(isGmailHost('smtp.gmail.com')).toBe(true);
    expect(describeMailError({ code: 'EAUTH', responseCode: 535 }, 'smtp.gmail.com')).toMatch(/App Password/);
  });

  it('explains a connection problem', () => {
    expect(describeMailError({ code: 'ETIMEDOUT' }, 'smtp.gmail.com')).toMatch(/SMTP_PORT/);
  });
});
