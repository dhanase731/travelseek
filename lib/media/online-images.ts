import { cached } from '@/lib/cache';
import { env } from '@/lib/env';
import { getPlaceDetails, getPlacePhotoUrls, searchPlacesByText } from '@/lib/places/geoapify';
import { isTourismVideoTitle } from '@/lib/search/tourism';
import { searchYouTubePublic } from '@/lib/social/youtube-public';

export interface OnlinePlaceImage {
  url: string;
  width: number;
  height: number;
  license: string;
  attribution: string;
  sourceUrl: string | null;
}

export interface OnlineImageQuery {
  slug?: string;
  name: string;
  lat?: number | null;
  lon?: number | null;
  facets?: string[];
  limit?: number;
  fast?: boolean;
}

const HEADERS = {
  'user-agent': 'WildAtlasFieldCompanion/1.0 (https://travelseek.workers.dev)',
  accept: 'application/json',
};

const NON_PHOTO_RE =
  /\.(?:svg|pdf|ogg|ogv|webm|djvu|tif|tiff)(?:\?|$)|locator|map_of|district_map|coat_of_arms|flag_of|emblem|logo|icon|symbol|diagram|chart|graph|signature|blank|silhouette/i;

const NON_TOURISM_IMAGE_RE =
  /\b(portrait|headshot|biography|politician|ceo|arrest|accident|breaking\s*news|newspaper|clipping|screenshot|meme|selfie|poster|flyer|banner\s*ad|invoice|receipt|passport|certificate|floor\s*plan|blueprint|obituary|mugshot|election|rally|protest)\b/i;

const facetTourismHint = (facets: string[] = []): string => {
  if (facets.includes('WATER')) return 'waterfall nature';
  if (facets.includes('SACRED')) return 'temple architecture';
  if (facets.includes('HERITAGE')) return 'heritage monument';
  if (facets.includes('NATURE')) return 'scenic hills forest';
  if (facets.includes('DARK_HISTORY')) return 'historic ruins';
  if (facets.includes('INDUSTRIAL')) return 'heritage museum';
  return 'tourism landmark';
};

const DIRECT_SAFE_HOSTS = [
  /(^|\.)wikimedia\.org$/i,
  /(^|\.)wikipedia\.org$/i,
  /(^|\.)ytimg\.com$/i,
  /(^|\.)r2\.cloudflarestorage\.com$/i,
];

const cleanPlaceName = (name: string): string =>
  name
    .replace(/\([^)]*\)/g, ' ')
    .replace(/\b(Pvt Ltd|Viewpoint|Amusement Park|Waterfalls?|Falls|Temple|Kovil)\b/gi, (m) => m)
    .replace(/\s+/g, ' ')
    .trim();

const stripHtml = (value: string): string =>
  value
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/\s+/g, ' ')
    .trim();

