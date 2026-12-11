import { z } from 'zod';
import { ensureDeviceRow } from '@/db/queries/devices';
import { getActiveChatIdForDevice, touchLocationSession } from '@/db/queries/location';
import { getNearbyPlaceCards } from '@/db/queries/places';
import { ensurePreference, getPreferences } from '@/db/queries/preferences';
import { runApi } from '@/lib/api/errors';
import { enforceRateLimit, RATE_RULES } from '@/lib/api/rate';
import { deviceCookie, ensureDevice, parseJsonBody, withSetCookie } from '@/lib/api/request';
import { CACHE_CONTROL, jsonResponse } from '@/lib/api/respond';
import { convexHull, haversineMeters, inRegion } from '@/lib/geo';
import { searchPlacesNearby, toNearbyPlaceCard } from '@/lib/places/geoapify';
import {
  discoverTourismSpotsNearby,
  mergeNearbyDiscovery,
} from '@/lib/places/web-tourism-discovery';
import { FACETS } from '@/lib/taxonomy';
import { evaluateAndSendTelegramDigest } from '@/lib/telegram/notify';
import { getRecentlyNotifiedPlaceIds } from '@/db/queries/telegram';
import { routeDistanceMeters } from '@/lib/telegram/route';

export const runtime = 'nodejs';
export const maxDuration = 300;

const updateSchema = z.object({
  lat: z.number().min(-90).max(90),
  lon: z.number().min(-180).max(180),
  accuracy: z.number().nonnegative().optional(),
  sessionId: z.string().uuid().optional(),
  radiusM: z.union([z.literal(5000), z.literal(10000), z.literal(15000), z.literal(25000)]).optional(),
  facets: z.array(z.enum(FACETS)).max(7).optional(),
  limit: z.number().int().min(1).max(60).optional(),
  explicit: z.boolean().optional(),
});

export async function POST(request: Request): Promise<Response> {
  return runApi('POST /api/location/update', request, async () => {
    const body = updateSchema.parse(await parseJsonBody(request, 8 * 1024));
    const device = ensureDevice(request);

    const { headers: rateHeaders } = await enforceRateLimit(
      `loc-update:${device.id}`,
      RATE_RULES.locationUpdate,
    );

    await ensureDeviceRow(device.id);
    await ensurePreference(device.id);

    const [session, prefs, chatId] = await Promise.all([
      touchLocationSession(device.id, 'PWA', 1800, body.sessionId),
      getPreferences(device.id),
      getActiveChatIdForDevice(device.id),
    ]);

    const radiusM = body.radiusM ?? 5000;
    const facets = body.facets ?? prefs.facets;
    const inCurrentRegion = inRegion(body.lat, body.lon);

    const [dbPlaces, gpNearby, webDiscovery] = await Promise.all([
      inCurrentRegion
        ? getNearbyPlaceCards({
            lat: body.lat,
            lon: body.lon,
            radiusM,
            facets,
            limit: body.limit ?? 30,
            recommendableOnly: true,
          })
        : Promise.resolve([]),
      searchPlacesNearby(
        body.lat,
        body.lon,
        radiusM,
        undefined,
        undefined,
        'DISTANCE',
      ).catch(() => []),
      discoverTourismSpotsNearby({
        lat: body.lat,
        lon: body.lon,
        radiusM,
        facets,
      }).catch(() => ({ spots: [], unverifiedSpots: [], areaLabel: null, socialVideos: [] })),
    ]);

    const places = mergeNearbyDiscovery({
      center: { lat: body.lat, lon: body.lon },
      radiusM,
      facets,
      dbPlaces,
      gpCards: gpNearby.map((gp) => toNearbyPlaceCard(gp, { lat: body.lat, lon: body.lon })),
      webSpots: webDiscovery.spots,
      limit: body.limit ?? 30,
    });

    const hull = convexHull(
      places.map((p) => ({ lon: p.accessPoint.lon, lat: p.accessPoint.lat })),
    );

    // Arrival detection: check if user is very close to a place (< 500m road / 200m crow-flies)
    // and hasn't been notified about it in 7 days
    let arrivalResult: Awaited<
      ReturnType<typeof evaluateAndSendTelegramDigest>
    > | null = null;
    if (chatId && places.length > 0) {
      const recentlyNotified = await getRecentlyNotifiedPlaceIds(device.id, 7);
      const arrivalThresholdM = 500; // road distance threshold for "arrival"

      for (const place of places) {
        if (recentlyNotified.has(place.slug)) continue;

        // Quick crow-flies check first
        const crowDist = haversineMeters(
          { lat: body.lat, lon: body.lon },
          place.accessPoint,
        );
        if (crowDist > arrivalThresholdM * 2) continue; // Too far even by crow-flies

        // Check road distance for catalog places (UUID)
        const isUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(place.slug);
        let roadDist = crowDist;
        if (isUuid) {
          const routed = await routeDistanceMeters({
            originLat: body.lat,
            originLon: body.lon,
            placeId: place.slug,
            destinationLat: place.accessPoint.lat,
            destinationLon: place.accessPoint.lon,
          }).catch(() => null);
          if (routed) roadDist = routed;
        }

        if (roadDist <= arrivalThresholdM) {
          // Trigger arrival notification for this specific place
          arrivalResult = await evaluateAndSendTelegramDigest({
            deviceId: device.id,
            chatId,
            lat: body.lat,
            lon: body.lon,
            source: 'PWA',
            explicitNearby: true, // Treat as explicit to bypass some budget checks
            trigger: 'ARRIVAL',
            extraCandidates: places,
            radiusM,
          });
          break; // Only one arrival per update
        }
      }
    }

    const telegram = chatId
      ? arrivalResult?.sent
        ? arrivalResult
        : await evaluateAndSendTelegramDigest({
            deviceId: device.id,
            chatId,
            lat: body.lat,
            lon: body.lon,
            source: 'PWA',
            explicitNearby: body.explicit === true,
            trigger: 'DIGEST',
            extraCandidates: places,
            radiusM,
          })
      : { sent: false as const, reason: 'NOT_LINKED' as const };

    const response = jsonResponse(
      {
        session,
        inRegion: inCurrentRegion || places.length > 0,
        radiusM,
        count: places.length,
        places,
        unverifiedSpots: webDiscovery.unverifiedSpots,
        hull,
        telegramLinked: Boolean(chatId),
        telegram,
      },
      {
        cache: CACHE_CONTROL.noStore,
        headers: rateHeaders,
      },
    );

    return device.isNew ? withSetCookie(response, deviceCookie(device.id)) : response;
  });
}
