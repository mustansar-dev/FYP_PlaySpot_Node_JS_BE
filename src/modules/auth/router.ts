import { createHmac, randomInt, randomUUID, timingSafeEqual } from 'node:crypto';
import { Router, type Request, type Response } from 'express';
import bcrypt from 'bcryptjs';
import { rateLimit } from 'express-rate-limit';
import type {
  Prisma,
  PrismaClient,
  UserRole,
} from '../../generated/prisma/client.js';
import { apiError, apiSuccess } from '../../common/apiResponse.js';
import { HttpError } from '../../common/httpError.js';
import { requireAuth, requireRole } from '../../middleware/auth.js';
import {
  hashRefreshToken,
  createAccessToken,
  createRefreshToken,
  REFRESH_TTL_MS,
} from './tokens.js';
import {
  avatarUploadSchema,
  loginSchema,
  logoutSchema,
  optionalRefreshSchema,
  passwordForgotSchema,
  passwordResetSchema,
  playerRegistrationSchema,
  updateUserSchema,
  updateVendorSchema,
  vendorRegistrationSchema,
} from './schemas.js';
import {
  describeMailError,
  type Mailer,
} from '../../integrations/email/mailer.js';
import type { ObjectStorage } from '../../integrations/storage/supabaseObjectStorage.js';

export interface RefreshCookieOptions {
  path: string;
  secure: boolean;
  sameSite: 'lax' | 'strict' | 'none';
}

interface AuthRouterOptions {
  prisma: PrismaClient;
  accessSecret: string;
  refreshSecret: string;
  /** Sends password-reset codes. `null` means email is not configured, so reset requests are refused. */
  mailer?: Mailer | null;
  refreshCookie?: RefreshCookieOptions;
  avatarStorage?: ObjectStorage;
}

export const REFRESH_COOKIE = 'playspot_refresh';
/** A refresh token that was rotated moments ago may be presented again by another browser tab. */
const ROTATION_GRACE_MS = 30_000;
const RESET_CODE_TTL_MS = 15 * 60 * 1000;
const RESET_MAX_ATTEMPTS = 5;
const RESET_RESEND_MS = 60_000;
const RESET_MAX_PER_HOUR = 5;

/** Browsers identify themselves so their refresh token lives in an HttpOnly cookie instead of JavaScript. */
function isWebClient(request: Request): boolean {
  return request.get('x-playspot-client')?.toLowerCase() === 'web';
}

function readCookie(request: Request, name: string): string | undefined {
  const header = request.headers.cookie;
  if (!header) return undefined;
  for (const part of header.split(';')) {
    const index = part.indexOf('=');
    if (index < 0) continue;
    if (part.slice(0, index).trim() !== name) continue;
    try {
      return decodeURIComponent(part.slice(index + 1).trim());
    } catch {
      return undefined;
    }
  }
  return undefined;
}
const safeUserSelect = {
  id: true,
  role: true,
  name: true,
  email: true,
  phone: true,
  status: true,
  themePreference: true,
  avatarUpdatedAt: true,
  preferredSports: {
    select: { sport: { select: { code: true, name: true } } },
  },
  vendorProfile: {
    select: {
      id: true,
      businessName: true,
      contactPhone: true,
      verificationStatus: true,
      createdAt: true,
    },
  },
} as const;

const MAX_AVATAR_BYTES = 512 * 1024;
const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

/** Public user DTO: adds an API-relative, cache-busting profile photo path. */
export function userDto<T extends { id: string; avatarUpdatedAt: Date | null }>(
  user: T,
) {
  return {
    ...user,
    avatarPath: user.avatarUpdatedAt
      ? `/users/${user.id}/avatar?v=${user.avatarUpdatedAt.getTime()}`
      : null,
  };
}

function avatarMatchesType(buffer: Buffer, mimeType: string): boolean {
  if (mimeType === 'image/jpeg')
    return (
      buffer.length >= 3 &&
      buffer[0] === 0xff &&
      buffer[1] === 0xd8 &&
      buffer[2] === 0xff
    );
  if (mimeType === 'image/png')
    return buffer
      .subarray(0, 8)
      .equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
  return (
    buffer.subarray(0, 4).toString('ascii') === 'RIFF' &&
    buffer.subarray(8, 12).toString('ascii') === 'WEBP'
  );
}

