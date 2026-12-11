import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  getPlaceDetails,
  getPlacePhotoUrls,
  mapPlaceTypesToFacets,
  searchPlacesByText,
  searchPlacesNearby,
  toNearbyPlaceCard,
} from './geoapify';

const originalKey = process.env.GEOAPIFY_API_KEY;

const feature = (properties: Record<string, unknown> = {}, coordinates: [number, number] = [76.9709, 11.0069]) => ({
  type: 'Feature',
  properties: {
    place_id: 'abc123',
    name: 'VOC Park',
    formatted: 'VOC Park, Gopalapuram, Coimbatore',
    address_line1: 'VOC Park',
    address_line2: 'Gopalapuram',
    lat: coordinates[1],
    lon: coordinates[0],
    categories: ['leisure', 'leisure.park', 'tourism', 'tourism.sights'],
    wiki_and_media: { wikipedia: 'en:VOC park and zoo' },
    ...properties,
  },
  geometry: { type: 'Point', coordinates },
});

const jsonResponse = (body: unknown): Response =>
  new Response(JSON.stringify(body), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  });

beforeEach(() => {
  process.env.GEOAPIFY_API_KEY = 'test-geoapify-key';
});

afterEach(() => {
  process.env.GEOAPIFY_API_KEY = originalKey;
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('Geoapify place provider', () => {
  it('searches nearby tourism categories within a circle filter', async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(String(input));
      expect(url.pathname).toBe('/v2/places');
      expect(url.searchParams.get('filter')).toBe('circle:76.9558,11.0168,5000');
      expect(url.searchParams.get('categories')).toContain('tourism.attraction');
      expect(url.searchParams.get('limit')).toBe('20');
      expect(url.searchParams.get('apiKey')).toBe('test-geoapify-key');
      return jsonResponse({ features: [feature()] });
    });
    vi.stubGlobal('fetch', fetchMock);

    const results = await searchPlacesNearby(11.0168, 76.9558, 5_000);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(results).toHaveLength(1);
    expect(results[0].place_id).toBe('abc123');
    expect(results[0].types).toContain('park');
    expect(results[0].categories).toContain('leisure.park');
    expect(results[0].photos?.[0]?.photo_reference).toBe('wiki:en:VOC park and zoo');
  });

  it('rejects commercial/service geocoder hits but keeps unnamed-category tourism POIs', async () => {
    const fetchMock = vi.fn(async () =>
      jsonResponse({
        features: [
          feature({
            place_id: 'salon1',
            name: 'Marudhamalai Murugan Temple Tonsure Center',
            categories: undefined,
            category: 'commercial;service.beauty.hairdresser',
          }),
          feature({
            place_id: 'temple1',
            name: 'Arulmigu Subramaniyaswami Thirukovil',
            categories: undefined,
            category: undefined,
            wiki_and_media: undefined,
            result_type: 'amenity',
          }),
        ],
      }),
    );
    vi.stubGlobal('fetch', fetchMock);

    const results = await searchPlacesByText('Marudhamalai Temple', { lat: 11.0168, lng: 76.9558 }, 30_000);

    expect(results.map((place) => place.place_id)).toEqual(['temple1']);
  });

  it('resolves details and exposes a safe proxy URL for Wikipedia media', async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(String(input));
      expect(url.pathname).toBe('/v2/place-details');
      expect(url.searchParams.get('id')).toBe('abc123');
      expect(url.searchParams.get('features')).toBe('details,wiki_and_media');
      return jsonResponse({
        features: [
          feature({
            website: 'https://example.org/place',
            opening_hours: 'sunrise-sunset',
            wiki_and_media: { wikipedia: 'en:VOC park and zoo' },
          }),
        ],
      });
    });
    vi.stubGlobal('fetch', fetchMock);

    const details = await getPlaceDetails('abc123');

    expect(details?.website).toBe('https://example.org/place');
    expect(details?.opening_hours?.weekday_text).toEqual(['sunrise-sunset']);
    expect(getPlacePhotoUrls(details!, 3)).toEqual([
      `/api/places/photo?ref=${encodeURIComponent('wiki:en:VOC park and zoo')}&maxwidth=800`,
    ]);
  });

  it('maps Geoapify categories to the app facets', () => {
    expect(mapPlaceTypesToFacets(['natural.water'], 'Siruvani Waterfalls')).toContain('WATER');
    expect(mapPlaceTypesToFacets(['religion.place_of_worship.hinduism'], 'Temple')).toContain('SACRED');
    expect(mapPlaceTypesToFacets(['building.historic'], 'Old Fort')).toContain('HERITAGE');
    expect(mapPlaceTypesToFacets(['natural.mountain'], 'Viewpoint')).toContain('NATURE');
  });

  it('builds a stable nearby card with the Geoapify place id', () => {
    const card = toNearbyPlaceCard(
      {
        place_id: 'abc123',
        name: 'VOC Park',
        formatted_address: 'VOC Park, Gopalapuram, Coimbatore',
        geometry: { location: { lat: 11.0069, lng: 76.9709 } },
        types: ['park', 'leisure.park', 'tourism.sights'],
        categories: ['leisure.park', 'tourism.sights'],
        photos: [{ photo_reference: 'wiki:en:VOC park and zoo', width: 800, height: 800, html_attributions: [] }],
      },
      { lat: 11.0168, lon: 76.9558 },
    );

    expect(card.slug).toBe('google-abc123');
    expect(card.name.en).toBe('VOC Park');
    expect(card.facets).toContain('NATURE');
    expect(card.thumbnailUrl).toContain('/api/places/photo?ref=');
    expect(card.distance?.kind).toBe('CROW');
  });
});
