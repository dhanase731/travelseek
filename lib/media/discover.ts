import { createHash } from 'node:crypto';
import { and, desc, eq, gte, inArray, sql, type SQL } from 'drizzle-orm';
import { db } from '@/db/client';
import { place } from '@/db/schema/place';
import {
  integrationCredential,
  mediaAsset,
  mediaDiscoveryRun,
  mediaSpot,
  mediaSpotLink,
} from '@/db/schema/media';
import type { MediaSpotStatus } from '@/db/schema/media';
import { toRows } from '@/db/queries/util';
import { env } from '@/lib/env';
import { encodeGeohash, haversineMeters, inRegion } from '@/lib/geo';
import {
  isTourismSocialContent,
  socialContentText,
} from '@/lib/social/tourism';
import { resolveAreaContext, type AreaContext } from './area-context';
import { geocodePlaceLabel } from './geocode';
import {
  inferAccessHint,
  inferOwnership,
  normalizeName,
  normalizePlaceKey,
  slugifySpot,
  tokenSimilarity,
} from './normalize';
import type {
  AdapterContext,
  AdapterResult,
  DiscoveredMedia,
  DiscoveryProviderStatus,
  LatLon,
  MediaAssetDTO,
  MediaDiscoveryResponse,
  MediaDiscoveryStats,
  MediaPlatformCounts,
  MediaSpotDTO,
} from './types';

export interface DiscoverOptions {
  center: LatLon;
  radiusM: number;
  query?: string | null;
  platforms?: Array<'instagram' | 'facebook' | 'youtube'>;
  force?: boolean;
  limit?: number;
  maxScrapes?: number;
}

export interface StoredMediaQuery {
  /** Free-text query, matched against spot names, variants and linked place facets. */
  query?: string | null;
  /** Reviewed place slugs already resolved by the catalog search. */
  placeSlugs?: string[];
  /** Optional viewport anchor. When omitted the query is not distance-limited. */
  center?: LatLon | null;
  radiusM?: number | null;
  limit?: number;
}

type AdapterName = 'instagram' | 'facebook' | 'youtube';

type Adapter = (context: AdapterContext) => Promise<AdapterResult>;

interface ResolvedMedia extends DiscoveredMedia {
  resolvedLat: number | null;
  resolvedLon: number | null;
  resolvedLabel: string | null;
  sourceQuery: string | null;
}

interface MediaCluster {
  key: string;
  label: string;
  variants: string[];
  lat: number;
  lon: number;
  radiusM: number;
  items: ResolvedMedia[];
  ownership: ReturnType<typeof inferOwnership>;
  accessHint: string | null;
  score: number;
  platformCounts: Record<string, number>;
  cover: ResolvedMedia | null;
}

const clampRadius = (radiusM: number): number =>
  Math.min(60_000, Math.max(1_000, Math.round(radiusM / 500) * 500));

const normalizeQuery = (query?: string | null): string | null => {
  const trimmed = query?.trim();
  return trimmed ? trimmed.slice(0, 120) : null;
};

const queryHashFor = (
  geohash: string,
  radiusM: number,
  query: string | null,
  platforms: AdapterName[],
): string =>
  createHash('sha1')
    .update(`${geohash}|${radiusM}|${query ?? ''}|${platforms.slice().sort().join(',')}`)
    .digest('hex');

const toNumber = (value: unknown): number | null => {
  if (value === null || value === undefined || value === '') return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
};

const jsonObject = (value: unknown): Record<string, unknown> => {
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
  return {};
};

const stringList = (value: unknown): string[] => {
  if (Array.isArray(value)) return value.filter((entry): entry is string => typeof entry === 'string');
  return [];
};

const mediaSortScore = (item: DiscoveredMedia): number =>
  (item.engagement.views ?? 0) / 40 +
  (item.engagement.likes ?? 0) +
  (item.engagement.comments ?? 0) * 2 +
  (item.engagement.shares ?? 0) * 3;

const recencyScore = (postedAt: Date | string | null | undefined): number => {
  if (!postedAt) return 0;
  const date = postedAt instanceof Date ? postedAt : new Date(postedAt);
  if (Number.isNaN(date.getTime())) return 0;
  const days = (Date.now() - date.getTime()) / 86_400_000;
  if (days <= 30) return 15;
  if (days <= 90) return 10;
  if (days <= 365) return 5;
  return 1;
};

const clusterScore = (cluster: MediaCluster): string => {
  const engagement = cluster.items.reduce(
    (total, item) =>
      total +
      Math.log10(
        1 +
          (item.engagement.likes ?? 0) +
          (item.engagement.comments ?? 0) * 2 +
          (item.engagement.views ?? 0) / 20 +
          (item.engagement.shares ?? 0) * 3,
      ) *
        10,
    0,
  );
  const diversity = Object.keys(cluster.platformCounts).length * 5;
  const coverage = cluster.items.length * 2.5;
  const recency = Math.max(...cluster.items.map((item) => recencyScore(item.postedAt)), 0);
  return Math.min(99_999, Math.max(0, engagement + diversity + coverage + recency)).toFixed(3);
};

const textArray = (values: string[]) =>
  values.length === 0
    ? sql`'{}'::text[]`
    : sql`ARRAY[${sql.join(
        values.map((value) => sql`${value}`),
        sql`, `,
      )}]::text[]`;

const uniqueStrings = (values: string[], limit = 12): string[] => {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const value of values) {
    const trimmed = value.trim();
    if (!trimmed) continue;
    const key = normalizeName(trimmed);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(trimmed);
    if (out.length >= limit) break;
  }
  return out;
};

/** Reads an in-flight or recent successful run for this exact query. */
async function findFreshRun(
  queryHash: string,
  center: LatLon,
  radiusM: number,
): Promise<{ id: string; startedAt: Date; modes: Record<string, string> } | null> {
  if (env.MEDIA_DISCOVERY_CACHE_MINUTES <= 0) return null;
  try {
    const rows = await db
      .select({
        id: mediaDiscoveryRun.id,
        startedAt: mediaDiscoveryRun.startedAt,
        providerModes: mediaDiscoveryRun.providerModes,
      })
      .from(mediaDiscoveryRun)
      .where(
        and(
          eq(mediaDiscoveryRun.queryHash, queryHash),
          eq(mediaDiscoveryRun.status, 'OK'),
          eq(mediaDiscoveryRun.radiusM, radiusM),
          gte(
            mediaDiscoveryRun.startedAt,
            new Date(Date.now() - env.MEDIA_DISCOVERY_CACHE_MINUTES * 60_000),
          ),
        ),
      )
      .orderBy(desc(mediaDiscoveryRun.startedAt))
      .limit(1);
    const row = rows[0];
    if (!row) return null;
    return {
      id: row.id,
      startedAt: row.startedAt,
      modes: jsonObject(row.providerModes) as Record<string, string>,
    };
  } catch {
    return null;
  }
}

async function startRun(input: {
  center: LatLon;
  radiusM: number;
  query: string | null;
  queryHash: string;
  geohash: string;
  platforms: AdapterName[];
}): Promise<string | null> {
  try {
    const rows = await db
      .insert(mediaDiscoveryRun)
      .values({
        center: `SRID=4326;POINT(${input.center.lon} ${input.center.lat})`,
        radiusM: input.radiusM,
        query: input.query,
        queryHash: input.queryHash,
        geohash: input.geohash,
        platforms: input.platforms,
        status: 'RUNNING',
      })
      .returning({ id: mediaDiscoveryRun.id });
    return rows[0]?.id ?? null;
  } catch {
    return null;
  }
}

