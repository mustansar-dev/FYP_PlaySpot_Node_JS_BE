import express from 'express';
import bcrypt from 'bcryptjs';
import request from 'supertest';
import { describe, expect, it, vi } from 'vitest';
import { errorHandler } from '../../middleware/errorHandler.js';
import { createAccessToken, createRefreshToken, hashRefreshToken } from './tokens.js';
import { createAuthRouter, REFRESH_COOKIE } from './router.js';
import type { PrismaClient } from '../../generated/prisma/client.js';
import type { Mailer, MailMessage } from '../../integrations/email/mailer.js';

const accessSecret = 'test-access-secret-that-is-long-enough';
const refreshSecret = 'test-refresh-secret-that-is-long-enough';
const userId = '11111111-1111-4111-8111-111111111111';

function setup(options: { mailer?: Mailer | null } = {}) {
  const user = {
    id: userId, role: 'PLAYER', name: 'A Player', email: 'player@example.com', phone: '03001234567',
    status: 'ACTIVE', preferredSports: [], vendorProfile: null, avatarUpdatedAt: null, themePreference: 'LIGHT',
  };
  const resetCodes: Array<{ id: string; userId: string; codeHash: string; attempts: number; usedAt: Date | null; expiresAt: Date; createdAt: Date }> = [];
  const prisma = {
    $transaction: vi.fn(async (input: unknown) => Array.isArray(input) ? Promise.all(input) : (input as (tx: unknown) => Promise<unknown>)(prisma)),
    user: {
      findFirst: vi.fn(async () => ({ ...user, passwordHash: await bcrypt.hash('secure-pass-123', 4) })),
      findUnique: vi.fn(async () => user), update: vi.fn(async () => user),
    },
    refreshToken: {
      create: vi.fn(async () => ({ id: 'token-new' })), findUnique: vi.fn(), updateMany: vi.fn(async () => ({ count: 1 })),
    },
    passwordResetCode: {
      findMany: vi.fn(async () => []),
      findFirst: vi.fn(async () => resetCodes.filter(code => !code.usedAt).at(-1) ?? null),
      create: vi.fn(async ({ data }: { data: { userId: string; codeHash: string; expiresAt: Date } }) => {
        const record = { id: `code-${resetCodes.length + 1}`, attempts: 0, usedAt: null, createdAt: new Date(), ...data };
        resetCodes.push(record);
        return record;
      }),
      update: vi.fn(async ({ where, data }: { where: { id: string }; data: { attempts: { increment: number } } }) => {
        const record = resetCodes.find(code => code.id === where.id)!;
        record.attempts += data.attempts.increment;
        return record;
      }),
      deleteMany: vi.fn(async () => {
        const before = resetCodes.length;
        for (let index = resetCodes.length - 1; index >= 0; index -= 1) if (!resetCodes[index]!.usedAt) resetCodes.splice(index, 1);
        return { count: before - resetCodes.length };
      }),
      updateMany: vi.fn(async ({ where, data }: { where: { id?: string }; data: { usedAt: Date } }) => {
        const targets = resetCodes.filter(code => !code.usedAt && (!where.id || code.id === where.id));
        targets.forEach(code => { code.usedAt = data.usedAt; });
        return { count: targets.length };
      }),
    },
  } as unknown as PrismaClient;
  const sent: MailMessage[] = [];
  const mailer: Mailer | null = options.mailer === undefined
    ? { mode: 'log', send: vi.fn(async (message: MailMessage) => { sent.push(message); }) }
    : options.mailer;
  const app = express();
  app.use(express.json());
  app.use('/api/v1', createAuthRouter({
    prisma, accessSecret, refreshSecret, mailer,
    refreshCookie: { path: '/api/v1/auth', secure: false, sameSite: 'lax' },
  }));
  app.use(errorHandler);
  return { app, prisma, sent, resetCodes };
}

function refreshCookie(response: request.Response): string | undefined {
  const cookies = response.headers['set-cookie'] as unknown as string[] | undefined;
  return cookies?.find(cookie => cookie.startsWith(`${REFRESH_COOKIE}=`));
}

