import { after } from 'next/server';
import { badRequest, notFound, runApi } from '@/lib/api/errors';
import { getLang, ipHash } from '@/lib/api/request';
import { parseFacets, parseWithin } from '@/lib/api/query';
import { enforceRateLimit, RATE_RULES } from '@/lib/api/rate';
import { CACHE_CONTROL, jsonResponse } from '@/lib/api/respond';
import { resolveFastPlaceImageUrl } from '@/lib/media/online-images';
import { crawlTourismRadius, toNearbyPlaceCard } from '@/lib/places/geoapify';
import {
  discoverTourismSpotsNearby,
  extractTourismPlaceCandidatesFromTitle,
  mergeNearbyDiscovery,
  resolveDestinationCenter,
} from '@/lib/places/web-tourism-discovery';
import { parseIntent } from '@/lib/search/intent';
import { isTourismQuery } from '@/lib/search/tourism';
import { inRegion } from '@/lib/geo';
import { analyzeInstagramUrl } from '@/lib/social/instagram';
import { extractYouTubeVideoId } from '@/lib/social/youtube';
import { fetchYouTubeVideoContext } from '@/lib/social/youtube-public';
import { getSearchCatalog, nearestPlaceCards, searchPlaceCards } from '@/db/queries/search';
import { getTownBySlug, getTownPoint } from '@/db/queries/towns';
import type { Localized, SearchResponse, UnverifiedDiscoverySpot, ZeroResult } from '@/lib/types';
import { ensureDevice, deviceCookie, withSetCookie } from '@/lib/api/request';
import { getActiveChatIdForDevice } from '@/db/queries/location';
import { getPreferences } from '@/db/queries/preferences';
import { evaluateAndSendTelegramDigest } from '@/lib/telegram/notify';

export const runtime = 'nodejs';
export const maxDuration = 300;

const NO_MATCH: Localized = {
  en: 'No exact match — did you mean…',
  ta: 'சரியான பொருத்தம் இல்லை — இவை உங்களுக்கு உதவுமா…',
};

const OUT_OF_REGION: Localized = {
  en: 'Wild Atlas covers Coimbatore district and 60 km around it.',
  ta: 'வைல்ட் அட்லஸ் கோயம்புத்தூர் மாவட்டம் மற்றும் 60 கி.மீ சுற்றளவை மட்டுமே கொண்டுள்ளது.',
};

const TOURISM_ONLY: Localized = {
  en: 'Wild Atlas searches tourism, nature, waterfalls, temples, and heritage places around Coimbatore.',
  ta: 'வைல்ட் அட்லஸ் கோயம்புத்தூரைச் சுற்றியுள்ள சுற்றுலா, இயற்கை, அருவிகள், கோயில்கள் மற்றும் பாரம்பரிய இடங்களை மட்டுமே தேடுகிறது.',
};

