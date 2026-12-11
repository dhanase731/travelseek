import { sql } from 'drizzle-orm';
import { db } from '@/db/client';
import { mapPlaceCard, placeCardSelect, type PlaceCardRow } from '@/db/queries/places';
import { getTownCatalog } from '@/db/queries/towns';
import { int, iso, num, toRows } from '@/db/queries/util';
import { badRequest, runApi } from '@/lib/api/errors';
import { CACHE_CONTROL, jsonResponse } from '@/lib/api/respond';
import { haversineMeters } from '@/lib/geo';
import { crawlTourismRadius, mapPlaceTypesToFacets, toNearbyPlaceCard } from '@/lib/places/geoapify';
import { discoverTourismSpotsNearby } from '@/lib/places/web-tourism-discovery';
import { TOURISM_HINT_RE } from '@/lib/search/tourism';
import { assessTourismContent } from '@/lib/social/tourism';
import type { Facet } from '@/lib/taxonomy';
import type {
  HiddenSpotDto,
  HiddenSpotMediaDto,
  HiddenSpotsResponse,
} from '@/lib/types';

export const runtime = 'nodejs';

const DEFAULT_RADIUS_M = 60_000;
const MIN_RADIUS_M = 5_000;
const MAX_RADIUS_M = 60_000;
const HIDDEN_GEM_MIN_OBSCURITY = 0.5;

/**
 * "hidden places near X" is the natural way to ask for this panel. Those words
 * describe the panel itself rather than a place name, so strip them before the
 * SQL text filter. "hidden waterfall" still filters on "waterfall".
 */
const HIDDEN_RESPONSE_WORDS =
  /\b(hidden|hideout|hideaways?|offbeat|secret|undiscovered|obscure|quiet|uncrowded|gems?|tourism|tourist|places?|spots?)\b/gi;

const cleanFilterQuery = (raw: string): string =>
  raw.replace(HIDDEN_RESPONSE_WORDS, ' ').replace(/\s+/g, ' ').trim();

const FACET_QUERY_HINTS: Array<{ facet: Facet; pattern: RegExp }> = [
  {
    facet: 'WATER',
    pattern:
      /\b(water|waterfall|waterfalls|falls|cascade|dam|reservoir|lake|river|stream|boating|அருவி|நீர்வீழ்ச்சி|அணை|ஏரி)\b/i,
  },
  {
    facet: 'SACRED',
    pattern:
      /\b(temple|temples|kovil|koil|shrine|church|mosque|ashram|pilgrimage|திருக்கோயில்|கோயில்|கோவில்)\b/i,
  },
  {
    facet: 'HERITAGE',
    pattern:
      /\b(heritage|historic|history|fort|palace|museum|monument|memorial|ruins?|பாரம்பரியம்|கோட்டை)\b/i,
  },
  {
    facet: 'NATURE',
    pattern:
      /\b(nature|forest|jungle|wildlife|sanctuary|safari|hill|mountain|peak|valley|ghat|trek|hike|trail|viewpoint|view|park|garden|estate|plantation|மலை|காடு|சரணாலயம்)\b/i,
  },
];

const facetsForQuery = (query: string): Facet[] => {
  if (!query) return [];
  return FACET_QUERY_HINTS.filter((hint) => hint.pattern.test(query)).map(
    (hint) => hint.facet,
  );
};

const PLATFORMS = new Set(['INSTAGRAM', 'FACEBOOK', 'YOUTUBE', 'TIKTOK']);

type MediaRow = {
  owner_id: string;
  platform: string;
  url: string;
  thumbnail_url: string | null;
  caption: string | null;
  title: string | null;
  author_handle: string | null;
  posted_at: unknown;
  engagement: unknown;
};

type PreparedMedia = {
  dto: HiddenSpotMediaDto;
  engagement: number;
  tourismTerms: number;
};

const engagementScore = (raw: unknown): number => {
  const engagement =
    raw && typeof raw === 'object' && !Array.isArray(raw)
      ? (raw as Record<string, unknown>)
      : {};
  const value = (key: string): number => {
    const parsed = Number(engagement[key]);
    return Number.isFinite(parsed) ? parsed : 0;
  };
  return (
    Math.max(value('views'), value('plays')) +
    value('likes') * 40 +
    value('comments') * 120 +
    value('shares') * 200
  );
};

