import { cached } from '@/lib/cache';
import { haversineMeters } from '@/lib/geo';
import { reverseGeocode } from '@/lib/media/geocode';
import { resolveFastPlaceImageUrl, toRenderableImageUrl } from '@/lib/media/online-images';
import { geocodePlaceWithGeoapify } from '@/lib/places/geoapify';
import { isTourismQuery, isTourismVideoTitle } from '@/lib/search/tourism';
import { extractMentionedLocations, searchInstagramViaBingRss } from '@/lib/social/instagram';
import { buildTourismSearchQueries, isTourismSocialContent } from '@/lib/social/tourism';
import { fetchYouTubeVideoContext, searchYouTubePublic } from '@/lib/social/youtube-public';
import type { Facet } from '@/lib/taxonomy';
import type {
  Dossier,
  PlaceCard,
  PlaceSourceVideoLink,
  PlaceVerificationStatus,
  UnverifiedDiscoverySpot,
} from '@/lib/types';

export type WebTourismSource =
  | 'OSM_OVERPASS'
  | 'WIKIPEDIA_GEO'
  | 'SOCIAL_VIDEO'
  | 'INSTAGRAM_REEL'
  | 'WEB_SEARCH';

export interface WebTourismVideoSignal {
  platform: 'YOUTUBE' | 'INSTAGRAM' | 'FACEBOOK';
  videoId?: string;
  title: string;
  url: string;
  thumbnailUrl?: string | null;
  channelTitle?: string | null;
  authorHandle?: string | null;
  publishedAt?: string | null;
}

export interface WebTourismSpot {
  slug: string;
  name: string;
  summary: string;
  lat: number;
  lon: number;
  distanceM: number;
  facets: Facet[];
  categoryLabel: string;
  verificationStatus: PlaceVerificationStatus;
  hiddenGemScore: number;
  tags: string[];
  thumbnailUrl: string | null;
  photos: string[];
  wikipediaTitle?: string;
  wikipediaUrl?: string;
  wikipediaExtract?: string;
  sources: WebTourismSource[];
  videos: WebTourismVideoSignal[];
  score: number;
  areaLabel: string | null;
  discoveredAt: string;
}

const REQUEST_HEADERS = {
  'User-Agent': 'WildAtlasFieldCompanion/1.0 (+https://travelseek.pages.dev)',
  Accept: 'application/json',
};

const NON_TOURISM_NAME_RE =
  /\b(hospital|clinic|medical|pharmacy|dental|nursing|diagnostic|laboratory|bank|atm|branch|supermarket|hypermarket|kirana|grocery|department\s+store|shopping\s+mall|\bmall\b|showroom|dealership|service\s+center|petrol|diesel|fuel\s+station|gas\s+station|school|convent\b|academy|tuition|coaching|hostel|pg\b|paying\s+guest|apartment|residency|enclave|villa\b|flats\b|real\s+estate|builders|promoters|office|warehouse|godown|factory|mill\b|industry|logistics|courier|salon|spa\b|parlour|gym|fitness|barber|laundry|hardware|traders|enterprises|agency|consultancy|police\s+station|post\s+office|court\b|collectorate|taluk\s+office|bus\s+stop|bus\s+stand|bus\s+terminus|railway\s+station|junction|flyover|prison|central\s+jail|hotel\b|toll\s+plaza|parking\s+lot|atm\s+center|wine\s+shop|tasmac|bar\s+and\s+restaurant|district)\b/i;

const TOURISM_POSITIVE_NAME_RE =
  /\b(falls|waterfall|waterfalls|dam|reservoir|lake|pond|river|stream|hill|hills|peak|view\s*point|viewpoint|mountain|valley|ridge|cave|caves|forest|wildlife|sanctuary|national\s+park|biosphere|reserve|park|garden|botanical|zoo|aquarium|safari|elephant\s+camp|temple|kovil|koil|mandir|shrine|church|cathedral|basilica|mosque|jamad|dargah|monastery|ashram|statue|memorial|monument|fort|palace|heritage|museum|art\s+gallery|gallery|planetarium|science\s+cent(?:re|er)|theme\s+park|water\s+park|amusement|boating|check\s*dam|island|beach|lighthouse|tower|arch|bridge|ruins|archaeological|eco\s*tourism|ecotourism|picnic|sunrise|sunset)\b/i;

const NON_TOURISM_WIKI_RE =
  /\b(constituency|municipality|panchayat|taluk|tehsil|subdistrict|collector|electoral|census|railway\s+station|airport|bus\s+station|bus\s+terminus|highway|expressway|state\s+highway|national\s+highway|flyover|prison|central\s+jail|hospital|college\b|university\b|school\b|polytechnic|institute\s+of\s+technology|indian\s+politician|member\s+of\s+(?:the\s+)?parliament|legislative\s+assembly|film\s+director|actress|actor|cricketer|footballer|district\s+of\s+india|lok\s+sabha|vidhan\s+sabha|gram\s+panchayat|municipal\s+corporation|by-?election|shopping\s+mall|archdiocese|diocese|siege\s+of|battle\s+of|neighbourhood\s+of|neighbourhood\s+in|neighborhood\s+in|suburb\s+of|residential\s+area)\b/i;

const GENERIC_PLACE_STOP_WORDS = new Set([
  'india',
  'tamil nadu',
  'kerala',
  'karnataka',
  'south india',
  'coimbatore',
  'chennai',
  'madurai',
  'salem',
  'erode',
  'tiruppur',
  'pollachi',
  'mettupalayam',
  'ooty',
  'nilgiris',
  'tourist',
  'tourism',
  'places',
  'place',
  'spots',
  'spot',
  'top 10',
  'top 5',
  'weekend',
  'travel',
  'vlog',
  'hidden',
  'best places',
  'things to do',
  'sightseeing',
]);

// Runtime registry so dynamic web/video spots opened immediately by slug can resolve their dossier & videos.
const spotRegistry = new Map<string, WebTourismSpot>();

export function slugifyWebSpotName(name: string): string {
  const base = name
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 64);
  return `web-${base || 'spot'}`;
}

function registerSpot(spot: WebTourismSpot): void {
  spotRegistry.set(spot.slug, spot);
  if (spotRegistry.size > 400) {
    const oldestKey = spotRegistry.keys().next().value;
    if (oldestKey) spotRegistry.delete(oldestKey);
  }
}

export function getRegisteredWebSpot(slug: string): WebTourismSpot | null {
  return spotRegistry.get(slug) ?? null;
}

const normalizeNameKey = (name: string): string =>
  name
    .toLowerCase()
    .replace(/\b(the|sri|shri|arulmigu|famous|old|new)\b/g, ' ')
    .replace(/[^a-z0-9]/g, '');

const tokenize = (text: string): string[] =>
  text
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .split(/\s+/)
    .filter((t) => t.length >= 3 && !GENERIC_PLACE_STOP_WORDS.has(t));

function isLikelyTourismName(name: string, extraContext = ''): boolean {
  const clean = name.trim();
  if (clean.length < 3 || clean.length > 100) return false;
  if (GENERIC_PLACE_STOP_WORDS.has(clean.toLowerCase())) return false;
  if (NON_TOURISM_NAME_RE.test(clean)) return false;
  if (TOURISM_POSITIVE_NAME_RE.test(`${clean} ${extraContext}`)) return true;
  return (
    isTourismQuery(clean).tourismTermsPresent ||
    isTourismQuery(extraContext).tourismTermsPresent
  );
}

function inferFacetsFromText(text: string, tags: Record<string, string> = {}): Facet[] {
  const combined = `${text} ${Object.entries(tags).map(([k, v]) => `${k}:${v}`).join(' ')}`.toLowerCase();
  const facets = new Set<Facet>();

  if (/\b(waterfall|falls|dam|reservoir|lake|river|stream|spring|check_dam|water_park|beach|boating)\b/.test(combined)) {
    facets.add('WATER');
    facets.add('NATURE');
  }
  if (/\b(hill|peak|forest|sanctuary|park|garden|botanical|zoo|wildlife|nature_reserve|valley|cave|viewpoint|view_point|mountain|trek|reserve)\b/.test(combined)) {
    facets.add('NATURE');
  }
  if (/\b(temple|kovil|koil|shrine|church|cathedral|basilica|mosque|dargah|monastery|ashram|place_of_worship|sacred)\b/.test(combined)) {
    facets.add('SACRED');
  }
  if (/\b(fort|palace|museum|memorial|monument|heritage|archaeological|ruins|castle|gallery|historic|statue)\b/.test(combined)) {
    facets.add('HERITAGE');
  }
  if (/\b(theme_park|planetarium|science|aquarium|tower|plaza|city\s+park)\b/.test(combined)) {
    facets.add('URBAN');
  }

  if (facets.size === 0) {
    facets.add('HERITAGE');
    facets.add('NATURE');
  }
  return Array.from(facets);
}

function matchCategoryText(text: string): string | null {
  const lower = text.toLowerCase();
  if (/\b(waterfall|falls|check\s*dam)\b/.test(lower)) return 'Waterfall';
  if (/\b(beach|coast|island)\b/.test(lower)) return 'Beach & Coast';
  if (/\b(dam|reservoir|lake|pond|river|stream|boating)\b/.test(lower)) return 'Lake / River';
  if (/\b(view\s*point|viewpoint|peak|hill|hills|mountain|ridge|valley)\b/.test(lower)) {
    return 'Viewpoint / Hill';
  }
  if (/\b(trek|trekking|trail|hiking|forest|wildlife|sanctuary|biosphere|reserve)\b/.test(lower)) {
    return 'Forest & Trekking';
  }
  if (/\b(temple|kovil|koil|mandir|shrine|church|cathedral|basilica|mosque|jamad|dargah|ashram|monastery)\b/.test(lower)) {
    return 'Temple / Sacred';
  }
  if (/\b(fort|palace|museum|memorial|monument|heritage|ruins|archaeological|maqbara|mahal)\b/.test(lower)) {
    return 'Heritage & History';
  }
  if (/\b(scenic\s+road|ghat\s+road|bridge)\b/.test(lower)) return 'Scenic Road';
  if (/\b(park|garden|botanical|zoo|aquarium|safari|elephant\s+camp)\b/.test(lower)) {
    return 'Park & Nature';
  }
  return null;
}