async function finishRun(
  runId: string | null,
  input: {
    status: 'OK' | 'FAILED';
    providerModes: Record<string, string>;
    mediaFound: number;
    mediaNew: number;
    spotsFound: number;
    errors: string[];
    startedAt: number;
  },
): Promise<void> {
  if (!runId) return;
  try {
    await db
      .update(mediaDiscoveryRun)
      .set({
        status: input.status,
        providerModes: input.providerModes,
        mediaFound: input.mediaFound,
        mediaNew: input.mediaNew,
        spotsFound: input.spotsFound,
        errors: input.errors.slice(0, 20),
        finishedAt: new Date(),
        durationMs: Date.now() - input.startedAt,
      })
      .where(eq(mediaDiscoveryRun.id, runId));
  } catch {
    // Run logging is best-effort.
  }
}

const adapterLoaders: Record<AdapterName, () => Promise<Adapter>> = {
  instagram: async () => (await import('./adapters/instagram')).discoverInstagram,
  facebook: async () => (await import('./adapters/facebook')).discoverFacebook,
  youtube: async () => (await import('./adapters/youtube')).discoverYouTube,
};

async function runAdapters(
  names: AdapterName[],
  context: AdapterContext,
): Promise<{
  items: DiscoveredMedia[];
  providers: Record<AdapterName, DiscoveryProviderStatus>;
  errors: string[];
}> {
  const providers: Record<AdapterName, DiscoveryProviderStatus> = {
    instagram: { configured: false, mode: 'unavailable', items: 0, errors: [] },
    facebook: { configured: false, mode: 'unavailable', items: 0, errors: [] },
    youtube: { configured: false, mode: 'unavailable', items: 0, errors: [] },
  };
  const errors: string[] = [];
  const items: DiscoveredMedia[] = [];

  const settled = await Promise.allSettled(
    names.map(async (name) => {
      const adapter = await adapterLoaders[name]();
      const result = await adapter(context);
      return { name, result };
    }),
  );

  settled.forEach((outcome, index) => {
    const name = names[index];
    if (outcome.status === 'rejected') {
      const message = outcome.reason instanceof Error ? outcome.reason.message : 'Adapter failed.';
      providers[name] = { configured: false, mode: 'error', items: 0, errors: [message] };
      errors.push(`${name}: ${message}`);
      return;
    }
    const { result } = outcome.value;
    providers[name] = {
      configured: result.configured,
      mode: result.mode,
      items: result.items.length,
      errors: result.errors.slice(0, 5),
    };
    errors.push(...result.errors.map((error) => `${name}: ${error}`));
    items.push(...result.items);
  });

  // De-duplicate across adapters. Platform id is unique per platform.
  const deduped = new Map<string, DiscoveredMedia>();
  for (const item of items) {
    const key = `${item.platform}:${item.platformId}`;
    const existing = deduped.get(key);
    if (!existing) {
      deduped.set(key, item);
      continue;
    }
    deduped.set(key, {
      ...existing,
      ...item,
      caption: item.caption ?? existing.caption,
      thumbnailUrl: item.thumbnailUrl ?? existing.thumbnailUrl,
      engagement: {
        likes: Math.max(existing.engagement.likes ?? 0, item.engagement.likes ?? 0) || undefined,
        comments:
          Math.max(existing.engagement.comments ?? 0, item.engagement.comments ?? 0) || undefined,
        views: Math.max(existing.engagement.views ?? 0, item.engagement.views ?? 0) || undefined,
        shares: Math.max(existing.engagement.shares ?? 0, item.engagement.shares ?? 0) || undefined,
        plays: Math.max(existing.engagement.plays ?? 0, item.engagement.plays ?? 0) || undefined,
      },
    });
  }

  // Tourism guard: a place-name search can also surface disaster, crime,
  // entertainment or real-estate posts. Those must never become social spots.
  const tourismItems = [...deduped.values()].filter((item) =>
    isTourismSocialContent(socialContentText(item)),
  );

  return { items: tourismItems, providers, errors };
}

/**
 * Resolves coordinates for social items. Platform tags win; caption labels are
 * geocoded against the reviewed catalog and live OpenStreetMap/Nominatim.
 */
async function resolveLocations(
  items: DiscoveredMedia[],
  center: LatLon,
  radiusM: number,
  area: AreaContext,
): Promise<{ items: ResolvedMedia[]; errors: string[] }> {
  const errors: string[] = [];
  const geocodeCache = new Map<string, { lat: number; lon: number } | null>();
  const maxGeocodes = 10;
  let geocodes = 0;

  const resolved: ResolvedMedia[] = [];

  for (const item of items) {
    const platformLat = toNumber(item.lat);
    const platformLon = toNumber(item.lon);
    if (
      platformLat !== null &&
      platformLon !== null &&
      platformLat >= -90 &&
      platformLat <= 90 &&
      platformLon >= -180 &&
      platformLon <= 180
    ) {
      const distance = haversineMeters(center, { lat: platformLat, lon: platformLon });
      if (distance <= radiusM * 1.15) {
        resolved.push({
          ...item,
          resolvedLat: platformLat,
          resolvedLon: platformLon,
          resolvedLabel: item.locationLabel ?? area.locality ?? null,
          sourceQuery: item.discoveryQuery ?? null,
        });
      }
      continue;
    }

    const label = item.locationLabel?.trim() || null;
    if (!label) continue;

    let point = geocodeCache.get(label) ?? null;
    if (!geocodeCache.has(label)) {
      if (geocodes >= maxGeocodes) {
        geocodeCache.set(label, null);
      } else {
        geocodes += 1;
        const geocoded = await geocodePlaceLabel(label, center, radiusM);
        point = geocoded ? { lat: geocoded.lat, lon: geocoded.lon } : null;
        geocodeCache.set(label, point);
        if (!geocoded) {
          errors.push(`Could not geocode social location "${label}".`);
        }
      }
    }

    if (!point) continue;
    const distance = haversineMeters(center, point);
    if (distance > radiusM) continue;

    resolved.push({
      ...item,
      resolvedLat: point.lat,
      resolvedLon: point.lon,
      resolvedLabel: label || area.locality || null,
      geoPrecision: item.geoPrecision === 'EXACT' ? 'EXACT' : 'APPROX',
      sourceQuery: item.discoveryQuery ?? null,
    });
  }

  return { items: resolved, errors };
}