describe('web sessions', () => {
  it('keeps the web refresh token in an HttpOnly cookie instead of the response body', async () => {
    const { app } = setup();
    const response = await request(app).post('/api/v1/auth/login').set('X-PlaySpot-Client', 'web')
      .send({ identifier: 'player@example.com', password: 'secure-pass-123', remember: true });
    expect(response.status).toBe(200);
    expect(response.body.data.accessToken).toBeTruthy();
    expect(response.body.data).not.toHaveProperty('refreshToken');
    const cookie = refreshCookie(response)!;
    expect(cookie).toContain('HttpOnly');
    expect(cookie).toContain('Path=/api/v1/auth');
    expect(cookie).toContain('SameSite=Lax');
    expect(cookie).toMatch(/Max-Age=2592000/);
  });

  it('uses a browser-session cookie when "keep me signed in" is off', async () => {
    const { app, prisma } = setup();
    const response = await request(app).post('/api/v1/auth/login').set('X-PlaySpot-Client', 'web')
      .send({ identifier: 'player@example.com', password: 'secure-pass-123', remember: false });
    expect(response.status).toBe(200);
    expect(refreshCookie(response)).not.toMatch(/Max-Age|Expires/);
    expect(prisma.refreshToken.create).toHaveBeenCalledWith({ data: expect.objectContaining({ persistent: false }) });
  });

  it('still returns the refresh token in the body for the mobile app', async () => {
    const { app } = setup();
    const response = await request(app).post('/api/v1/auth/login').send({ identifier: 'player@example.com', password: 'secure-pass-123' });
    expect(response.status).toBe(200);
    expect(response.body.data.refreshToken).toBeTruthy();
    expect(refreshCookie(response)).toBeUndefined();
  });

  it('rotates the cookie on refresh and ignores the cookie without the web client header', async () => {
    const { app, prisma } = setup();
    const raw = createRefreshToken();
    vi.mocked(prisma.refreshToken.findUnique).mockResolvedValue({
      id: 'token-1', userId, tokenHash: hashRefreshToken(raw, refreshSecret), persistent: true,
      revokedAt: null, replacedById: null, expiresAt: new Date(Date.now() + 60_000),
    } as never);
    const withoutHeader = await request(app).post('/api/v1/auth/refresh').set('Cookie', `${REFRESH_COOKIE}=${raw}`).send({});
    expect(withoutHeader.status).toBe(401);

    const response = await request(app).post('/api/v1/auth/refresh').set('X-PlaySpot-Client', 'web').set('Cookie', `${REFRESH_COOKIE}=${raw}`).send({});
    expect(response.status).toBe(200);
    expect(response.body.data.accessToken).toBeTruthy();
    expect(response.body.data).not.toHaveProperty('refreshToken');
    expect(refreshCookie(response)).toBeTruthy();
    expect(prisma.refreshToken.updateMany).toHaveBeenCalledWith(expect.objectContaining({ where: expect.objectContaining({ id: 'token-1', revokedAt: null }) }));
  });

  it('lets a second tab reuse a token rotated a moment ago without signing everyone out', async () => {
    const { app, prisma } = setup();
    const raw = createRefreshToken();
    vi.mocked(prisma.refreshToken.findUnique).mockResolvedValue({
      id: 'token-1', userId, tokenHash: hashRefreshToken(raw, refreshSecret), persistent: true,
      revokedAt: new Date(Date.now() - 5_000), replacedById: 'token-2', expiresAt: new Date(Date.now() + 60_000),
    } as never);
    const response = await request(app).post('/api/v1/auth/refresh').set('X-PlaySpot-Client', 'web').set('Cookie', `${REFRESH_COOKIE}=${raw}`).send({});
    expect(response.status).toBe(200);
    expect(prisma.refreshToken.updateMany).not.toHaveBeenCalled();
  });

  it('treats an old rotated token as theft and revokes every session', async () => {
    const { app, prisma } = setup();
    const raw = createRefreshToken();
    vi.mocked(prisma.refreshToken.findUnique).mockResolvedValue({
      id: 'token-1', userId, tokenHash: hashRefreshToken(raw, refreshSecret), persistent: true,
      revokedAt: new Date(Date.now() - 10 * 60_000), replacedById: 'token-2', expiresAt: new Date(Date.now() + 60_000),
    } as never);
    const response = await request(app).post('/api/v1/auth/refresh').send({ refreshToken: raw });
    expect(response.status).toBe(401);
    expect(prisma.refreshToken.updateMany).toHaveBeenCalledWith({ where: { userId, revokedAt: null }, data: { revokedAt: expect.any(Date) } });
  });

  it('signs out only this browser and clears its cookie', async () => {
    const { app, prisma } = setup();
    const raw = createRefreshToken();
    const response = await request(app).post('/api/v1/auth/logout')
      .set('Authorization', `Bearer ${createAccessToken(userId, 'PLAYER', accessSecret)}`)
      .set('X-PlaySpot-Client', 'web').set('Cookie', `${REFRESH_COOKIE}=${raw}`).send({});
    expect(response.status).toBe(200);
    expect(prisma.refreshToken.updateMany).toHaveBeenCalledWith({
      where: { userId, tokenHash: hashRefreshToken(raw, refreshSecret), revokedAt: null }, data: { revokedAt: expect.any(Date) },
    });
    expect(refreshCookie(response)).toMatch(/Expires=Thu, 01 Jan 1970/);
  });
});