const cleanTitle = (value: string | null): string | null => {
  if (!value) return null;
  const text = value.replace(/\s+/g, ' ').trim();
  if (!text) return null;
  const pipe = text.indexOf('|');
  if (pipe > 0 && pipe <= 60) {
    const prefix = text.slice(0, pipe);
    if (!/[.!?]/.test(prefix)) return text.slice(pipe + 1).trim();
  }
  return text;
};

const truncate = (value: string, max = 150): string =>
  value.length > max ? `${value.slice(0, max - 3).trimEnd()}…` : value;

const directionsUrl = (lat: number, lon: number): string =>
  `https://www.google.com/maps/dir/?api=1&destination=${lat},${lon}`;

const mediaRowsSql = (column: 'place_id' | 'spot_id', ids: string[]) =>
  sql`
    SELECT
      ${column === 'place_id' ? sql`s.place_id` : sql`l.spot_id`} AS owner_id,
      m.platform, m.url, m.thumbnail_url, m.caption,
      coalesce(m.raw ->> 'title', m.raw ->> 'scrapedTitle') AS title,
      m.author_handle, m.posted_at, m.engagement
    FROM media_spot s
    JOIN media_spot_link l ON l.spot_id = s.id
    JOIN media_asset m ON m.id = l.media_id
    WHERE ${column === 'place_id'
      ? sql`s.place_id = ANY(${sql.param(ids)}::uuid[])`
      : sql`l.spot_id = ANY(${sql.param(ids)}::uuid[])`}
    ORDER BY m.posted_at DESC NULLS LAST
    LIMIT 160
  `;