function buildClusters(items: ResolvedMedia[], area: AreaContext): MediaCluster[] {
  const grouped = new Map<string, ResolvedMedia[]>();

  for (const item of items) {
    if (item.resolvedLat === null || item.resolvedLon === null) continue;
    const label = item.resolvedLabel?.trim();
    if (!label) continue;
    const key = normalizePlaceKey(label) || normalizeName(label);
    if (!key) continue;
    const bucket = grouped.get(key) ?? [];
    bucket.push(item);
    grouped.set(key, bucket);
  }

  const clusters: MediaCluster[] = [];

  for (const [key, bucket] of grouped) {
    const labels = uniqueStrings(bucket.map((item) => item.resolvedLabel ?? ''), 8);
    const labelCounts = new Map<string, number>();
    for (const item of bucket) {
      const label = item.resolvedLabel?.trim();
      if (!label) continue;
      labelCounts.set(label, (labelCounts.get(label) ?? 0) + 1);
    }
    const label =
      [...labelCounts.entries()].sort((a, b) => b[1] - a[1] || b[0].length - a[0].length)[0]?.[0] ??
      key;

    const anchor = area.anchors
      .map((entry) => ({
        entry,
        similarity: tokenSimilarity(entry.name, label),
        distanceM: haversineMeters(
          { lat: entry.lat, lon: entry.lon },
          { lat: bucket[0].resolvedLat!, lon: bucket[0].resolvedLon! },
        ),
      }))
      .filter((entry) => entry.similarity >= 0.5 || entry.distanceM <= 350)
      .sort((a, b) => b.similarity - a.similarity || a.distanceM - b.distanceM)[0];

    const canonical = anchor?.entry.name ?? label;
    const lat = bucket.reduce((total, item) => total + (item.resolvedLat ?? 0), 0) / bucket.length;
    const lon = bucket.reduce((total, item) => total + (item.resolvedLon ?? 0), 0) / bucket.length;
    const spread = Math.max(
      ...bucket.map((item) =>
        haversineMeters(
          { lat, lon },
          { lat: item.resolvedLat ?? lat, lon: item.resolvedLon ?? lon },
        ),
      ),
      0,
    );

    const captionText = bucket
      .map((item) => `${item.caption ?? ''} ${String(item.raw?.accessHint ?? '')}`)
      .join(' ');
    const platformCounts: Record<string, number> = {};
    for (const item of bucket) platformCounts[item.platform] = (platformCounts[item.platform] ?? 0) + 1;

    const withThumb = bucket
      .filter((item) => item.thumbnailUrl)
      .sort((a, b) => mediaSortScore(b) - mediaSortScore(a));

    clusters.push({
      key,
      label: canonical,
      variants: uniqueStrings([canonical, ...labels], 12),
      lat,
      lon,
      radiusM: Math.round(Math.min(3_000, Math.max(500, spread * 0.6 + 500))),
      items: bucket.sort((a, b) => mediaSortScore(b) - mediaSortScore(a)),
      ownership: inferOwnership(captionText),
      accessHint:
        (typeof bucket[0].raw?.accessHint === 'string' ? bucket[0].raw.accessHint : null) ??
        inferAccessHint(captionText),
      score: 0,
      platformCounts,
      cover: withThumb[0] ?? null,
    });
  }

  for (const cluster of clusters) cluster.score = Number(clusterScore(cluster)) || 0;

  return clusters.sort((a, b) => b.score - a.score);
}

interface PlaceMatch {
  id: string;
  slug: string;
  nameEn: string;
  nameTa: string;
  accessStatus: string;
}

async function findPlaceMatch(cluster: MediaCluster): Promise<PlaceMatch | null> {
  try {
    const rows = await db
      .select({
        id: place.id,
        slug: place.slug,
        nameEn: place.nameEn,
        nameTa: place.nameTa,
        accessStatus: place.accessStatus,
        distanceM: sql<number>`ST_Distance(
          ${place.accessPoint},
          ST_SetSRID(ST_MakePoint(${cluster.lon}, ${cluster.lat}), 4326)::geography
        )`,
      })
      .from(place)
      .where(
        sql`ST_DWithin(
          ${place.accessPoint},
          ST_SetSRID(ST_MakePoint(${cluster.lon}, ${cluster.lat}), 4326)::geography,
          2500
        )`,
      )
      .limit(10);

    const ranked = rows
      .map((row) => {
        const similarity = Math.max(
          tokenSimilarity(row.nameEn, cluster.label),
          tokenSimilarity(row.nameTa, cluster.label),
        );
        const distanceM = toNumber(row.distanceM) ?? 99_999;
        return { row, similarity, distanceM };
      })
      .filter(
        (entry) =>
          entry.similarity >= 0.55 || entry.distanceM <= 250 || entry.similarity >= 0.35 && entry.distanceM <= 900,
      )
      .sort((a, b) => b.similarity - a.similarity || a.distanceM - b.distanceM);

    const best = ranked[0]?.row;
    if (!best) return null;
    return {
      id: best.id,
      slug: best.slug,
      nameEn: best.nameEn,
      nameTa: best.nameTa,
      accessStatus: best.accessStatus,
    };
  } catch {
    return null;
  }
}

async function upsertMedia(
  item: ResolvedMedia,
  center: LatLon,
  radiusM: number,
): Promise<{ id: string; isNew: boolean } | null> {
  try {
    const hasPoint = item.resolvedLat !== null && item.resolvedLon !== null;
    const pointSql = hasPoint
      ? sql`ST_SetSRID(ST_MakePoint(${item.resolvedLon}, ${item.resolvedLat}), 4326)::geography`
      : sql`NULL::geography`;
    const postedAtSql = item.postedAt
      ? sql`${new Date(item.postedAt).toISOString()}::timestamptz`
      : sql`NULL::timestamptz`;

    const result = await db.execute(sql`
      INSERT INTO media_asset (
        platform, platform_id, media_type, url, thumbnail_url, caption,
        author_handle, author_url, location_label, location_platform_id,
        location_source, point, geo_precision, engagement, posted_at,
        discovery_query, discovery_radius_m, raw, fetched_at, updated_at
      ) VALUES (
        ${item.platform}, ${item.platformId}, ${item.mediaType}, ${item.url},
        ${item.thumbnailUrl ?? null}, ${item.caption ?? null},
        ${item.authorHandle ?? null}, ${item.authorUrl ?? null},
        ${item.resolvedLabel ?? item.locationLabel ?? null}, ${item.locationPlatformId ?? null},
        ${item.locationSource}, ${pointSql}, ${item.geoPrecision},
        ${JSON.stringify(item.engagement)}::jsonb, ${postedAtSql},
        ${item.discoveryQuery ?? null}, ${item.discoveryRadiusM ?? radiusM},
        ${JSON.stringify({ ...item.raw, center, resolvedLabel: item.resolvedLabel })}::jsonb,
        now(), now()
      )
      ON CONFLICT (platform, platform_id) DO UPDATE SET
        media_type = EXCLUDED.media_type,
        url = EXCLUDED.url,
        thumbnail_url = COALESCE(EXCLUDED.thumbnail_url, media_asset.thumbnail_url),
        caption = COALESCE(EXCLUDED.caption, media_asset.caption),
        author_handle = COALESCE(EXCLUDED.author_handle, media_asset.author_handle),
        author_url = COALESCE(EXCLUDED.author_url, media_asset.author_url),
        location_label = COALESCE(EXCLUDED.location_label, media_asset.location_label),
        location_platform_id = COALESCE(EXCLUDED.location_platform_id, media_asset.location_platform_id),
        location_source = EXCLUDED.location_source,
        point = COALESCE(EXCLUDED.point, media_asset.point),
        geo_precision = EXCLUDED.geo_precision,
        engagement = EXCLUDED.engagement,
        posted_at = COALESCE(EXCLUDED.posted_at, media_asset.posted_at),
        discovery_query = COALESCE(EXCLUDED.discovery_query, media_asset.discovery_query),
        discovery_radius_m = EXCLUDED.discovery_radius_m,
        raw = EXCLUDED.raw,
        fetched_at = now(),
        updated_at = now()
      RETURNING id, (xmax = 0) AS inserted
    `);

    const rows = toRows<{ id: string; inserted: boolean }>(result);
    const row = rows[0];
    return row ? { id: row.id, isNew: Boolean(row.inserted) } : null;
  } catch (error) {
    const cause =
      error && typeof error === 'object' && 'cause' in error
        ? (error as { cause?: unknown }).cause
        : null;
    console.error(
      '[media] upsertMedia failed:',
      cause instanceof Error ? cause.message : error instanceof Error ? error.message : error,
    );
    return null;
  }
}