function classifyTourismCategory(nameOrCombined: string, summary = ''): string {
  return (
    matchCategoryText(nameOrCombined) ??
    matchCategoryText(summary) ??
    'Local Attraction'
  );
}

function computeHiddenGemScore(input: {
  name: string;
  summary: string;
  sources: Set<WebTourismSource>;
  videos: WebTourismVideoSignal[];
  facets: Facet[];
}): number {
  const hay = `${input.name} ${input.summary} ${input.videos.map((v) => v.title).join(' ')}`.toLowerCase();
  let gem = 35;
  if (input.sources.has('SOCIAL_VIDEO') || input.sources.has('INSTAGRAM_REEL')) gem += 24;
  if (/\b(hidden|secret|lesser\s*known|offbeat|unexplored|local|eco|trek|trail|stream|check\s*dam|viewpoint|waterfall|falls)\b/.test(hay)) {
    gem += 20;
  }
  if (input.facets.includes('WATER') || input.facets.includes('NATURE')) gem += 10;
  // Slightly de-prioritize ultra-famous urban hubs so lesser-known spots stand out
  if (/\b(mall|central|main\s+temple|major|famous)\b/.test(hay) && input.videos.length < 3) gem -= 10;
  return Math.max(0, Math.min(100, gem));
}

interface RawCandidate {
  name: string;
  lat: number;
  lon: number;
  summary: string;
  facets: Facet[];
  tags: string[];
  thumbnailUrl?: string | null;
  wikipediaTitle?: string;
  wikipediaUrl?: string;
  wikipediaExtract?: string;
  source: WebTourismSource;
  videos?: WebTourismVideoSignal[];
  baseScore: number;
}

interface OverpassElement {
  type?: string;
  id?: number;
  lat?: number;
  lon?: number;
  center?: { lat?: number; lon?: number };
  tags?: Record<string, string>;
}

async function fetchOverpassTourismSpots(
  lat: number,
  lon: number,
  radiusM: number,
): Promise<RawCandidate[]> {
  const cappedRadius = Math.min(Math.max(radiusM, 2_000), 30_000);
  const query = `
[out:json][timeout:9];
(
  node["tourism"~"attraction|viewpoint|museum|zoo|theme_park|gallery|artwork|picnic_site|aquarium"]["name"](around:${cappedRadius},${lat},${lon});
  way["tourism"~"attraction|viewpoint|museum|zoo|theme_park|gallery|artwork|picnic_site|aquarium"]["name"](around:${cappedRadius},${lat},${lon});
  node["natural"~"waterfall|peak|cave_entrance|spring|beach"]["name"](around:${cappedRadius},${lat},${lon});
  node["historic"~"monument|fort|memorial|archaeological_site|castle|ruins|heritage"]["name"](around:${cappedRadius},${lat},${lon});
  way["historic"~"monument|fort|memorial|archaeological_site|castle|ruins|heritage"]["name"](around:${cappedRadius},${lat},${lon});
  node["leisure"~"park|nature_reserve|garden|water_park"]["name"](around:${cappedRadius},${lat},${lon});
  way["leisure"~"park|nature_reserve|garden|water_park"]["name"](around:${cappedRadius},${lat},${lon});
  node["amenity"="place_of_worship"]["wikipedia"]["name"](around:${cappedRadius},${lat},${lon});
  way["amenity"="place_of_worship"]["wikipedia"]["name"](around:${cappedRadius},${lat},${lon});
);
out center tags 80;
`.trim();

  const endpoints = [
    'https://overpass-api.de/api/interpreter',
    'https://overpass.kumi.systems/api/interpreter',
  ];

  for (const endpoint of endpoints) {
    try {
      const res = await fetch(endpoint, {
        method: 'POST',
        headers: {
          ...REQUEST_HEADERS,
          'Content-Type': 'application/x-www-form-urlencoded;charset=UTF-8',
        },
        body: `data=${encodeURIComponent(query)}`,
        signal: AbortSignal.timeout(4_200),
        cache: 'no-store',
      });
      if (!res.ok) continue;
      const json = (await res.json()) as { elements?: OverpassElement[] };
      const elements = json.elements ?? [];
      const out: RawCandidate[] = [];

      for (const el of elements) {
        const elLat = el.lat ?? el.center?.lat;
        const elLon = el.lon ?? el.center?.lon;
        const tags = el.tags ?? {};
        const name = (tags['name:en'] ?? tags.name ?? '').trim();
        if (!name || typeof elLat !== 'number' || typeof elLon !== 'number') continue;
        if (NON_TOURISM_NAME_RE.test(name)) continue;

        const osmKind =
          tags.tourism ??
          tags.natural ??
          tags.historic ??
          tags.leisure ??
          tags.amenity ??
          'attraction';

        // Skip generic tiny neighborhood parks without Wikipedia/heritage signals if name looks residential
        if (
          osmKind === 'park' &&
          !tags.wikipedia &&
          !tags.wikidata &&
          /\b(layout|phase|sector|block|nagar|colony)\s*park\b/i.test(name)
        ) {
          continue;
        }

        const wikiTag = tags.wikipedia?.replace(/^en:/, '');
        const summaryParts = [
          osmKind.replace(/_/g, ' '),
          tags.description,
          tags.heritage ? 'heritage site' : '',
          tags['addr:city'] ? `near ${tags['addr:city']}` : '',
        ].filter(Boolean);

        const baseScore =
          (tags.wikipedia || tags.wikidata ? 45 : 22) +
          (tags.tourism === 'attraction' || tags.tourism === 'viewpoint' || tags.natural === 'waterfall' ? 18 : 10) +
          (tags.historic ? 14 : 0);

        out.push({
          name,
          lat: elLat,
          lon: elLon,
          summary:
            tags.description?.trim() ||
            `OpenStreetMap verified ${summaryParts[0] || 'tourism landmark'} (${name}).`,
          facets: inferFacetsFromText(name, tags),
          tags: [osmKind, ...Object.values(tags).slice(0, 4)],
          wikipediaTitle: wikiTag,
          wikipediaUrl: wikiTag
            ? `https://en.wikipedia.org/wiki/${encodeURIComponent(wikiTag.replace(/\s+/g, '_'))}`
            : undefined,
          source: 'OSM_OVERPASS',
          baseScore,
        });
      }
      if (out.length > 0) return out;
    } catch {
      // Try secondary Overpass mirror
    }
  }
  return [];
}

interface WikiQueryPage {
  pageid?: number;
  title?: string;
  fullurl?: string;
  extract?: string;
  thumbnail?: { source?: string };
  coordinates?: Array<{ lat?: number; lon?: number }>;
}

function isTourismWikiPage(title: string, extract: string): boolean {
  const combined = `${title} ${extract}`;
  if (NON_TOURISM_WIKI_RE.test(combined)) return false;
  if (NON_TOURISM_NAME_RE.test(title)) return false;
  if (
    !TOURISM_POSITIVE_NAME_RE.test(title) &&
    /\b(?:is\s+a|is\s+an)\s+(?:neighbourhood|neighborhood|suburb|locality|residential|ward|town\s+in|village\s+in|military|battle|siege)\b/i.test(
      extract,
    )
  ) {
    return false;
  }
  if (TOURISM_POSITIVE_NAME_RE.test(combined)) return true;
  if (/\b(tourist|pilgrim|scenic|visitor|heritage|built in|century|wildlife|elevation|height)\b/i.test(extract)) {
    return true;
  }
  return isTourismQuery(title).tourismTermsPresent;
}