export async function GET(
  request: Request,
  context: { params: Promise<{ slug: string }> },
): Promise<Response> {
  return runApi('GET /api/places/[slug]/hidden-spots', request, async () => {
    const { slug } = await context.params;
    const url = new URL(request.url);
    const params = url.searchParams;

    const rawQuery = (params.get('q') ?? '').trim().slice(0, 100);
    const filterQuery = cleanFilterQuery(rawQuery);
    const excludeName = (params.get('name') ?? '').trim().slice(0, 120);

    const limitRaw = params.get('limit');
    const limit = limitRaw
      ? Math.min(8, Math.max(1, Number.parseInt(limitRaw, 10) || 5))
      : 5;

    const radiusRaw = params.get('radiusM');
    const radiusM = radiusRaw
      ? Math.min(MAX_RADIUS_M, Math.max(MIN_RADIUS_M, Number.parseInt(radiusRaw, 10) || DEFAULT_RADIUS_M))
      : DEFAULT_RADIUS_M;

    const latParam = Number(params.get('lat'));
    const lonParam = Number(params.get('lon'));
    const hasParamCoords = Number.isFinite(latParam) && Number.isFinite(lonParam);

    const selectedRows = await db.execute(sql`
      SELECT
        id, slug, name_en,
        ST_Y(access_point::geometry) AS lat,
        ST_X(access_point::geometry) AS lon
      FROM public_place
      WHERE slug = ${slug}
      LIMIT 1
    `);
    const selected = toRows<{
      id: string;
      slug: string;
      name_en: string;
      lat: unknown;
      lon: unknown;
    }>(selectedRows)[0];

    const lat = selected ? num(selected.lat) : hasParamCoords ? latParam : null;
    const lon = selected ? num(selected.lon) : hasParamCoords ? lonParam : null;

    if (lat === null || lon === null) {
      throw badRequest('Provide the selected place coordinates with lat and lon.', [
        { path: 'lat', message: 'Missing coordinates.' },
      ]);
    }

    const center = { lat, lon };
    const centerSql = sql`ST_SetSRID(ST_MakePoint(${lon}, ${lat}), 4326)::geography`;
    const like = `%${filterQuery}%`;
    const startsWith = `${filterQuery}%`;
    const queryFacets = facetsForQuery(filterQuery);

    const [catalogResult, socialResult] = await Promise.all([
      db.execute(sql`
        ${placeCardSelect({ nearest: center, limit: 24 })}
        WHERE ST_DWithin(p.access_point, ${centerSql}, ${radiusM})
          AND coalesce(p.obscurity_score, 0) >= ${HIDDEN_GEM_MIN_OBSCURITY}
          AND p.facets && ARRAY['WATER','SACRED','HERITAGE','NATURE','DARK_HISTORY','INDUSTRIAL']::text[]
          AND p.slug <> ${slug}
          ${excludeName ? sql`AND lower(p.name_en) <> lower(${excludeName})` : sql``}
          ${filterQuery
            ? sql`AND (
                p.name_en ILIKE ${like}
                OR coalesce(p.name_ta, '') ILIKE ${like}
                OR coalesce(p.summary_en, '') ILIKE ${like}
                OR coalesce(p.summary_ta, '') ILIKE ${like}
                ${queryFacets.length
                  ? sql`OR p.facets && ${sql.param(queryFacets)}::text[]`
                  : sql``}
              )`
            : sql``}
        ORDER BY
          ${filterQuery
            ? sql`(CASE
                WHEN p.name_en ILIKE ${startsWith} OR coalesce(p.name_ta, '') ILIKE ${startsWith}
                THEN 0 ELSE 1 END),`
            : sql``}
          coalesce(p.obscurity_score, 0) DESC,
          crow_m ASC NULLS LAST,
          p.name_en ASC
        LIMIT 12
      `),
      db.execute(sql`
        SELECT
          s.id, s.slug, s.name, s.name_ta, s.media_count, s.platform_counts,
          s.cover_image_url, s.score, s.access_hint,
          ST_Y(s.point::geometry) AS lat,
          ST_X(s.point::geometry) AS lon,
          ST_Distance(s.point, ${centerSql}) AS distance_m
        FROM media_spot s
        WHERE s.place_id IS NULL
          AND s.media_count > 0
          AND ST_DWithin(s.point, ${centerSql}, ${radiusM})
          AND s.slug <> ${slug}
          ${excludeName ? sql`AND lower(s.name) <> lower(${excludeName})` : sql``}
          ${filterQuery
            ? sql`AND (
                s.name ILIKE ${like}
                OR coalesce(s.name_ta, '') ILIKE ${like}
                OR coalesce(s.access_hint, '') ILIKE ${like}
              )`
            : sql``}
        ORDER BY s.score DESC, s.media_count DESC, distance_m ASC
        LIMIT 10
      `),
    ]);

    const catalogRows = toRows<PlaceCardRow>(catalogResult);
    const socialRows = toRows<{
      id: string;
      slug: string;
      name: string;
      name_ta: string | null;
      media_count: number | string | null;
      platform_counts: unknown;
      cover_image_url: string | null;
      score: unknown;
      access_hint: string | null;
      lat: unknown;
      lon: unknown;
      distance_m: unknown;
    }>(socialResult);

    const placeIds = catalogRows.map((row) => row.id);
    const socialSpotIds = socialRows.map((row) => row.id);

    const [placeMediaResult, socialMediaResult] = await Promise.all([
      placeIds.length
        ? db.execute(mediaRowsSql('place_id', placeIds))
        : Promise.resolve({ rows: [] }),
      socialSpotIds.length
        ? db.execute(mediaRowsSql('spot_id', socialSpotIds))
        : Promise.resolve({ rows: [] }),
    ]);

    const preparedMedia = new Map<string, PreparedMedia[]>();
    const addMediaRows = (result: unknown) => {
      for (const row of toRows<MediaRow>(result)) {
        const platform = row.platform.toUpperCase();
        if (!PLATFORMS.has(platform) || !row.url) continue;
        const title = cleanTitle(row.title);
        const assessment = assessTourismContent(`${title ?? ''}\n${row.caption ?? ''}`);
        const prepared: PreparedMedia = {
          dto: {
            platform: platform as HiddenSpotMediaDto['platform'],
            title,
            url: row.url,
            thumbnailUrl: row.thumbnail_url,
            authorHandle: row.author_handle,
            postedAt: iso(row.posted_at),
          },
          engagement: engagementScore(row.engagement),
          tourismTerms: assessment.tourismTerms,
        };
        const list = preparedMedia.get(row.owner_id) ?? [];
        list.push(prepared);
        preparedMedia.set(row.owner_id, list);
      }
    };
    addMediaRows(placeMediaResult);
    addMediaRows(socialMediaResult);

    const mediaFor = (ownerId: string): HiddenSpotMediaDto[] =>
      [...(preparedMedia.get(ownerId) ?? [])]
        .sort((a, b) => b.engagement - a.engagement)
        .slice(0, 3)
        .map((item) => item.dto);

    const hasTourismMedia = (ownerId: string): boolean =>
      (preparedMedia.get(ownerId) ?? []).some((item) => item.tourismTerms > 0);

    const spots: HiddenSpotDto[] = [];

    for (const row of catalogRows) {
      const card = mapPlaceCard(row);
      const distanceM =
        card.distance?.kind === 'CROW'
          ? card.distance.crowM
          : Math.round(haversineMeters(center, card.accessPoint));

      if (distanceM > radiusM + 250) continue;

      spots.push({
        key: `place:${card.slug}`,
        slug: card.slug,
        name: card.name,
        summary: card.summary,
        lat: card.accessPoint.lat,
        lon: card.accessPoint.lon,
        distanceM,
        facets: card.facets,
        tag: 'HIDDEN_GEM',
        source: 'CATALOG',
        obscurityScore: num(row.obscurity_score),
        thumbnailUrl: card.thumbnailUrl,
        dossierUrl: `/place/${card.slug}`,
        directionsUrl: directionsUrl(card.accessPoint.lat, card.accessPoint.lon),
        media: mediaFor(row.id),
      });
    }

    const towns = socialRows.length ? await getTownCatalog() : [];
    const townTerms = towns
      .flatMap((town) => [town.slug.toLowerCase(), town.nameEn.toLowerCase()])
      .filter((term) => term.length >= 4);

    for (const row of socialRows) {
      const name = row.name.trim();
      const normalizedName = name.toLowerCase();
      if (
        townTerms.some(
          (term) =>
            normalizedName === term ||
            normalizedName.startsWith(`${term} `) ||
            normalizedName.endsWith(` ${term}`),
        )
      ) {
        continue;
      }

      const media = mediaFor(row.id);
      const accessHint = row.access_hint?.trim() || '';
      const tourismName =
        TOURISM_HINT_RE.test(name) ||
        TOURISM_HINT_RE.test(accessHint) ||
        hasTourismMedia(row.id);

      if (!tourismName) continue;

      const spotLat = num(row.lat);
      const spotLon = num(row.lon);
      if (spotLat === null || spotLon === null) continue;

      const distanceM = Math.round(num(row.distance_m) ?? haversineMeters(center, {
        lat: spotLat,
        lon: spotLon,
      }));
      if (distanceM > radiusM + 250) continue;

      const summaryEn =
        accessHint ||
        media.find((item) => item.title)?.title ||
        `${int(row.media_count) ?? media.length} social posts indexed`;
      const summaryTa = summaryEn;

      spots.push({
        key: `social:${row.slug}`,
        slug: row.slug,
        name: { en: name, ta: row.name_ta?.trim() || name },
        summary: { en: truncate(summaryEn), ta: truncate(summaryTa) },
        lat: spotLat,
        lon: spotLon,
        distanceM,
        facets: mapPlaceTypesToFacets([], name),
        tag: 'HIDDEN_GEM',
        source: 'SOCIAL',
        obscurityScore: null,
        thumbnailUrl: row.cover_image_url || media.find((item) => item.thumbnailUrl)?.thumbnailUrl || null,
        dossierUrl: null,
        directionsUrl: directionsUrl(spotLat, spotLon),
        media,
      });
    }

    const seenNames = new Set<string>();
    const unique = spots
      .sort((a, b) => {
        const score = (spot: HiddenSpotDto): number => {
          const obscurity = spot.obscurityScore ?? 0.62;
          const proximity = Math.max(0, 1 - spot.distanceM / Math.max(radiusM, 1));
          const socialLift = spot.source === 'SOCIAL' ? Math.min(spot.media.length, 3) * 0.8 : 0;
          return obscurity * 100 + proximity * 18 + socialLift;
        };
        return score(b) - score(a);
      })
      .filter((spot) => {
        const key = spot.name.en.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
        if (!key || seenNames.has(key)) return false;
        seenNames.add(key);
        return true;
      })
      .slice(0, limit);

    // If local DB spots inside radius are sparse (e.g., searched cities or web/social spots),
    // crawl Geoapify Places inside radius first, then move on to tourism-defined keyword crawling.
    if (unique.length < limit) {
      const seenKeys = new Set(
        unique.map((u) => u.name.en.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim()),
      );
      const excludeKey = excludeName.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();

      const [gpList, webRes] = await Promise.all([
        crawlTourismRadius(lat, lon, Math.min(radiusM, 25_000), filterQuery || undefined).catch(() => []),
        discoverTourismSpotsNearby({
          lat,
          lon,
          radiusM: Math.min(radiusM, 25_000),
          keywords: filterQuery ? [filterQuery] : undefined,
        }).catch(() => ({ spots: [], unverifiedSpots: [], areaLabel: null, socialVideos: [] })),
      ]);

      for (const spot of webRes.spots) {
        if (unique.length >= limit) break;
        const k = spot.name.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
        if (!k || k === excludeKey || seenKeys.has(k)) continue;
        if (spot.slug === slug) continue;
        if (filterQuery) {
          const hay = `${spot.name} ${spot.summary} ${spot.categoryLabel}`.toLowerCase();
          if (!hay.includes(filterQuery.toLowerCase()) && spot.hiddenGemScore < 50) continue;
        }
        seenKeys.add(k);
        unique.push({
          key: `web:${spot.slug}`,
          slug: spot.slug,
          name: { en: spot.name, ta: spot.name },
          summary: { en: truncate(spot.summary), ta: truncate(spot.summary) },
          lat: spot.lat,
          lon: spot.lon,
          distanceM: spot.distanceM,
          facets: spot.facets,
          tag: 'HIDDEN_GEM',
          source: 'SOCIAL',
          obscurityScore: Number((spot.hiddenGemScore / 100).toFixed(2)),
          thumbnailUrl: spot.thumbnailUrl,
          dossierUrl: `/place/${spot.slug}`,
          directionsUrl: directionsUrl(spot.lat, spot.lon),
          media: spot.videos.slice(0, 3).map((v) => ({
            platform: v.platform,
            title: v.title,
            url: v.url,
            thumbnailUrl: v.thumbnailUrl ?? null,
            authorHandle: v.channelTitle ?? v.authorHandle ?? null,
            postedAt: v.publishedAt ?? null,
          })),
        });
      }

      for (const gp of gpList) {
        if (unique.length >= limit) break;
        const card = toNearbyPlaceCard(gp, center);
        const k = card.name.en.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
        if (!k || k === excludeKey || seenKeys.has(k)) continue;
        const distM = card.distance?.kind === 'CROW' ? card.distance.crowM : Math.round(haversineMeters(center, card.accessPoint));
        if (distM > radiusM) continue;
        seenKeys.add(k);
        unique.push({
          key: `google:${card.slug}`,
          slug: card.slug,
          name: card.name,
          summary: card.summary,
          lat: card.accessPoint.lat,
          lon: card.accessPoint.lon,
          distanceM: distM,
          facets: card.facets,
          tag: 'HIDDEN_GEM',
          source: 'SOCIAL',
          obscurityScore: 0.6,
          thumbnailUrl: card.thumbnailUrl,
          dossierUrl: `/place/${card.slug}`,
          directionsUrl: directionsUrl(card.accessPoint.lat, card.accessPoint.lon),
          media: [],
        });
      }
    }

    const body: HiddenSpotsResponse = {
      place: {
        slug,
        name: (selected?.name_en ?? excludeName) || slug,
        lat,
        lon,
      },
      query: rawQuery,
      count: unique.length,
      spots: unique,
      generatedAt: new Date().toISOString(),
    };

    return jsonResponse(body, { cache: CACHE_CONTROL.publicRead });
  });
}
