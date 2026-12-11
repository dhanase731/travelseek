import { eq } from 'drizzle-orm';
import { db } from '@/db/client';
import { publicPlace } from '@/db/schema/views';
import { badRequest, runApi } from '@/lib/api/errors';
import { getDeviceId, deviceRateKey, ipHash } from '@/lib/api/request';
import { enforceRateLimit, RATE_RULES } from '@/lib/api/rate';
import { CACHE_CONTROL, jsonResponse } from '@/lib/api/respond';
import { getPlaceMedia } from '@/lib/media/discover';
import type { MediaAssetDTO } from '@/lib/media/types';
import { getPlaceDetails } from '@/lib/places/geoapify';
import {
  discoverTourismVideosForPlace,
  getRegisteredWebSpot,
  resolveWebSpotBySlug,
} from '@/lib/places/web-tourism-discovery';

export const runtime = 'nodejs';

export async function GET(
  request: Request,
  context: { params: Promise<{ slug: string }> },
): Promise<Response> {
  return runApi('GET /api/places/[slug]/media', request, async () => {
    const { slug } = await context.params;
    const isGoogleSlug = /^google-[A-Za-z0-9_-]+$/.test(slug);
    const isWebSlug = /^web-[a-z0-9-]+$/.test(slug);
    if (!/^[a-z0-9-]+$/.test(slug) && !isGoogleSlug) {
      throw badRequest('The slug is not valid.', [{ path: 'slug', message: 'Invalid slug.' }]);
    }

    const deviceId = getDeviceId(request);
    const key = deviceId ? deviceRateKey(deviceId, 'mediaSpot') : ipHash(request);
    const { headers } = await enforceRateLimit(key, RATE_RULES.mediaSpot);

    const urlObj = new URL(request.url);
    const hintName = urlObj.searchParams.get('name')?.trim() || null;

    let dbPlaceName: string | null = null;
    if (!isGoogleSlug && !isWebSlug) {
      const rows = await db
        .select({ id: publicPlace.id, nameEn: publicPlace.nameEn })
        .from(publicPlace)
        .where(eq(publicPlace.slug, slug))
        .limit(1);
      const row = rows[0];
      if (row?.id) {
        dbPlaceName = row.nameEn;
        const spots = await getPlaceMedia(row.id);
        const storedMedia = spots.flatMap((spot) => spot.media).slice(0, 120);
        if (storedMedia.length > 0) {
          return jsonResponse(
            {
              slug,
              spots,
              media: storedMedia,
              count: storedMedia.length,
              generatedAt: new Date().toISOString(),
            },
            {
              cache: CACHE_CONTROL.publicRead,
              headers: { ...headers, 'x-wild-atlas-tag': `media:place:${slug}` },
            },
          );
        }
      }
    }

    // Dynamically fetch tourism YouTube travel videos for Web/Google/sparse DB spots
    let targetName = hintName || dbPlaceName;
    let areaHint: string | null = null;
    let cachedVideos = getRegisteredWebSpot(slug)?.videos ?? [];

    if (isWebSlug) {
      const spot = getRegisteredWebSpot(slug) ?? (await resolveWebSpotBySlug(slug));
      if (spot) {
        targetName = targetName || spot.name;
        areaHint = spot.areaLabel;
        if (cachedVideos.length === 0) cachedVideos = spot.videos;
      }
    } else if (isGoogleSlug && !targetName) {
      const gp = await getPlaceDetails(slug.slice('google-'.length)).catch(() => null);
      if (gp) targetName = gp.name;
    }

    const videos =
      cachedVideos.length > 0
        ? cachedVideos
        : targetName
          ? await discoverTourismVideosForPlace(targetName, areaHint, 8).catch(() => [])
          : [];

    const dynamicMedia: MediaAssetDTO[] = videos.map((v, idx) => ({
      id: `${slug}-yt-${v.videoId ?? idx}`,
      platform: v.platform,
      platformId: v.videoId ?? `${idx}`,
      mediaType: 'VIDEO',
      url: v.url,
      thumbnailUrl: v.thumbnailUrl ?? null,
      caption: v.title,
      title: v.title,
      authorHandle: v.channelTitle ?? v.authorHandle ?? null,
      locationLabel: targetName ?? slug,
      locationSource: 'SEARCH_QUERY',
      lat: null,
      lon: null,
      geoPrecision: 'APPROX',
      engagement: {},
      postedAt: v.publishedAt ?? null,
      distanceM: null,
    }));

    return jsonResponse(
      {
        slug,
        spots: [],
        media: dynamicMedia,
        count: dynamicMedia.length,
        generatedAt: new Date().toISOString(),
      },
      {
        cache: CACHE_CONTROL.publicRead,
        headers: { ...headers, 'x-wild-atlas-tag': `media:place:${slug}` },
      },
    );
  });
}
