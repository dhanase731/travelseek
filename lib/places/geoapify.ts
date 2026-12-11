/**
 * Geoapify Places + Geocoding integration.
 *
 * Geoapify replaces the paid Google Places API for nearby discovery, text
 * search, destination geocoding and place details. It returns GeoJSON
 * features, so the records below are normalized into the same shape the rest
 * of the app already consumes (place_id, geometry.location, types, photos).
 */

import { env } from '@/lib/env';
import { haversineMeters } from '@/lib/geo';
import { isTourismGooglePlace, isTourismQuery, TOURISM_HINT_RE } from '@/lib/search/tourism';
import type { Facet } from '@/lib/taxonomy';
import type { PlaceCard } from '@/lib/types';

const PLACES_BASE = 'https://api.geoapify.com/v2';
const GEOCODE_BASE = 'https://api.geoapify.com/v1/geocode';
const REQUEST_TIMEOUT_MS = 9_000;

/**
 * Geoapify categories that represent tourism / outdoor discovery. Only leaf
 * categories that the API accepts are listed here; unsupported parents such as
 * `leisure.garden` make the whole request fail with a 400.
 */
const DEFAULT_CATEGORIES = [
  'tourism.attraction',
  'tourism.sights',
  'tourism.attraction.viewpoint',
  'natural',
  'natural.water',
  'natural.mountain',
  'leisure.park',
  'entertainment.museum',
  'entertainment.zoo',
  'entertainment.theme_park',
  'religion.place_of_worship',
  'building.historic',
  'building.tourism',
  'camping',
].join(',');

const TYPE_CATEGORIES: Record<string, string> = {
  park: 'leisure.park',
  hindu_temple: 'religion.place_of_worship.hinduism,religion.place_of_worship',
  temple: 'religion.place_of_worship.hinduism,religion.place_of_worship',
  church: 'religion.place_of_worship.christianity,religion.place_of_worship',
  mosque: 'religion.place_of_worship.islam,religion.place_of_worship',
  museum: 'entertainment.museum',
  national_park: 'natural',
  hiking_area: 'natural.mountain,tourism.sights',
  campground: 'camping',
  zoo: 'entertainment.zoo',
  amusement_park: 'entertainment.theme_park,entertainment.water_park',
  tourist_attraction: 'tourism.attraction,tourism.sights',
};

const CATEGORY_TYPE_RULES: ReadonlyArray<readonly [RegExp, string]> = [
  [/^tourism\.attraction\.viewpoint/, 'scenic_spot'],
  [/^tourism\.attraction\.artwork|^tourism\.sights/, 'tourist_attraction'],
  [/^tourism\.attraction/, 'tourist_attraction'],
  [/^tourism\.information/, 'visitor_center'],
  [/^entertainment\.museum/, 'museum'],
  [/^entertainment\.gallery|^tourism\.gallery/, 'art_gallery'],
  [/^entertainment\.zoo/, 'zoo'],
  [/^entertainment\.theme_park/, 'amusement_park'],
  [/^entertainment\.water_park/, 'water_park'],
  [/^leisure\.park/, 'park'],
  [/^leisure\.marina/, 'marina'],
  [/^natural\.water/, 'natural_feature'],
  [/^natural\.mountain|^natural\.peak|^natural\.volcano|^natural\.rock/, 'natural_feature'],
  [/^natural\.wood|^natural\.forest|^natural\.scrub/, 'national_park'],
  [/^natural$/, 'natural_feature'],
  [/^natural\./, 'natural_feature'],
  [/^religion\.place_of_worship\.hinduism/, 'hindu_temple'],
  [/^religion\.place_of_worship\.(christianity|catholicism|protestantism|orthodox)/, 'church'],
  [/^religion\.place_of_worship\.(islam|muslim)/, 'mosque'],
  [/^religion\.place_of_worship/, 'place_of_worship'],
  [/^building\.historic/, 'historical_landmark'],
  [/^building\.tourism/, 'tourist_attraction'],
  [/^heritage/, 'historical_landmark'],
  [/^camping/, 'campground'],
];

const NON_TOURISM_CATEGORY_PREFIXES = [
  'commercial',
  'service',
  'shop',
  'office',
  'healthcare',
  'education',
  'emergency',
  'finance',
  'money',
  'insurance',
  'estate_agent',
  'travel_agency',
  'pet',
  'veterinary',
  'childcare',
  'amenity.',
];