async function findExistingCandidate(cluster: MediaCluster): Promise<string | null> {
  try {
    const result = await db.execute(sql`
      SELECT id
      FROM candidate
      WHERE status NOT IN ('REJECTED', 'PUBLISHED')
        AND centroid IS NOT NULL
        AND ST_DWithin(
          centroid,
          ST_SetSRID(ST_MakePoint(${cluster.lon}, ${cluster.lat}), 4326)::geography,
          250
        )
      ORDER BY created_at DESC
      LIMIT 1
    `);
    const rows = toRows<{ id: string }>(result);
    return rows[0]?.id ?? null;
  } catch {
    return null;
  }
}

async function ensureCandidate(cluster: MediaCluster, area: AreaContext): Promise<string | null> {
  const existing = await findExistingCandidate(cluster);
  if (existing) return existing;
  try {
    const variants = cluster.variants.map((text) => ({
      text,
      script: /[\u0B80-\u0BFF]/.test(text) ? 'tamil' : 'latin',
      source: 'SOCIAL_MEDIA',
      confidence: 'MEDIUM',
    }));
    const result = await db.execute(sql`
      INSERT INTO candidate (
        name_variants, centroid, centroid_precision, centroid_source,
        nearest_settlement, district, signal_count, distinct_sources,
        novelty, proposed_facets, why_surfaced, recommended_action, status
      ) VALUES (
        ${JSON.stringify(variants)}::jsonb,
        ST_SetSRID(ST_MakePoint(${cluster.lon}, ${cluster.lat}), 4326)::geography,
        'APPROX', 'SOCIAL_MEDIA',
        ${area.locality ?? null}, ${area.district ?? area.city ?? null},
        ${cluster.items.length}, ${Object.keys(cluster.platformCounts).length},
        'NEW_TO_CORPUS', '{}'::text[],
        ${`Discovered from ${cluster.items.length} live social posts on ${Object.keys(cluster.platformCounts).join(', ')}.`},
        'PENDING', 'NEW'
      )
      RETURNING id
    `);
    const rows = toRows<{ id: string }>(result);
    return rows[0]?.id ?? null;
  } catch (error) {
    console.error(
      '[media] ensureCandidate failed:',
      error instanceof Error ? error.message : error,
    );
    return null;
  }
}

async function upsertSpot(
  cluster: MediaCluster,
  match: PlaceMatch | null,
  candidateId: string | null,
): Promise<{ id: string; slug: string } | null> {
  const status: MediaSpotStatus = match
    ? 'PLACE_LINKED'
    : candidateId
      ? 'CANDIDATE_LINKED'
      : 'SOCIAL_ONLY';
  const slug = slugifySpot(cluster.label);
  const mediaCount = cluster.items.length;
  const platformCounts = JSON.stringify(cluster.platformCounts);

  try {
    const result = await db.execute(sql`
      INSERT INTO media_spot (
        slug, name, name_ta, normalized_name, name_variants, point, radius_m,
        place_id, candidate_id, status, ownership, access_hint,
        media_count, platform_counts, cover_image_url, cover_source_url, cover_attribution,
        score, first_seen_at, last_seen_at, created_at, updated_at
      ) VALUES (
        ${slug}, ${cluster.label}, ${match?.nameTa ?? null}, ${cluster.key},
        ${textArray(cluster.variants)},
        ST_SetSRID(ST_MakePoint(${cluster.lon}, ${cluster.lat}), 4326)::geography,
        ${cluster.radiusM}, ${match?.id ?? null}, ${candidateId ?? null}, ${status},
        ${cluster.ownership}, ${cluster.accessHint ?? null},
        ${mediaCount}, ${platformCounts}::jsonb,
        ${cluster.cover?.thumbnailUrl ?? null}, ${cluster.cover?.url ?? null},
        ${cluster.cover?.authorHandle ?? null}, ${cluster.score},
        now(), now(), now(), now()
      )
      ON CONFLICT (slug) DO UPDATE SET
        name = EXCLUDED.name,
        name_ta = COALESCE(EXCLUDED.name_ta, media_spot.name_ta),
        normalized_name = EXCLUDED.normalized_name,
        name_variants = EXCLUDED.name_variants,
        point = EXCLUDED.point,
        radius_m = EXCLUDED.radius_m,
        place_id = COALESCE(EXCLUDED.place_id, media_spot.place_id),
        candidate_id = COALESCE(EXCLUDED.candidate_id, media_spot.candidate_id),
        status = EXCLUDED.status,
        ownership = CASE
          WHEN EXCLUDED.ownership = 'UNKNOWN' THEN media_spot.ownership
          ELSE EXCLUDED.ownership
        END,
        access_hint = COALESCE(EXCLUDED.access_hint, media_spot.access_hint),
        media_count = EXCLUDED.media_count,
        platform_counts = EXCLUDED.platform_counts,
        cover_image_url = COALESCE(EXCLUDED.cover_image_url, media_spot.cover_image_url),
        cover_source_url = COALESCE(EXCLUDED.cover_source_url, media_spot.cover_source_url),
        cover_attribution = COALESCE(EXCLUDED.cover_attribution, media_spot.cover_attribution),
        score = EXCLUDED.score,
        last_seen_at = now(),
        updated_at = now()
      RETURNING id, slug
    `);
    const rows = toRows<{ id: string; slug: string }>(result);
    return rows[0] ?? null;
  } catch (error) {
    console.error(
      '[media] upsertSpot failed:',
      error instanceof Error ? error.message : error,
    );
    return null;
  }
}

async function linkMedia(
  spotId: string,
  mediaId: string,
  cluster: MediaCluster,
  item: ResolvedMedia,
): Promise<void> {
  const distance =
    item.resolvedLat !== null && item.resolvedLon !== null
      ? haversineMeters(
          { lat: cluster.lat, lon: cluster.lon },
          { lat: item.resolvedLat, lon: item.resolvedLon },
        )
      : null;
  const method =
    item.locationSource === 'PLATFORM_TAG'
      ? 'PLATFORM_TAG'
      : item.locationSource === 'CAPTION_MENTION'
        ? 'CAPTION_MENTION'
        : 'RADIUS';
  const confidence =
    item.locationSource === 'PLATFORM_TAG'
      ? 0.95
      : item.locationSource === 'CAPTION_MENTION'
        ? 0.75
        : 0.5;

  try {
    await db.execute(sql`
      INSERT INTO media_spot_link (spot_id, media_id, distance_m, match_method, confidence)
      VALUES (
        ${spotId}, ${mediaId}, ${distance === null ? null : distance.toFixed(1)},
        ${method}, ${confidence.toFixed(3)}
      )
      ON CONFLICT (spot_id, media_id) DO UPDATE SET
        distance_m = EXCLUDED.distance_m,
        match_method = EXCLUDED.match_method,
        confidence = EXCLUDED.confidence
    `);
  } catch {
    // One bad link must not abort the whole discovery run.
  }
}

