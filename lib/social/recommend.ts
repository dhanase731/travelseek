import { sql } from 'drizzle-orm';
import { db } from '@/db/client';
import { toRows } from '@/db/queries/util';
import { getNearbyPlaceCards } from '@/db/queries/places';
import { searchPlaceCards } from '@/db/queries/search';
import { haversineMeters } from '@/lib/geo';
import { loadStoredMediaSpots } from '@/lib/media/discover';
import { discoverMedia } from '@/lib/media/discover';
import type { MediaSpotDTO, MediaDiscoveryResponse } from '@/lib/media/types';
import { resolveFastPlaceImageUrl } from '@/lib/media/online-images';
import { reverseGeocode } from '@/lib/media/geocode';
import { isTourismQuery } from '@/lib/search/tourism';
import {
  discoverTourismSpotsNearby,
  extractTourismPlaceCandidatesFromTitle,
  pickTourismAreaLabel,
  resolveDestinationCenter,
} from '@/lib/places/web-tourism-discovery';
import {
  crawlTourismRadius,
  geocodePlaceWithGeoapify,
  getTrendingPlacesInRegion,
  hasPlacesProvider,
  placeToCard,
} from '@/lib/places/geoapify';
import type { Facet } from '@/lib/taxonomy';
import { discoverFacebookPosts, type FacebookRecommendationItem } from './facebook';
import { buildTourismSearchQueries, type TourismSearchAnchor } from './tourism';
import {
  analyzeInstagramUrl,
  discoverInstagramMedia,
  extractHashtags,
  getMetaOAuthConfig,
  type InstagramSignalItem,
} from './instagram';
import { getLocationWikipediaHistory, type WikipediaHistory } from './wikipedia';
import { discoverYouTubeVideos, extractYouTubeVideoId, type YouTubeRecommendationItem } from './youtube';
import { fetchYouTubeVideoContext } from './youtube-public';
import { fenceSocialItems, type SocialFenceDropped } from './fence';

export interface SocialRecommendedPlace {
  id: string;
  slug: string;
  name: string;
  nameTa: string;
  summary: string;
  lat: number;
  lon: number;
  distanceM: number | null;
  rating: number | null;
  reviewCount: number | null;
  photos: string[];
  source: 'CATALOG' | 'GEOAPIFY' | 'WEB_TOURISM';
  dossierUrl: string | null;
  directionsUrl: string;
  wikipedia: WikipediaHistory | null;
  matchedSignals: Array<{
    platform: 'YOUTUBE' | 'INSTAGRAM' | 'FACEBOOK';
    title: string;
    url: string;
  }>;
  recommendationScore: number;
}

export interface SocialRecommendInput {
  query?: string;
  instagramUrl?: string;
  lat?: number;
  lon?: number;
  radiusM?: 5000 | 10000 | 15000 | 25000;
  facets?: Facet[];
  persistSignals?: boolean;
}

export interface SocialRecommendationsResponse {
  query: string;
  analyzedInstagramUrl: InstagramSignalItem | null;
  places: SocialRecommendedPlace[];
  youtube: YouTubeRecommendationItem[];
  instagram: InstagramSignalItem[];
  facebook: FacebookRecommendationItem[];
  /** Social posts already stored in the database, grouped by their spot. */
  mediaSpots: MediaSpotDTO[];
  providers: {
    geoapify: 'active' | 'unconfigured';
    youtube: 'youtube_api' | 'firecrawl_oembed' | 'none';
    instagram: 'graph_api' | 'scrapecreators' | 'firecrawl' | 'public_rss' | 'none';
    facebook: 'scrapecreators' | 'firecrawl' | 'none';
    stored?: {
      spots: number;
      media: number;
      byPlatform: Record<string, number>;
    };
    live?: {
      spots: number;
      media: number;
      byPlatform: Record<string, number>;
      cached: boolean;
      runId: string | null;
    };
    instagramOAuth: {
      configuredForDeploy: boolean;
      redirectUri: string;
      connected: boolean;
    };
    /** Geo-fence audit: posts are only kept when they name a place in radius. */
    fence: {
      radiusM: number | null;
      youtube: SocialFenceDropped & { kept: number };
      instagram: SocialFenceDropped & { kept: number };
      facebook: SocialFenceDropped & { kept: number };
      mediaSpots: { kept: number; dropped: number };
    };
  };
}

