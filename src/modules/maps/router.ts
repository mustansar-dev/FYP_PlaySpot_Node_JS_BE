import { Router, type Request, type Response } from 'express';
import { rateLimit } from 'express-rate-limit';
import { z } from 'zod';
import { apiError, apiSuccess } from '../../common/apiResponse.js';
import { HttpError } from '../../common/httpError.js';

const tileSchema = z.object({
  z: z.coerce.number().int().min(0).max(20),
  x: z.coerce.number().int().min(0),
  y: z.coerce.number().int().min(0),
});
const geocodeSchema = z.object({
  q: z.string().trim().min(2).max(160),
  lat: z.coerce.number().min(-90).max(90).optional(),
  lon: z.coerce.number().min(-180).max(180).optional(),
});
const reverseSchema = z.object({
  lat: z.coerce.number().min(-90).max(90),
  lon: z.coerce.number().min(-180).max(180),
});

interface GeoapifyAddress {
  name?: string;
  formatted?: string;
  address_line1?: string;
  address_line2?: string;
  lat?: number;
  lon?: number;
  city?: string;
  state?: string;
}

interface GeoapifyJson {
  results?: GeoapifyAddress[];
}

interface MapsRouterOptions {
  geoapifyApiKey?: string;
}

interface GeoapifyTile {
  body: Buffer;
  cacheControl: string | null;
  etag: string | null;
}

function retryDelayMs(retryAfter: string | null): number {
  if (retryAfter) {
    const seconds = Number(retryAfter);
    if (Number.isFinite(seconds)) return Math.min(3_000, Math.max(250, seconds * 1_000));
    const dateDelay = Date.parse(retryAfter) - Date.now();
    if (Number.isFinite(dateDelay) && dateDelay > 0) return Math.min(3_000, dateDelay);
  }
  return 1_000;
}

async function fetchGeoapifyTile(url: URL, z: number, x: number, y: number): Promise<GeoapifyTile | null> {
  let failure = 'unknown upstream response';
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const upstream = await fetch(url, { signal: AbortSignal.timeout(8_000) });
      const contentType = upstream.headers.get('content-type');
      if (upstream.ok && contentType?.toLowerCase().startsWith('image/png')) {
        return {
          body: Buffer.from(await upstream.arrayBuffer()),
          cacheControl: upstream.headers.get('cache-control'),
          etag: upstream.headers.get('etag'),
        };
      }

      failure = `HTTP ${upstream.status}, ${contentType ?? 'no content type'}`;
      const retryable = upstream.status === 429 || upstream.status >= 500;
      if (!retryable || attempt === 1) break;
      await new Promise(resolve => setTimeout(resolve, retryDelayMs(upstream.headers.get('retry-after'))));
    } catch (error) {
      failure = error instanceof Error ? error.name : 'network error';
      if (attempt === 1) break;
      await new Promise(resolve => setTimeout(resolve, 1_000));
    }
  }
  // Do not log the request URL: it contains the Geoapify API key.
  console.warn(`[maps:tile] Geoapify tile ${z}/${x}/${y} failed after retry (${failure})`);
  return null;
}

function sendInvalid(response: Response, issues: { path: PropertyKey[]; message: string }[]) {
  response.status(400).json(apiError('VALIDATION_ERROR', 'The request is invalid.', issues.map(issue => ({
    field: issue.path.join('.'), message: issue.message,
  }))));
}

function mapPlace(address: GeoapifyAddress) {
  const label = address.formatted || [address.name, address.address_line1, address.address_line2]
    .filter((part, index, parts) => part && parts.indexOf(part) === index).join(', ');
  return {
    label: label || 'Selected location',
    latitude: address.lat,
    longitude: address.lon,
    city: address.city ?? null,
    state: address.state ?? null,
  };
}

async function fetchGeoapifyJson(url: URL): Promise<GeoapifyJson> {
  let upstream: globalThis.Response;
  try {
    upstream = await fetch(url, { signal: AbortSignal.timeout(8_000) });
  } catch (error) {
    const timedOut = error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError');
    throw new HttpError(timedOut ? 504 : 502, timedOut ? 'MAP_PROVIDER_TIMEOUT' : 'MAP_PROVIDER_UNAVAILABLE',
      timedOut ? 'The map provider took too long to respond.' : 'The map provider is unavailable.');
  }
  if (!upstream.ok) {
    throw new HttpError(502, 'MAP_PROVIDER_UNAVAILABLE', 'The map provider could not complete the location request.');
  }
  return await upstream.json() as GeoapifyJson;
}