async function refreshSpotAggregates(spotId: string): Promise<void> {
  try {
    await db.execute(sql`
      UPDATE media_spot s SET
        media_count = (
          SELECT count(*)::int FROM media_spot_link l WHERE l.spot_id = s.id
        ),
        platform_counts = COALESCE(
          (
            SELECT jsonb_object_agg(platform_counts.platform, platform_counts.total)
            FROM (
              SELECT ma.platform, count(*)::int AS total
              FROM media_spot_link l
              JOIN media_asset ma ON ma.id = l.media_id
              WHERE l.spot_id = s.id
              GROUP BY ma.platform
            ) platform_counts
          ),
          '{}'::jsonb
        ),
        cover_image_url = COALESCE(
          s.cover_image_url,
          (
            SELECT ma.thumbnail_url
            FROM media_spot_link l
            JOIN media_asset ma ON ma.id = l.media_id
            WHERE l.spot_id = s.id AND ma.thumbnail_url IS NOT NULL
            ORDER BY COALESCE(ma.posted_at, ma.fetched_at) DESC
            LIMIT 1
          )
        ),
        last_seen_at = now(),
        updated_at = now()
      WHERE s.id = ${spotId}
    `);
  } catch {
    // Aggregates are repaired on the next run.
  }
}

const MEDIA_SELECT = {
  id: mediaAsset.id,
  platform: mediaAsset.platform,
  platformId: mediaAsset.platformId,
  mediaType: mediaAsset.mediaType,
  url: mediaAsset.url,
  thumbnailUrl: mediaAsset.thumbnailUrl,
  caption: mediaAsset.caption,
  title: sql<string | null>`COALESCE(${mediaAsset.raw} ->> 'title', ${mediaAsset.raw} ->> 'scrapedTitle')`,
  authorHandle: mediaAsset.authorHandle,
  locationLabel: mediaAsset.locationLabel,
  locationSource: mediaAsset.locationSource,
  geoPrecision: mediaAsset.geoPrecision,
  engagement: mediaAsset.engagement,
  postedAt: mediaAsset.postedAt,
  lat: sql<number | null>`ST_Y(${mediaAsset.point}::geometry)`,
  lon: sql<number | null>`ST_X(${mediaAsset.point}::geometry)`,
};

function mediaRowToDTO(row: {
  id: string;
  platform: string;
  platformId: string;
  mediaType: string;
  url: string;
  thumbnailUrl: string | null;
  caption: string | null;
  title: string | null;
  authorHandle: string | null;
  locationLabel: string | null;
  locationSource: string;
  geoPrecision: string;
  engagement: unknown;
  postedAt: Date | null;
  lat: number | null;
  lon: number | null;
}, distanceM: number | null): MediaAssetDTO {
  return {
    id: row.id,
    platform: row.platform as MediaAssetDTO['platform'],
    platformId: row.platformId,
    mediaType: row.mediaType as MediaAssetDTO['mediaType'],
    url: row.url,
    thumbnailUrl: row.thumbnailUrl,
    caption: row.caption,
    title: row.title,
    authorHandle: row.authorHandle,
    locationLabel: row.locationLabel,
    locationSource: row.locationSource as MediaAssetDTO['locationSource'],
    lat: toNumber(row.lat),
    lon: toNumber(row.lon),
    geoPrecision: row.geoPrecision as MediaAssetDTO['geoPrecision'],
    engagement: jsonObject(row.engagement) as MediaAssetDTO['engagement'],
    postedAt: row.postedAt ? row.postedAt.toISOString() : null,
    distanceM: distanceM === null ? null : Math.round(distanceM),
  };
}

/**
 * Recomputes the map-tag summary from the media that survived the tourism
 * filter. Stored `media_count` / `cover_image_url` can still point at a
 * disaster/news post that was fetched before the filter existed.
 */
function withFilteredMediaSummary(
  stored: { coverImageUrl: string | null; coverSourceUrl: string | null },
  media: MediaAssetDTO[],
): {
  mediaCount: number;
  platformCounts: MediaPlatformCounts;
  coverImageUrl: string | null;
  coverSourceUrl: string | null;
} {
  const platformCounts: MediaPlatformCounts = {};
  for (const item of media) {
    platformCounts[item.platform] = (platformCounts[item.platform] ?? 0) + 1;
  }

  const storedCover = stored.coverSourceUrl
    ? media.find((item) => item.url === stored.coverSourceUrl) ?? null
    : null;
  const fallbackCover = media.find((item) => item.thumbnailUrl) ?? media[0] ?? null;
  const cover = storedCover ?? fallbackCover;

  return {
    mediaCount: media.length,
    platformCounts,
    coverImageUrl: storedCover?.thumbnailUrl ?? (storedCover ? stored.coverImageUrl : null) ?? cover?.thumbnailUrl ?? null,
    coverSourceUrl: cover?.url ?? null,
  };
}

/**
 * Keeps a mix of platforms in a spot's media list. Without this a busy
 * YouTube/Facebook spot fills the cap and Instagram finds never surface,
 * even though they are linked to the spot.
 */
function balancedSpotMedia(
  items: MediaAssetDTO[],
  perPlatform = 4,
  max = 12,
): MediaAssetDTO[] {
  const counts = new Map<string, number>();
  const selected: MediaAssetDTO[] = [];
  for (const item of items) {
    const used = counts.get(item.platform) ?? 0;
    if (used >= perPlatform) continue;
    counts.set(item.platform, used + 1);
    selected.push(item);
    if (selected.length >= max) break;
  }
  return selected;
}

