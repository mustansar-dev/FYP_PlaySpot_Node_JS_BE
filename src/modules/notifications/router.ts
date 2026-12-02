import { Router, type Response } from 'express';
import { z } from 'zod';
import { Prisma, type PrismaClient } from '../../generated/prisma/client.js';
import { apiError, apiSuccess } from '../../common/apiResponse.js';
import { HttpError } from '../../common/httpError.js';
import { requireAuth } from '../../middleware/auth.js';

const listSchema = z.object({
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(50).default(20),
});
const readAllSchema = z.object({
  conversationId: z.string().uuid().optional(),
  category: z.enum(['UPDATES', 'CHATS']).optional(),
}).strict().refine(value => !(value.conversationId && value.category), {
  path: ['category'], message: 'Choose a notification category or one conversation, not both.',
});
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

interface NotificationsRouterOptions { prisma: PrismaClient; accessSecret: string; realtime?: unknown; }

function invalid(response: Response, issues: { path: PropertyKey[]; message: string }[]): void {
  response.status(400).json(apiError('VALIDATION_ERROR', 'The request is invalid.', issues.map(issue => ({ field: issue.path.join('.'), message: issue.message }))));
}

export function createNotificationsRouter({ prisma, accessSecret }: NotificationsRouterOptions): Router {
  const router = Router();
  const authenticate = requireAuth(prisma, accessSecret);

  router.get('/notifications', authenticate, async (request, response, next) => {
    const parsed = listSchema.safeParse(request.query);
    if (!parsed.success) { invalid(response, parsed.error.issues); return; }
    try {
      const { page, limit } = parsed.data;
      const where = { userId: request.auth!.userId };
      const [items, total] = await Promise.all([
        prisma.notification.findMany({ where, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], skip: (page - 1) * limit, take: limit }),
        prisma.notification.count({ where }),
      ]);
      response.status(200).json(apiSuccess(items.map(item => ({
        id: item.id, userId: item.userId, type: item.type, title: item.title, body: item.body,
        payload: item.payload, readAt: item.readAt?.toISOString() ?? null, createdAt: item.createdAt.toISOString(),
      })), { page, limit, total }));
    } catch (error) { next(error); }
  });

  /** Badge counts for the sidebar: unread updates, and unread chat messages across the user's conversations. */
  router.get('/notifications/summary', authenticate, async (request, response, next) => {
    try {
      const userId = request.auth!.userId;
      const [updates, chatRows] = await Promise.all([
        prisma.notification.count({ where: { userId, readAt: null, type: { not: 'CHAT' } } }),
        prisma.$queryRaw<Array<{ conversations: number; messages: number }>>`
          SELECT COUNT(DISTINCT cm.conversation_id)::int AS conversations, COUNT(message.id)::int AS messages
          FROM public.conversation_members cm
          JOIN public.messages message ON message.conversation_id = cm.conversation_id
          WHERE cm.user_id = ${userId}::uuid
            AND message.sender_user_id <> cm.user_id
            AND message.created_at > GREATEST(COALESCE(cm.last_read_at, cm.joined_at), cm.joined_at)
        `,
      ]);
      const chats = chatRows[0] ?? { conversations: 0, messages: 0 };
      response.status(200).json(apiSuccess({
        updates, chatMessages: Number(chats.messages), chatConversations: Number(chats.conversations),
      }));
    } catch (error) { next(error); }
  });

  router.patch('/notifications/:notificationId/read', authenticate, async (request, response, next) => {
    const notificationId = request.params.notificationId;
    if (typeof notificationId !== 'string' || !UUID.test(notificationId)) {
      response.status(400).json(apiError('INVALID_ID', 'notificationId must be a UUID.'));
      return;
    }
    try {
      const owned = await prisma.notification.findFirst({ where: { id: notificationId, userId: request.auth!.userId } });
      if (!owned) throw new HttpError(404, 'NOTIFICATION_NOT_FOUND', 'The notification was not found.');
      const readAt = owned.readAt ?? new Date();
      if (!owned.readAt) await prisma.notification.update({ where: { id: notificationId }, data: { readAt } });
      response.status(200).json(apiSuccess({ id: notificationId, readAt: readAt.toISOString() }));
    } catch (error) { next(error); }
  });

  router.post('/notifications/read-all', authenticate, async (request, response, next) => {
    const parsed = readAllSchema.safeParse(request.body ?? {});
    if (!parsed.success) { invalid(response, parsed.error.issues); return; }
    try {
      const userId = request.auth!.userId;
      const { conversationId, category } = parsed.data;
      if (conversationId) {
        const member = await prisma.conversationMember.findUnique({
          where: { conversationId_userId: { conversationId, userId } }, select: { conversationId: true },
        });
        if (!member) throw new HttpError(404, 'CONVERSATION_NOT_FOUND', 'The conversation was not found.');
      }
      const where: Prisma.NotificationWhereInput = {
          userId, readAt: null,
          ...(category === 'CHATS' ? { type: 'CHAT' } : category === 'UPDATES' ? { type: { not: 'CHAT' } } : {}),
          ...(conversationId ? { payload: { path: ['conversationId'], equals: conversationId } } : {}),
      };
      const readAt = new Date();
      if (conversationId) {
        if (prisma.conversationMember.update) await prisma.conversationMember.update({
          where: { conversationId_userId: { conversationId, userId } }, data: { lastReadAt: readAt },
        });
      } else if (category === 'CHATS') {
        if (prisma.conversationMember.updateMany) await prisma.conversationMember.updateMany({ where: { userId }, data: { lastReadAt: readAt } });
      }
      const result = await prisma.notification.updateMany({ where, data: { readAt } });
      response.status(200).json(apiSuccess({ updated: result.count }));
    } catch (error) { next(error); }
  });

  return router;
}