async function persistDiscoveredSignals(
  ytItems: YouTubeRecommendationItem[],
  igItems: InstagramSignalItem[],
  fbItems: FacebookRecommendationItem[],
): Promise<void> {
  try {
    for (const item of ytItems.slice(0, 8)) {
      await db.execute(sql`
        INSERT INTO signal (source, source_id, url, title, raw_text, language, status, geo_hint)
        SELECT
          'YOUTUBE',
          ${item.videoId},
          ${item.url},
          ${item.title},
          ${`${item.title}\n\n${item.description}`},
          'en',
          'RAW',
          ${JSON.stringify({ nameVariants: item.mentionedLocations })}::jsonb
        WHERE NOT EXISTS (
          SELECT 1 FROM signal WHERE source = 'YOUTUBE' AND source_id = ${item.videoId}
        )
      `);
    }

    for (const item of igItems.slice(0, 8)) {
      await db.execute(sql`
        INSERT INTO signal (source, source_id, url, title, raw_text, language, status, geo_hint)
        SELECT
          'INSTAGRAM_HASHTAG',
          ${item.shortcode},
          ${item.url},
          ${item.title},
          ${`${item.title}\n\n${item.caption}`},
          'en',
          'RAW',
          ${JSON.stringify({ nameVariants: item.mentionedLocations })}::jsonb
        WHERE NOT EXISTS (
          SELECT 1 FROM signal WHERE source = 'INSTAGRAM_HASHTAG' AND source_id = ${item.shortcode}
        )
      `);
    }

    for (const item of fbItems.slice(0, 8)) {
      await db.execute(sql`
        INSERT INTO signal (source, source_id, url, title, raw_text, language, status, geo_hint)
        SELECT
          'FACEBOOK_GROUP',
          ${item.id},
          ${item.url},
          ${item.title},
          ${`${item.title}\n\n${item.caption}`},
          'en',
          'RAW',
          ${JSON.stringify({ nameVariants: item.mentionedLocations })}::jsonb
        WHERE NOT EXISTS (
          SELECT 1 FROM signal WHERE source = 'FACEBOOK_GROUP' AND source_id = ${item.id}
        )
      `);
    }
  } catch {
    // Non-blocking: recommendations still return even if signal archival skips
  }
}

const matchesLocationName = (placeName: string, locationTerms: string[]): boolean => {
  const lower = placeName.toLowerCase();
  return locationTerms.some((term) => {
    const t = term.toLowerCase().trim();
    return t.length >= 3 && (lower.includes(t) || t.includes(lower));
  });
};

/**
 * Resolves a free-text query such as "Coimbatore temples" against the reviewed
 * town catalog before hitting external geocoders. This keeps text-only social
 * searches centred on the intended town instead of a generic keyword.
 */
async function resolveTownFromQuery(
  query: string,
): Promise<{ name: string; lat: number; lon: number } | null> {
  const normalized = query.toLowerCase();
  try {
    const result = await db.execute(sql`
      SELECT
        t.name_en,
        ST_Y(t.location::geometry) AS lat,
        ST_X(t.location::geometry) AS lon
      FROM town t
      WHERE length(t.name_en) >= 4
        AND position(lower(t.name_en) in ${normalized}) > 0
      ORDER BY length(t.name_en) DESC
      LIMIT 1
    `);
    const row = toRows<{ name_en: unknown; lat: unknown; lon: unknown }>(result)[0];
    if (!row) return null;
    const lat = Number(row.lat);
    const lon = Number(row.lon);
    if (!Number.isFinite(lat) || !Number.isFinite(lon)) return null;
    return { name: String(row.name_en ?? 'Coimbatore'), lat, lon };
  } catch {
    return null;
  }
}

/**
 * Generates multi-source travel recommendations across verified dossiers, Geoapify Places,
 * YouTube videos/reels, and Instagram public/Graph API posts.
 */