async function loadNearbySpots(
  center: LatLon,
  radiusM: number,
  limit = 30,
  runStartedAt?: Date,
): Promise<MediaSpotDTO[]> {
  const prefilterM = Math.round(radiusM * 1.4);
  const conditions = [
    sql`ST_DWithin(
      ${mediaSpot.point},
      ST_SetSRID(ST_MakePoint(${center.lon}, ${center.lat}), 4326)::geography,
      ${prefilterM}
    )`,
  ];
  if (runStartedAt) {
    conditions.push(sql`${mediaSpot.lastSeenAt} >= ${runStartedAt}`);
  }

  const rows = await db
    .select({
      id: mediaSpot.id,
      slug: mediaSpot.slug,
      name: mediaSpot.name,
      nameTa: mediaSpot.nameTa,
      status: mediaSpot.status,
      ownership: mediaSpot.ownership,
      accessHint: mediaSpot.accessHint,
      mediaCount: mediaSpot.mediaCount,
      platformCounts: mediaSpot.platformCounts,
      coverImageUrl: mediaSpot.coverImageUrl,
      coverSourceUrl: mediaSpot.coverSourceUrl,
      score: mediaSpot.score,
      lastSeenAt: mediaSpot.lastSeenAt,
      radiusM: mediaSpot.radiusM,
      lat: sql<number>`ST_Y(${mediaSpot.point}::geometry)`,
      lon: sql<number>`ST_X(${mediaSpot.point}::geometry)`,
      placeSlug: place.slug,
      placeNameEn: place.nameEn,
      placeNameTa: place.nameTa,
      placeAccessStatus: place.accessStatus,
    })
    .from(mediaSpot)
    .leftJoin(place, eq(place.id, mediaSpot.placeId))
    .where(and(...conditions))
    .orderBy(desc(mediaSpot.score))
    .limit(limit);

  if (rows.length === 0) return [];

  const spotIds = rows.map((row) => row.id);
  const mediaRows = await db
    .select({
      ...MEDIA_SELECT,
      spotId: mediaSpotLink.spotId,
    })
    .from(mediaSpotLink)
    .innerJoin(mediaAsset, eq(mediaAsset.id, mediaSpotLink.mediaId))
    .where(inArray(mediaSpotLink.spotId, spotIds))
    .orderBy(desc(mediaAsset.postedAt), desc(mediaAsset.fetchedAt))
    .limit(300);

  const mediaBySpot = new Map<string, MediaAssetDTO[]>();
  for (const row of mediaRows) {
    const lat = toNumber(row.lat);
    const lon = toNumber(row.lon);
    const distance =
      lat !== null && lon !== null ? haversineMeters(center, { lat, lon }) : null;
    const dto = mediaRowToDTO(row, distance);
    // Hide older stored disaster/news posts as well as filtering new searches.
    if (!isTourismSocialContent(socialContentText(dto))) continue;
    const bucket = mediaBySpot.get(row.spotId) ?? [];
    bucket.push(dto);
    mediaBySpot.set(row.spotId, bucket);
  }

  return rows
    .map((row): MediaSpotDTO | null => {
      const lat = toNumber(row.lat);
      const lon = toNumber(row.lon);
      if (lat === null || lon === null) return null;
      const distanceM = Math.round(haversineMeters(center, { lat, lon }));
      const media = mediaBySpot.get(row.id) ?? [];
      const summary = withFilteredMediaSummary(row, media);
      return {
        id: row.id,
        slug: row.slug,
        name: row.name,
        nameTa: row.nameTa,
        lat,
        lon,
        distanceM,
        radiusM: row.radiusM,
        status: row.status,
        ownership: row.ownership,
        accessHint: row.accessHint,
        ...summary,
        score: toNumber(row.score) ?? 0,
        lastSeenAt: row.lastSeenAt.toISOString(),
        place: row.placeSlug
          ? {
              slug: row.placeSlug,
              nameEn: row.placeNameEn ?? row.name,
              nameTa: row.placeNameTa ?? row.name,
              accessStatus: row.placeAccessStatus ?? 'OPEN',
            }
          : null,
        media: balancedSpotMedia(media),
      };
    })
    .filter((spot): spot is MediaSpotDTO => Boolean(spot))
    .filter((spot) => spot.distanceM <= radiusM * 1.25)
    .filter((spot) => spot.media.length > 0)
    .sort((a, b) => b.score - a.score);
}

const STORED_QUERY_STOPWORDS = new Set([
  'the', 'and', 'near', 'around', 'best', 'top', 'must', 'visit', 'visiting',
  'place', 'places', 'spot', 'spots', 'trip', 'travel', 'tourist', 'tourism',
  'hidden', 'beautiful', 'famous', 'things', 'thing', 'see', 'do', 'in', 'at',
  'of', 'for', 'from', 'to', 'with', 'coimbatore',
]);

const storedQueryTerms = (query: string): string[] => {
  const terms = normalizeName(query)
    .split(' ')
    .filter((term) => term.length >= 3 && !STORED_QUERY_STOPWORDS.has(term));
  const expanded = new Set<string>();
  for (const term of terms) {
    expanded.add(term);
    // "waterfalls" should still hit a WATERFALL facet / singular place name.
    if (term.length > 4 && term.endsWith('s')) expanded.add(term.slice(0, -1));
  }
  return [...expanded].slice(0, 8);
};

/**
 * Reads already-discovered social media from the database.
 *
 * This is the dynamic, credential-free counterpart to `discoverMedia`: the
 * search and map surfaces call it on every request so seeded/archived posts
 * stay visible even when no live Firecrawl, YouTube, Geoapify or Meta
 * credentials are configured.
 */
export async function loadStoredMediaSpots(
  options: StoredMediaQuery = {},
): Promise<MediaSpotDTO[]> {
  const limit = Math.min(60, Math.max(1, options.limit ?? 40));
  const query = options.query?.trim() ?? '';
  const terms = query ? storedQueryTerms(query) : [];
  const placeSlugs = [...new Set((options.placeSlugs ?? []).filter(Boolean))].slice(0, 40);
  const conditions: SQL[] = [sql`${mediaSpot.mediaCount} > 0`];

  if (terms.length > 0 || placeSlugs.length > 0) {
    const matches: SQL[] = [];
    for (const term of terms) {
      const like = `%${term}%`;
      matches.push(sql`${mediaSpot.normalizedName} ILIKE ${like}`);
      matches.push(sql`array_to_string(${mediaSpot.nameVariants}, ' ') ILIKE ${like}`);
      matches.push(sql`${place.nameEn} ILIKE ${like}`);
      matches.push(sql`${place.nameTa} ILIKE ${like}`);
      matches.push(sql`array_to_string(${place.nameVariants}, ' ') ILIKE ${like}`);
      matches.push(sql`array_to_string(${place.facets}, ' ') ILIKE ${like}`);
    }
    if (placeSlugs.length > 0) {
      matches.push(
        sql`${place.slug} IN (${sql.join(
          placeSlugs.map((slug) => sql`${slug}`),
          sql`, `,
        )})`,
      );
    }
    conditions.push(sql`(${sql.join(matches, sql` OR `)})`);
  }

  if (options.center && typeof options.radiusM === 'number' && options.radiusM > 0) {
    const prefilterM = Math.round(options.radiusM * 1.4);
    conditions.push(sql`ST_DWithin(
      ${mediaSpot.point},
      ST_SetSRID(ST_MakePoint(${options.center.lon}, ${options.center.lat}), 4326)::geography,
      ${prefilterM}
    )`);
  }

  const rows = await db
    .select({
      id: mediaSpot.id,
      slug: mediaSpot.slug,
      name: mediaSpot.name,
      nameTa: mediaSpot.nameTa,
      status: mediaSpot.status,
      ownership: mediaSpot.ownership,
      accessHint: mediaSpot.accessHint,
      mediaCount: mediaSpot.mediaCount,
      platformCounts: mediaSpot.platformCounts,
      coverImageUrl: mediaSpot.coverImageUrl,
      coverSourceUrl: mediaSpot.coverSourceUrl,
      score: mediaSpot.score,
      lastSeenAt: mediaSpot.lastSeenAt,
      radiusM: mediaSpot.radiusM,
      lat: sql<number>`ST_Y(${mediaSpot.point}::geometry)`,
      lon: sql<number>`ST_X(${mediaSpot.point}::geometry)`,
      placeSlug: place.slug,
      placeNameEn: place.nameEn,
      placeNameTa: place.nameTa,
      placeAccessStatus: place.accessStatus,
    })
    .from(mediaSpot)
    .leftJoin(place, eq(place.id, mediaSpot.placeId))
    .where(and(...conditions))
    .orderBy(desc(mediaSpot.score))
    .limit(limit);

  if (rows.length === 0) return [];

  const spotIds = rows.map((row) => row.id);
  const mediaRows = await db
    .select({
      ...MEDIA_SELECT,
      spotId: mediaSpotLink.spotId,
    })
    .from(mediaSpotLink)
    .innerJoin(mediaAsset, eq(mediaAsset.id, mediaSpotLink.mediaId))
    .where(inArray(mediaSpotLink.spotId, spotIds))
    .orderBy(desc(mediaAsset.postedAt), desc(mediaAsset.fetchedAt))
    .limit(600);

  const anchor = options.center ?? null;
  const mediaBySpot = new Map<string, MediaAssetDTO[]>();
  for (const row of mediaRows) {
    const lat = toNumber(row.lat);
    const lon = toNumber(row.lon);
    const distance =
      anchor && lat !== null && lon !== null ? haversineMeters(anchor, { lat, lon }) : null;
    const dto = mediaRowToDTO(row, distance);
    if (!isTourismSocialContent(socialContentText(dto))) continue;
    const bucket = mediaBySpot.get(row.spotId) ?? [];
    bucket.push(dto);
    mediaBySpot.set(row.spotId, bucket);
  }

  return rows
    .map((row): MediaSpotDTO | null => {
      const lat = toNumber(row.lat);
      const lon = toNumber(row.lon);
      if (lat === null || lon === null) return null;
      const media = mediaBySpot.get(row.id) ?? [];
      if (media.length === 0) return null;
      return {
        id: row.id,
        slug: row.slug,
        name: row.name,
        nameTa: row.nameTa,
        lat,
        lon,
        distanceM: anchor ? Math.round(haversineMeters(anchor, { lat, lon })) : 0,
        radiusM: row.radiusM,
        status: row.status,
        ownership: row.ownership,
        accessHint: row.accessHint,
        mediaCount: row.mediaCount,
        platformCounts: jsonObject(row.platformCounts) as MediaSpotDTO['platformCounts'],
        coverImageUrl: row.coverImageUrl,
        coverSourceUrl: row.coverSourceUrl,
        score: toNumber(row.score) ?? 0,
        lastSeenAt: row.lastSeenAt.toISOString(),
        place: row.placeSlug
          ? {
              slug: row.placeSlug,
              nameEn: row.placeNameEn ?? row.name,
              nameTa: row.placeNameTa ?? row.name,
              accessStatus: row.placeAccessStatus ?? 'OPEN',
            }
          : null,
        media: media.slice(0, 60),
      };
    })
    .filter((spot): spot is MediaSpotDTO => Boolean(spot))
    .sort((a, b) => b.score - a.score);
}