const TOURISM_CATEGORY_PREFIXES = [
  'tourism.attraction',
  'tourism.sights',
  'tourism.information',
  'natural',
  'leisure.park',
  'leisure.marina',
  'entertainment.museum',
  'entertainment.gallery',
  'entertainment.zoo',
  'entertainment.theme_park',
  'entertainment.water_park',
  'religion.place_of_worship',
  'building.historic',
  'building.tourism',
  'heritage',
  'camping',
];

/**
 * Categories specific enough to be a destination on their own. Broad parents
 * (`natural`, `building.tourism`) still need a tourism word in the name so
 * trees, flyovers and utility buildings do not fill the discovery list.
 */
const HIGH_CONFIDENCE_CATEGORY_PREFIXES = [
  'tourism.attraction',
  'tourism.sights',
  'tourism.information',
  'entertainment.museum',
  'entertainment.gallery',
  'entertainment.zoo',
  'entertainment.theme_park',
  'entertainment.water_park',
  'leisure.park',
  'leisure.marina',
  'religion.place_of_worship',
  'building.historic',
  'heritage',
  'camping',
  'natural.water',
  'natural.mountain',
  'natural.wood',
  'natural.forest',
  'natural.wetland',
  'natural.protected_area',
];

const GENERIC_PLACE_NAME_RE =
  /^(?:banyan|tree|church|temple|mosque|park|pond|lake|hill|view|viewpoint|statue|memorial)$/i;
const ALWAYS_DISPOSABLE_NAME_RE =
  /\b(flyover|ward\s*\d+|block\s*\d+|sector\s*\d+|zone\s*\d+|bus\s*stop|railway\s*station|toilet|parking)\b/i;
const SOFT_NON_TOURISM_NAME_RE =
  /\b(bridge|road|street|junction|signal|hospital|school|college|bank|atm|hotel|restaurant|cafe|shop|showroom|office|apartment|residential|banyan)\b/i;

const IMAGE_HOST_RE =
  /(^|\.)(wikimedia\.org|wikipedia\.org|staticflickr\.com|openverse\.org|unsplash\.com|pexels\.com|ytimg\.com|ggpht\.com|googleusercontent\.com)$/i;
