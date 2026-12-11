import { z } from 'zod';
import { runApi } from '@/lib/api/errors';
import { deviceRateKey, getDeviceId, ipHash, parseJsonBody } from '@/lib/api/request';
import { enforceRateLimit, RATE_RULES } from '@/lib/api/rate';
import { CACHE_CONTROL, jsonResponse } from '@/lib/api/respond';
import { convexHull, inRegion } from '@/lib/geo';
import { resolveFastPlaceImageUrl } from '@/lib/media/online-images';
import { crawlTourismRadius, toNearbyPlaceCard } from '@/lib/places/geoapify';
import {
  discoverTourismSpotsNearby,
  mergeNearbyDiscovery,
} from '@/lib/places/web-tourism-discovery';
import { FACETS } from '@/lib/taxonomy';
import { getNearbyPlaceCards } from '@/db/queries/places';
import type { NearbyResponse } from '@/lib/types';

export const runtime = 'nodejs';

const nearbySchema = z.object({
  lat: z.number().min(-90).max(90),
  lon: z.number().min(-180).max(180),
  radiusM: z.union([z.literal(5000), z.literal(10000), z.literal(15000), z.literal(25000)]),
  facets: z.array(z.enum(FACETS)).max(7).optional(),
  lang: z.enum(['en', 'ta']).optional(),
});

export async function POST(request: Request): Promise<Response> {
  return runApi('POST /api/nearby', request, async () => {
    const parsed = nearbySchema.parse(await parseJsonBody(request, 2 * 1024));

    const deviceId = getDeviceId(request);
    const key = deviceId ? deviceRateKey(deviceId, 'nearby') : ipHash(request);
    const { headers: rateHeaders } = await enforceRateLimit(key, RATE_RULES.nearby);

    const meta = { radiusM: parsed.radiusM, generatedAt: new Date().toISOString() };

    const regionInside = inRegion(parsed.lat, parsed.lon);
    // Stage 1: Crawl Geoapify Places (plus local DB) inside radius FIRST
    const [dbPlaces, gpNearby] = await Promise.all([
      regionInside
        ? getNearbyPlaceCards({
            lat: parsed.lat,
            lon: parsed.lon,
            radiusM: parsed.radiusM,
            facets: parsed.facets ?? [],
            limit: 50,
          })
        : Promise.resolve([]),
      crawlTourismRadius(parsed.lat, parsed.lon, parsed.radiusM).catch(() => []),
    ]);

    // Stage 2: Move on to tourism-defined web & social video crawling inside the same radius
    const webDiscovery = await discoverTourismSpotsNearby({
      lat: parsed.lat,
      lon: parsed.lon,
      radiusM: parsed.radiusM,
      facets: parsed.facets,
    }).catch(() => ({ spots: [], unverifiedSpots: [], areaLabel: null, socialVideos: [] }));

    const gpCards = gpNearby.map((gp) =>
      toNearbyPlaceCard(gp, { lat: parsed.lat, lon: parsed.lon }),
    );
    const places = mergeNearbyDiscovery({
      center: { lat: parsed.lat, lon: parsed.lon },
      radiusM: parsed.radiusM,
      facets: parsed.facets,
      dbPlaces,
      gpCards,
      webSpots: webDiscovery.spots,
      limit: 45,
    });

    const missingThumbs = places.filter((p) => !p.thumbnailUrl).slice(0, 12);
    if (missingThumbs.length > 0) {
      const deadline = new Promise<void>((resolve) => {
        setTimeout(resolve, 2_200);
      });
      await Promise.race([
        Promise.allSettled(
          missingThumbs.map(async (p) => {
            const url = await resolveFastPlaceImageUrl({
              slug: p.slug,
              name: p.name.en,
              lat: p.accessPoint.lat,
              lon: p.accessPoint.lon,
              facets: p.facets,
            }).catch(() => null);
            if (url) p.thumbnailUrl = url;
          }),
        ),
        deadline,
      ]);
    }

    const body: NearbyResponse = {
      inRegion: regionInside || places.length > 0,
      count: places.length,
      places,
      unverifiedSpots: webDiscovery.unverifiedSpots,
      hull: convexHull(places.map((place) => place.accessPoint)),
      meta,
    };

    return jsonResponse(body, { cache: CACHE_CONTROL.noStore, headers: rateHeaders });
  });
}

// RADIUS_CHOICES is re-exported from @/lib/api/query