const emptyProviderStatus = (): Record<AdapterName, DiscoveryProviderStatus> => ({
  instagram: { configured: false, mode: 'unknown', items: 0, errors: [] },
  facebook: { configured: false, mode: 'unknown', items: 0, errors: [] },
  youtube: { configured: false, mode: 'unknown', items: 0, errors: [] },
});

function buildResponse(input: {
  center: LatLon;
  radiusM: number;
  query: string | null;
  spots: MediaSpotDTO[];
  providers: Record<AdapterName, DiscoveryProviderStatus>;
  cached: boolean;
  runId: string | null;
  mediaNew: number;
  nextRefreshAt: Date | null;
  message?: string;
}): MediaDiscoveryResponse {
  const media = input.spots
    .flatMap((spot) =>
      spot.media.map((item) => ({
        ...item,
        distanceM: item.distanceM ?? spot.distanceM,
      })),
    )
    .slice(0, 120);

  const byPlatform: Record<string, number> = {};
  for (const item of media) byPlatform[item.platform] = (byPlatform[item.platform] ?? 0) + 1;

  const stats: MediaDiscoveryStats = {
    spots: input.spots.length,
    media: media.length,
    mediaNew: input.mediaNew,
    byPlatform,
    cached: input.cached,
    runId: input.runId,
  };

  return {
    center: input.center,
    radiusM: input.radiusM,
    query: input.query,
    inRegion: inRegion(input.center.lat, input.center.lon),
    spots: input.spots,
    media,
    stats,
    providers: input.providers,
    generatedAt: new Date().toISOString(),
    nextRefreshAt: input.nextRefreshAt ? input.nextRefreshAt.toISOString() : null,
    ...(input.message ? { message: input.message } : {}),
  };
}

/**
 * Live social-media discovery for a chosen point.
 *
 * 1. reverse geocode the point and load reviewed catalog anchors near it
 * 2. search Instagram, Facebook and YouTube through Graph API or Firecrawl
 * 3. geocode caption labels, reject anything outside the radius
 * 4. upsert media, cluster into map spots, link catalog places
 * 5. return spots with their media for the map tag dialog
 */
export async function discoverMedia(options: DiscoverOptions): Promise<MediaDiscoveryResponse> {
  const center = { lat: options.center.lat, lon: options.center.lon };
  const radiusM = clampRadius(options.radiusM);
  const query = normalizeQuery(options.query);
  const platforms = (options.platforms?.length
    ? options.platforms
    : ['instagram', 'facebook', 'youtube']) as AdapterName[];
  const geohash = encodeGeohash(center.lat, center.lon, 7);
  const queryHash = queryHashFor(geohash, radiusM, query, platforms);

  const regionInside = inRegion(center.lat, center.lon);
  if (!regionInside) {
    return buildResponse({
      center,
      radiusM,
      query,
      spots: [],
      providers: emptyProviderStatus(),
      cached: false,
      runId: null,
      mediaNew: 0,
      nextRefreshAt: null,
      message: 'Wild Atlas covers Coimbatore district and a 60 km ring. Choose a point inside the survey area.',
    });
  }

  if (!options.force) {
    const fresh = await findFreshRun(queryHash, center, radiusM);
    if (fresh) {
      const spots = await loadNearbySpots(center, radiusM, 30);
      const providers = emptyProviderStatus();
      for (const [name, mode] of Object.entries(fresh.modes)) {
        if (name in providers) {
          providers[name as AdapterName] = {
            configured: mode !== 'unavailable',
            mode: `${mode} (cached)`,
            items: spots
              .flatMap((spot) => spot.media)
              .filter((item) => item.platform.toLowerCase() === name).length,
            errors: [],
          };
        }
      }
      return buildResponse({
        center,
        radiusM,
        query,
        spots,
        providers,
        cached: true,
        runId: fresh.id,
        mediaNew: 0,
        nextRefreshAt: new Date(
          fresh.startedAt.getTime() + env.MEDIA_DISCOVERY_CACHE_MINUTES * 60_000,
        ),
      });
    }
  }

  const startedAt = Date.now();
  const runId = await startRun({ center, radiusM, query, queryHash, geohash, platforms });
  const area = await resolveAreaContext(center, radiusM, query);
  const adapterContext: AdapterContext = {
    center,
    radiusM,
    terms: area.searchTerms,
    placeTerms: area.placeTerms,
    // Only real place names become label candidates. Search phrases such as
    // "hidden places" must never be treated as a location.
    knownLabels: uniqueStrings(
      [
        ...area.anchors.map((anchor) => anchor.name),
        ...area.anchors.map((anchor) => anchor.nameTa ?? ''),
        area.locality ?? '',
        area.city ?? '',
        area.district ?? '',
        area.state ?? '',
      ],
      40,
    ),
    limit: Math.min(
      env.MEDIA_DISCOVERY_MAX_ITEMS,
      Math.max(12, options.limit ?? env.MEDIA_DISCOVERY_MAX_ITEMS),
    ),
    maxScrapes: Math.min(
      env.MEDIA_DISCOVERY_MAX_SCRAPES,
      Math.max(0, options.maxScrapes ?? env.MEDIA_DISCOVERY_MAX_SCRAPES),
    ),
  };

  const { items, providers, errors: adapterErrors } = await runAdapters(platforms, adapterContext);
  const { items: resolved, errors: geocodeErrors } = await resolveLocations(
    items,
    center,
    radiusM,
    area,
  );
  const clusters = buildClusters(resolved, area);

  const errors = [...adapterErrors, ...geocodeErrors];
  let mediaNew = 0;
  let spotsFound = 0;

  for (const cluster of clusters) {
    const match = await findPlaceMatch(cluster);
    const candidateId = match ? null : await ensureCandidate(cluster, area);
    const spot = await upsertSpot(cluster, match, candidateId);
    if (!spot) {
      errors.push(`Could not persist social spot "${cluster.label}".`);
      continue;
    }
    spotsFound += 1;

    for (const item of cluster.items.slice(0, 30)) {
      const stored = await upsertMedia(item, center, radiusM);
      if (!stored) continue;
      if (stored.isNew) mediaNew += 1;
      await linkMedia(spot.id, stored.id, cluster, item);
    }
    await refreshSpotAggregates(spot.id);
  }

  const providerModes: Record<string, string> = {};
  for (const name of platforms) providerModes[name] = providers[name].mode;

  const status =
    resolved.length === 0 && adapterErrors.length > 0 && platforms.length > 0 ? 'FAILED' : 'OK';
  await finishRun(runId, {
    status,
    providerModes,
    mediaFound: resolved.length,
    mediaNew,
    spotsFound,
    errors,
    startedAt,
  });

  const spots = await loadNearbySpots(center, radiusM, 30);
  const nextRefreshAt = new Date(Date.now() + env.MEDIA_DISCOVERY_CACHE_MINUTES * 60_000);

  let message: string | undefined;
  if (spots.length === 0) {
    message =
      'No public social posts with a usable location were found in this radius yet. Try a wider radius or a place keyword.';
  } else if (mediaNew === 0 && !options.force) {
    message = 'Showing the latest stored social media for this area.';
  }

  return buildResponse({
    center,
    radiusM,
    query,
    spots,
    providers,
    cached: false,
    runId,
    mediaNew,
    nextRefreshAt,
    message,
  });
}