export async function GET(request: Request): Promise<Response> {
  return runApi('GET /api/search', request, async () => {
    const url = new URL(request.url);
    const rawQuery = url.searchParams.get('q');
    if (rawQuery === null || rawQuery.trim().length === 0) {
      throw badRequest("Query parameter 'q' is required.", [
        { path: 'q', message: 'Required.' },
      ]);
    }
    if (rawQuery.length > 120) {
      throw badRequest("Query parameter 'q' must be at most 120 characters.", [
        { path: 'q', message: 'Too long.' },
      ]);
    }

    const { headers: rateHeaders } = await enforceRateLimit(
      ipHash(request),
      RATE_RULES.search,
    );

    const lang = getLang(request);
    const explicitTownSlug = url.searchParams.get('town');
    const facetsParam = parseFacets(url.searchParams.get('facets'));
    const within = parseWithin(url.searchParams.get('within'), 60);
    const radiusRaw = Number(url.searchParams.get('radiusM'));
    const radiusM: 5000 | 10000 | 15000 | 25000 = ([5000, 10000, 15000, 25000] as const).includes(
      radiusRaw as 5000 | 10000 | 15000 | 25000,
    )
      ? (radiusRaw as 5000 | 10000 | 15000 | 25000)
      : 5000;

    // Support direct social/video links pasted into search
    let effectiveRawQuery = rawQuery.trim();
    if (/instagram\.com/i.test(effectiveRawQuery)) {
      const analyzed = await analyzeInstagramUrl(effectiveRawQuery).catch(() => null);
      if (analyzed?.mentionedLocations?.length) {
        effectiveRawQuery = analyzed.mentionedLocations.slice(0, 2).join(' ');
      }
    } else if (/youtube\.com|youtu\.be/i.test(effectiveRawQuery)) {
      const vid = extractYouTubeVideoId(effectiveRawQuery);
      if (vid) {
        const ctx = await fetchYouTubeVideoContext(vid).catch(() => null);
        const extracted = ctx
          ? extractTourismPlaceCandidatesFromTitle(
              `${ctx.title} ${ctx.description} ${ctx.keywords.join(' ')}`,
            )
          : [];
        if (extracted.length > 0) {
          effectiveRawQuery = extracted.slice(0, 2).join(' ');
        } else if (ctx?.title) {
          effectiveRawQuery = ctx.title.replace(/[|#[\]()]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 80);
        }
      }
    }

    const catalog = await getSearchCatalog();
    const intent = parseIntent(effectiveRawQuery, catalog);

    if (!isTourismQuery(effectiveRawQuery).allowed) {
      const body: SearchResponse = {
        intent,
        count: 0,
        places: [],
        zeroResult: { reason: 'NO_MATCH', message: TOURISM_ONLY, nearest: [] },
        lang,
      };
      return jsonResponse(body, {
        cache: CACHE_CONTROL.publicRead,
        headers: rateHeaders,
      });
    }

    let explicitTown: { id: string; slug: string } | null = null;
    let townPoint: { lon: number; lat: number } | null = null;

    if (explicitTownSlug) {
      const town = await getTownBySlug(explicitTownSlug);
      if (!town) throw notFound('Town not found.');
      explicitTown = { id: town.id, slug: town.slug };
      townPoint = await getTownPoint(town.slug);
    }

    let town = explicitTown;
    if (!town && intent.townHint) {
      const hinted = await getTownBySlug(intent.townHint);
      if (hinted) {
        town = { id: hinted.id, slug: hinted.slug };
        townPoint = await getTownPoint(hinted.slug);
      }
    }

    const facets = facetsParam.length > 0 ? facetsParam : intent.facets;

    // A distance filter is only meaningful when the user explicitly chose a
    // base town. Inferred towns ("waterfalls near Coimbatore") must not hide
    // Siruvani at 67 minutes — that is exactly the dossier people came for.
    // We still attach the drive-time distance to every card.
    const distanceFilter = explicitTownSlug ? within : null;

    let places = await searchPlaceCards({
      q: intent.freeText,
      facets,
      signals: intent.signals,
      keywords: intent.keywords,
      town,
      withinMinutes: distanceFilter,
      placeHint: intent.placeHint,
      limit: 50,
    });

    // Generic category searches should read like an access board: nearest
    // first, even when the text ranking has nothing to rank.
    if (!intent.freeText && !intent.placeHint && town) {
      places = [...places].sort((a, b) => {
        const aMin = a.distance?.kind === 'ROAD' ? a.distance.driveMinutes : Infinity;
        const bMin = b.distance?.kind === 'ROAD' ? b.distance.driveMinutes : Infinity;
        return aMin - bMin || a.name.en.localeCompare(b.name.en);
      });
    }

    let searchCenter: SearchResponse['searchCenter'] = townPoint
      ? {
          name: explicitTownSlug || intent.townHint || effectiveRawQuery,
          lat: townPoint.lat,
          lon: townPoint.lon,
          radiusM,
        }
      : null;
    let unverifiedSpots: UnverifiedDiscoverySpot[] = [];

    // Only a specific, non-generic query can resolve to a destination outside
    // the corpus. Category words have already been stripped into facets, so an
    // empty freeText must never become a geocoding request.
    const specificFreeText = intent.freeText.trim();
    const shouldResolveExternal =
      Boolean(specificFreeText) &&
      (places.length < 3 || (!town && !intent.placeHint));

    if (shouldResolveExternal) {
      const resolvedDest =
        (townPoint
          ? { name: town?.slug ?? effectiveRawQuery, lat: townPoint.lat, lon: townPoint.lon }
          : await resolveDestinationCenter(specificFreeText).catch(() => null)) ??
        null;

      // Hard region guard: refuse to turn Wild Atlas into a global search box.
      if (resolvedDest && !inRegion(resolvedDest.lat, resolvedDest.lon)) {
        if (!townPoint) {
          townPoint = await getTownPoint('coimbatore');
        }
        const nearest = townPoint
          ? await nearestPlaceCards({
              lon: townPoint.lon,
              lat: townPoint.lat,
              town,
              limit: 3,
            })
          : [];
        const body: SearchResponse = {
          intent,
          count: 0,
          places: [],
          zeroResult: { reason: 'OUT_OF_REGION', message: OUT_OF_REGION, nearest },
          lang,
        };
        return jsonResponse(body, {
          cache: CACHE_CONTROL.publicRead,
          headers: rateHeaders,
        });
      }

      if (resolvedDest) {
        searchCenter = {
          name: resolvedDest.name,
          lat: resolvedDest.lat,
          lon: resolvedDest.lon,
          radiusM,
        };

        // Stage 1: Crawl all places in this radius in Google FIRST
        const keywordHint = (intent.keywords && intent.keywords.length > 0
          ? intent.keywords.join(' ')
          : effectiveRawQuery
        ).trim();
        const gpMatches = await crawlTourismRadius(
          resolvedDest.lat,
          resolvedDest.lon,
          radiusM,
          keywordHint,
        ).catch(() => []);

        // Stage 2: Move on to fetching tourism-defined places by provided keywords inside the same radius
        const webDiscovery = await discoverTourismSpotsNearby({
          lat: resolvedDest.lat,
          lon: resolvedDest.lon,
          radiusM,
          facets: facets.length > 0 ? facets : undefined,
          areaHint: resolvedDest.name,
          keywords: [effectiveRawQuery, ...(intent.keywords ?? [])],
        }).catch(() => ({ spots: [], unverifiedSpots: [], areaLabel: resolvedDest.name, socialVideos: [] }));

        const gpCards = gpMatches.map((gp) =>
          toNearbyPlaceCard(gp, { lat: resolvedDest.lat, lon: resolvedDest.lon }),
        );
        places = mergeNearbyDiscovery({
          center: { lat: resolvedDest.lat, lon: resolvedDest.lon },
          radiusM,
          facets: facets.length > 0 ? facets : undefined,
          dbPlaces: places,
          gpCards,
          webSpots: webDiscovery.spots,
          limit: 40,
        }).filter((place) => inRegion(place.accessPoint.lat, place.accessPoint.lon));
        unverifiedSpots = webDiscovery.unverifiedSpots;

        // Fast-resolve thumbnails for any external cards missing one
        const missingThumbs = places.filter((p) => !p.thumbnailUrl).slice(0, 8);
        if (missingThumbs.length > 0) {
          await Promise.race([
            Promise.allSettled(
              missingThumbs.map(async (p) => {
                const thumbUrl = await resolveFastPlaceImageUrl({
                  slug: p.slug,
                  name: p.name.en,
                  lat: p.accessPoint.lat,
                  lon: p.accessPoint.lon,
                  facets: p.facets,
                }).catch(() => null);
                if (thumbUrl) p.thumbnailUrl = thumbUrl;
              }),
            ),
            new Promise<void>((resolve) => {
              setTimeout(resolve, 1_800);
            }),
          ]);
        }
      }
    }

    let zeroResult: ZeroResult | null = null;
    if (places.length === 0) {
      if (!townPoint) {
        townPoint = await getTownPoint('coimbatore');
      }
      const nearest = townPoint
        ? await nearestPlaceCards({
            lon: townPoint.lon,
            lat: townPoint.lat,
            town,
            limit: 3,
          })
        : [];
      zeroResult = { reason: 'NO_MATCH', message: NO_MATCH, nearest };
    }

    const body: SearchResponse = {
      intent,
      count: places.length,
      places,
      unverifiedSpots,
      searchCenter,
      zeroResult,
      lang,
    };

    // Search-to-Telegram notification (debounced, best-effort)
    if (places.length > 0 && searchCenter) {
      const device = ensureDevice(request as Request);
      const chatId = await getActiveChatIdForDevice(device.id);
      if (chatId) {
        const prefs = await getPreferences(device.id);
        if (prefs.notificationsEnabled && prefs.notifyOnSearch) {
          // Keep the search response fast; the digest may take a cold social
          // discovery pass. `after` keeps the function alive for it.
          after(async () => {
            await evaluateAndSendTelegramDigest({
              deviceId: device.id,
              chatId,
              lat: searchCenter.lat,
              lon: searchCenter.lon,
              source: 'PWA',
              explicitNearby: true,
              trigger: 'SEARCH',
              radiusM,
            }).catch(() => {});
          });
        }
      }
    }

    const device = ensureDevice(request as Request);
    const response = jsonResponse(body, {
      cache: CACHE_CONTROL.publicRead,
      headers: rateHeaders,
    });
    return device.isNew ? withSetCookie(response, deviceCookie(device.id)) : response;
  });
}
