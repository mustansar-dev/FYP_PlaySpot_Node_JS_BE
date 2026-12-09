import { HttpError } from '../../common/httpError.js';

export interface ObjectStorage {
  upload(storagePath: string, contents: Buffer, mimeType: string): Promise<void>;
  read(storagePath: string): Promise<Buffer>;
  delete(storagePath: string): Promise<void>;
}

/** Private server-side access to a single Supabase Storage bucket. */
export class SupabaseObjectStorage implements ObjectStorage {
  private readonly baseUrl: string;

  constructor(projectUrl: string, private readonly serviceRoleKey: string, private readonly bucket: string) {
    this.baseUrl = projectUrl.replace(/\/$/, '') + '/storage/v1';
  }

  async upload(storagePath: string, contents: Buffer, mimeType: string): Promise<void> {
    const response = await this.request(this.objectUrl(storagePath), {
      method: 'POST',
      headers: { 'Content-Type': mimeType, 'x-upsert': 'false' },
      body: contents,
    });
    if (!response.ok) throw this.providerError();
  }

  async read(storagePath: string): Promise<Buffer> {
    const response = await this.request(this.objectUrl(storagePath, true), { method: 'GET' });
    if (response.status === 404) {
      throw new HttpError(404, 'STORAGE_OBJECT_NOT_FOUND', 'The uploaded file was not found.');
    }
    if (!response.ok) throw this.providerError();
    return Buffer.from(await response.arrayBuffer());
  }

  async delete(storagePath: string): Promise<void> {
    const response = await this.request(this.objectUrl(storagePath), { method: 'DELETE' });
    if (!response.ok && response.status !== 404) throw this.providerError();
  }

  private objectUrl(storagePath: string, authenticated = false): string {
    const segments = storagePath.split('/');
    if (!segments.length || segments.some(segment =>
      !segment || segment === '.' || segment === '..' || !/^[A-Za-z0-9._-]+$/.test(segment),
    )) {
      throw new HttpError(400, 'INVALID_STORAGE_PATH', 'The uploaded file path is not valid.');
    }
    const access = authenticated ? '/authenticated' : '';
    return this.baseUrl + '/object' + access + '/' + encodeURIComponent(this.bucket) + '/'
      + segments.map(encodeURIComponent).join('/');
  }

  private request(url: string, init: RequestInit): Promise<globalThis.Response> {
    return fetch(url, {
      ...init,
      signal: AbortSignal.timeout(10000),
      headers: {
        apikey: this.serviceRoleKey,
        Authorization: 'Bearer ' + this.serviceRoleKey,
        ...init.headers,
      },
    }).catch(() => { throw this.providerError(); });
  }

  private providerError(): HttpError {
    return new HttpError(502, 'SUPABASE_STORAGE_ERROR', 'File storage is temporarily unavailable.');
  }
}