const isPhotoCandidate = (url: string, title = '', mime = '', description = ''): boolean => {
  if (!url || !/^https?:\/\//i.test(url)) return false;
  if (mime && !/^image\/(jpeg|jpg|png|webp|avif)$/i.test(mime)) return false;
  const combined = `${url} ${title} ${description}`;
  if (NON_PHOTO_RE.test(url) || NON_PHOTO_RE.test(title)) return false;
  if (NON_TOURISM_IMAGE_RE.test(combined)) return false;
  return true;
};

const normalizeTokens = (value: string): string[] =>
  value
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .split(/\s+/)
    .filter(
      (tok) =>
        tok.length >= 3 &&
        ![
          'the',
          'and',
          'near',
          'coimbatore',
          'tamil',
          'nadu',
          'india',
          'falls',
          'waterfall',
          'waterfalls',
          'temple',
          'hills',
          'hill',
          'dam',
          'park',
          'lake',
        ].includes(tok),
    );

const isRelevantMatch = (placeName: string, candidateText: string): boolean => {
  const tokens = normalizeTokens(placeName);
  if (tokens.length === 0) return true;
  const hay = candidateText.toLowerCase();
  return tokens.some((tok) => hay.includes(tok));
};

/**
 * Rewrites external third-party image URLs through our same-origin proxy so
 * strict CSP `img-src` policies and CORP headers never block rendering.
 */
export const toRenderableImageUrl = (rawUrl: string): string => {
  if (!rawUrl || rawUrl.startsWith('/')) return rawUrl;
  try {
    const parsed = new URL(rawUrl);
    if (DIRECT_SAFE_HOSTS.some((re) => re.test(parsed.hostname))) {
      return rawUrl;
    }
    return `/api/places/image?raw=1&url=${encodeURIComponent(rawUrl)}`;
  } catch {
    return rawUrl;
  }
};

type CommonsPage = {
  title?: string;
  imageinfo?: Array<{
    url?: string;
    thumburl?: string;
    width?: number;
    height?: number;
    thumbwidth?: number;
    thumbheight?: number;
    mime?: string;
    descriptionurl?: string;
    extmetadata?: {
      LicenseShortName?: { value?: string };
      Artist?: { value?: string };
      ImageDescription?: { value?: string };
    };
  }>;
};

async function fetchWikimediaCommonsQuery(
  endpoint: string,
  cleanedName: string,
  isGeo: boolean,
  limit: number,
  timeoutMs: number,
): Promise<OnlinePlaceImage[]> {
  try {
    const res = await fetch(endpoint, {
      headers: HEADERS,
      cache: 'no-store',
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) return [];
    const json = (await res.json()) as { query?: { pages?: Record<string, CommonsPage> } };
    const out: OnlinePlaceImage[] = [];
    const seen = new Set<string>();
    for (const page of Object.values(json.query?.pages ?? {})) {
      const info = page.imageinfo?.[0];
      const url = info?.thumburl || info?.url;
      if (!url || seen.has(url)) continue;
      const desc = stripHtml(info?.extmetadata?.ImageDescription?.value ?? '');
      if (!isPhotoCandidate(url, page.title ?? '', info?.mime ?? '', desc)) continue;
      if (!isGeo && !isRelevantMatch(cleanedName, `${page.title ?? ''} ${desc}`)) continue;
      const w = info?.thumbwidth ?? info?.width ?? 800;
      const h = info?.thumbheight ?? info?.height ?? 600;
      if (w < 250 || h < 180) continue;

      seen.add(url);
      out.push({
        url,
        width: w,
        height: h,
        license: stripHtml(info?.extmetadata?.LicenseShortName?.value ?? '') || 'Wikimedia Commons',
        attribution: stripHtml(info?.extmetadata?.Artist?.value ?? '') || 'Wikimedia Commons contributor',
        sourceUrl: info?.descriptionurl ?? null,
      });
      if (out.length >= limit) break;
    }
    return out;
  } catch {
    return [];
  }
}

async function fetchWikimediaCommonsImages(
  name: string,
  lat?: number | null,
  lon?: number | null,
  facets: string[] = [],
  limit = 4,
  fast = false,
): Promise<OnlinePlaceImage[]> {
  const cleaned = cleanPlaceName(name);
  if (!cleaned) return [];
  const hint = facetTourismHint(facets);
  const timeoutMs = fast ? 3_000 : 4_500;

  const primaryUrl = `https://commons.wikimedia.org/w/api.php?action=query&generator=search&gsrnamespace=6&gsrsearch=${encodeURIComponent(`${cleaned} Tamil Nadu`)}&gsrlimit=6&prop=imageinfo&iiprop=url|mime|size|extmetadata&iiurlwidth=800&format=json`;
  const primary = await fetchWikimediaCommonsQuery(primaryUrl, cleaned, false, limit, timeoutMs);
  if (primary.length >= limit || (fast && primary.length > 0)) {
    return primary.slice(0, limit);
  }

  const secondaryEndpoints: Array<{ url: string; isGeo: boolean }> = [
    {
      url: `https://commons.wikimedia.org/w/api.php?action=query&generator=search&gsrnamespace=6&gsrsearch=${encodeURIComponent(`${cleaned} ${hint}`)}&gsrlimit=6&prop=imageinfo&iiprop=url|mime|size|extmetadata&iiurlwidth=800&format=json`,
      isGeo: false,
    },
    {
      url: `https://commons.wikimedia.org/w/api.php?action=query&generator=search&gsrnamespace=6&gsrsearch=${encodeURIComponent(cleaned)}&gsrlimit=6&prop=imageinfo&iiprop=url|mime|size|extmetadata&iiurlwidth=800&format=json`,
      isGeo: false,
    },
  ];
  if (typeof lat === 'number' && typeof lon === 'number' && Number.isFinite(lat) && Number.isFinite(lon)) {
    secondaryEndpoints.push({
      url: `https://commons.wikimedia.org/w/api.php?action=query&generator=geosearch&ggsnamespace=6&ggscoord=${lat}|${lon}&ggsradius=2500&ggslimit=6&prop=imageinfo&iiprop=url|mime|size|extmetadata&iiurlwidth=800&format=json`,
      isGeo: true,
    });
  }

  const settled = await Promise.all(
    secondaryEndpoints.map((entry) =>
      fetchWikimediaCommonsQuery(entry.url, cleaned, entry.isGeo, limit, timeoutMs),
    ),
  );
  const out: OnlinePlaceImage[] = [...primary];
  const seen = new Set(out.map((item) => item.url));
  for (const list of settled) {
    for (const item of list) {
      if (seen.has(item.url)) continue;
      seen.add(item.url);
      out.push(item);
      if (out.length >= limit) return out;
    }
  }
  return out;
}

type WikiPage = {
  title?: string;
  fullurl?: string;
  thumbnail?: { source?: string; width?: number; height?: number };
};

async function fetchWikipediaImages(
  name: string,
  lat?: number | null,
  lon?: number | null,
  limit = 3,
): Promise<OnlinePlaceImage[]> {
  const cleaned = cleanPlaceName(name);
  if (!cleaned) return [];

  const urls: string[] = [
    `https://en.wikipedia.org/w/api.php?action=query&generator=search&gsrsearch=${encodeURIComponent(`${cleaned} Tamil Nadu`)}&gsrlimit=5&prop=pageimages|info&inprop=url&piprop=thumbnail&pithumbsize=960&format=json`,
    `https://en.wikipedia.org/w/api.php?action=query&generator=search&gsrsearch=${encodeURIComponent(cleaned)}&gsrlimit=5&prop=pageimages|info&inprop=url&piprop=thumbnail&pithumbsize=960&format=json`,
  ];

  if (typeof lat === 'number' && typeof lon === 'number' && Number.isFinite(lat) && Number.isFinite(lon)) {
    urls.push(
      `https://en.wikipedia.org/w/api.php?action=query&generator=geosearch&ggscoord=${lat}|${lon}&ggsradius=2000&ggslimit=5&prop=pageimages|info&inprop=url&piprop=thumbnail&pithumbsize=960&format=json`,
    );
  }

  const out: OnlinePlaceImage[] = [];
  const seen = new Set<string>();

  for (const endpoint of urls) {
    if (out.length >= limit) break;
    const isGeo = endpoint.includes('generator=geosearch');
    try {
      const res = await fetch(endpoint, {
        headers: HEADERS,
        cache: 'no-store',
        signal: AbortSignal.timeout(4_500),
      });
      if (!res.ok) continue;
      const json = (await res.json()) as { query?: { pages?: Record<string, WikiPage> } };
      for (const page of Object.values(json.query?.pages ?? {})) {
        const src = page.thumbnail?.source;
        if (!src || seen.has(src)) continue;
        if (!isPhotoCandidate(src, page.title ?? '')) continue;
        if (!isGeo && !isRelevantMatch(cleaned, page.title ?? '')) continue;

        seen.add(src);
        out.push({
          url: src,
          width: page.thumbnail?.width ?? 800,
          height: page.thumbnail?.height ?? 600,
          license: 'Wikipedia / Wikimedia Commons',
          attribution: page.title ? `Wikipedia: ${page.title}` : 'Wikipedia',
          sourceUrl: page.fullurl ?? null,
        });
        if (out.length >= limit) break;
      }
    } catch {
      // Continue to next source
    }
  }

  return out;
}

async function fetchOpenverseImages(
  name: string,
  facets: string[] = [],
  limit = 3,
): Promise<OnlinePlaceImage[]> {
  const cleaned = cleanPlaceName(name);
  if (!cleaned) return [];

  const facetHint = facetTourismHint(facets);
  const query = `${cleaned} ${facetHint}`.trim();

  try {
    const url = `https://api.openverse.org/v1/images/?q=${encodeURIComponent(query)}&page_size=6`;
    const res = await fetch(url, {
      headers: HEADERS,
      cache: 'no-store',
      signal: AbortSignal.timeout(5_000),
    });
    if (!res.ok) return [];
    const json = (await res.json()) as {
      results?: Array<{
        url?: string;
        thumbnail?: string;
        title?: string;
        width?: number;
        height?: number;
        license?: string;
        license_version?: string;
        creator?: string;
        foreign_landing_url?: string;
      }>;
    };

    const out: OnlinePlaceImage[] = [];
    for (const item of json.results ?? []) {
      const candidate = item.url || item.thumbnail;
      if (!candidate || !isPhotoCandidate(candidate, item.title ?? '')) continue;
      if (!isRelevantMatch(cleaned, `${item.title ?? ''} ${item.foreign_landing_url ?? ''}`)) {
        continue;
      }
      out.push({
        url: toRenderableImageUrl(candidate),
        width: item.width ?? 800,
        height: item.height ?? 600,
        license: item.license
          ? `CC ${item.license.toUpperCase()}${item.license_version ? ` ${item.license_version}` : ''}`
          : 'Creative Commons',
        attribution: item.creator?.trim() || 'Openverse contributor',
        sourceUrl: item.foreign_landing_url ?? null,
      });
      if (out.length >= limit) break;
    }
    return out;
  } catch {
    return [];
  }
}

async function fetchGeoapifyPlaceImages(
  name: string,
  lat?: number | null,
  lon?: number | null,
  limit = 3,
): Promise<OnlinePlaceImage[]> {
  if (!env.GEOAPIFY_API_KEY) return [];
  try {
    const center =
      typeof lat === 'number' && typeof lon === 'number'
        ? { lat, lng: lon }
        : { lat: 11.0168, lng: 76.9558 };
    const found = await searchPlacesByText(`${cleanPlaceName(name)} Coimbatore`, center, 35_000);
    const first = found[0];
    if (!first) return [];
    // Search results carry Wikipedia media when Geoapify has it; details add
    // websites and opening hours without another place search.
    const details = await getPlaceDetails(first.place_id).catch(() => null);
    const place = details
      ? {
          ...details,
          photos: details.photos?.length ? details.photos : first.photos,
          website: details.website ?? first.website,
        }
      : first;
    return getPlacePhotoUrls(place, limit).map((url) => ({
      url,
      width: 800,
      height: 600,
      license: 'Geoapify / Wikipedia',
      attribution: place.name,
      sourceUrl: place.website ?? null,
    }));
  } catch {
    return [];
  }
}

async function fetchYouTubeFallbackImage(
  name: string,
  facets: string[] = [],
): Promise<OnlinePlaceImage[]> {
  const cleaned = cleanPlaceName(name);
  if (!cleaned) return [];
  const hint = facetTourismHint(facets);
  const videos = await searchYouTubePublic(`${cleaned} ${hint} Coimbatore tourism`, 4);
  const first = videos.find((v) => isTourismVideoTitle(`${v.title} ${v.description}`));
  if (!first) return [];
  return [
    {
      url: first.thumbnailUrl,
      width: 480,
      height: 360,
      license: 'YouTube Video Frame',
      attribution: first.channelTitle,
      sourceUrl: first.url,
    },
  ];
}

/**
 * Resolves live online photos for a place without requiring Firecrawl.
 * Queries Wikimedia Commons, Wikipedia, Openverse, Geoapify Places (when configured),
 * and YouTube public thumbnails, caching results per place key.
 */
export async function fetchOnlinePlaceImages(
  query: OnlineImageQuery,
): Promise<OnlinePlaceImage[]> {
  const limit = Math.min(Math.max(query.limit ?? 3, 1), 6);
  const fast = Boolean(query.fast);
  const cacheKey = [
    'online-images',
    query.slug ?? '',
    query.name.toLowerCase().trim(),
    typeof query.lat === 'number' ? query.lat.toFixed(2) : '',
    typeof query.lon === 'number' ? query.lon.toFixed(2) : '',
    String(limit),
  ].join(':');

  return cached(cacheKey, 6 * 60 * 60_000, async () => {
    const results: OnlinePlaceImage[] = [];
    const seen = new Set<string>();
    const pushUnique = (items: OnlinePlaceImage[]) => {
      for (const item of items) {
        if (seen.has(item.url)) continue;
        seen.add(item.url);
        results.push(item);
        if (results.length >= limit) break;
      }
    };

    const [commons, wiki, openverse] = await Promise.all([
      fetchWikimediaCommonsImages(query.name, query.lat, query.lon, query.facets ?? [], limit, fast),
      fetchWikipediaImages(query.name, query.lat, query.lon, limit),
      fetchOpenverseImages(query.name, query.facets ?? [], limit),
    ]);
    pushUnique(wiki);
    if (results.length < limit) pushUnique(commons);
    if (results.length < limit) pushUnique(openverse);

    if (results.length === 0) {
      const [places, yt] = await Promise.all([
        fetchGeoapifyPlaceImages(query.name, query.lat, query.lon, limit),
        fetchYouTubeFallbackImage(query.name, query.facets ?? []),
      ]);
      pushUnique(places);
      if (results.length === 0) pushUnique(yt);
    }

    return results.slice(0, limit);
  });
}

/**
 * Resolves a single fast renderable image URL for a place (direct CDN or proxy URL).
 */
export async function resolveFastPlaceImageUrl(
  query: Omit<OnlineImageQuery, 'limit' | 'fast'>,
): Promise<string | null> {
  const images = await fetchOnlinePlaceImages({ ...query, limit: 1, fast: true });
  const first = images[0]?.url;
  return first ? toRenderableImageUrl(first) : null;
}

const metaTag = (html: string, key: string): string => {
  const escaped = key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const m1 = html.match(
    new RegExp(`<meta[^>]+(?:property|name)=["']${escaped}["'][^>]+content=["']([^"']+)["']`, 'i'),
  );
  if (m1?.[1]) return stripHtml(m1[1]);
  const m2 = html.match(
    new RegExp(`<meta[^>]+content=["']([^"']+)["'][^>]+(?:property|name)=["']${escaped}["']`, 'i'),
  );
  return m2?.[1] ? stripHtml(m2[1]) : '';
};

/**
 * Lightweight direct OpenGraph metadata fetcher used when Firecrawl is not configured.
 */
export async function fetchOpenGraphMetadata(targetUrl: string): Promise<{
  title: string;
  description: string;
  image: string | null;
} | null> {
  try {
    const res = await fetch(targetUrl, {
      redirect: 'follow',
      headers: {
        'user-agent':
          'Mozilla/5.0 (compatible; WildAtlasBot/1.0; +https://travelseek.workers.dev)',
        accept: 'text/html,application/xhtml+xml',
      },
      cache: 'no-store',
      signal: AbortSignal.timeout(6_000),
    });
    if (!res.ok) return null;
    const html = await res.text();
    const title =
      metaTag(html, 'og:title') ||
      metaTag(html, 'twitter:title') ||
      stripHtml(html.match(/<title[^>]*>([\s\S]*?)<\/title>/i)?.[1] ?? '');
    const description =
      metaTag(html, 'og:description') ||
      metaTag(html, 'description') ||
      metaTag(html, 'twitter:description');
    const image = metaTag(html, 'og:image') || metaTag(html, 'twitter:image') || null;
    if (!title && !description && !image) return null;
    return { title, description, image };
  } catch {
    return null;
  }
}
