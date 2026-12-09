import { afterEach, describe, expect, it, vi } from 'vitest';
import { HttpError } from '../../common/httpError.js';
import { SupabaseObjectStorage } from './supabaseObjectStorage.js';

describe('private Supabase object storage', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('uploads to the configured bucket with the server-only service key', async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response(null, { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);
    const storage = new SupabaseObjectStorage('https://project.supabase.co', 'service-role-secret', 'profile-photos');

    await storage.upload('11111111-1111-4111-8111-111111111111/avatar.png', Buffer.from('image'), 'image/png');

    expect(fetchMock).toHaveBeenCalledWith(
      'https://project.supabase.co/storage/v1/object/profile-photos/11111111-1111-4111-8111-111111111111/avatar.png',
      expect.objectContaining({
        method: 'POST',
        headers: expect.objectContaining({
          apikey: 'service-role-secret',
          Authorization: 'Bearer service-role-secret',
          'Content-Type': 'image/png',
          'x-upsert': 'false',
        }),
      }),
    );
  });

  it('reads objects through the authenticated endpoint and rejects traversal paths', async () => {
    const bytes = Buffer.from('private attachment');
    const fetchMock = vi.fn().mockResolvedValue(new Response(bytes, { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);
    const storage = new SupabaseObjectStorage('https://project.supabase.co', 'service-role-secret', 'chat-attachments');

    await expect(storage.read('conversation-id/file-id')).resolves.toEqual(bytes);
    expect(fetchMock).toHaveBeenCalledWith(
      'https://project.supabase.co/storage/v1/object/authenticated/chat-attachments/conversation-id/file-id',
      expect.objectContaining({ method: 'GET' }),
    );
    await expect(storage.read('../private')).rejects.toBeInstanceOf(HttpError);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});