async function fetchWikipediaTourismSpots(
  lat: number,
  lon: number,
  radiusM: number,
  areaHint: string | null,
): Promise<RawCandidate[]> {
  const geoRadius = Math.min(Math.max(radiusM, 1_500), 10_000);
  const geoUrl =
    `https://en.wikipedia.org/w/api.php?action=query&generator=geosearch` +
    `&ggscoord=${lat}|${lon}&ggsradius=${geoRadius}&ggslimit=35` +
    `&prop=coordinates|pageimages|extracts|info&colimit=max&piprop=thumbnail&pithumbsize=640&pilimit=max` +
    `&exintro=1&explaintext=1&exsentences=3&exlimit=20&inprop=url&format=json`;

  const searchQuery = areaHint
    ? `${areaHint} waterfalls hills temples museum park fort lake`
    : null;
  const searchUrl = searchQuery
    ? `https://en.wikipedia.org/w/api.php?action=query&generator=search` +
      `&gsrsearch=${encodeURIComponent(searchQuery)}&gsrlimit=20` +
      `&prop=coordinates|pageimages|extracts|info&colimit=max&piprop=thumbnail&pithumbsize=640&pilimit=max` +
      `&exintro=1&explaintext=1&exsentences=3&exlimit=20&inprop=url&format=json`
    : null;

  const fetchPages = async (url: string): Promise<WikiQueryPage[]> => {
    try {
      const res = await fetch(url, {
        headers: REQUEST_HEADERS,
        signal: AbortSignal.timeout(3_800),
        cache: 'no-store',
      });
      if (!res.ok) return [];
      const json = (await res.json()) as {
        query?: { pages?: Record<string, WikiQueryPage> };
      };
      return Object.values(json.query?.pages ?? {});
    } catch {
      return [];
    }
  };

  const [geoPages, searchPages] = await Promise.all([
    withTimeout(fetchPages(geoUrl), 3_500, []),
    searchUrl ? withTimeout(fetchPages(searchUrl), 3_500, []) : Promise.resolve([]),
  ]);

  const seenTitles = new Set<string>();
  const out: RawCandidate[] = [];

  for (const page of [...geoPages, ...searchPages]) {
    const title = page.title?.trim();
    const coord = page.coordinates?.[0];
    if (!title || typeof coord?.lat !== 'number' || typeof coord?.lon !== 'number') continue;
    if (seenTitles.has(title)) continue;
    seenTitles.add(title);

    const dist = haversineMeters({ lat, lon }, { lat: coord.lat, lon: coord.lon });
    if (dist > radiusM) continue;

    const extract = (page.extract ?? '').trim();
    if (!isTourismWikiPage(title, extract)) continue;

    const thumb = page.thumbnail?.source ? toRenderableImageUrl(page.thumbnail.source) : null;
    out.push({
      name: title,
      lat: coord.lat,
      lon: coord.lon,
      summary: extract || `${title} — documented landmark near ${areaHint ?? 'your area'}.`,
      facets: inferFacetsFromText(`${title} ${extract}`),
      tags: ['wikipedia', 'documented'],
      thumbnailUrl: thumb,
      wikipediaTitle: title,
      wikipediaUrl:
        page.fullurl ?? `https://en.wikipedia.org/wiki/${encodeURIComponent(title.replace(/\s+/g, '_'))}`,
      wikipediaExtract: extract || undefined,
      source: 'WIKIPEDIA_GEO',
      baseScore: thumb ? 55 : 42,
    });
  }

  return out;
}

const LANDMARK_CANDIDATE_RE =
  /\b([A-Z][a-zA-Z'’-]{2,}(?:\s+[A-Z][a-zA-Z'’-]{2,}){0,3}\s+(?:Falls|Waterfalls|Waterfall|Dam|Lake|Hill|Hills|Peak|Temple|Kovil|Koil|Mandir|Mahal|Maqbara|Fort|Park|Museum|Sanctuary|Garden|View\s*Point|Viewpoint|Reserve|Valley|Cave|Caves|Bridge|Palace|Estate|Beach|Stream|Check\s*Dam|Fountain|Botanical\s+Garden|Zoo|Aquarium|Church|Mosque|Shrine|Statue|Dhyanalinga|Ashram|Tower|Point|Elephant\s+Camp|Camp))\b/g;

