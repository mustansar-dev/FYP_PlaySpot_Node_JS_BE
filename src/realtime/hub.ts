import { EventEmitter } from 'node:events';

export interface ChatAttachmentDto {
  id: string;
  kind: 'IMAGE' | 'FILE';
  mimeType: string;
  fileName: string;
  sizeBytes: number;
  path: string;
}

export interface ChatMessageDto {
  id: string;
  conversationId: string;
  senderUserId: string;
  senderName: string;
  body: string;
  createdAt: string;
  attachments: ChatAttachmentDto[];
}

export interface ChatMessageEvent {
  conversationId: string;
  message: ChatMessageDto;
}

export interface ChatReadEvent {
  conversationId: string;
  userId: string;
  lastReadAt: string;
}

export interface NotificationEvent {
  userId: string;
  notification: {
    id: string;
    userId: string;
    type: string;
    title: string;
    body: string;
    payload: unknown;
    readAt: string | null;
    createdAt: string;
  };
}

export class RealtimeHub extends EventEmitter {
  publishMessage(event: ChatMessageEvent): void {
    this.emit('chat:message:new', event);
  }
  publishRead(event: ChatReadEvent): void {
    this.emit('chat:read', event);
  }
  publishNotification(event: NotificationEvent): void {
    this.emit('notification:new', event);
  }
}
