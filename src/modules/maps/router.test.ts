import express from 'express';
import request from 'supertest';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createMapsRouter } from './router.js';

afterEach(() => vi.unstubAllGlobals());

function makeApp() {
  const app = express();
  app.use('/api/v1', createMapsRouter({ geoapifyApiKey: 'test-only-key' }));
  return app;
}

describe('map tile proxy', () => {
  it('retries a transient upstream failure and returns the tile image', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(new Response('temporarily unavailable', {
        status: 503,
        headers: { 'retry-after': '0', 'content-type': 'text/plain' },
      }))
      .mockResolvedValueOnce(new Response(Buffer.from('tile-image'), {
        status: 200,
        headers: { 'content-type': 'image/png', 'cache-control': 'public, max-age=60' },
      }));
    vi.stubGlobal('fetch', fetchMock);

    const response = await request(makeApp()).get('/api/v1/map/tiles/12/2899/1770');

    expect(response.status).toBe(200);
    expect(response.headers['content-type']).toContain('image/png');
    expect(response.headers['cache-control']).toBe('public, max-age=60');
    expect(response.body).toEqual(Buffer.from('tile-image'));
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('returns a controlled gateway error after repeated upstream failures', async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response('temporarily unavailable', {
      status: 503,
      headers: { 'retry-after': '0', 'content-type': 'text/plain' },
    }));
    vi.stubGlobal('fetch', fetchMock);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

    const response = await request(makeApp()).get('/api/v1/map/tiles/12/2899/1770');

    expect(response.status).toBe(502);
    expect(response.text).toBe('Map tiles are temporarily unavailable.');
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('12/2899/1770'));
    expect(warn.mock.calls[0]?.[0]).not.toContain('test-only-key');
  });
});