const IMAGE_FILE_RE = /\.(?:jpe?g|png|webp|avif)(?:[?#]|$)/i;

export interface PlacePhoto {
  photo_reference: string;
  height: number;
  width: number;
  html_attributions: string[];
}

export interface PlaceRecord {
  place_id: string;
  name: string;
  formatted_address: string;
  geometry: {
    location: { lat: number; lng: number };
    viewport?: {
      northeast: { lat: number; lng: number };
      southwest: { lat: number; lng: number };
    };
  };
  types: string[];
  /** Raw Geoapify category paths, kept for facet mapping. */
  categories?: string[];
  rating?: number;
  user_ratings_total?: number;
  photos?: PlacePhoto[];
  price_level?: number;
  opening_hours?: {
    open_now: boolean;
    weekday_text?: string[];
  };
  vicinity?: string;
  website?: string;
  wikipedia_title?: string;
  wikipedia_lang?: string;
}

export interface PlacePhotoOptions {
  maxwidth?: number;
  maxheight?: number;
}

type GeoFeature = {
  properties?: {
    place_id?: string;
    name?: string;
    formatted?: string;
    address_line1?: string;
    address_line2?: string;
    lat?: number | string;
    lon?: number | string;
    categories?: string[];
    category?: string;
    result_type?: string;
    website?: string;
    opening_hours?: string;
    wiki_and_media?: {
      image?: string;
      wikipedia?: string;
    };
  };
  geometry?: {
    coordinates?: [number, number];
  };
};

const getApiKey = (): string => env.GEOAPIFY_API_KEY;

const isDynamicServerError = (error: unknown): boolean =>
  typeof error === 'object' &&
  error !== null &&
  (error as { digest?: unknown }).digest === 'DYNAMIC_SERVER_USAGE';

const logProviderError = (label: string, error: unknown): void => {
  console.error(label, error instanceof Error ? error.message : error);
};

export const hasPlacesProvider = (): boolean => Boolean(getApiKey());

const asFiniteNumber = (value: unknown): number | null => {
  const parsed = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(parsed) ? parsed : null;
};

const clampRadius = (radius: number): number => Math.min(Math.max(radius, 500), 50_000);

const splitCategories = (feature: GeoFeature): string[] => {
  const properties = feature.properties ?? {};
  const raw = [
    ...(Array.isArray(properties.categories) ? properties.categories : []),
    ...(typeof properties.category === 'string' ? properties.category.split(';') : []),
  ];
  return Array.from(
    new Set(
      raw
        .map((category) => category.trim())
        .filter((category) => category.length > 0),
    ),
  );
};

const isNonTourismCategory = (category: string): boolean =>
  NON_TOURISM_CATEGORY_PREFIXES.some((prefix) =>
    prefix.endsWith('.') ? category.startsWith(prefix) : category === prefix || category.startsWith(`${prefix}.`),
  );

const isTourismCategory = (category: string): boolean =>
  TOURISM_CATEGORY_PREFIXES.some((prefix) =>
    prefix.endsWith('.') ? category.startsWith(prefix) : category === prefix || category.startsWith(`${prefix}.`),
  );

const isHighConfidenceTourismCategory = (category: string): boolean =>
  HIGH_CONFIDENCE_CATEGORY_PREFIXES.some((prefix) =>
    prefix.endsWith('.') ? category.startsWith(prefix) : category === prefix || category.startsWith(`${prefix}.`),
  );

const isDisposablePlaceName = (name: string, categories: string[]): boolean => {
  const trimmed = name.trim();
  if (GENERIC_PLACE_NAME_RE.test(trimmed) || ALWAYS_DISPOSABLE_NAME_RE.test(trimmed)) return true;
  // A specific tourism category can rescue names that merely mention a road
  // or bridge, but not names of utility/transport infrastructure.
  return !categories.some(isHighConfidenceTourismCategory) && SOFT_NON_TOURISM_NAME_RE.test(trimmed);
};

/** Reject obvious commercial/service geocoder hits (salons, toilets, ...). */
const isClearlyNonTourism = (categories: string[]): boolean =>
  categories.some(isNonTourismCategory) && !categories.some(isTourismCategory);

const categoriesToTypes = (categories: string[], resultType?: string): string[] => {
  const types = new Set<string>();
  for (const category of categories) {
    for (const [pattern, type] of CATEGORY_TYPE_RULES) {
      if (pattern.test(category)) types.add(type);
    }
  }
  // Geocoder POIs such as waterfalls often have no category at all but are
  // still amenities. Treat those as attractions; categories with a value are
  // handled by the mapping above so shops/services never slip through.
  if (types.size === 0 && categories.length === 0 && resultType === 'amenity') {
    types.add('tourist_attraction');
  }
  return Array.from(types);
};

const parseWikipediaReference = (
  value: string | undefined,
): { lang: string; title: string } | null => {
  const raw = value?.trim();
  if (!raw) return null;
  const match = /^([a-z]{2,3}):(.+)$/i.exec(raw);
  if (match?.[2]) {
    return { lang: match[1].toLowerCase(), title: match[2].trim() };
  }
  return { lang: 'en', title: raw };
};

const isUsableImageUrl = (value: string | undefined): value is string => {
  if (!value || !/^https?:\/\//i.test(value)) return false;
  try {
    const url = new URL(value);
    if (url.protocol !== 'https:' && url.protocol !== 'http:') return false;
    // Only hosts the photo proxy is willing to fetch are useful here; a
    // third-party image URL would otherwise render as a broken thumbnail.
    return IMAGE_HOST_RE.test(url.hostname) && IMAGE_FILE_RE.test(url.pathname);
  } catch {
    return false;
  }
};

const normalizeFeature = (feature: GeoFeature): PlaceRecord | null => {
  const properties = feature.properties ?? {};
  const coords = feature.geometry?.coordinates;
  const lat = asFiniteNumber(properties.lat) ?? asFiniteNumber(coords?.[1]);
  const lon = asFiniteNumber(properties.lon) ?? asFiniteNumber(coords?.[0]);
  const placeId = typeof properties.place_id === 'string' ? properties.place_id.trim() : '';
  if (!placeId || lat === null || lon === null) return null;

  const name = (properties.name || properties.address_line1 || '').trim();
  if (!name) return null;

  const categories = splitCategories(feature);
  const types = new Set([...categoriesToTypes(categories, properties.result_type), ...categories]);
  if (properties.result_type) types.add(properties.result_type);

  const wiki = parseWikipediaReference(properties.wiki_and_media?.wikipedia);
  const photos: PlacePhoto[] = [];
  if (isUsableImageUrl(properties.wiki_and_media?.image)) {
    photos.push({
      photo_reference: `url:${properties.wiki_and_media.image}`,
      height: 800,
      width: 800,
      html_attributions: [name],
    });
  }
  if (wiki) {
    photos.push({
      photo_reference: `wiki:${wiki.lang}:${wiki.title}`,
      height: 800,
      width: 800,
      html_attributions: [`Wikipedia: ${wiki.title}`],
    });
  }

  const formattedAddress =
    properties.formatted || properties.address_line1 || properties.address_line2 || '';
  const vicinity = properties.address_line2 || properties.address_line1 || formattedAddress;
  const openingHours =
    typeof properties.opening_hours === 'string' && properties.opening_hours.trim().length > 0
      ? {
          open_now: true,
          weekday_text: [properties.opening_hours.trim()],
        }
      : undefined;

  return {
    place_id: placeId,
    name,
    formatted_address: formattedAddress,
    geometry: { location: { lat, lng: lon } },
    types: Array.from(types),
    categories,
    photos: photos.length > 0 ? photos : undefined,
    opening_hours: openingHours,
    vicinity,
    website: typeof properties.website === 'string' && /^https?:\/\//i.test(properties.website)
      ? properties.website
      : undefined,
    wikipedia_title: wiki?.title,
    wikipedia_lang: wiki?.lang,
  };
};

const normalizeFeatures = (features: GeoFeature[] | undefined): PlaceRecord[] =>
  (features ?? [])
    .map(normalizeFeature)
    .filter((place): place is PlaceRecord => place !== null);

const fetchPlacesQuery = async (params: Record<string, string>): Promise<PlaceRecord[]> => {
  const apiKey = getApiKey();
  if (!apiKey) return [];

  const url = new URL(`${PLACES_BASE}/places`);
  for (const [key, value] of Object.entries(params)) {
    if (value) url.searchParams.set(key, value);
  }
  url.searchParams.set('apiKey', apiKey);

  try {
    const response = await fetch(url, {
      cache: 'no-store',
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    if (!response.ok) {
      console.error('Geoapify places error:', response.status);
      return [];
    }
    const data = (await response.json()) as { features?: GeoFeature[] };
    return normalizeFeatures(data.features);
  } catch (error) {
    if (isDynamicServerError(error)) throw error;
    logProviderError('Geoapify places request failed:', error);
    return [];
  }
};

const geocodeFeatures = async (params: {
  text: string;
  center?: { lat: number; lng: number } | null;
  radius?: number;
  limit?: number;
  type?: string;
}): Promise<PlaceRecord[]> => {
  const apiKey = getApiKey();
  if (!apiKey || !params.text.trim()) return [];

  const url = new URL(`${GEOCODE_BASE}/search`);
  url.searchParams.set('text', params.text.trim());
  url.searchParams.set('limit', String(params.limit ?? 15));
  url.searchParams.set('lang', 'en');
  if (params.type) url.searchParams.set('type', params.type);
  if (params.center) {
    url.searchParams.set(
      'filter',
      `circle:${params.center.lng},${params.center.lat},${clampRadius(params.radius ?? 50_000)}`,
    );
  }
  url.searchParams.set('apiKey', apiKey);

  try {
    const response = await fetch(url, {
      cache: 'no-store',
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    if (!response.ok) {
      console.error('Geoapify geocode error:', response.status);
      return [];
    }
    const data = (await response.json()) as { features?: GeoFeature[] };
    return normalizeFeatures(data.features);
  } catch (error) {
    if (isDynamicServerError(error)) throw error;
    logProviderError('Geoapify geocode request failed:', error);
    return [];
  }
};

const tourismPlaces = (places: PlaceRecord[]): PlaceRecord[] =>
  places.filter((place) => {
    const categories = place.categories ?? [];
    if (isDisposablePlaceName(place.name, categories)) return false;
    if (isClearlyNonTourism(categories)) return false;
    if (categories.some(isHighConfidenceTourismCategory)) return true;
    // Category-less geocoder amenities are usually temples, waterfalls or
    // viewpoints; their commercial/service neighbours always carry a category.
    if (categories.length === 0 && place.types.includes('tourist_attraction')) return true;
    return isTourismGooglePlace(place) && TOURISM_HINT_RE.test(place.name);
  });

const stripQueryNoise = (query: string): string =>
  query
    .replace(
      /\b(tourist|tourism|attraction|attractions|places?|spots?|sightseeing|near|around|best|top|hidden|famous|popular|visit|guide|in|at)\b/gi,
      ' ',
    )
    .replace(/\s+/g, ' ')
    .trim();

/**
 * Search places near a location using Geoapify Places.
 */
export async function searchPlacesNearby(
  lat: number,
  lng: number,
  radius: number = 15_000,
  type?: string,
  keyword?: string,
  rankPreference: 'DISTANCE' | 'POPULARITY' = 'POPULARITY',
): Promise<PlaceRecord[]> {
  if (!getApiKey()) return [];
  if (keyword?.trim()) {
    return searchPlacesByText(keyword.trim(), { lat, lng }, radius);
  }

  const categories = type ? TYPE_CATEGORIES[type] ?? DEFAULT_CATEGORIES : DEFAULT_CATEGORIES;
  const places = await fetchPlacesQuery({
    categories,
    filter: `circle:${lng},${lat},${clampRadius(radius)}`,
    limit: '20',
    lang: 'en',
  });

  const filtered = tourismPlaces(places);
  if (rankPreference === 'DISTANCE') {
    filtered.sort(
      (a, b) =>
        haversineMeters({ lat, lon: lng }, { lat: a.geometry.location.lat, lon: a.geometry.location.lng }) -
        haversineMeters({ lat, lon: lng }, { lat: b.geometry.location.lat, lon: b.geometry.location.lng }),
    );
  }
  return filtered;
}

/**
 * Search places by text query (Instagram/YouTube mentions or destination searches).
 */
export async function searchPlacesByText(
  textQuery: string,
  center?: { lat: number; lng: number } | null,
  radius: number = 50_000,
): Promise<PlaceRecord[]> {
  if (!getApiKey() || !textQuery.trim()) return [];
  if (!isTourismQuery(textQuery).allowed) return [];

  const cleaned = stripQueryNoise(textQuery) || textQuery.trim();
  const geocoded = await geocodeFeatures({
    text: cleaned,
    center,
    radius,
    limit: 20,
    type: 'amenity',
  });
  const fromGeocoder = tourismPlaces(geocoded);
  if (fromGeocoder.length > 0) {
    return fromGeocoder.slice(0, 15);
  }

  const filter = center
    ? `circle:${center.lng},${center.lat},${clampRadius(radius)}`
    : undefined;
  const fromPlaces = await fetchPlacesQuery({
    categories: DEFAULT_CATEGORIES,
    name: cleaned.split(/\s+/).slice(0, 4).join(' '),
    ...(filter ? { filter } : {}),
    limit: '15',
    lang: 'en',
  });
  return tourismPlaces(fromPlaces).slice(0, 15);
}

/**
 * Resolves a destination name or link landmark with Geoapify Geocoding.
 */
export async function geocodePlaceWithGeoapify(
  query: string,
): Promise<{ name: string; lat: number; lon: number; place: PlaceRecord } | null> {
  const clean = query.trim();
  if (!clean || !getApiKey()) return null;

  const features = await geocodeFeatures({ text: clean, limit: 8 });
  if (features.length === 0) return null;

  const score = (place: PlaceRecord): number => {
    let value = 0;
    const destinationTypes = new Set(['city', 'town', 'village', 'suburb', 'county', 'state', 'country']);
    if (place.types.some((type) => destinationTypes.has(type))) value += 5;
    if ((place.categories ?? []).some(isTourismCategory)) value += 4;
    if ((place.categories ?? []).some(isNonTourismCategory)) value -= 5;
    if (place.website) value += 1;
    if (place.wikipedia_title) value += 1;
    return value;
  };

  const best = [...features].sort((a, b) => score(b) - score(a))[0];
  return {
    name: best.name,
    lat: best.geometry.location.lat,
    lon: best.geometry.location.lng,
    place: best,
  };
}

/**
 * Stage 1 crawl: all tourism spots strictly within `radius` around `(lat, lng)`.
 */
export async function crawlTourismRadius(
  lat: number,
  lng: number,
  radius: number = 5_000,
  keyword?: string,
): Promise<PlaceRecord[]> {
  if (!getApiKey()) return [];
  const clampedRadius = clampRadius(radius);

  const [nearbyPlaces, keywordMatches] = await Promise.all([
    fetchPlacesQuery({
      categories: DEFAULT_CATEGORIES,
      filter: `circle:${lng},${lat},${clampedRadius}`,
      limit: '200',
      lang: 'en',
    }).then(tourismPlaces),
    keyword?.trim()
      ? searchPlacesByText(keyword.trim(), { lat, lng }, clampedRadius).catch(() => [])
      : Promise.resolve([]),
  ]);

  const seen = new Set<string>();
  const out: PlaceRecord[] = [];
  for (const place of [...nearbyPlaces, ...keywordMatches]) {
    if (seen.has(place.place_id)) continue;
    const distance = haversineMeters(
      { lat, lon: lng },
      { lat: place.geometry.location.lat, lon: place.geometry.location.lng },
    );
    if (distance > clampedRadius) continue;
    seen.add(place.place_id);
    out.push(place);
  }
  out.sort(
    (a, b) =>
      haversineMeters({ lat, lon: lng }, { lat: a.geometry.location.lat, lon: a.geometry.location.lng }) -
      haversineMeters({ lat, lon: lng }, { lat: b.geometry.location.lat, lon: b.geometry.location.lng }),
  );
  return out;
}

/**
 * Get place details (website, opening hours, Wikipedia media) by place ID.
 */
export async function getPlaceDetails(placeId: string): Promise<PlaceRecord | null> {
  const apiKey = getApiKey();
  if (!apiKey || !placeId) return null;

  const url = new URL(`${PLACES_BASE}/place-details`);
  url.searchParams.set('id', placeId);
  url.searchParams.set('features', 'details,wiki_and_media');
  url.searchParams.set('lang', 'en');
  url.searchParams.set('apiKey', apiKey);

  try {
    const response = await fetch(url, {
      cache: 'no-store',
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    if (!response.ok) return null;
    const data = (await response.json()) as { features?: GeoFeature[] };
    return normalizeFeatures(data.features)[0] ?? null;
  } catch (error) {
    if (isDynamicServerError(error)) throw error;
    logProviderError('Geoapify place details failed:', error);
    return null;
  }
}

/**
 * Returns an internal proxy URL so provider keys and remote image hosts never
 * need to be exposed to browser clients.
 */
export function getPhotoUrl(photoReference: string, options: PlacePhotoOptions = {}): string {
  if (!photoReference) return '';
  const width = options.maxwidth ?? 800;
  return `/api/places/photo?ref=${encodeURIComponent(photoReference)}&maxwidth=${width}`;
}

export function getPlacePhotoUrls(place: PlaceRecord, maxPhotos: number = 3): string[] {
  const refs = (place.photos ?? []).map((photo) => photo.photo_reference).filter(Boolean);
  if (refs.length === 0 && place.wikipedia_title) {
    refs.push(`wiki:${place.wikipedia_lang ?? 'en'}:${place.wikipedia_title}`);
  }
  return refs.slice(0, maxPhotos).map((ref) => getPhotoUrl(ref, { maxwidth: 800 }));
}

/**
 * Discover popular and scenic places across Coimbatore & Western Ghats.
 * Geoapify does not provide ratings, so rank by completeness and category.
 */
export async function getTrendingPlacesInRegion(): Promise<PlaceRecord[]> {
  if (!getApiKey()) return [];
  const hubs = [
    { lat: 11.0168, lng: 76.9558 },
    { lat: 10.6609, lng: 77.0048 },
    { lat: 10.327, lng: 76.951 },
  ];

  const batches = await Promise.all(
    hubs.map((hub) =>
      fetchPlacesQuery({
        categories: DEFAULT_CATEGORIES,
        filter: `circle:${hub.lng},${hub.lat},25000`,
        limit: '100',
        lang: 'en',
      }).then(tourismPlaces),
    ),
  );

  const unique = new Map<string, PlaceRecord>();
  for (const place of batches.flat()) {
    if (!unique.has(place.place_id)) unique.set(place.place_id, place);
  }

  const score = (place: PlaceRecord): number => {
    const categories = place.categories ?? [];
    let value = 0;
    if (place.website) value += 2;
    if (place.wikipedia_title) value += 2;
    if (place.opening_hours) value += 1;
    if (categories.some((category) => category.startsWith('tourism.attraction'))) value += 3;
    if (categories.some((category) => category === 'natural' || category.startsWith('natural.'))) value += 2;
    if (categories.some((category) => category.startsWith('religion.place_of_worship'))) value += 1.5;
    if (categories.some((category) => category.startsWith('building.historic'))) value += 1.5;
    return value;
  };

  return Array.from(unique.values())
    .sort((a, b) => score(b) - score(a) || a.name.localeCompare(b.name))
    .slice(0, 20);
}

export function mapPlaceTypesToFacets(types: string[], name = ''): Facet[] {
  const joined = `${types.join(' ')} ${name}`.toLowerCase();
  const facets: Facet[] = [];
  if (/(water|river|dam|lake|reservoir|falls)/.test(joined)) facets.push('WATER');
  if (/(temple|church|mosque|ashram|shrine|kovil|worship|hinduism)/.test(joined)) facets.push('SACRED');
  if (/(museum|fort|palace|heritage|historic|monument)/.test(joined)) facets.push('HERITAGE');
  if (/(park|forest|wildlife|sanctuary|botanical|hill|view|peak|valley|ghat|trek|hik|natural|mountain)/.test(joined)) {
    facets.push('NATURE');
  }
  if (/(mall|race_course|urban|amusement|science|theme_park|zoo)/.test(joined)) facets.push('URBAN');
  if (facets.length === 0) facets.push('NATURE');
  return Array.from(new Set(facets)).slice(0, 3);
}

export function toNearbyPlaceCard(
  place: PlaceRecord,
  origin?: { lat: number; lon: number },
): PlaceCard {
  const point = { lat: place.geometry.location.lat, lon: place.geometry.location.lng };
  const crowM = origin ? Math.round(haversineMeters(origin, point)) : null;
  const photos = getPlacePhotoUrls(place, 1);
  const summaryText = place.vicinity || place.formatted_address || 'Nearby tourism landmark';

  return {
    slug: `google-${place.place_id}`,
    name: { en: place.name, ta: place.name },
    summary: { en: summaryText, ta: summaryText },
    facets: mapPlaceTypesToFacets(place.types, place.name),
    accessStatus: place.opening_hours?.open_now === false ? 'SEASONAL' : 'OPEN',
    accessPoint: point,
    accessPointLabel: {
      en: place.vicinity || place.formatted_address || 'Coimbatore sector',
      ta: place.vicinity || place.formatted_address || 'கோயம்புத்தூர் பகுதி',
    },
    lastVerifiedAt: new Date().toISOString().slice(0, 10),
    thumbnailUrl: photos[0] ?? null,
    distance: crowM !== null ? { kind: 'CROW', crowM } : null,
  };
}

export function placeToCard(place: PlaceRecord): {
  slug: string;
  name: { en: string; ta: string };
  summary: { en: string; ta: string };
  accessPoint: { lat: number; lon: number };
  googlePlaceId: string;
  photos: string[];
  rating?: number;
  reviewCount?: number;
} {
  return {
    slug: `google-${place.place_id}`,
    name: { en: place.name, ta: place.name },
    summary: {
      en: place.vicinity || place.formatted_address || '',
      ta: place.vicinity || place.formatted_address || '',
    },
    accessPoint: {
      lat: place.geometry.location.lat,
      lon: place.geometry.location.lng,
    },
    googlePlaceId: place.place_id,
    photos: getPlacePhotoUrls(place),
    rating: place.rating,
    reviewCount: place.user_ratings_total,
  };
}