export function createMapsRouter({ geoapifyApiKey }: MapsRouterOptions): Router {
  const router = Router();
  const tileLimiter = rateLimit({ windowMs: 60_000, limit: 1_800, standardHeaders: 'draft-8', legacyHeaders: false });
  const geocodeLimiter = rateLimit({ windowMs: 60_000, limit: 30, standardHeaders: 'draft-8', legacyHeaders: false });

  router.get('/map/status', (_request, response) => {
    response.status(200).json(apiSuccess({ configured: Boolean(geoapifyApiKey?.trim()) }));
  });

  router.get('/map/tiles/:z/:x/:y', tileLimiter, async (request: Request, response: Response) => {
    const parsed = tileSchema.safeParse(request.params);
    if (!parsed.success) {
      response.status(400).type('text/plain').send('Invalid map tile coordinates.');
      return;
    }
    const { z, x, y } = parsed.data;
    const maxIndex = 2 ** z - 1;
    if (x > maxIndex || y > maxIndex) {
      response.status(400).type('text/plain').send('Invalid map tile coordinates.');
      return;
    }
    if (!geoapifyApiKey?.trim()) {
      response.status(503).type('text/plain').send('Map tiles are not configured on this PlaySpot server.');
      return;
    }

    const url = new URL(`https://maps.geoapify.com/v1/tile/osm-carto/${z}/${x}/${y}.png`);
    url.searchParams.set('apiKey', geoapifyApiKey.trim());
    // Geoapify can transiently return 429/5xx for tile bursts from the 5x5 map viewport.
    // Retry once so one upstream hiccup does not leave a permanent blank tile in the map.
    const tile = await fetchGeoapifyTile(url, z, x, y);
    if (!tile) {
      response.status(502).type('text/plain').send('Map tiles are temporarily unavailable.');
      return;
    }
    // Let Express handle the browser's conditional request against its cached tile. Forwarding
    // If-None-Match upstream can produce a 304 without a body, which previously broke <img> tiles.
    response.status(200).type('image/png');
    if (tile.cacheControl) response.setHeader('Cache-Control', tile.cacheControl);
    if (tile.etag) response.setHeader('ETag', tile.etag);
    response.send(tile.body);
  });

  router.get('/map/geocode', geocodeLimiter, async (request, response, next) => {
    const parsed = geocodeSchema.safeParse(request.query);
    if (!parsed.success) { sendInvalid(response, parsed.error.issues); return; }
    if (!geoapifyApiKey?.trim()) {
      next(new HttpError(503, 'MAP_SERVICE_NOT_CONFIGURED', 'Add GEOAPIFY_API_KEY to the backend .env file and restart the backend.'));
      return;
    }
    const { q, lat, lon } = parsed.data;
    const url = new URL('https://api.geoapify.com/v1/geocode/search');
    url.searchParams.set('text', q);
    url.searchParams.set('format', 'json');
    url.searchParams.set('limit', '5');
    url.searchParams.set('filter', 'countrycode:pk');
    if (lat !== undefined && lon !== undefined) url.searchParams.set('bias', `proximity:${lon},${lat}`);
    url.searchParams.set('apiKey', geoapifyApiKey.trim());
    try {
      const data = await fetchGeoapifyJson(url);
      response.status(200).json(apiSuccess((data.results ?? []).filter(item => Number.isFinite(item.lat) && Number.isFinite(item.lon)).map(mapPlace)));
    } catch (error) { next(error); }
  });

  router.get('/map/reverse', geocodeLimiter, async (request, response, next) => {
    const parsed = reverseSchema.safeParse(request.query);
    if (!parsed.success) { sendInvalid(response, parsed.error.issues); return; }
    if (!geoapifyApiKey?.trim()) {
      next(new HttpError(503, 'MAP_SERVICE_NOT_CONFIGURED', 'Add GEOAPIFY_API_KEY to the backend .env file and restart the backend.'));
      return;
    }
    const url = new URL('https://api.geoapify.com/v1/geocode/reverse');
    url.searchParams.set('lat', String(parsed.data.lat));
    url.searchParams.set('lon', String(parsed.data.lon));
    url.searchParams.set('format', 'json');
    url.searchParams.set('limit', '1');
    url.searchParams.set('apiKey', geoapifyApiKey.trim());
    try {
      const data = await fetchGeoapifyJson(url);
      const place = data.results?.[0];
      response.status(200).json(apiSuccess(place ? mapPlace(place) : null));
    } catch (error) { next(error); }
  });

  return router;
}