function escapeHtml(value: string): string {
  return value.replace(
    /[&<>"']/g,
    character =>
      ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[
        character
      ]!),
  );
}

function invalid(
  response: Response,
  issues: { path: PropertyKey[]; message: string }[],
) {
  response.status(400).json(
    apiError(
      'VALIDATION_ERROR',
      'The request is invalid.',
      issues.map(issue => ({
        field: issue.path.join('.'),
        message: issue.message,
      })),
    ),
  );
}

export function createAuthRouter({
  prisma,
  accessSecret,
  refreshSecret,
  mailer = null,
  refreshCookie,
  avatarStorage,
}: AuthRouterOptions): Router {
  const router = Router();
  const authenticate = requireAuth(prisma, accessSecret);
  const authLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    limit: 20,
    standardHeaders: 'draft-8',
    legacyHeaders: false,
  });
  // Every open tab refreshes on load and every 15 minutes, so refresh gets its own, roomier budget.
  const refreshLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    limit: 300,
    standardHeaders: 'draft-8',
    legacyHeaders: false,
  });
  const passwordLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    limit: 10,
    standardHeaders: 'draft-8',
    legacyHeaders: false,
  });
  const cookieOptions: RefreshCookieOptions = refreshCookie ?? {
    path: '/',
    secure: false,
    sameSite: 'lax',
  };

  function setRefreshCookie(
    response: Response,
    token: string,
    persistent: boolean,
  ) {
    response.cookie(REFRESH_COOKIE, token, {
      httpOnly: true,
      secure: cookieOptions.secure,
      sameSite: cookieOptions.sameSite,
      path: cookieOptions.path,
      ...(persistent ? { maxAge: REFRESH_TTL_MS } : {}),
    });
  }

  function clearRefreshCookie(response: Response) {
    response.clearCookie(REFRESH_COOKIE, {
      httpOnly: true,
      secure: cookieOptions.secure,
      sameSite: cookieOptions.sameSite,
      path: cookieOptions.path,
    });
  }

  /** Mobile clients get the refresh token in the body; web clients get it as an HttpOnly cookie. */
  async function issueSession(
    request: Request,
    response: Response,
    userId: string,
    role: UserRole,
    remember = true,
  ) {
    const rawRefresh = createRefreshToken();
    const expiresAt = new Date(Date.now() + REFRESH_TTL_MS);
    const web = isWebClient(request);
    const persistent = web ? remember : true;
    await prisma.refreshToken.create({
      data: {
        userId,
        tokenHash: hashRefreshToken(rawRefresh, refreshSecret),
        expiresAt,
        persistent,
      },
    });
    const accessToken = createAccessToken(userId, role, accessSecret);
    if (web) {
      setRefreshCookie(response, rawRefresh, persistent);
      return {
        accessToken,
        tokenType: 'Bearer',
        sessionPersistent: persistent,
      };
    }
    return { accessToken, refreshToken: rawRefresh, tokenType: 'Bearer' };
  }

  function resetCodeHash(userId: string, code: string): string {
    return createHmac('sha256', refreshSecret)
      .update(`password-reset:${userId}:${code}`)
      .digest('hex');
  }

  async function resolvePreferredSports(
    tx: Prisma.TransactionClient,
    values: string[],
  ) {
    if (!values.length) return [];
    const normalized = [
      ...new Set(values.map(value => value.trim().toLowerCase())),
    ];
    const found = await tx.sport.findMany({
      where: {
        isActive: true,
        OR: normalized.flatMap(value => [
          { code: value },
          { name: { equals: value, mode: 'insensitive' as const } },
        ]),
      },
      select: { id: true },
    });
    if (!found.length) {
      const hasCatalog = await tx.sport.findFirst({
        where: { isActive: true },
        select: { id: true },
      });
      if (!hasCatalog) {
        throw new HttpError(
          503,
          'SPORT_CATALOG_NOT_SEEDED',
          'Sports are not initialized in this database. Run `npm run setup` in the backend project, then retry registration.',
        );
      }
    }
    if (found.length !== normalized.length) {
      throw new HttpError(
        400,
        'INVALID_SPORT',
        'One or more selected sports are not in the active sports catalog.',
      );
    }
    return found;
  }

  router.post(
    '/auth/register/player',
    authLimiter,
    async (request, response, next) => {
      const parsed = playerRegistrationSchema.safeParse(request.body);
      if (!parsed.success) {
        invalid(response, parsed.error.issues);
        return;
      }
      try {
        const input = parsed.data;
        const passwordHash = await bcrypt.hash(input.password, 12);
        const user = await prisma.$transaction(async tx => {
          const sportRecords = await resolvePreferredSports(
            tx,
            input.preferredSports,
          );
          return tx.user.create({
            data: {
              role: 'PLAYER',
              name: input.name,
              email: input.email,
              phone: input.phone || null,
              passwordHash,
              preferredSports: {
                create: sportRecords.map(sport => ({ sportId: sport.id })),
              },
            },
            select: safeUserSelect,
          });
        });
        const session = await issueSession(
          request,
          response,
          user.id,
          user.role,
          input.remember ?? true,
        );
        response
          .status(201)
          .json(apiSuccess({ user: userDto(user), ...session }));
      } catch (error) {
        next(error);
      }
    },
  );

  router.post(
    '/auth/register/vendor',
    authLimiter,
    async (request, response, next) => {
      const parsed = vendorRegistrationSchema.safeParse(request.body);
      if (!parsed.success) {
        invalid(response, parsed.error.issues);
        return;
      }
      try {
        const input = parsed.data;
        const passwordHash = await bcrypt.hash(input.password, 12);
        const user = await prisma.user.create({
          data: {
            role: 'VENDOR',
            name: input.name,
            email: input.email,
            phone: input.phone || null,
            passwordHash,
            vendorProfile: {
              create: {
                businessName: input.businessName,
                contactPhone: input.contactPhone || input.phone || '',
              },
            },
          },
          select: safeUserSelect,
        });
        const session = await issueSession(
          request,
          response,
          user.id,
          user.role,
          input.remember ?? true,
        );
        response
          .status(201)
          .json(apiSuccess({ user: userDto(user), ...session }));
      } catch (error) {
        next(error);
      }
    },
  );

  router.post('/auth/login', authLimiter, async (request, response, next) => {
    const parsed = loginSchema.safeParse(request.body);
    if (!parsed.success) {
      invalid(response, parsed.error.issues);
      return;
    }
    try {
      const identifier = parsed.data.identifier ?? parsed.data.email!;
      const user = await prisma.user.findFirst({
        where: identifier.includes('@')
          ? { email: identifier.toLowerCase() }
          : { phone: identifier },
        select: { ...safeUserSelect, passwordHash: true },
      });
      if (
        !user ||
        user.status !== 'ACTIVE' ||
        !(await bcrypt.compare(parsed.data.password, user.passwordHash))
      ) {
        response
          .status(401)
          .json(
            apiError(
              'INVALID_CREDENTIALS',
              'The identifier or password is incorrect.',
            ),
          );
        return;
      }
      const { passwordHash: _passwordHash, ...publicUser } = user;
      void _passwordHash;
      response
        .status(200)
        .json(
          apiSuccess({
            user: userDto(publicUser),
            ...(await issueSession(
              request,
              response,
              user.id,
              user.role,
              parsed.data.remember ?? true,
            )),
          }),
        );
    } catch (error) {
      next(error);
    }
  });

  router.post(
    '/auth/refresh',
    refreshLimiter,
    async (request, response, next) => {
      const parsed = optionalRefreshSchema.safeParse(request.body ?? {});
      if (!parsed.success) {
        invalid(response, parsed.error.issues);
        return;
      }
      const web = isWebClient(request);
      // The cookie is only honoured with the custom client header, which a cross-site form cannot send.
      const presented =
        parsed.data.refreshToken ??
        (web ? readCookie(request, REFRESH_COOKIE) : undefined);
      const reject = (message: string) => {
        if (web) clearRefreshCookie(response);
        response.status(401).json(apiError('INVALID_REFRESH_TOKEN', message));
      };
      if (!presented) {
        reject(web ? 'You are signed out.' : 'The refresh token is required.');
        return;
      }
      try {
        const tokenHash = hashRefreshToken(presented, refreshSecret);
        const existing = await prisma.refreshToken.findUnique({
          where: { tokenHash },
        });
        const now = new Date();
        if (!existing) {
          reject('The refresh token is invalid.');
          return;
        }
        // Another tab may have rotated this token a moment ago; allow it to branch once within the grace window.
        const inGrace = Boolean(
          existing.revokedAt &&
            existing.replacedById &&
            now.getTime() - existing.revokedAt.getTime() <= ROTATION_GRACE_MS,
        );
        if ((existing.revokedAt && !inGrace) || existing.expiresAt <= now) {
          if (existing.revokedAt && !inGrace)
            await prisma.refreshToken.updateMany({
              where: { userId: existing.userId, revokedAt: null },
              data: { revokedAt: now },
            });
          reject('The refresh token is expired or revoked.');
          return;
        }
        const user = await prisma.user.findUnique({
          where: { id: existing.userId },
          select: { id: true, role: true, status: true },
        });
        if (!user || user.status !== 'ACTIVE') {
          reject('The account is unavailable.');
          return;
        }
        const replacement = createRefreshToken();
        await prisma.$transaction(async tx => {
          const created = await tx.refreshToken.create({
            data: {
              userId: user.id,
              tokenHash: hashRefreshToken(replacement, refreshSecret),
              expiresAt: new Date(Date.now() + REFRESH_TTL_MS),
              persistent: existing.persistent ?? true,
            },
          });
          if (inGrace) return;
          const updated = await tx.refreshToken.updateMany({
            where: { id: existing.id, revokedAt: null, expiresAt: { gt: now } },
            data: { revokedAt: now, replacedById: created.id },
          });
          if (updated.count !== 1)
            throw new HttpError(
              401,
              'INVALID_REFRESH_TOKEN',
              'The refresh token has already been used.',
            );
        });
        const accessToken = createAccessToken(user.id, user.role, accessSecret);
        if (web) {
          const persistent = existing.persistent ?? true;
          setRefreshCookie(response, replacement, persistent);
          response
            .status(200)
            .json(
              apiSuccess({
                accessToken,
                tokenType: 'Bearer',
                sessionPersistent: persistent,
              }),
            );
          return;
        }
        response
          .status(200)
          .json(
            apiSuccess({
              accessToken,
              refreshToken: replacement,
              tokenType: 'Bearer',
            }),
          );
      } catch (error) {
        if (
          error instanceof HttpError &&
          error.code === 'INVALID_REFRESH_TOKEN'
        ) {
          reject(error.message);
          return;
        }
        next(error);
      }
    },
  );

  router.post('/auth/logout', authenticate, async (request, response, next) => {
    const parsed = logoutSchema.safeParse(request.body ?? {});
    if (!parsed.success) {
      invalid(response, parsed.error.issues);
      return;
    }
    try {
      const web = isWebClient(request);
      const presented =
        parsed.data.refreshToken ??
        (web ? readCookie(request, REFRESH_COOKIE) : undefined);
      const now = new Date();
      if (presented && !parsed.data.allDevices) {
        // Sign out this browser or device only; other devices stay signed in.
        await prisma.refreshToken.updateMany({
          where: {
            userId: request.auth!.userId,
            tokenHash: hashRefreshToken(presented, refreshSecret),
            revokedAt: null,
          },
          data: { revokedAt: now },
        });
      } else {
        await prisma.refreshToken.updateMany({
          where: { userId: request.auth!.userId, revokedAt: null },
          data: { revokedAt: now },
        });
      }
      if (web) clearRefreshCookie(response);
      response.status(200).json(apiSuccess({ loggedOut: true }));
    } catch (error) {
      next(error);
    }
  });

  router.post(
    '/auth/password/forgot',
    passwordLimiter,
    async (request, response, next) => {
      const parsed = passwordForgotSchema.safeParse(request.body);
      if (!parsed.success) {
        invalid(response, parsed.error.issues);
        return;
      }
      try {
        if (!mailer) {
          throw new HttpError(
            503,
            'EMAIL_NOT_CONFIGURED',
            'Password reset email is not set up on this server yet. Please contact support.',
          );
        }
        const user = await prisma.user.findUnique({
          where: { email: parsed.data.email },
          select: { id: true, name: true, email: true, status: true },
        });
        // Same answer whether or not the account exists, so the form cannot be used to look up accounts.
        const accepted = {
          sent: true,
          expiresInMinutes: RESET_CODE_TTL_MS / 60_000,
        };
        if (!user || user.status !== 'ACTIVE') {
          response.status(200).json(apiSuccess(accepted));
          return;
        }
        const now = Date.now();
        const recent = await prisma.passwordResetCode.findMany({
          where: {
            userId: user.id,
            createdAt: { gt: new Date(now - 60 * 60 * 1000) },
          },
          select: { createdAt: true },
          orderBy: { createdAt: 'desc' },
        });
        if (
          recent.length >= RESET_MAX_PER_HOUR ||
          (recent[0] && now - recent[0].createdAt.getTime() < RESET_RESEND_MS)
        ) {
          response.status(200).json(apiSuccess(accepted));
          return;
        }
        const code = String(randomInt(0, 1_000_000)).padStart(6, '0');
        await prisma.$transaction([
          prisma.passwordResetCode.updateMany({
            where: { userId: user.id, usedAt: null },
            data: { usedAt: new Date(now) },
          }),
          prisma.passwordResetCode.create({
            data: {
              userId: user.id,
              codeHash: resetCodeHash(user.id, code),
              expiresAt: new Date(now + RESET_CODE_TTL_MS),
            },
          }),
        ]);
        const sendResetEmail = () =>
          mailer.send({
            to: user.email,
            subject: `${code} is your PlaySpot PK reset code`,
            text: `Hi ${user.name},\n\nUse this code to reset your PlaySpot PK password: ${code}\n\nIt expires in 15 minutes. If you did not ask to reset your password, you can ignore this email; your password stays the same.\n\n- PlaySpot PK`,
            html: `<div style="font-family:Arial,sans-serif;max-width:480px;margin:auto;color:#14251c"><h2 style="color:#16803c">Reset your PlaySpot PK password</h2><p>Hi ${escapeHtml(
              user.name,
            )},</p><p>Use this code to reset your password:</p><p style="font-size:32px;font-weight:700;letter-spacing:8px;margin:24px 0">${code}</p><p>It expires in 15 minutes. If you did not ask to reset your password, ignore this email; your password stays the same.</p><p style="color:#5b6b62">PlaySpot PK</p></div>`,
          });
        try {
          await sendResetEmail();
        } catch (error) {
          // The code never reached the player, so throw it away; they can ask again straight away.
          await prisma.passwordResetCode
            .deleteMany({
              where: {
                userId: user.id,
                usedAt: null,
                createdAt: { gte: new Date(now) },
              },
            })
            .catch(() => undefined);
          console.error(
            `[mail] Password reset email to ${
              user.email
            } failed: ${describeMailError(error, mailer.host)}`,
          );
          throw new HttpError(
            503,
            'EMAIL_SEND_FAILED',
            'We could not send the reset email right now. Please try again in a few minutes.',
          );
        }
        response.status(200).json(apiSuccess(accepted));
      } catch (error) {
        next(error);
      }
    },
  );

  router.post(
    '/auth/password/reset',
    passwordLimiter,
    async (request, response, next) => {
      const parsed = passwordResetSchema.safeParse(request.body);
      if (!parsed.success) {
        invalid(response, parsed.error.issues);
        return;
      }
      try {
        const wrongCode = () =>
          new HttpError(
            400,
            'INVALID_RESET_CODE',
            'That code is wrong or has expired. Request a new code and try again.',
          );
        const user = await prisma.user.findUnique({
          where: { email: parsed.data.email },
          select: { id: true, status: true },
        });
        if (!user || user.status !== 'ACTIVE') throw wrongCode();
        const now = new Date();
        const record = await prisma.passwordResetCode.findFirst({
          where: { userId: user.id, usedAt: null, expiresAt: { gt: now } },
          orderBy: { createdAt: 'desc' },
        });
        if (!record || record.attempts >= RESET_MAX_ATTEMPTS) throw wrongCode();
        const expected = Buffer.from(record.codeHash, 'hex');
        const actual = Buffer.from(
          resetCodeHash(user.id, parsed.data.code),
          'hex',
        );
        if (
          expected.length !== actual.length ||
          !timingSafeEqual(expected, actual)
        ) {
          await prisma.passwordResetCode.update({
            where: { id: record.id },
            data: { attempts: { increment: 1 } },
          });
          throw wrongCode();
        }
        const passwordHash = await bcrypt.hash(parsed.data.password, 12);
        await prisma.$transaction(async tx => {
          const claimed = await tx.passwordResetCode.updateMany({
            where: { id: record.id, usedAt: null },
            data: { usedAt: now },
          });
          if (claimed.count !== 1) throw wrongCode();
          await tx.user.update({
            where: { id: user.id },
            data: { passwordHash },
          });
          await tx.passwordResetCode.updateMany({
            where: { userId: user.id, usedAt: null },
            data: { usedAt: now },
          });
          // A new password signs every device out.
          await tx.refreshToken.updateMany({
            where: { userId: user.id, revokedAt: null },
            data: { revokedAt: now },
          });
        });
        if (isWebClient(request)) clearRefreshCookie(response);
        response.status(200).json(apiSuccess({ reset: true }));
      } catch (error) {
        next(error);
      }
    },
  );

  router.get('/auth/me', authenticate, async (request, response, next) => {
    try {
      const user = await prisma.user.findUnique({
        where: { id: request.auth!.userId },
        select: safeUserSelect,
      });
      if (!user)
        throw new HttpError(
          404,
          'USER_NOT_FOUND',
          'The account was not found.',
        );
      response.status(200).json(apiSuccess(userDto(user)));
    } catch (error) {
      next(error);
    }
  });

  router.get('/users/me', authenticate, async (request, response, next) => {
    try {
      const user = await prisma.user.findUnique({
        where: { id: request.auth!.userId },
        select: safeUserSelect,
      });
      if (!user)
        throw new HttpError(
          404,
          'USER_NOT_FOUND',
          'The account was not found.',
        );
      response.status(200).json(apiSuccess(userDto(user)));
    } catch (error) {
      next(error);
    }
  });

  router.patch('/users/me', authenticate, async (request, response, next) => {
    const parsed = updateUserSchema.safeParse(request.body);
    if (!parsed.success) {
      invalid(response, parsed.error.issues);
      return;
    }
    try {
      const { preferredSports } = parsed.data;
      const user = await prisma.$transaction(async tx => {
        if (preferredSports) {
          const found = await resolvePreferredSports(tx, preferredSports);
          await tx.userSport.deleteMany({
            where: { userId: request.auth!.userId },
          });
          if (found.length)
            await tx.userSport.createMany({
              data: found.map(sport => ({
                userId: request.auth!.userId,
                sportId: sport.id,
              })),
            });
        }
        return tx.user.update({
          where: { id: request.auth!.userId },
          data: {
            ...(parsed.data.name !== undefined
              ? { name: parsed.data.name }
              : {}),
            ...(parsed.data.phone !== undefined
              ? { phone: parsed.data.phone }
              : {}),
            ...(parsed.data.themePreference !== undefined
              ? { themePreference: parsed.data.themePreference }
              : {}),
          },
          select: safeUserSelect,
        });
      });
      response.status(200).json(apiSuccess(userDto(user)));
    } catch (error) {
      next(error);
    }
  });

  router.put(
    '/users/me/avatar',
    authenticate,
    async (request, response, next) => {
      const parsed = avatarUploadSchema.safeParse(request.body);
      if (!parsed.success) {
        invalid(response, parsed.error.issues);
        return;
      }
      try {
        const buffer = Buffer.from(parsed.data.data, 'base64');
        if (!buffer.length || buffer.length > MAX_AVATAR_BYTES) {
          throw new HttpError(
            413,
            'AVATAR_TOO_LARGE',
            'Profile photos must be smaller than 512 KB after resizing.',
          );
        }
        if (!avatarMatchesType(buffer, parsed.data.mimeType)) {
          throw new HttpError(
            400,
            'INVALID_AVATAR_IMAGE',
            'The photo content does not match a JPEG, PNG or WebP image.',
          );
        }
        const userId = request.auth!.userId;
        const extension = parsed.data.mimeType === 'image/png' ? 'png' : parsed.data.mimeType === 'image/webp' ? 'webp' : 'jpg';
        const storagePath = avatarStorage ? userId + '/' + randomUUID() + '.' + extension : null;
        const previousAvatar = await prisma.userAvatar.findUnique({ where: { userId }, select: { storagePath: true } });
        if (avatarStorage && storagePath) await avatarStorage.upload(storagePath, buffer, parsed.data.mimeType);
        const data = avatarStorage ? null : new Uint8Array(buffer);
        let user;
        try {
          user = await prisma.$transaction(async tx => {
            await tx.userAvatar.upsert({
              where: { userId },
              create: { userId, mimeType: parsed.data.mimeType, data, storagePath },
              update: { mimeType: parsed.data.mimeType, data, storagePath },
            });
            return tx.user.update({
              where: { id: userId },
              data: { avatarUpdatedAt: new Date() },
              select: safeUserSelect,
            });
          });
        } catch (error) {
          if (avatarStorage && storagePath) await avatarStorage.delete(storagePath).catch(() => undefined);
          throw error;
        }
        if (avatarStorage && previousAvatar?.storagePath) {
          await avatarStorage.delete(previousAvatar.storagePath).catch(() => console.warn('A replaced profile photo could not be removed from storage.'));
        }
        response.status(200).json(apiSuccess(userDto(user)));
      } catch (error) {
        next(error);
      }
    },
  );

  router.delete(
    '/users/me/avatar',
    authenticate,
    async (request, response, next) => {
      try {
        const userId = request.auth!.userId;
        const previousAvatar = await prisma.userAvatar.findUnique({ where: { userId }, select: { storagePath: true } });
        const user = await prisma.$transaction(async tx => {
          await tx.userAvatar.deleteMany({ where: { userId } });
          return tx.user.update({
            where: { id: userId },
            data: { avatarUpdatedAt: null },
            select: safeUserSelect,
          });
        });
        if (avatarStorage && previousAvatar?.storagePath) {
          await avatarStorage.delete(previousAvatar.storagePath).catch(() => console.warn('A removed profile photo could not be deleted from storage.'));
        }
        response.status(200).json(apiSuccess(userDto(user)));
      } catch (error) {
        next(error);
      }
    },
  );

  // Profile photos are public images addressed by an unguessable user UUID plus a version query.
  router.get('/users/:userId/avatar', async (request, response, next) => {
    try {
      const raw = request.params.userId;
      const userId = Array.isArray(raw) ? raw[0] : raw;
      if (!userId || !UUID_PATTERN.test(userId))
        throw new HttpError(400, 'INVALID_ID', 'userId must be a UUID.');
      const avatar = await prisma.userAvatar.findUnique({
        where: { userId },
        select: { mimeType: true, data: true, storagePath: true, updatedAt: true },
      });
      if (!avatar)
        throw new HttpError(
          404,
          'AVATAR_NOT_FOUND',
          'This account has no profile photo.',
        );
      const contents = avatar.storagePath
        ? avatarStorage ? await avatarStorage.read(avatar.storagePath) : null
        : avatar.data ? Buffer.from(avatar.data) : null;
      if (!contents) {
        throw new HttpError(503, 'AVATAR_STORAGE_NOT_CONFIGURED', 'Profile photo storage is not configured on this server.');
      }
      response.set({
        'Content-Type': avatar.mimeType,
        'Cache-Control': 'public, max-age=86400',
        'Cross-Origin-Resource-Policy': 'cross-origin',
        'X-Content-Type-Options': 'nosniff',
        'Last-Modified': avatar.updatedAt.toUTCString(),
      });
      response.status(200).send(contents);
    } catch (error) {
      next(error);
    }
  });

  router.get(
    '/vendors/me',
    authenticate,
    requireRole('VENDOR'),
    async (request, response, next) => {
      try {
        const profile = await prisma.vendorProfile.findUnique({
          where: { ownerUserId: request.auth!.userId },
        });
        if (!profile)
          throw new HttpError(
            404,
            'VENDOR_PROFILE_NOT_FOUND',
            'The vendor profile was not found.',
          );
        response.status(200).json(apiSuccess(profile));
      } catch (error) {
        next(error);
      }
    },
  );

  router.patch(
    '/vendors/me',
    authenticate,
    requireRole('VENDOR'),
    async (request, response, next) => {
      const parsed = updateVendorSchema.safeParse(request.body);
      if (!parsed.success) {
        invalid(response, parsed.error.issues);
        return;
      }
      try {
        const profile = await prisma.vendorProfile.update({
          where: { ownerUserId: request.auth!.userId },
          data: {
            ...(parsed.data.businessName !== undefined
              ? { businessName: parsed.data.businessName }
              : {}),
            ...(parsed.data.contactPhone !== undefined
              ? { contactPhone: parsed.data.contactPhone }
              : {}),
          },
        });
        response.status(200).json(apiSuccess(profile));
      } catch (error) {
        next(error);
      }
    },
  );

  return router;
}
