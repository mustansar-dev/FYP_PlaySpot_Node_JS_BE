import type { PrismaClient } from '../../generated/prisma/client.js';
import { HttpError } from '../../common/httpError.js';
import type { ChatMessageDto, RealtimeHub } from '../../realtime/hub.js';

export interface NewAttachment { kind: 'IMAGE' | 'FILE'; mimeType: string; fileName: string; data: Buffer; storagePath?: string }

export const messageAttachmentSelect = { id: true, kind: true, mimeType: true, fileName: true, sizeBytes: true } as const;

export function messageDto(message: {
  id: string; conversationId: string; senderUserId: string; body: string; createdAt: Date;
  sender: { name: string };
  attachments?: Array<{ id: string; kind: 'IMAGE' | 'FILE'; mimeType: string; fileName: string; sizeBytes: number }>;
}): ChatMessageDto {
  return {
    id: message.id, conversationId: message.conversationId, senderUserId: message.senderUserId,
    senderName: message.sender.name, body: message.body, createdAt: message.createdAt.toISOString(),
    attachments: (message.attachments ?? []).map(attachment => ({
      ...attachment, path: `/conversations/${message.conversationId}/attachments/${attachment.id}`,
    })),
  };
}

export function attachmentPreview(kind: 'IMAGE' | 'FILE' | undefined): string {
  return kind === 'IMAGE' ? 'Photo' : kind === 'FILE' ? 'Document' : '';
}

export async function sendMessage(
  prisma: PrismaClient, realtime: RealtimeHub, conversationId: string, senderUserId: string, body: string,
  attachments: NewAttachment[] = [],
) {
  const text = body.trim();
  if (!text && !attachments.length) throw new HttpError(400, 'EMPTY_MESSAGE', 'Write a message or attach a file.');
  const result = await prisma.$transaction(async tx => {
    const conversation = await tx.conversation.findUnique({
      where: { id: conversationId },
      select: {
        id: true, kind: true, title: true,
        gameRoom: { select: { id: true, title: true } }, venue: { select: { name: true } },
        members: { select: { userId: true } },
      },
    });
    if (!conversation || !conversation.members.some(member => member.userId === senderUserId)) {
      throw new HttpError(404, 'CONVERSATION_NOT_FOUND', 'The conversation was not found.');
    }
    const message = await tx.message.create({
      data: {
        conversationId, senderUserId, body: text,
        ...(attachments.length ? { attachments: { create: attachments.map(item => ({
          kind: item.kind, mimeType: item.mimeType, fileName: item.fileName, sizeBytes: item.data.length,
          data: item.storagePath ? null : new Uint8Array(item.data), storagePath: item.storagePath ?? null,
        })) } } : {}),
      },
      include: { sender: { select: { id: true, name: true } }, attachments: { select: messageAttachmentSelect } },
    });
    await tx.conversation.update({ where: { id: conversationId }, data: { updatedAt: message.createdAt } });
    // The sender has read everything up to their own message.
    await tx.conversationMember.update({ where: { conversationId_userId: { conversationId, userId: senderUserId } }, data: { lastReadAt: message.createdAt } });
    const recipients = conversation.members.filter(member => member.userId !== senderUserId);
    const notificationTitle = conversation.kind === 'GAME_ROOM'
      ? `New message in ${conversation.gameRoom?.title || conversation.title}`
      : conversation.kind === 'VENUE_VENDOR'
        ? `New message about ${conversation.venue?.name || conversation.title}`
        : `New message in ${conversation.title}`;
    const summary = text ? `sent a message: ${text.slice(0, 850)}` : attachments[0]?.kind === 'IMAGE' ? 'sent a photo' : 'sent a document';
    const notifications = await Promise.all(recipients.map(member => tx.notification.create({
      data: {
        userId: member.userId, type: 'CHAT', title: notificationTitle,
        body: `${message.sender.name} ${summary}`,
        payload: {
          conversationId, messageId: message.id,
          ...(conversation.kind === 'GAME_ROOM' && conversation.gameRoom ? { gameRoomId: conversation.gameRoom.id } : {}),
        },
      },
    })));
    return { message, notifications };
  });
  const dto = messageDto(result.message);
  realtime.publishMessage({ conversationId, message: dto });
  realtime.publishRead({ conversationId, userId: senderUserId, lastReadAt: dto.createdAt });
  result.notifications.forEach(notification => realtime.publishNotification({
    userId: notification.userId,
    notification: {
      id: notification.id, userId: notification.userId, type: notification.type,
      title: notification.title, body: notification.body, payload: notification.payload,
      readAt: notification.readAt?.toISOString() ?? null, createdAt: notification.createdAt.toISOString(),
    },
  }));
  return dto;
}