export function extractTourismPlaceCandidatesFromTitle(
  title: string,
  extraHints: string[] = [],
): string[] {
  const candidates = new Set<string>();
  const cleaned = title.replace(/[|#[\]()]/g, ' ').replace(/\s+/g, ' ').trim();

  const stripLeadingFiller = (s: string): string =>
    s
      .replace(
        /^(?:(?:top|best|famous|popular|hidden|nearest|nearby|must|visit|places|things|offbeat|telugu|tamil|hindi|english|kannada|malayalam|budget|itinerary|vlog|tour|guide|travel|one|day|trip|plan|in|at|near|of|the)\s+)+/i,
        '',
      )
      .trim();

  let match: RegExpExecArray | null;
  LANDMARK_CANDIDATE_RE.lastIndex = 0;
  while ((match = LANDMARK_CANDIDATE_RE.exec(cleaned)) !== null) {
    const phrase = stripLeadingFiller(match[1].trim());
    if (
      phrase.length >= 5 &&
      !GENERIC_PLACE_STOP_WORDS.has(phrase.toLowerCase()) &&
      !/^(top|best|famous|popular|hidden|nearest|nearby|must|visit|places|things|offbeat)\b/i.test(phrase)
    ) {
      candidates.add(phrase);
    }
  }

  for (const loc of extractMentionedLocations(title, extraHints)) {
    const clean = loc.trim();
    if (
      clean.length >= 4 &&
      !GENERIC_PLACE_STOP_WORDS.has(clean.toLowerCase()) &&
      !/^(top|best|famous|popular|hidden|offbeat)\b/i.test(clean) &&
      isLikelyTourismName(clean, title)
    ) {
      // Only include static regional hints if matched via landmark pattern or supplied extraHints
      const isLandmarkPattern = LANDMARK_CANDIDATE_RE.test(clean) || extraHints.includes(clean);
      LANDMARK_CANDIDATE_RE.lastIndex = 0;
      if (isLandmarkPattern) {
        candidates.add(clean);
      }
    }
  }

  return Array.from(candidates);
}

interface PhotonFeature {
  geometry?: { coordinates?: [number, number] };
  properties?: {
    name?: string;
    osm_key?: string;
    osm_value?: string;
    city?: string;
    state?: string;
    country?: string;
  };
}

async function geocodeCandidateWithPhotonOrWikipedia(
  name: string,
  near: { lat: number; lon: number },
  radiusM: number,
  areaHint: string | null,
): Promise<{
  name: string;
  lat: number;
  lon: number;
  thumbnailUrl?: string | null;
  summary?: string;
  wikipediaTitle?: string;
  wikipediaUrl?: string;
} | null> {
  // 1) Try Wikipedia search with coordinates first (fast & includes photo + summary)
  const wikiUrl =
    `https://en.wikipedia.org/w/api.php?action=query&generator=search` +
    `&gsrsearch=${encodeURIComponent(areaHint ? `${name} ${areaHint}` : name)}&gsrlimit=4` +
    `&prop=coordinates|pageimages|extracts|info&colimit=max&piprop=thumbnail&pithumbsize=640&pilimit=max` +
    `&exintro=1&explaintext=1&exsentences=2&exlimit=10&inprop=url&format=json`;

  try {
    const res = await fetch(wikiUrl, {
      headers: REQUEST_HEADERS,
      signal: AbortSignal.timeout(2_500),
      cache: 'no-store',
    });
    if (res.ok) {
      const json = (await res.json()) as {
        query?: { pages?: Record<string, WikiQueryPage> };
      };
      for (const page of Object.values(json.query?.pages ?? {})) {
        const coord = page.coordinates?.[0];
        if (!page.title || typeof coord?.lat !== 'number' || typeof coord?.lon !== 'number') continue;
        const dist = haversineMeters(near, { lat: coord.lat, lon: coord.lon });
        if (dist <= radiusM && isTourismWikiPage(page.title, page.extract ?? '')) {
          return {
            name: page.title,
            lat: coord.lat,
            lon: coord.lon,
            thumbnailUrl: page.thumbnail?.source ? toRenderableImageUrl(page.thumbnail.source) : null,
            summary: page.extract,
            wikipediaTitle: page.title,
            wikipediaUrl: page.fullurl,
          };
        }
      }
    }
  } catch {
    // fallback to Photon below
  }

  // 2) Try Photon (Komoot OSM geocoder with geo-bias)
  try {
    const q = areaHint ? `${name} ${areaHint}` : name;
    const photonUrl = `https://photon.komoot.io/api/?q=${encodeURIComponent(q)}&lat=${near.lat}&lon=${near.lon}&limit=4`;
    const res = await fetch(photonUrl, {
      headers: REQUEST_HEADERS,
      signal: AbortSignal.timeout(2_600),
      cache: 'no-store',
    });
    if (res.ok) {
      const json = (await res.json()) as { features?: PhotonFeature[] };
      for (const feat of json.features ?? []) {
        const coords = feat.geometry?.coordinates;
        const props = feat.properties ?? {};
        if (!coords || coords.length < 2) continue;
        const [fLon, fLat] = coords;
        const dist = haversineMeters(near, { lat: fLat, lon: fLon });
        if (dist > radiusM) continue;
        const osmKey = props.osm_key ?? '';
        const osmVal = props.osm_value ?? '';
        const resolvedName = props.name?.trim() || name;
        if (NON_TOURISM_NAME_RE.test(resolvedName)) continue;
        if (
          ['tourism', 'historic', 'natural', 'leisure', 'waterway'].includes(osmKey) ||
          osmVal === 'place_of_worship' ||
          isLikelyTourismName(resolvedName, `${osmKey} ${osmVal}`)
        ) {
          return {
            name: resolvedName,
            lat: fLat,
            lon: fLon,
            summary: `Featured in travel videos near ${areaHint ?? 'your area'} (${osmVal || osmKey || 'landmark'}).`,
          };
        }
      }
    }
  } catch {
    // fallback to Nominatim rate-limited queue
  }

  return null;
}

async function fetchPhotonTourismSpots(
  lat: number,
  lon: number,
  radiusM: number,
  areaHint: string | null,
): Promise<RawCandidate[]> {
  const latDelta = radiusM / 111_320;
  const lonDelta = radiusM / (111_320 * Math.max(0.2, Math.cos((lat * Math.PI) / 180)));
  const bbox = [
    (lon - lonDelta).toFixed(4),
    (lat - latDelta).toFixed(4),
    (lon + lonDelta).toFixed(4),
    (lat + latDelta).toFixed(4),
  ].join(',');

  const queries = areaHint
    ? [`${areaHint} temple`, `${areaHint} falls`, `${areaHint} museum`, `${areaHint} park`]
    : ['waterfall', 'temple', 'museum', 'fort'];

  const batches = await Promise.all(
    queries.map(async (q) => {
      try {
        const res = await fetch(
          `https://photon.komoot.io/api/?q=${encodeURIComponent(q)}&lat=${lat}&lon=${lon}&bbox=${bbox}&limit=10`,
          { headers: REQUEST_HEADERS, signal: AbortSignal.timeout(2_800), cache: 'no-store' },
        );
        if (!res.ok) return [] as PhotonFeature[];
        const json = (await res.json()) as { features?: PhotonFeature[] };
        return json.features ?? [];
      } catch {
        return [] as PhotonFeature[];
      }
    }),
  );

  const out: RawCandidate[] = [];
  const seen = new Set<string>();
  const genericNames = new Set(['temple', 'park', 'museum', 'falls', 'dam', 'lake', 'fort', 'palace', 'church', 'mosque']);
  for (const list of batches) {
    for (const feat of list) {
      const coords = feat.geometry?.coordinates;
      const props = feat.properties ?? {};
      const name = props.name?.trim();
      if (!name || !coords || coords.length < 2) continue;
      if (genericNames.has(name.toLowerCase())) continue;
      const [fLon, fLat] = coords;
      const dist = haversineMeters({ lat, lon }, { lat: fLat, lon: fLon });
      if (dist > radiusM) continue;
      if (NON_TOURISM_NAME_RE.test(name)) continue;

      const osmKey = props.osm_key ?? '';
      const osmVal = props.osm_value ?? '';
      const isOsmTourism =
        ['tourism', 'historic', 'natural', 'leisure', 'waterway'].includes(osmKey) ||
        osmVal === 'place_of_worship';
      if (!isOsmTourism && !isLikelyTourismName(name, `${osmKey} ${osmVal}`)) continue;

      const dedupKey = normalizeNameKey(name);
      if (!dedupKey || seen.has(dedupKey)) continue;
      seen.add(dedupKey);

      out.push({
        name,
        lat: fLat,
        lon: fLon,
        summary: `OpenStreetMap landmark (${osmVal || osmKey || 'attraction'})${props.city ? ` in ${props.city}` : ''}.`,
        facets: inferFacetsFromText(`${name} ${osmKey} ${osmVal}`),
        tags: ['osm-photon', osmVal || osmKey || 'tourism'].filter(Boolean),
        source: 'WEB_SEARCH',
        baseScore: 36,
      });
    }
  }
  return out;
}

async function discoverTourismFromSocialVideos(
  lat: number,
  lon: number,
  radiusM: number,
  areaHint: string | null,
  subLocality: string | null,
  extraKeywords = false,
  providedKeywords: string[] = [],
): Promise<{
  videos: WebTourismVideoSignal[];
  candidates: RawCandidate[];
  unverified: UnverifiedDiscoverySpot[];
}> {
  const anchorLabel = areaHint || `${lat.toFixed(2)},${lon.toFixed(2)}`;
  const localLabel =
    subLocality && subLocality.toLowerCase() !== anchorLabel.toLowerCase()
      ? subLocality
      : null;

  const cleanProvided = providedKeywords
    .map((k) => k.trim())
    .filter((k) => k.length >= 3 && k.toLowerCase() !== anchorLabel.toLowerCase())
    .slice(0, 2);

  const baseQueries = [
    ...cleanProvided.map((kw) => `${anchorLabel} ${kw} tourist`),
    ...buildTourismSearchQueries({
      areaName: anchorLabel,
      limit: 2,
    }),
    `${localLabel ?? anchorLabel} hidden tourist places vlog`,
    `${anchorLabel} சுற்றுலா அருவி மலை கோவில்`,
  ];

  const expandedQueries = extraKeywords
    ? [
        `${localLabel ?? anchorLabel} secret waterfall viewpoint lake forest trekking`,
        `${anchorLabel} scenic road beach dam offbeat local creator`,
        `#${anchorLabel.replace(/\s+/g, '')}hiddengems tourist spots`,
      ]
    : [];

  const uniqueYtQueries = Array.from(new Set([...baseQueries, ...expandedQueries])).slice(
    0,
    extraKeywords ? 4 : 3,
  );
  const igQueries = Array.from(
    new Set([
      `${localLabel ?? anchorLabel} tourist`,
      `${anchorLabel} waterfall`,
      ...(extraKeywords ? [`${anchorLabel} hidden places`] : []),
    ]),
  ).slice(0, extraKeywords ? 3 : 2);

  const [ytBatches, igBatches] = await withTimeout(
    Promise.all([
      Promise.all(uniqueYtQueries.map((q) => withTimeout(searchYouTubePublic(q, 10), 4_500, []))),
      Promise.all(igQueries.map((q) => withTimeout(searchInstagramViaBingRss(q, 8), 5_000, []))),
    ]),
    5_400,
    [[] as Awaited<ReturnType<typeof searchYouTubePublic>>[], [] as Awaited<ReturnType<typeof searchInstagramViaBingRss>>[]],
  );

  const seenUrls = new Set<string>();
  const videos: WebTourismVideoSignal[] = [];
  const rawDescriptions = new Map<string, string>();
  const ytCandidateIds: string[] = [];

  for (const list of ytBatches) {
    for (const v of list) {
      if (seenUrls.has(v.url)) continue;
      if (!isTourismVideoTitle(v.title)) continue;
      if (!isTourismSocialContent(`${v.title} ${v.description ?? ''} ${v.channelTitle ?? ''}`)) {
        continue;
      }
      seenUrls.add(v.url);
      rawDescriptions.set(v.url, `${v.title} ${v.description ?? ''}`);
      if (
        /\b(hidden|secret|top\s*\d+|offbeat|places|spots|vlog|trek|waterfall|சுற்றுலா)\b/i.test(
          v.title,
        ) &&
        ytCandidateIds.length < 2
      ) {
        ytCandidateIds.push(v.videoId);
      }
      videos.push({
        platform: 'YOUTUBE',
        videoId: v.videoId,
        title: v.title,
        url: v.url,
        thumbnailUrl: v.thumbnailUrl ?? `https://i.ytimg.com/vi/${v.videoId}/hqdefault.jpg`,
        channelTitle: v.channelTitle ?? null,
        authorHandle: v.channelTitle ?? null,
        publishedAt: v.publishedAtText ?? null,
      });
    }
  }

  for (const list of igBatches) {
    for (const ig of list) {
      if (seenUrls.has(ig.url)) continue;
      seenUrls.add(ig.url);
      rawDescriptions.set(
        ig.url,
        `${ig.title} ${ig.caption} ${ig.hashtags.join(' ')}`,
      );
      videos.push({
        platform: 'INSTAGRAM',
        videoId: ig.shortcode,
        title: ig.title,
        url: ig.url,
        thumbnailUrl: ig.thumbnailUrl ?? null,
        channelTitle: ig.hashtags.slice(0, 3).join(' ') || 'Instagram Reel',
        authorHandle: null,
        publishedAt: ig.publishedAt ?? null,
      });
    }
  }

  // Enrich top local/hidden-gem YouTube video with full watch-page description, tags & transcripts
  if (ytCandidateIds.length > 0) {
    const ctx = await withTimeout(
      fetchYouTubeVideoContext(ytCandidateIds[0]).catch(() => null),
      1_600,
      null,
    );
    if (ctx) {
      const vidUrl = `https://www.youtube.com/watch?v=${ctx.videoId}`;
      const existing = rawDescriptions.get(vidUrl) ?? '';
      rawDescriptions.set(
        vidUrl,
        `${existing} ${ctx.description.slice(0, 1200)} ${ctx.keywords.join(' ')} ${ctx.transcriptExcerpt.slice(0, 1500)}`,
      );
    }
  }

  // Extract unique candidate spot names from titles, captions, descriptions, hashtags & transcripts
  const candidateMap = new Map<string, { name: string; videos: WebTourismVideoSignal[]; text: string }>();
  for (const video of videos) {
    const sourceText = rawDescriptions.get(video.url) ?? video.title;
    const candidates = extractTourismPlaceCandidatesFromTitle(sourceText);
    for (const candidateName of candidates) {
      const key = normalizeNameKey(candidateName);
      if (!key) continue;
      const entry = candidateMap.get(key) ?? { name: candidateName, videos: [], text: sourceText };
      if (!entry.videos.some((ev) => ev.url === video.url)) {
        entry.videos.push(video);
      }
      candidateMap.set(key, entry);
    }
  }

  // Geocode top candidates concurrently inside a strict cap without inventing coordinates
  const rankedCandidates = Array.from(candidateMap.values())
    .sort((a, b) => b.videos.length - a.videos.length)
    .slice(0, 8);

  const geocodedResults = await withTimeout(
    Promise.all(
      rankedCandidates.map(async (entry) => {
        const geo = await geocodeCandidateWithPhotonOrWikipedia(
          entry.name,
          { lat, lon },
          radiusM,
          areaHint,
        );
        return { entry, geo };
      }),
    ),
    2_200,
    rankedCandidates.map((entry) => ({ entry, geo: null })),
  );

  const candidates: RawCandidate[] = [];
  const unverified: UnverifiedDiscoverySpot[] = [];

  for (const { entry, geo } of geocodedResults) {
    const hasIg = entry.videos.some((v) => v.platform === 'INSTAGRAM');
    if (geo) {
      candidates.push({
        name: geo.name,
        lat: geo.lat,
        lon: geo.lon,
        summary:
          geo.summary ??
          `Discovered from ${entry.videos.length} creator video${entry.videos.length > 1 ? 's' : ''} near ${areaHint ?? 'this area'}.`,
        facets: inferFacetsFromText(`${geo.name} ${entry.videos[0]?.title ?? ''}`),
        tags: ['social-video', hasIg ? 'instagram-reel' : 'youtube-verified'],
        thumbnailUrl: geo.thumbnailUrl ?? entry.videos[0]?.thumbnailUrl ?? null,
        wikipediaTitle: geo.wikipediaTitle,
        wikipediaUrl: geo.wikipediaUrl,
        wikipediaExtract: geo.summary,
        source: hasIg ? 'INSTAGRAM_REEL' : 'SOCIAL_VIDEO',
        videos: entry.videos.slice(0, 6),
        baseScore: 54 + entry.videos.length * 8,
      });
    } else if (isLikelyTourismName(entry.name, entry.text)) {
      // Exact geographical location inside active radius could not be established -> mark UNVERIFIED without inventing coordinates
      unverified.push({
        name: entry.name,
        category: classifyTourismCategory(`${entry.name} ${entry.text}`),
        description:
          entry.videos[0]?.title ??
          `Showcased by local creators near ${areaHint ?? 'your area'}, coordinates unconfirmed.`,
        verificationStatus: 'UNVERIFIED',
        reason: `Exact coordinates within ${(radiusM / 1000).toFixed(0)} km could not be verified from map databases.`,
        sourceLinks: entry.videos.slice(0, 4).map((v) => ({
          platform: v.platform,
          title: v.title,
          url: v.url,
          thumbnailUrl: v.thumbnailUrl ?? null,
          channelOrHandle: v.channelTitle ?? v.authorHandle ?? null,
        })),
      });
    }
  }

  return {
    videos,
    candidates,
    unverified: unverified.slice(0, 8),
  };
}

function attachMatchingVideos(
  spotName: string,
  areaHint: string | null,
  pool: WebTourismVideoSignal[],
  existing: WebTourismVideoSignal[],
): WebTourismVideoSignal[] {
  const spotTokens = tokenize(spotName).filter(
    (t) => !areaHint || !areaHint.toLowerCase().includes(t),
  );
  if (spotTokens.length === 0) return existing;

  const seenUrls = new Set(existing.map((v) => v.url));
  const merged = [...existing];
  const minMatches = spotTokens.length >= 2 ? 2 : 1;

  for (const video of pool) {
    if (seenUrls.has(video.url)) continue;
    const hay = `${video.title} ${video.channelTitle ?? ''}`.toLowerCase();
    const hits = spotTokens.filter((tok) => hay.includes(tok)).length;
    if (hits >= minMatches) {
      seenUrls.add(video.url);
      merged.push(video);
      if (merged.length >= 6) break;
    }
  }
  return merged;
}

async function withTimeout<T>(promise: Promise<T>, ms: number, fallback: T): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise.catch(() => fallback),
      new Promise<T>((resolve) => {
        timer = setTimeout(() => resolve(fallback), ms);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export function pickTourismAreaLabel(
  rev: Awaited<ReturnType<typeof reverseGeocode>> | null,
): string | null {
  if (!rev) return null;
  const locality =
    rev.locality && !/\b(zone|ward|division|block|sector|taluk)\b/i.test(rev.locality)
      ? rev.locality
      : null;
  const district = rev.district ? rev.district.replace(/\s+district$/i, '').trim() : null;
  return rev.city || district || locality || rev.state || null;
}

async function reverseAreaFast(
  lat: number,
  lon: number,
): Promise<{ areaHint: string | null; subLocality: string | null }> {
  const photonReverse = async () => {
    try {
      const res = await fetch(
        `https://photon.komoot.io/reverse?lat=${lat}&lon=${lon}&limit=1`,
        { headers: REQUEST_HEADERS, signal: AbortSignal.timeout(2_500), cache: 'no-store' },
      );
      if (!res.ok) return null;
      const json = (await res.json()) as {
        features?: Array<{
          properties?: { city?: string; county?: string; district?: string; locality?: string; name?: string; state?: string };
        }>;
      };
      const props = json.features?.[0]?.properties;
      if (!props) return null;
      const area = props.city || props.county || props.district || props.state || null;
      const rawLoc = props.locality || props.district || null;
      const subLocality =
        rawLoc && !/\b(zone|ward|division|block|sector|taluk)\b/i.test(rawLoc) ? rawLoc : null;
      return { areaHint: area, subLocality };
    } catch {
      return null;
    }
  };

  const wikiGeoCityFallback = async (): Promise<string | null> => {
    try {
      const res = await fetch(
        `https://en.wikipedia.org/w/api.php?action=query&list=geosearch&gscoord=${lat}|${lon}&gsradius=8000&gslimit=8&format=json`,
        { headers: REQUEST_HEADERS, signal: AbortSignal.timeout(2_000), cache: 'no-store' },
      );
      if (!res.ok) return null;
      const json = (await res.json()) as {
        query?: { geosearch?: Array<{ title?: string; dist?: number }> };
      };
      const entries = json.query?.geosearch ?? [];
      // Pick the shortest single/two-word proper place title that isn't a railway station/college/temple/hospital
      const city = entries.find(
        (e) =>
          e.title &&
          e.title.split(/\s+/).length <= 2 &&
          !/\b(temple|mosque|church|college|school|station|terminus|hospital|university|prison|flyover|mall|stadium|district)\b/i.test(
            e.title,
          ),
      );
      return city?.title?.trim() ?? null;
    } catch {
      return null;
    }
  };

  const [photonRes, nomRes, wikiCity] = await Promise.all([
    withTimeout(photonReverse(), 2_600, null),
    withTimeout(reverseGeocode({ lat, lon }), 3_000, null),
    withTimeout(wikiGeoCityFallback(), 2_200, null),
  ]);

  const areaHint = photonRes?.areaHint || pickTourismAreaLabel(nomRes) || wikiCity;
  const nomLoc =
    nomRes?.locality && !/\b(zone|ward|division|block|sector|taluk)\b/i.test(nomRes.locality)
      ? nomRes.locality
      : null;
  return {
    areaHint,
    subLocality: nomLoc || photonRes?.subLocality || null,
  };
}

/**
 * Resolves a searched city, town, or tourism landmark outside the local DB
 * to exact center coordinates `(lat, lon)` using Geoapify first, then Photon and Wikipedia.
 */
export async function resolveDestinationCenter(
  query: string,
): Promise<{ name: string; lat: number; lon: number } | null> {
  const clean = query
    .replace(/\b(tourist|places|spots|attractions|near|around|hidden|gems|famous|waterfalls?|temples?|best)\b/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  const target = clean.length >= 3 ? clean : query.trim();
  if (target.length < 3) return null;

  return cached(`resolve-dest:v2:${target.toLowerCase()}`, 30 * 60 * 1000, async () => {
    const gp = await withTimeout(geocodePlaceWithGeoapify(target), 2_800, null);
    if (gp) return { name: gp.name, lat: gp.lat, lon: gp.lon };

    const [photonHit, wikiHit] = await Promise.all([
      withTimeout(
        fetch(
          `https://photon.komoot.io/api/?q=${encodeURIComponent(target)}&limit=5`,
          { headers: REQUEST_HEADERS, signal: AbortSignal.timeout(2_500), cache: 'no-store' },
        )
          .then((r) => (r.ok ? (r.json() as Promise<{ features?: PhotonFeature[] }>) : null))
          .then((j) => {
            const feats = (j?.features ?? []).filter(
              (f) => !/\bdistrict\b/i.test(f.properties?.name ?? ''),
            );
            const chosen =
              feats.find((f) => ['city', 'town', 'village', 'tourism', 'natural', 'historic'].includes(f.properties?.osm_value ?? '') || ['tourism', 'natural', 'historic', 'place'].includes(f.properties?.osm_key ?? '')) ??
              feats[0];
            const c = chosen?.geometry?.coordinates;
            if (!c || c.length < 2) return null;
            return {
              name: chosen?.properties?.name?.trim() || target,
              lat: c[1],
              lon: c[0],
            };
          })
          .catch(() => null),
        2_700,
        null,
      ),
      withTimeout(
        fetch(
          `https://en.wikipedia.org/w/api.php?action=query&generator=search&gsrsearch=${encodeURIComponent(target)}&gsrlimit=4&prop=coordinates&colimit=max&format=json`,
          { headers: REQUEST_HEADERS, signal: AbortSignal.timeout(2_500), cache: 'no-store' },
        )
          .then((r) => (r.ok ? (r.json() as Promise<{ query?: { pages?: Record<string, WikiQueryPage> } }>) : null))
          .then((j) => {
            const pages = Object.values(j?.query?.pages ?? {}).filter(
              (p) => p.coordinates?.[0] && !/\bdistrict\b/i.test(p.title ?? ''),
            );
            const page = pages[0];
            const coord = page?.coordinates?.[0];
            if (!page?.title || typeof coord?.lat !== 'number' || typeof coord?.lon !== 'number') return null;
            return { name: page.title, lat: coord.lat, lon: coord.lon };
          })
          .catch(() => null),
        2_700,
        null,
      ),
    ]);

    return wikiHit || photonHit || null;
  });
}

/**
 * Discovers real tourism places around `(lat, lon)` strictly within `radiusM`
 * by querying Wikipedia GeoSearch, OpenStreetMap Overpass, Photon OSM, YouTube videos,
 * and Instagram Reels. If insufficient results are found inside `radiusM`, expands
 * keyword variations without ever expanding the geographical radius.
 */
export async function discoverTourismSpotsNearby(input: {
  lat: number;
  lon: number;
  radiusM: number;
  facets?: Facet[];
  areaHint?: string | null;
  keywords?: string[];
}): Promise<{
  spots: WebTourismSpot[];
  unverifiedSpots: UnverifiedDiscoverySpot[];
  areaLabel: string | null;
  socialVideos: WebTourismVideoSignal[];
}> {
  const kwKey = (input.keywords ?? []).map((k) => k.toLowerCase().trim()).filter(Boolean).sort().join(',');
  const cacheKey = `web-tourism:v9:${input.lat.toFixed(3)}:${input.lon.toFixed(3)}:${input.radiusM}:${(input.facets ?? []).slice().sort().join(',')}:${kwKey}`;

  return cached(cacheKey, 15 * 60 * 1000, async () => {
    const revInfo = await reverseAreaFast(input.lat, input.lon);
    const areaHint = input.areaHint?.trim() || revInfo.areaHint;
    const subLocality = revInfo.subLocality;

    const [overpassCandidates, wikiCandidates, photonCandidates, socialRes] = await Promise.all([
      withTimeout(fetchOverpassTourismSpots(input.lat, input.lon, input.radiusM), 3_200, []),
      withTimeout(fetchWikipediaTourismSpots(input.lat, input.lon, input.radiusM, areaHint), 4_200, []),
      withTimeout(fetchPhotonTourismSpots(input.lat, input.lon, input.radiusM, areaHint), 3_500, []),
      withTimeout(
        discoverTourismFromSocialVideos(
          input.lat,
          input.lon,
          input.radiusM,
          areaHint,
          subLocality,
          false,
          input.keywords ?? [],
        ),
        8_500,
        { videos: [], candidates: [], unverified: [] },
      ),
    ]);

    let allSocialVideos = [...socialRes.videos];
    let allSocialCandidates = [...socialRes.candidates];
    let allUnverified = [...socialRes.unverified];
    const allPhotonCandidates = [...photonCandidates];
    const allWikiCandidates = [...wikiCandidates];

    // Stage 2: If fewer than 6 verified results were found inside the radius, expand keyword
    // variations & regional terms within the EXACT same geographical radius (never expand radius).
    const stage1Count =
      wikiCandidates.length +
      overpassCandidates.length +
      photonCandidates.length +
      socialRes.candidates.length;

    if (stage1Count < 6) {
      const extraQueries = ['viewpoint', 'lake', 'river', 'forest', 'trek', 'beach', 'dam', 'garden'];
      const [extraSocial, extraPhotonBatches] = await Promise.all([
        withTimeout(
          discoverTourismFromSocialVideos(input.lat, input.lon, input.radiusM, areaHint, subLocality, true),
          4_200,
          { videos: [], candidates: [], unverified: [] },
        ),
        withTimeout(
          Promise.all(
            extraQueries.slice(0, 4).map((kw) =>
              fetch(
                `https://photon.komoot.io/api/?q=${encodeURIComponent(subLocality ? `${subLocality} ${kw}` : kw)}&lat=${input.lat}&lon=${input.lon}&limit=8`,
                { headers: REQUEST_HEADERS, signal: AbortSignal.timeout(2_500), cache: 'no-store' },
              )
                .then((r) => (r.ok ? (r.json() as Promise<{ features?: PhotonFeature[] }>) : { features: [] }))
                .then((j) => j.features ?? [])
                .catch(() => [] as PhotonFeature[]),
            ),
          ),
          3_000,
          [],
        ),
      ]);

      allSocialVideos = [...allSocialVideos, ...extraSocial.videos];
      allSocialCandidates = [...allSocialCandidates, ...extraSocial.candidates];
      allUnverified = [...allUnverified, ...extraSocial.unverified];

      for (const featList of extraPhotonBatches) {
        for (const feat of featList) {
          const coords = feat.geometry?.coordinates;
          const props = feat.properties ?? {};
          const name = props.name?.trim();
          if (!name || !coords || coords.length < 2) continue;
          const [fLon, fLat] = coords;
          const dist = haversineMeters({ lat: input.lat, lon: input.lon }, { lat: fLat, lon: fLon });
          if (dist > input.radiusM) continue;
          if (NON_TOURISM_NAME_RE.test(name)) continue;
          const osmKey = props.osm_key ?? '';
          const osmVal = props.osm_value ?? '';
          if (
            ['tourism', 'historic', 'natural', 'leisure', 'waterway'].includes(osmKey) ||
            osmVal === 'place_of_worship' ||
            isLikelyTourismName(name, `${osmKey} ${osmVal}`)
          ) {
            allPhotonCandidates.push({
              name,
              lat: fLat,
              lon: fLon,
              summary: `Expanded keyword OSM match (${osmVal || osmKey || 'landmark'}) within ${(input.radiusM / 1000).toFixed(1)} km.`,
              facets: inferFacetsFromText(`${name} ${osmKey} ${osmVal}`),
              tags: ['osm-photon', osmVal || osmKey || 'tourism'].filter(Boolean),
              source: 'WEB_SEARCH',
              baseScore: 38,
            });
          }
        }
      }
    }

    // Deduplicate across all sources by normalized name OR spatial proximity (<= 220m with overlapping token)
    const merged: Array<{
      name: string;
      lat: number;
      lon: number;
      summary: string;
      facets: Set<Facet>;
      tags: Set<string>;
      photos: string[];
      wikipediaTitle?: string;
      wikipediaUrl?: string;
      wikipediaExtract?: string;
      sources: Set<WebTourismSource>;
      videos: WebTourismVideoSignal[];
      score: number;
    }> = [];

    for (const cand of [...allWikiCandidates, ...allSocialCandidates, ...overpassCandidates, ...allPhotonCandidates]) {
      const distM = haversineMeters({ lat: input.lat, lon: input.lon }, { lat: cand.lat, lon: cand.lon });
      if (distM > input.radiusM) continue;
      if (!isLikelyTourismName(cand.name, cand.summary)) continue;

      const candKey = normalizeNameKey(cand.name);
      const candTokens = tokenize(cand.name);
      const existing = merged.find((item) => {
        const itemKey = normalizeNameKey(item.name);
        if (itemKey === candKey || (candKey.length >= 6 && (itemKey.includes(candKey) || candKey.includes(itemKey)))) {
          return true;
        }
        const gap = haversineMeters({ lat: item.lat, lon: item.lon }, { lat: cand.lat, lon: cand.lon });
        if (gap <= 220) {
          const itemTokens = tokenize(item.name);
          return candTokens.some((t) => itemTokens.includes(t));
        }
        return false;
      });

      if (existing) {
        existing.sources.add(cand.source);
        for (const f of cand.facets) existing.facets.add(f);
        for (const t of cand.tags) existing.tags.add(t);
        if (cand.thumbnailUrl && !existing.photos.includes(cand.thumbnailUrl)) {
          existing.photos.push(cand.thumbnailUrl);
        }
        if (cand.wikipediaExtract && (!existing.wikipediaExtract || cand.wikipediaExtract.length > existing.wikipediaExtract.length)) {
          existing.wikipediaExtract = cand.wikipediaExtract;
          existing.summary = cand.wikipediaExtract;
        }
        if (cand.wikipediaTitle && !existing.wikipediaTitle) existing.wikipediaTitle = cand.wikipediaTitle;
        if (cand.wikipediaUrl && !existing.wikipediaUrl) existing.wikipediaUrl = cand.wikipediaUrl;
        if (cand.videos?.length) {
          for (const v of cand.videos) {
            if (!existing.videos.some((ev) => ev.url === v.url)) {
              existing.videos.push(v);
            }
          }
        }
        existing.score += 18;
      } else {
        merged.push({
          name: cand.name,
          lat: cand.lat,
          lon: cand.lon,
          summary: cand.summary,
          facets: new Set(cand.facets),
          tags: new Set(cand.tags),
          photos: cand.thumbnailUrl ? [cand.thumbnailUrl] : [],
          wikipediaTitle: cand.wikipediaTitle,
          wikipediaUrl: cand.wikipediaUrl,
          wikipediaExtract: cand.wikipediaExtract,
          sources: new Set([cand.source]),
          videos: [...(cand.videos ?? [])],
          score: cand.baseScore,
        });
      }
    }

    const spots: WebTourismSpot[] = [];
    for (const item of merged) {
      const facets = Array.from(item.facets);
      if (input.facets && input.facets.length > 0) {
        if (!facets.some((f) => input.facets!.includes(f))) continue;
      }

      const videos = attachMatchingVideos(item.name, areaHint, allSocialVideos, item.videos);
      const distanceM = Math.round(
        haversineMeters({ lat: input.lat, lon: input.lon }, { lat: item.lat, lon: item.lon }),
      );
      if (distanceM > input.radiusM) continue;

      const slug = slugifyWebSpotName(item.name);
      const categoryLabel = classifyTourismCategory(item.name, item.summary);
      const verificationStatus: PlaceVerificationStatus =
        item.wikipediaUrl || item.sources.size >= 2 || item.sources.has('OSM_OVERPASS')
          ? 'VERIFIED'
          : 'PARTIAL';
      const hiddenGemScore = computeHiddenGemScore({
        name: item.name,
        summary: item.summary,
        sources: item.sources,
        videos,
        facets,
      });

      const videoBoost = videos.length * 10;
      const sourceBoost = item.sources.size * 12;
      const gemBoost = hiddenGemScore * 0.45;

      const spot: WebTourismSpot = {
        slug,
        name: item.name,
        summary: item.summary,
        lat: item.lat,
        lon: item.lon,
        distanceM,
        facets,
        categoryLabel,
        verificationStatus,
        hiddenGemScore,
        tags: Array.from(item.tags).slice(0, 8),
        thumbnailUrl: item.photos[0] ?? videos[0]?.thumbnailUrl ?? null,
        photos: item.photos,
        wikipediaTitle: item.wikipediaTitle,
        wikipediaUrl: item.wikipediaUrl,
        wikipediaExtract: item.wikipediaExtract,
        sources: Array.from(item.sources),
        videos,
        score: item.score + videoBoost + sourceBoost + gemBoost - distanceM / 2_000,
        areaLabel: areaHint,
        discoveredAt: new Date().toISOString(),
      };
      registerSpot(spot);
      spots.push(spot);
    }

    spots.sort((a, b) => b.score - a.score || a.distanceM - b.distanceM);

    // Filter out unverified candidates that match already-verified spots (including alternate spellings like "Meenakshi Amman Temple") or duplicate each other
    const verifiedNameKeys = spots.map((s) => normalizeNameKey(s.name));
    const verifiedTokenSets = spots.map((s) => tokenize(s.name));
    const matchesVerifiedSpot = (name: string): boolean => {
      const k = normalizeNameKey(name);
      if (verifiedNameKeys.some((vk) => vk === k || vk.includes(k) || k.includes(vk))) return true;
      const uTokens = tokenize(name).filter((t) => !['temple', 'kovil', 'amman', 'sri', 'falls', 'lake', 'park'].includes(t));
      if (uTokens.length === 0) return false;
      return verifiedTokenSets.some((vTokens) => uTokens.every((t) => vTokens.includes(t)));
    };
    const dedupUnverified: UnverifiedDiscoverySpot[] = [];
    const seenUnverified = new Set<string>();
    for (const u of allUnverified) {
      const k = normalizeNameKey(u.name);
      if (!k || matchesVerifiedSpot(u.name) || seenUnverified.has(k)) continue;
      seenUnverified.add(k);
      dedupUnverified.push({
        ...u,
        crawledKeywords: Array.from(
          new Set([u.category, areaHint ?? 'tourism', ...(input.keywords ?? [])].filter(Boolean)),
        ).slice(0, 5),
      });
    }

    // Run targeted tourism-defined crawling for unverified spots that only had 1 link so far
    await withTimeout(
      Promise.all(
        dedupUnverified.slice(0, 3).map(async (u) => {
          if (u.sourceLinks.length >= 2) return;
          const extraVids = await discoverTourismVideosForPlace(u.name, areaHint, 3).catch(() => []);
          const existing = new Set(u.sourceLinks.map((l) => l.url));
          for (const v of extraVids) {
            if (existing.has(v.url)) continue;
            existing.add(v.url);
            u.sourceLinks.push({
              platform: v.platform,
              title: v.title,
              url: v.url,
              thumbnailUrl: v.thumbnailUrl ?? null,
              channelOrHandle: v.channelTitle ?? v.authorHandle ?? null,
            });
          }
        }),
      ),
      2_000,
      undefined,
    );

    return {
      spots: spots.slice(0, 35),
      unverifiedSpots: dedupUnverified.slice(0, 10),
      areaLabel: areaHint,
      socialVideos: allSocialVideos.slice(0, 24),
    };
  });
}

export function webSpotToPlaceCard(spot: WebTourismSpot): PlaceCard {
  const sourceLinks: PlaceSourceVideoLink[] = spot.videos.slice(0, 4).map((v) => ({
    platform: v.platform,
    title: v.title,
    url: v.url,
    thumbnailUrl: v.thumbnailUrl ?? null,
    channelOrHandle: v.channelTitle ?? v.authorHandle ?? null,
  }));

  return {
    slug: spot.slug,
    name: { en: spot.name, ta: spot.name },
    summary: { en: spot.summary, ta: spot.summary },
    facets: spot.facets,
    accessStatus: 'OPEN',
    accessPoint: { lat: spot.lat, lon: spot.lon },
    accessPointLabel: {
      en: spot.areaLabel ? `Near ${spot.areaLabel}` : 'Verified Geo Spot',
      ta: spot.areaLabel ? `${spot.areaLabel} அருகில்` : 'சரிபார்க்கப்பட்ட இடம்',
    },
    lastVerifiedAt: spot.discoveredAt,
    thumbnailUrl: spot.thumbnailUrl ?? spot.photos[0] ?? null,
    distance: { kind: 'CROW', crowM: spot.distanceM },
    photos: spot.photos,
    categoryLabel: spot.categoryLabel,
    verificationStatus: spot.verificationStatus,
    sourceLinks,
    hiddenGemScore: spot.hiddenGemScore,
  };
}

/**
 * Merges DB catalog places, Geoapify place cards, and Web/Social discovered spots,
 * strictly enforcing `distanceM <= radiusM`, deduplicating duplicates across sources,
 * and prioritizing hidden gems & creator-verified spots.
 */
export function mergeNearbyDiscovery(input: {
  center: { lat: number; lon: number };
  radiusM: number;
  facets?: Facet[];
  dbPlaces: PlaceCard[];
  gpCards: PlaceCard[];
  webSpots: WebTourismSpot[];
  limit?: number;
}): PlaceCard[] {
  const { center, radiusM, facets, dbPlaces, gpCards, webSpots, limit = 45 } = input;
  const normalize = (value: string): string =>
    value
      .toLowerCase()
      .replace(/\b(the|sri|shri|arulmigu)\b/g, ' ')
      .replace(/[^a-z0-9]/g, '');

  const out: PlaceCard[] = [];
  const seenSlugs = new Set<string>();

  const findDuplicate = (name: string, lat: number, lon: number): PlaceCard | undefined => {
    const targetKey = normalize(name);
    return out.find((existing) => {
      const existingKey = normalize(existing.name.en);
      if (
        targetKey.length >= 4 &&
        (existingKey === targetKey ||
          (targetKey.length >= 6 &&
            (existingKey.includes(targetKey) || targetKey.includes(existingKey))))
      ) {
        return true;
      }
      return haversineMeters(existing.accessPoint, { lat, lon }) <= 180;
    });
  };

  for (const dbCard of dbPlaces) {
    const distM = haversineMeters(center, dbCard.accessPoint);
    if (distM > radiusM) continue;
    if (facets && facets.length > 0 && !dbCard.facets.some((f) => facets.includes(f))) continue;
    seenSlugs.add(dbCard.slug);
    out.push({
      ...dbCard,
      verificationStatus: dbCard.verificationStatus ?? 'VERIFIED',
      categoryLabel:
        dbCard.categoryLabel ?? classifyTourismCategory(`${dbCard.name.en} ${dbCard.summary.en}`),
      hiddenGemScore: dbCard.hiddenGemScore ?? 65,
    });
  }

  for (const spot of webSpots) {
    const distM = haversineMeters(center, { lat: spot.lat, lon: spot.lon });
    if (distM > radiusM) continue;
    const card = webSpotToPlaceCard(spot);
    if (facets && facets.length > 0 && !card.facets.some((f) => facets.includes(f))) continue;

    const dup = findDuplicate(card.name.en, card.accessPoint.lat, card.accessPoint.lon);
    if (dup) {
      if (!dup.thumbnailUrl && card.thumbnailUrl) dup.thumbnailUrl = card.thumbnailUrl;
      if (card.sourceLinks?.length) {
        const mergedLinks = [...(dup.sourceLinks ?? [])];
        const existingUrls = new Set(mergedLinks.map((l) => l.url));
        for (const l of card.sourceLinks) {
          if (!existingUrls.has(l.url)) mergedLinks.push(l);
        }
        dup.sourceLinks = mergedLinks.slice(0, 6);
      }
      continue;
    }
    if (seenSlugs.has(card.slug)) continue;
    seenSlugs.add(card.slug);
    out.push(card);
    if (out.length >= limit) break;
  }

  for (const gpCard of gpCards) {
    const distM = haversineMeters(center, gpCard.accessPoint);
    if (distM > radiusM) continue;
    if (seenSlugs.has(gpCard.slug)) continue;
    if (facets && facets.length > 0 && !gpCard.facets.some((f) => facets.includes(f))) continue;
    const dup = findDuplicate(gpCard.name.en, gpCard.accessPoint.lat, gpCard.accessPoint.lon);
    if (dup) {
      if (!dup.thumbnailUrl && gpCard.thumbnailUrl) dup.thumbnailUrl = gpCard.thumbnailUrl;
      continue;
    }
    seenSlugs.add(gpCard.slug);
    out.push({
      ...gpCard,
      verificationStatus: 'VERIFIED',
      categoryLabel:
        gpCard.categoryLabel ?? classifyTourismCategory(`${gpCard.name.en} ${gpCard.summary.en}`),
      hiddenGemScore: gpCard.hiddenGemScore ?? 32,
    });
    if (out.length >= limit) break;
  }

  out.sort((a, b) => {
    const da = haversineMeters(center, a.accessPoint);
    const db = haversineMeters(center, b.accessPoint);
    const scoreA = (a.hiddenGemScore ?? 40) - (da / 1000) * 3.5;
    const scoreB = (b.hiddenGemScore ?? 40) - (db / 1000) * 3.5;
    return scoreB - scoreA || da - db;
  });

  return out;
}

/**
 * Reconstructs a `WebTourismSpot` on cold worker instances when a `web-*` slug
 * is requested directly via `/api/places/[slug]` or `/api/places/[slug]/media`.
 */
export async function resolveWebSpotBySlug(slug: string): Promise<WebTourismSpot | null> {
  const existing = getRegisteredWebSpot(slug);
  if (existing) return existing;

  const cleanName = slug
    .replace(/^web-/, '')
    .replace(/-/g, ' ')
    .trim();
  if (cleanName.length < 3) return null;

  // Try Wikipedia search + extracts + coordinates first
  const wikiUrl =
    `https://en.wikipedia.org/w/api.php?action=query&generator=search` +
    `&gsrsearch=${encodeURIComponent(cleanName)}&gsrlimit=3` +
    `&prop=coordinates|pageimages|extracts|info&colimit=max&piprop=thumbnail&pithumbsize=640&pilimit=max` +
    `&exintro=1&explaintext=1&exsentences=4&exlimit=5&inprop=url&format=json`;

  try {
    const res = await fetch(wikiUrl, {
      headers: REQUEST_HEADERS,
      signal: AbortSignal.timeout(3_500),
      cache: 'no-store',
    });
    if (res.ok) {
      const json = (await res.json()) as {
        query?: { pages?: Record<string, WikiQueryPage> };
      };
      const first = Object.values(json.query?.pages ?? {})[0];
      const coord = first?.coordinates?.[0];
      if (first?.title && typeof coord?.lat === 'number' && typeof coord?.lon === 'number') {
        const thumb = first.thumbnail?.source ? toRenderableImageUrl(first.thumbnail.source) : null;
        const videos = await discoverTourismVideosForPlace(first.title, null, 6);
        const spot: WebTourismSpot = {
          slug,
          name: first.title,
          summary: first.extract || `${first.title} — verified tourism destination.`,
          lat: coord.lat,
          lon: coord.lon,
          distanceM: 0,
          facets: inferFacetsFromText(`${first.title} ${first.extract ?? ''}`),
          categoryLabel: classifyTourismCategory(`${first.title} ${first.extract ?? ''}`),
          verificationStatus: 'VERIFIED',
          hiddenGemScore: 45,
          tags: ['wikipedia', 'web-discovered'],
          thumbnailUrl: thumb ?? videos[0]?.thumbnailUrl ?? null,
          photos: thumb ? [thumb] : [],
          wikipediaTitle: first.title,
          wikipediaUrl: first.fullurl,
          wikipediaExtract: first.extract,
          sources: ['WIKIPEDIA_GEO'],
          videos,
          score: 50,
          areaLabel: null,
          discoveredAt: new Date().toISOString(),
        };
        registerSpot(spot);
        return spot;
      }
    }
  } catch {
    // ignore
  }

  // Fallback: resolve image & basic metadata via Photon
  try {
    const res = await fetch(
      `https://photon.komoot.io/api/?q=${encodeURIComponent(cleanName)}&limit=1`,
      { headers: REQUEST_HEADERS, signal: AbortSignal.timeout(3_000), cache: 'no-store' },
    );
    if (res.ok) {
      const json = (await res.json()) as { features?: PhotonFeature[] };
      const feat = json.features?.[0];
      const coords = feat?.geometry?.coordinates;
      if (coords && coords.length >= 2) {
        const resolvedName = feat?.properties?.name?.trim() || cleanName.replace(/\b\w/g, (c) => c.toUpperCase());
        const [lon, lat] = coords;
        const [thumb, videos] = await Promise.all([
          resolveFastPlaceImageUrl({ slug, name: resolvedName, lat, lon }).catch(() => null),
          discoverTourismVideosForPlace(resolvedName, feat?.properties?.city ?? null, 6),
        ]);
        const spot: WebTourismSpot = {
          slug,
          name: resolvedName,
          summary: `Discovered tourism spot${feat?.properties?.city ? ` near ${feat.properties.city}` : ''}.`,
          lat,
          lon,
          distanceM: 0,
          facets: inferFacetsFromText(`${resolvedName} ${feat?.properties?.osm_value ?? ''}`),
          categoryLabel: classifyTourismCategory(`${resolvedName} ${feat?.properties?.osm_value ?? ''}`),
          verificationStatus: 'PARTIAL',
          hiddenGemScore: 40,
          tags: [feat?.properties?.osm_value ?? 'attraction'],
          thumbnailUrl: thumb ?? videos[0]?.thumbnailUrl ?? null,
          photos: thumb ? [thumb] : [],
          sources: ['WEB_SEARCH'],
          videos,
          score: 40,
          areaLabel: feat?.properties?.city ?? null,
          discoveredAt: new Date().toISOString(),
        };
        registerSpot(spot);
        return spot;
      }
    }
  } catch {
    // ignore
  }

  return null;
}

export async function discoverTourismVideosForPlace(
  placeName: string,
  areaHint: string | null = null,
  limit = 8,
): Promise<WebTourismVideoSignal[]> {
  const cleanName = placeName.trim();
  if (cleanName.length < 3) return [];

  const cacheKey = `place-yt-videos:v1:${cleanName.toLowerCase()}:${(areaHint ?? '').toLowerCase()}`;
  return cached(cacheKey, 30 * 60 * 1000, async () => {
    const query = areaHint
      ? `${cleanName} ${areaHint} tourist place travel vlog`
      : `${cleanName} tourist place travel vlog`;
    const raw = await searchYouTubePublic(query, Math.min(Math.max(limit * 2, 8), 20)).catch(() => []);
    const placeTokens = tokenize(cleanName);
    const out: WebTourismVideoSignal[] = [];

    for (const v of raw) {
      if (!isTourismVideoTitle(v.title)) continue;
      const hay = `${v.title} ${v.channelTitle}`.toLowerCase();
      // Ensure video actually relates to the place name (at least one key token)
      if (placeTokens.length > 0 && !placeTokens.some((tok) => hay.includes(tok))) continue;
      if (
        !isTourismSocialContent(`${v.title} ${v.description ?? ''} ${v.channelTitle ?? ''}`)
      ) {
        continue;
      }
      out.push({
        platform: 'YOUTUBE',
        videoId: v.videoId,
        title: v.title,
        url: v.url,
        thumbnailUrl: v.thumbnailUrl ?? `https://i.ytimg.com/vi/${v.videoId}/hqdefault.jpg`,
        channelTitle: v.channelTitle,
        authorHandle: v.channelTitle,
        publishedAt: v.publishedAtText ?? null,
      });
      if (out.length >= limit) break;
    }

    return out;
  });
}

export function buildWebSpotDossier(spot: WebTourismSpot): Dossier {
  const storyEn =
    spot.wikipediaExtract ||
    `${spot.summary}${spot.videos.length > 0 ? ` Popular among travel creators (${spot.videos.length} verified social travel video${spot.videos.length > 1 ? 's' : ''}).` : ''}`;

  const sourceList: Dossier['sources'] = [];
  if (spot.wikipediaUrl) {
    sourceList.push({
      id: `${spot.slug}-wiki`,
      grade: 'B',
      kind: 'WIKIPEDIA',
      title: spot.wikipediaTitle ?? spot.name,
      url: spot.wikipediaUrl,
      retrievedAt: spot.discoveredAt,
      notes: 'Retrieved live via Wikipedia GeoSearch & Open Knowledge API.',
    });
  }
  if (spot.sources.includes('OSM_OVERPASS')) {
    sourceList.push({
      id: `${spot.slug}-osm`,
      grade: 'B',
      kind: 'OPENSTREETMAP',
      title: `${spot.name} — OpenStreetMap Tourism POI`,
      url: `https://www.openstreetmap.org/?mlat=${spot.lat}&mlon=${spot.lon}#map=16/${spot.lat}/${spot.lon}`,
      retrievedAt: spot.discoveredAt,
      notes: 'OpenStreetMap live landmark telemetry.',
    });
  }
  for (const [idx, video] of spot.videos.slice(0, 4).entries()) {
    sourceList.push({
      id: `${spot.slug}-vid-${idx}`,
      grade: 'C',
      kind: 'SOCIAL_VIDEO',
      title: video.title,
      url: video.url,
      retrievedAt: spot.discoveredAt,
      notes: video.channelTitle ? `Creator: ${video.channelTitle}` : 'Tourism social video signal',
    });
  }

  return {
    slug: spot.slug,
    name: { en: spot.name, ta: spot.name },
    summary: { en: spot.summary, ta: spot.summary },
    story: { en: storyEn, ta: storyEn },
    body: {
      documented: { en: storyEn, ta: storyEn },
      lore: null,
      gettingThere: {
        en: spot.areaLabel
          ? `Accessible near ${spot.areaLabel} (${spot.lat.toFixed(4)}, ${spot.lon.toFixed(4)}).`
          : `Coordinates: ${spot.lat.toFixed(4)}, ${spot.lon.toFixed(4)}.`,
        ta: `${spot.lat.toFixed(4)}, ${spot.lon.toFixed(4)} பகுதியில் உள்ளது.`,
      },
      practical: {
        en:
          spot.videos.length > 0
            ? `Found via multi-source web & social video discovery (${spot.videos.length} travel videos available in the Social Media tab).`
            : 'Discovered via live OpenStreetMap and Wikipedia tourism search around your active radius.',
        ta: 'உங்கள் இருப்பிட சுற்றளவில் இணையம் மற்றும் சமூக வலைதள தேடலின் மூலம் கண்டறியப்பட்டது.',
      },
    },
    facets: spot.facets,
    accessStatus: 'OPEN',
    accessPoint: { lat: spot.lat, lon: spot.lon },
    accessPointLabel: {
      en: spot.areaLabel ? `Near ${spot.areaLabel}` : 'Web & Social Verified Pin',
      ta: spot.areaLabel ? `${spot.areaLabel} அருகில்` : 'சரிபார்க்கப்பட்ட இடம்',
    },
    safetyClass: 'LOW',
    culturalStatus: spot.facets.includes('SACRED') ? 'RELIGIOUS_ACTIVE' : 'SECULAR',
    confidence: spot.wikipediaUrl ? 'PARTIAL' : 'UNVERIFIED',
    lastVerifiedAt: spot.discoveredAt,
    verifiedBy: spot.sources.join(' + '),
    sources: sourceList,
    claims: [],
    images: spot.photos.map((url) => ({
      url,
      width: null,
      height: null,
      license: 'Open Web / Wikimedia',
      attribution: spot.wikipediaTitle ?? spot.name,
      sourceUrl: spot.wikipediaUrl ?? null,
    })),
    baseTowns: [],
    lastMile: { surface: null, km: null, minutes: null, note: null },
    accessWindow: {
      opens: null,
      closes: null,
      closedDays: null,
      permitRequired: false,
      permitNote: null,
      nightDrivingBanned: false,
      seasonStartMonth: null,
      seasonEndMonth: null,
    },
    carryingCapacityNote: null,
    narrativeScore: Math.min(9.5, Number((spot.score / 12).toFixed(1))),
  };
}