export async function getSocialRecommendations(
  input: SocialRecommendInput = {},
): Promise<SocialRecommendationsResponse> {
  const urlInput = input.instagramUrl?.trim() || (input.query?.trim() && /^https?:\/\//i.test(input.query.trim()) ? input.query.trim() : undefined);
  const analyzedInstagramUrl =
    urlInput && /instagram\.com/i.test(urlInput)
      ? await analyzeInstagramUrl(urlInput)
      : null;

  let extractedTerms = analyzedInstagramUrl?.mentionedLocations ?? [];
  if (urlInput && /youtube\.com|youtu\.be/i.test(urlInput)) {
    const vid = extractYouTubeVideoId(urlInput);
    if (vid) {
      const ctx = await fetchYouTubeVideoContext(vid).catch(() => null);
      if (ctx) {
        const ytTerms = extractTourismPlaceCandidatesFromTitle(
          `${ctx.title} ${ctx.description} ${ctx.keywords.join(' ')} ${ctx.transcriptExcerpt}`,
        );
        if (ytTerms.length > 0) {
          extractedTerms = ytTerms;
        } else if (ctx.title) {
          extractedTerms = [ctx.title.replace(/[|#[\]()]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 80)];
        }
      }
    }
  }

  let hasViewport = typeof input.lat === 'number' && typeof input.lon === 'number';
  let center = hasViewport
    ? { lat: input.lat!, lng: input.lon! }
    : { lat: 11.0168, lng: 76.9558 };

  const cleanTextQuery =
    input.query?.trim() && !/^https?:\/\//i.test(input.query.trim())
      ? input.query.trim()
      : undefined;
  const pointLookupTerm =
    extractedTerms.find((t) => t.toLowerCase() !== 'coimbatore') ||
    extractedTerms[0] ||
    cleanTextQuery;

  let resolvedFromLinkOrText: { name: string; lat: number; lon: number } | null = null;
  if (!hasViewport && cleanTextQuery) {
    const townCenter = await resolveTownFromQuery(cleanTextQuery).catch(() => null);
    if (townCenter) {
      center = { lat: townCenter.lat, lng: townCenter.lon };
      resolvedFromLinkOrText = townCenter;
      hasViewport = true;
    }
  }
  if (!hasViewport && pointLookupTerm) {
    // Always resolve point from Google first, then Photon/Wikipedia
    const gpCenter = await geocodePlaceWithGeoapify(pointLookupTerm).catch(() => null);
    resolvedFromLinkOrText = gpCenter
      ? { name: gpCenter.name, lat: gpCenter.lat, lon: gpCenter.lon }
      : await resolveDestinationCenter(pointLookupTerm).catch(() => null);
    if (resolvedFromLinkOrText) {
      center = { lat: resolvedFromLinkOrText.lat, lng: resolvedFromLinkOrText.lon };
      hasViewport = true;
    }
  }

  const revArea = hasViewport
    ? await reverseGeocode({ lat: center.lat, lon: center.lng }).catch(() => null)
    : null;
  const areaHint =
    resolvedFromLinkOrText?.name ||
    pickTourismAreaLabel(revArea) ||
    (extractedTerms[0] && extractedTerms[0].toLowerCase() !== 'coimbatore'
      ? extractedTerms[0]
      : null) ||
    'Coimbatore';

  const effectiveQuery =
    cleanTextQuery ||
    (extractedTerms.length > 0
      ? extractedTerms.slice(0, 3).join(' ')
      : `${areaHint} waterfalls hills temples tourism`);

  if (cleanTextQuery && !isTourismQuery(cleanTextQuery).allowed) {
    const metaCfg = getMetaOAuthConfig();
    return {
      query: cleanTextQuery,
      analyzedInstagramUrl: null,
      places: [],
      youtube: [],
      instagram: [],
      facebook: [],
      mediaSpots: [],
      providers: {
        geoapify: hasPlacesProvider() ? 'active' : 'unconfigured',
        youtube: 'none',
        instagram: 'none',
        facebook: 'none',
        stored: { spots: 0, media: 0, byPlatform: {} },
        live: { spots: 0, media: 0, byPlatform: {}, cached: false, runId: null },
        instagramOAuth: {
          configuredForDeploy: Boolean(metaCfg.clientId && metaCfg.configId && metaCfg.redirectUri),
          redirectUri: metaCfg.redirectUri,
          connected: metaCfg.hasInstagramToken && metaCfg.hasBusinessAccountId,
        },
        fence: {
          radiusM: null,
          youtube: { kept: 0, noPlace: 0, outsideRadius: 0, duplicate: 0 },
          instagram: { kept: 0, noPlace: 0, outsideRadius: 0, duplicate: 0 },
          facebook: { kept: 0, noPlace: 0, outsideRadius: 0, duplicate: 0 },
          mediaSpots: { kept: 0, dropped: 0 },
        },
      },
    };
  }

  const radiusM = input.radiusM ?? 5000;
  // Stage 1: Crawl DB + Geoapify Places inside radius FIRST
  const [catalogNearby, catalogSearch, placeProviderResults] = await Promise.all([
    hasViewport
      ? getNearbyPlaceCards({
          lat: center.lat,
          lon: center.lng,
          radiusM,
          facets: input.facets,
          limit: 12,
        }).catch(() => [])
      : Promise.resolve([]),
    searchPlaceCards({
      q: cleanTextQuery || '',
      facets: input.facets ?? [],
      limit: 12,
    }).catch(() => []),
    hasViewport
      ? crawlTourismRadius(center.lat, center.lng, radiusM, cleanTextQuery || extractedTerms.slice(0, 2).join(' ')).catch(() => [])
      : getTrendingPlacesInRegion(),
  ]);

  // Stage 2: Move on to fetching tourism-defined places by provided keywords strictly inside radius
  const webDiscovery = await discoverTourismSpotsNearby({
    lat: center.lat,
    lon: center.lng,
    radiusM,
    facets: input.facets,
    areaHint,
    keywords: [
      ...(cleanTextQuery ? [cleanTextQuery] : []),
      ...extractedTerms.slice(0, 3),
    ],
  }).catch(() => ({ spots: [], unverifiedSpots: [], areaLabel: areaHint, socialVideos: [] }));

  const tourismAnchors: TourismSearchAnchor[] = [
    ...catalogNearby.slice(0, 8).map((card) => ({
      name: card.name.en,
      nameTa: card.name.ta,
      facets: card.facets,
    })),
    ...webDiscovery.spots.slice(0, 8).map((spot) => ({
      name: spot.name,
      nameTa: null,
      facets: spot.facets,
    })),
    ...placeProviderResults.slice(0, 5).map((place) => ({
      name: place.name,
      nameTa: null,
      facets: null,
    })),
    ...catalogSearch.slice(0, 4).map((card) => ({
      name: card.name.en,
      nameTa: card.name.ta,
      facets: card.facets,
    })),
  ];
  const tourismQueries = buildTourismSearchQueries({
    anchors: tourismAnchors,
    areaName: input.query?.trim() ? null : areaHint,
    userQuery:
      input.query?.trim() ||
      (extractedTerms.length > 0 ? extractedTerms.slice(0, 3).join(' ') : null),
    limit: 6,
  });

  const allAnchorNames = [
    ...catalogNearby.slice(0, 8).map((card) => card.name.en),
    ...webDiscovery.spots.slice(0, 10).map((spot) => spot.name),
    ...placeProviderResults.slice(0, 5).map((place) => place.name),
    ...catalogSearch.slice(0, 4).map((card) => card.name.en),
  ];
  const knownLabels = Array.from(
    new Set(
      allAnchorNames
        .map((name) => name.trim())
        .filter(Boolean),
    ),
  );

  const storedPlaceSlugs = input.query?.trim()
    ? [...catalogNearby, ...catalogSearch].map((card) => card.slug)
    : [];

  // Run live media discovery around the user's location when available.
  // This finds tourist spots from fresh social posts (Instagram, YouTube, Facebook)
  // near the user's coordinates, not just from the static catalog.
  const liveMediaDiscovery = hasViewport
    ? discoverMedia({
        center: { lat: center.lat, lon: center.lng },
        radiusM,
        query: input.query?.trim() || null,
        platforms: ['instagram', 'facebook', 'youtube'],
        force: false,
        limit: 30,
        maxScrapes: 2,
      }).catch(() => null)
    : Promise.resolve(null);

  const [ytDiscovery, igDiscovery, fbDiscovery, storedSpots, liveMedia] = await Promise.all([
    discoverYouTubeVideos({ queries: tourismQueries, knownLabels, limit: 6 }),
    discoverInstagramMedia({ queries: tourismQueries, knownLabels, limit: 6 }),
    discoverFacebookPosts({ queries: tourismQueries, knownLabels, limit: 6 }),
    loadStoredMediaSpots({
      query: input.query?.trim() || null,
      placeSlugs: storedPlaceSlugs,
      center: hasViewport ? { lat: center.lat, lon: center.lng } : null,
      radiusM: hasViewport ? radiusM : null,
      limit: 40,
    }).catch(() => []),
    liveMediaDiscovery,
  ]);

  const storedSignalsByPlace = new Map<string, SocialRecommendedPlace['matchedSignals']>();
  const storedSpotByPlaceSlug = new Map<string, MediaSpotDTO>();
  const storedByPlatform: Record<string, number> = {};
  let storedMediaCount = 0;
  for (const spot of storedSpots) {
    for (const item of spot.media) {
      storedMediaCount += 1;
      storedByPlatform[item.platform] = (storedByPlatform[item.platform] ?? 0) + 1;
    }
    if (!spot.place) continue;
    const existingSpot = storedSpotByPlaceSlug.get(spot.place.slug);
    if (!existingSpot || existingSpot.media.length < spot.media.length) {
      storedSpotByPlaceSlug.set(spot.place.slug, spot);
    }
    const signals = storedSignalsByPlace.get(spot.place.slug) ?? [];
    for (const item of spot.media) {
      if (item.platform === 'TIKTOK') continue;
      signals.push({
        platform: item.platform,
        title: item.title || item.caption?.slice(0, 100) || spot.name,
        url: item.url,
      });
    }
    storedSignalsByPlace.set(spot.place.slug, signals.slice(0, 6));
  }

  // Process live media discovery results - these are fresh social posts
  // discovered around the user's location. Convert them into the same
  // MediaSpotDTO format so they can be returned and displayed on the map.
  const liveSpots: MediaSpotDTO[] = [];
  const liveByPlatform: Record<string, number> = {};
  let liveMediaCount = 0;
  if (liveMedia?.spots?.length) {
    for (const spot of liveMedia.spots) {
      for (const item of spot.media) {
        liveMediaCount += 1;
        liveByPlatform[item.platform] = (liveByPlatform[item.platform] ?? 0) + 1;
      }
      // Convert live media spot to our DTO format
      liveSpots.push({
        id: spot.id,
        slug: spot.slug,
        name: spot.name,
        nameTa: spot.nameTa,
        lat: spot.lat,
        lon: spot.lon,
        distanceM: spot.distanceM,
        radiusM: spot.radiusM,
        status: spot.status,
        ownership: spot.ownership,
        accessHint: spot.accessHint,
        mediaCount: spot.mediaCount,
        platformCounts: spot.platformCounts,
        coverImageUrl: spot.coverImageUrl,
        coverSourceUrl: spot.coverSourceUrl,
        score: spot.score,
        lastSeenAt: spot.lastSeenAt,
        place: spot.place,
        media: spot.media.slice(0, 60),
      });
    }
  }

  const combinedIg = analyzedInstagramUrl
    ? [
        analyzedInstagramUrl,
        ...igDiscovery.items.filter(
          (item: InstagramSignalItem) => item.shortcode !== analyzedInstagramUrl.shortcode,
        ),
      ]
    : igDiscovery.items;

  if (
    input.persistSignals !== false &&
    (ytDiscovery.items.length > 0 || combinedIg.length > 0 || fbDiscovery.items.length > 0)
  ) {
    void persistDiscoveredSignals(ytDiscovery.items, combinedIg, fbDiscovery.items);
  }

  const recommendations: SocialRecommendedPlace[] = [];
  const seenKeys = new Set<string>();

  const collectSignalsForPlace = (name: string, slug: string) => {
    // Stored (database) posts come first: they are already tied to the exact
    // reviewed place, while live results still need name matching.
    const matched: SocialRecommendedPlace['matchedSignals'] = [
      ...(storedSignalsByPlace.get(slug) ?? []),
    ];
    const seenUrls = new Set(matched.map((signal) => signal.url));
    let youtubeCount = 0;
    let instagramCount = 0;
    let facebookCount = 0;

    for (const yt of ytDiscovery.items) {
      if (youtubeCount >= 2) break;
      if (
        matchesLocationName(name, yt.mentionedLocations) ||
        yt.title.toLowerCase().includes(name.toLowerCase().split(' ')[0])
      ) {
        if (!seenUrls.has(yt.url)) {
          matched.push({ platform: 'YOUTUBE', title: yt.title, url: yt.url });
          seenUrls.add(yt.url);
        }
        youtubeCount += 1;
      }
    }
    for (const ig of combinedIg) {
      if (instagramCount >= 2) break;
      if (
        matchesLocationName(name, ig.mentionedLocations) ||
        ig.caption.toLowerCase().includes(name.toLowerCase().split(' ')[0])
      ) {
        if (!seenUrls.has(ig.url)) {
          matched.push({ platform: 'INSTAGRAM', title: ig.title, url: ig.url });
          seenUrls.add(ig.url);
        }
        instagramCount += 1;
      }
    }
    for (const fb of fbDiscovery.items) {
      if (facebookCount >= 2) break;
      if (
        matchesLocationName(name, fb.mentionedLocations) ||
        fb.title.toLowerCase().includes(name.toLowerCase().split(' ')[0])
      ) {
        if (!seenUrls.has(fb.url)) {
          matched.push({ platform: 'FACEBOOK', title: fb.title, url: fb.url });
          seenUrls.add(fb.url);
        }
        facebookCount += 1;
      }
    }
    return matched.slice(0, 6);
  };

  for (const card of [...catalogNearby, ...catalogSearch]) {
    if (seenKeys.has(card.slug)) continue;
    seenKeys.add(card.slug);
    const dist =
      typeof input.lat === 'number' && typeof input.lon === 'number'
        ? haversineMeters({ lat: input.lat, lon: input.lon }, card.accessPoint)
        : card.distance?.kind === 'ROAD'
          ? card.distance.roadKm * 1000
          : card.distance?.kind === 'CROW'
            ? card.distance.crowM
            : null;
    if (hasViewport && dist !== null && dist > radiusM) continue;
    const signals = collectSignalsForPlace(card.name.en, card.slug);
    const boost = signals.length * 1.5;

    recommendations.push({
      id: card.slug,
      slug: card.slug,
      name: card.name.en,
      nameTa: card.name.ta,
      summary: card.summary.en,
      lat: card.accessPoint.lat,
      lon: card.accessPoint.lon,
      distanceM: dist,
      rating: null,
      reviewCount: null,
      photos: card.thumbnailUrl ? [card.thumbnailUrl] : [],
      source: 'CATALOG',
      dossierUrl: `/place/${card.slug}`,
      directionsUrl: `https://www.google.com/maps/dir/?api=1&destination=${card.accessPoint.lat},${card.accessPoint.lon}`,
      wikipedia: null,
      matchedSignals: signals,
      recommendationScore: Number((8 + boost).toFixed(2)),
    });
  }

  for (const gp of placeProviderResults) {
    const mapped = placeToCard(gp);
    if (seenKeys.has(gp.place_id) || seenKeys.has(mapped.slug)) {
      continue;
    }
    seenKeys.add(gp.place_id);
    seenKeys.add(mapped.slug);

    const dist =
      typeof input.lat === 'number' && typeof input.lon === 'number'
        ? haversineMeters({ lat: input.lat, lon: input.lon }, mapped.accessPoint)
        : null;
    if (hasViewport && dist !== null && dist > radiusM) continue;

    const signals = collectSignalsForPlace(mapped.name.en, mapped.slug);
    const gpScore =
      (mapped.rating ?? 4.0) * Math.log10((mapped.reviewCount ?? 10) + 10) +
      signals.length * 1.5 +
      (dist !== null ? Math.max(0, 2 - dist / 15000) : 0);

    recommendations.push({
      id: mapped.googlePlaceId,
      slug: mapped.slug,
      name: mapped.name.en,
      nameTa: mapped.name.ta,
      summary: mapped.summary.en,
      lat: mapped.accessPoint.lat,
      lon: mapped.accessPoint.lon,
      distanceM: dist,
      rating: mapped.rating ?? null,
      reviewCount: mapped.reviewCount ?? null,
      photos: mapped.photos,
      source: 'GEOAPIFY',
      dossierUrl: `/place/${mapped.slug}`,
      directionsUrl: `https://www.google.com/maps/dir/?api=1&destination=${mapped.accessPoint.lat},${mapped.accessPoint.lon}`,
      wikipedia: null,
      matchedSignals: signals,
      recommendationScore: Number(gpScore.toFixed(2)),
    });
  }

  for (const spot of webDiscovery.spots) {
    if (hasViewport && spot.distanceM > radiusM) continue;
    if (seenKeys.has(spot.slug)) continue;
    const dup = recommendations.find(
      (existing) =>
        existing.name.toLowerCase().replace(/[^a-z0-9]/g, '') ===
          spot.name.toLowerCase().replace(/[^a-z0-9]/g, '') ||
        haversineMeters({ lat: existing.lat, lon: existing.lon }, { lat: spot.lat, lon: spot.lon }) <=
          180,
    );
    if (dup) {
      if (dup.photos.length === 0 && spot.thumbnailUrl) dup.photos = [spot.thumbnailUrl];
      continue;
    }
    seenKeys.add(spot.slug);

    const extraSignals = collectSignalsForPlace(spot.name, spot.slug);
    const seenUrls = new Set(extraSignals.map((s) => s.url));
    const combinedSignals = [
      ...spot.videos.map((v) => ({
        platform: v.platform,
        title: v.title,
        url: v.url,
      })),
    ];
    for (const s of extraSignals) {
      if (!seenUrls.has(s.url)) {
        seenUrls.add(s.url);
        combinedSignals.push(s);
      }
    }

    recommendations.push({
      id: spot.slug,
      slug: spot.slug,
      name: spot.name,
      nameTa: spot.name,
      summary: spot.summary,
      lat: spot.lat,
      lon: spot.lon,
      distanceM: spot.distanceM,
      rating: null,
      reviewCount: null,
      photos: spot.photos.length > 0 ? spot.photos : spot.thumbnailUrl ? [spot.thumbnailUrl] : [],
      source: 'WEB_TOURISM',
      dossierUrl: `/place/${spot.slug}`,
      directionsUrl: `https://www.google.com/maps/dir/?api=1&destination=${spot.lat},${spot.lon}`,
      wikipedia: spot.wikipediaUrl
        ? {
            title: spot.wikipediaTitle ?? spot.name,
            summary: spot.wikipediaExtract ?? spot.summary,
            historyExcerpt: null,
            pageUrl: spot.wikipediaUrl,
            thumbnailUrl: spot.thumbnailUrl,
          }
        : null,
      matchedSignals: combinedSignals.slice(0, 6),
      recommendationScore: Number((spot.score / 5 + combinedSignals.length * 1.5).toFixed(2)),
    });
  }

  recommendations.sort((a, b) => b.recommendationScore - a.recommendationScore);

  const topPlaces = recommendations.slice(0, 20);
  const photoDeadline = new Promise<void>((resolve) => {
    setTimeout(resolve, 1_800);
  });
  await Promise.race([
    Promise.all([
      ...topPlaces.slice(0, 6).map(async (place) => {
        place.wikipedia = await getLocationWikipediaHistory(place.name, {
          lat: place.lat,
          lon: place.lon,
        }).catch(() => null);
      }),
      ...topPlaces
        .filter((place) => place.photos.length === 0)
        .slice(0, 12)
        .map(async (place) => {
          const url = await resolveFastPlaceImageUrl({
            slug: place.slug,
            name: place.name,
            lat: place.lat,
            lon: place.lon,
          }).catch(() => null);
          if (url) place.photos = [url];
        }),
    ]),
    photoDeadline,
  ]);

  const metaCfg = getMetaOAuthConfig();

  // Also include any stored spots that don't have a matching place, but keep only
  // the best ones (by score) to avoid flooding the response.
  const storedSpotIds = new Set<string>();
  for (const spot of storedSpots) {
    if (spot.place) storedSpotIds.add(spot.id);
  }
  const extraStoredSpots = storedSpots
    .filter((spot) => !storedSpotIds.has(spot.id))
    .sort((a, b) => b.score - a.score)
    .slice(0, 12);

  // Combine stored and live spots, deduplicating by slug
  const allSpots = new Map<string, MediaSpotDTO>();
  for (const spot of [...Array.from(storedSpotByPlaceSlug.values()), ...extraStoredSpots, ...liveSpots]) {
    const existing = allSpots.get(spot.slug);
    if (!existing || existing.media.length < spot.media.length) {
      allSpots.set(spot.slug, spot);
    }
  }

  const mergedYoutube = [...ytDiscovery.items];
  const seenYtIds = new Set(mergedYoutube.map((v) => v.videoId));
  for (const vid of webDiscovery.socialVideos) {
    if (!vid.videoId || seenYtIds.has(vid.videoId)) continue;
    seenYtIds.add(vid.videoId);
    mergedYoutube.push({
      videoId: vid.videoId,
      url: vid.url,
      title: vid.title,
      channelTitle: vid.channelTitle ?? 'YouTube Creator',
      description: '',
      thumbnailUrl: vid.thumbnailUrl ?? undefined,
      mentionedLocations: [],
      hashtags: extractHashtags(vid.title),
      source: 'public_search',
      publishedAt: vid.publishedAt ?? undefined,
    });
    if (mergedYoutube.length >= 12) break;
  }

  // Hard geo-fence: a post is only shown when it names one of the places in
  // this result set and that place is inside the requested radius. This stops
  // "waterfalls near Coimbatore" from surfacing Colorado or Bali clips.
  const fencePlaces = recommendations.map((place) => ({
    id: place.id,
    slug: place.slug,
    name: place.name,
    nameTa: place.nameTa,
    distanceM: place.distanceM,
  }));
  const fenceRadius = hasViewport ? radiusM : null;
  const youtubeFence = fenceSocialItems(mergedYoutube, fencePlaces, { radiusM: fenceRadius });
  const instagramFence = fenceSocialItems(combinedIg, fencePlaces, { radiusM: fenceRadius });
  const facebookFence = fenceSocialItems(fbDiscovery.items, fencePlaces, { radiusM: fenceRadius });

  // Stored and live spots were pre-filtered at 1.4× radius; enforce the true
  // radius here so the response cannot leak just-outside places.
  const allSpotList = Array.from(allSpots.values());
  const fencedSpots = hasViewport
    ? allSpotList.filter(
        (spot) => Number.isFinite(spot.distanceM) && spot.distanceM <= radiusM,
      )
    : allSpotList;

  return {
    query: effectiveQuery,
    analyzedInstagramUrl,
    places: topPlaces,
    youtube: youtubeFence.kept,
    instagram: instagramFence.kept,
    facebook: facebookFence.kept,
    mediaSpots: fencedSpots,
    providers: {
      geoapify: hasPlacesProvider() ? 'active' : 'unconfigured',
      youtube: ytDiscovery.mode,
      instagram: igDiscovery.mode,
      facebook: fbDiscovery.mode,
      stored: {
        spots: storedSpots.length,
        media: storedMediaCount,
        byPlatform: storedByPlatform,
      },
      live: {
        spots: liveSpots.length,
        media: liveMediaCount,
        byPlatform: liveByPlatform,
        cached: liveMedia?.stats?.cached ?? false,
        runId: liveMedia?.stats?.runId ?? null,
      },
      instagramOAuth: {
        configuredForDeploy: Boolean(metaCfg.clientId && metaCfg.configId && metaCfg.redirectUri),
        redirectUri: metaCfg.redirectUri,
        connected: metaCfg.hasInstagramToken && metaCfg.hasBusinessAccountId,
      },
      fence: {
        radiusM: fenceRadius,
        youtube: { kept: youtubeFence.kept.length, ...youtubeFence.dropped },
        instagram: { kept: instagramFence.kept.length, ...instagramFence.dropped },
        facebook: { kept: facebookFence.kept.length, ...facebookFence.dropped },
        mediaSpots: {
          kept: fencedSpots.length,
          dropped: allSpotList.length - fencedSpots.length,
        },
      },
    },
  };
}

export interface SocialVideoSignalSet {
  youtube: YouTubeRecommendationItem[];
  instagram: InstagramSignalItem[];
  facebook: FacebookRecommendationItem[];
}

/**
 * Lightweight social-only discovery for Telegram digests: builds tourism
 * queries from the selected places and returns YouTube, Instagram and Facebook
 * posts without running the full Google/Web place crawl.
 */
export async function discoverSocialVideoSignals(
  input: {
    anchors?: TourismSearchAnchor[] | null;
    areaName?: string | null;
    userQuery?: string | null;
    limit?: number;
  } = {},
): Promise<SocialVideoSignalSet> {
  const anchors = input.anchors ?? [];
  const queries = buildTourismSearchQueries({
    anchors,
    areaName: input.areaName ?? null,
    userQuery: input.userQuery ?? null,
    limit: input.limit ?? 6,
  });
  const knownLabels = anchors.map((anchor) => anchor.name).filter(Boolean);

  const [youtube, instagram, facebook] = await Promise.all([
    discoverYouTubeVideos({ queries, knownLabels, limit: 6 }).catch(() => ({
      items: [] as YouTubeRecommendationItem[],
      mode: 'none' as const,
    })),
    discoverInstagramMedia({ queries, knownLabels, limit: 6 }).catch(() => ({
      items: [] as InstagramSignalItem[],
      mode: 'none' as const,
    })),
    discoverFacebookPosts({ queries, knownLabels, limit: 6 }).catch(() => ({
      items: [] as FacebookRecommendationItem[],
      mode: 'none' as const,
    })),
  ]);

  return {
    youtube: youtube.items,
    instagram: instagram.items,
    facebook: facebook.items,
  };
}