export const MAX_ATTACHMENT_BYTES = 5 * 1024 * 1024;
export const MAX_ATTACHMENTS_PER_MESSAGE = 4;

const OFFICE_TYPES = new Set([
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  'application/vnd.openxmlformats-officedocument.presentationml.presentation',
]);
export const ALLOWED_ATTACHMENT_TYPES = new Set([
  'image/jpeg', 'image/png', 'image/webp', 'image/gif', 'application/pdf', 'text/plain', ...OFFICE_TYPES,
]);

function startsWith(buffer: Buffer, bytes: number[], offset = 0): boolean {
  return bytes.every((byte, index) => buffer[offset + index] === byte);
}

/** Checks the file's real content against its declared type so a renamed file cannot slip through. */
export function contentMatchesType(buffer: Buffer, mimeType: string): boolean {
  switch (mimeType) {
    case 'image/jpeg': return startsWith(buffer, [0xff, 0xd8, 0xff]);
    case 'image/png': return startsWith(buffer, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    case 'image/gif': return buffer.subarray(0, 4).toString('ascii') === 'GIF8';
    case 'image/webp': return buffer.subarray(0, 4).toString('ascii') === 'RIFF' && buffer.subarray(8, 12).toString('ascii') === 'WEBP';
    case 'application/pdf': return buffer.subarray(0, 5).toString('ascii') === '%PDF-';
    case 'text/plain': {
      if (buffer.includes(0)) return false;
      try { new TextDecoder('utf-8', { fatal: true }).decode(buffer); return true; } catch { return false; }
    }
    default: return OFFICE_TYPES.has(mimeType) && startsWith(buffer, [0x50, 0x4b, 0x03, 0x04]);
  }
}

export function validateAttachment(file: { originalname: string; mimetype: string; buffer: Buffer }): NewAttachment {
  const mimeType = file.mimetype.toLowerCase();
  if (!ALLOWED_ATTACHMENT_TYPES.has(mimeType)) {
    throw new HttpError(400, 'UNSUPPORTED_ATTACHMENT_TYPE', 'Attach photos (JPEG, PNG, WebP, GIF) or documents (PDF, TXT, Word, Excel, PowerPoint).');
  }
  if (!file.buffer.length) throw new HttpError(400, 'EMPTY_ATTACHMENT', 'The attached file is empty.');
  if (file.buffer.length > MAX_ATTACHMENT_BYTES) throw new HttpError(413, 'ATTACHMENT_TOO_LARGE', 'Each attachment may be up to 5 MB.');
  if (!contentMatchesType(file.buffer, mimeType)) {
    throw new HttpError(400, 'ATTACHMENT_CONTENT_MISMATCH', 'The file content does not match its type.');
  }
  // Keep only the base name and strip characters that break Content-Disposition headers.
  const baseName = file.originalname.split(/[\\/]/).pop() ?? '';
  const printable = [...baseName].filter(character => character.charCodeAt(0) >= 0x20 && character.charCodeAt(0) !== 0x7f && character !== '"').join('');
  const fileName = printable.trim().slice(-200) || (mimeType.startsWith('image/') ? 'photo' : 'document');
  return { kind: mimeType.startsWith('image/') ? 'IMAGE' : 'FILE', mimeType, fileName, data: file.buffer };
}

/** Marks a conversation read for one member and tells the other members' open chats. */
export async function markConversationRead(prisma: PrismaClient, realtime: RealtimeHub, conversationId: string, userId: string, now = new Date()) {
  const result = await prisma.conversationMember.updateMany({ where: { conversationId, userId }, data: { lastReadAt: now } });
  if (!result.count) throw new HttpError(404, 'CONVERSATION_NOT_FOUND', 'The conversation was not found.');
  // Chat notifications for this conversation are read too, so the Updates/Chats badges stay in step.
  await prisma.notification.updateMany({
    where: { userId, type: 'CHAT', readAt: null, payload: { path: ['conversationId'], equals: conversationId } },
    data: { readAt: now },
  });
  realtime.publishRead({ conversationId, userId, lastReadAt: now.toISOString() });
  return { conversationId, userId, lastReadAt: now.toISOString() };
}