/** Loads one social spot with all of its media, for a clicked map tag. */
export async function getMediaSpot(
  spotId: string,
  center?: LatLon,
): Promise<MediaSpotDTO | null> {
  const rows = await db
    .select({
      id: mediaSpot.id,
      slug: mediaSpot.slug,
      name: mediaSpot.name,
      nameTa: mediaSpot.nameTa,
      status: mediaSpot.status,
      ownership: mediaSpot.ownership,
      accessHint: mediaSpot.accessHint,
      mediaCount: mediaSpot.mediaCount,
      platformCounts: mediaSpot.platformCounts,
      coverImageUrl: mediaSpot.coverImageUrl,
      coverSourceUrl: mediaSpot.coverSourceUrl,
      score: mediaSpot.score,
      lastSeenAt: mediaSpot.lastSeenAt,
      radiusM: mediaSpot.radiusM,
      lat: sql<number>`ST_Y(${mediaSpot.point}::geometry)`,
      lon: sql<number>`ST_X(${mediaSpot.point}::geometry)`,
      placeSlug: place.slug,
      placeNameEn: place.nameEn,
      placeNameTa: place.nameTa,
      placeAccessStatus: place.accessStatus,
    })
    .from(mediaSpot)
    .leftJoin(place, eq(place.id, mediaSpot.placeId))
    .where(eq(mediaSpot.id, spotId))
    .limit(1);

  const row = rows[0];
  if (!row) return null;
  const lat = toNumber(row.lat);
  const lon = toNumber(row.lon);
  if (lat === null || lon === null) return null;

  const mediaRows = await db
    .select(MEDIA_SELECT)
    .from(mediaSpotLink)
    .innerJoin(mediaAsset, eq(mediaAsset.id, mediaSpotLink.mediaId))
    .where(eq(mediaSpotLink.spotId, spotId))
    .orderBy(desc(mediaAsset.postedAt), desc(mediaAsset.fetchedAt))
    .limit(120);

  const anchor = center ?? { lat, lon };
  const media = mediaRows
    .map((mediaRow) => {
      const mediaLat = toNumber(mediaRow.lat);
      const mediaLon = toNumber(mediaRow.lon);
      const distance =
        mediaLat !== null && mediaLon !== null
          ? haversineMeters(anchor, { lat: mediaLat, lon: mediaLon })
          : Math.round(haversineMeters(anchor, { lat, lon }));
      return mediaRowToDTO(mediaRow, distance);
    })
    .filter((item) => isTourismSocialContent(socialContentText(item)));

  return {
    id: row.id,
    slug: row.slug,
    name: row.name,
    nameTa: row.nameTa,
    lat,
    lon,
    distanceM: Math.round(haversineMeters(anchor, { lat, lon })),
    radiusM: row.radiusM,
    status: row.status,
    ownership: row.ownership,
    accessHint: row.accessHint,
    ...withFilteredMediaSummary(row, media),
    score: toNumber(row.score) ?? 0,
    lastSeenAt: row.lastSeenAt.toISOString(),
    place: row.placeSlug
      ? {
          slug: row.placeSlug,
          nameEn: row.placeNameEn ?? row.name,
          nameTa: row.placeNameTa ?? row.name,
          accessStatus: row.placeAccessStatus ?? 'OPEN',
        }
      : null,
    media,
  };
}

/** Resolves a friendly spot URL slug to the same payload as the tag click. */
export async function getMediaSpotBySlug(
  slug: string,
  center?: LatLon,
): Promise<MediaSpotDTO | null> {
  const rows = await db
    .select({ id: mediaSpot.id })
    .from(mediaSpot)
    .where(eq(mediaSpot.slug, slug))
    .limit(1);
  const id = rows[0]?.id;
  if (!id) return null;
  return getMediaSpot(id, center);
}

/** Spots already linked to a reviewed place, for the place dossier page. */
export async function getPlaceMedia(placeId: string): Promise<MediaSpotDTO[]> {
  const rows = await db
    .select({ id: mediaSpot.id })
    .from(mediaSpot)
    .where(eq(mediaSpot.placeId, placeId))
    .orderBy(desc(mediaSpot.score))
    .limit(6);
  const spots = await Promise.all(rows.map((row) => getMediaSpot(row.id)));
  return spots.filter((spot): spot is MediaSpotDTO => Boolean(spot && spot.media.length > 0));
}

/** Read-only credential health for the integration status route. */
export async function integrationHealth(): Promise<{
  credentials: number;
  lastRunAt: string | null;
}> {
  try {
    const credentials = await db
      .select({ id: integrationCredential.id })
      .from(integrationCredential)
      .limit(5);
    const runs = await db
      .select({ startedAt: mediaDiscoveryRun.startedAt })
      .from(mediaDiscoveryRun)
      .orderBy(desc(mediaDiscoveryRun.startedAt))
      .limit(1);
    return {
      credentials: credentials.length,
      lastRunAt: runs[0]?.startedAt.toISOString() ?? null,
    };
  } catch {
    return { credentials: 0, lastRunAt: null };
  }
}