describe('password reset', () => {
  it('answers the same way for unknown emails and does not send anything', async () => {
    const { app, prisma, sent } = setup();
    vi.mocked(prisma.user.findUnique).mockResolvedValueOnce(null);
    const response = await request(app).post('/api/v1/auth/password/forgot').send({ email: 'nobody@example.com' });
    expect(response.status).toBe(200);
    expect(response.body.data.sent).toBe(true);
    expect(sent).toHaveLength(0);
  });

  it('refuses reset requests when email is not configured', async () => {
    const { app } = setup({ mailer: null });
    const response = await request(app).post('/api/v1/auth/password/forgot').send({ email: 'player@example.com' });
    expect(response.status).toBe(503);
    expect(response.body.error.code).toBe('EMAIL_NOT_CONFIGURED');
  });

  it('reports a delivery failure and throws away the code that never arrived', async () => {
    const error = Object.assign(new Error('Invalid login'), { code: 'EAUTH', responseCode: 535 });
    const failing: Mailer = { mode: 'smtp', host: 'smtp.gmail.com', send: vi.fn(async () => { throw error; }) };
    const { app, resetCodes } = setup({ mailer: failing });
    const logged = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const response = await request(app).post('/api/v1/auth/password/forgot').send({ email: 'player@example.com' });
    expect(response.status).toBe(503);
    expect(response.body.error.code).toBe('EMAIL_SEND_FAILED');
    expect(resetCodes.filter(code => !code.usedAt)).toHaveLength(0);
    expect(String(logged.mock.calls[0]?.[0])).toMatch(/App Password/);
    logged.mockRestore();
  });

  it('emails a 6-digit code, rejects a wrong code, then resets the password and signs out every device', async () => {
    const { app, prisma, sent, resetCodes } = setup();
    const forgot = await request(app).post('/api/v1/auth/password/forgot').send({ email: 'Player@Example.com' });
    expect(forgot.status).toBe(200);
    expect(sent).toHaveLength(1);
    const code = /(\d{6})/.exec(sent[0]!.subject)![1]!;
    expect(sent[0]!.text).toContain(code);
    expect(resetCodes[0]!.codeHash).not.toContain(code);

    const wrong = await request(app).post('/api/v1/auth/password/reset').send({
      email: 'player@example.com', code: code === '000000' ? '111111' : '000000', password: 'new-secure-pass', confirmPassword: 'new-secure-pass',
    });
    expect(wrong.status).toBe(400);
    expect(wrong.body.error.code).toBe('INVALID_RESET_CODE');
    expect(resetCodes[0]!.attempts).toBe(1);

    const ok = await request(app).post('/api/v1/auth/password/reset').send({
      email: 'player@example.com', code, password: 'new-secure-pass', confirmPassword: 'new-secure-pass',
    });
    expect(ok.status).toBe(200);
    expect(prisma.user.update).toHaveBeenCalledWith({ where: { id: userId }, data: { passwordHash: expect.any(String) } });
    expect(prisma.refreshToken.updateMany).toHaveBeenCalledWith({ where: { userId, revokedAt: null }, data: { revokedAt: expect.any(Date) } });

    const reused = await request(app).post('/api/v1/auth/password/reset').send({
      email: 'player@example.com', code, password: 'another-pass-1', confirmPassword: 'another-pass-1',
    });
    expect(reused.status).toBe(400);
  });

  it('locks a code after five wrong attempts', async () => {
    const { app, sent, resetCodes } = setup();
    await request(app).post('/api/v1/auth/password/forgot').send({ email: 'player@example.com' });
    const code = /(\d{6})/.exec(sent[0]!.subject)![1]!;
    resetCodes[0]!.attempts = 5;
    const response = await request(app).post('/api/v1/auth/password/reset').send({
      email: 'player@example.com', code, password: 'new-secure-pass', confirmPassword: 'new-secure-pass',
    });
    expect(response.status).toBe(400);
  });
});
