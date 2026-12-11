import { badRequest, gone, notFound, runApi, unprocessable } from '@/lib/api/errors';
import { getLang } from '@/lib/api/request';
import { CACHE_CONTROL, jsonResponse } from '@/lib/api/respond';
import { getDossier } from '@/db/queries/dossier';
import { fetchOnlinePlaceImages } from '@/lib/media/online-images';
import {
  getPlaceDetails,
  getPlacePhotoUrls,
  mapPlaceTypesToFacets,
} from '@/lib/places/geoapify';
import {
  buildWebSpotDossier,
  resolveWebSpotBySlug,
} from '@/lib/places/web-tourism-discovery';
import { getLocationWikipediaHistory } from '@/lib/social/wikipedia';
import type { Dossier } from '@/lib/types';

export const runtime = 'nodejs';

export async function GET(
  request: Request,
  context: { params: Promise<{ slug: string }> },
): Promise<Response> {
  return runApi('GET /api/places/[slug]', request, async () => {
    const { slug } = await context.params;
    const isGoogleSlug = /^google-[A-Za-z0-9_-]+$/.test(slug);
    const isWebSlug = /^web-[a-z0-9-]+$/.test(slug);
    if (!/^[a-z0-9-]+$/.test(slug) && !isGoogleSlug) {
      throw badRequest('The slug is not valid.', [{ path: 'slug', message: 'Invalid slug.' }]);
    }

    if (isWebSlug) {
      const webSpot = await resolveWebSpotBySlug(slug);
      if (!webSpot) throw notFound('Place not found.');

      const point = { lon: webSpot.lon, lat: webSpot.lat };
      const [wiki, extraPhotos] = await Promise.all([
        getLocationWikipediaHistory(webSpot.name, point).catch(() => null),
        webSpot.photos.length === 0
          ? fetchOnlinePlaceImages({
              slug,
              name: webSpot.name,
              lat: webSpot.lat,
              lon: webSpot.lon,
              facets: webSpot.facets,
              limit: 4,
            }).catch(() => [])
          : Promise.resolve([]),
      ]);
      const dossier = buildWebSpotDossier(webSpot);
      if (dossier.images.length === 0 && extraPhotos.length > 0) {
        dossier.images = extraPhotos.map((img) => ({
          url: img.url,
          width: img.width ?? null,
          height: img.height ?? null,
          license: img.license || 'Open Web',
          attribution: img.attribution ?? webSpot.name,
          sourceUrl: img.sourceUrl ?? null,
        }));
      }
      if (wiki?.historyExcerpt && dossier.body.documented) {
        dossier.story.en = wiki.historyExcerpt;
        dossier.body.documented.en = wiki.historyExcerpt;
      }

      return jsonResponse(
        { place: dossier, wikipedia: wiki, lang: getLang(request) },
        { cache: CACHE_CONTROL.noStore },
      );
    }

    if (isGoogleSlug) {
      const placeId = slug.slice('google-'.length);
      const gp = await getPlaceDetails(placeId);
      if (!gp) throw notFound('Place not found.');

      const point = { lon: gp.geometry.location.lng, lat: gp.geometry.location.lat };
      const [wiki, gpPhotosFallback] = await Promise.all([
        getLocationWikipediaHistory(gp.name, point).catch(() => null),
        getPlacePhotoUrls(gp, 3).length === 0
          ? fetchOnlinePlaceImages({
              slug,
              name: gp.name,
              lat: point.lat,
              lon: point.lon,
              limit: 3,
            }).catch(() => [])
          : Promise.resolve([]),
      ]);
      const photos = getPlacePhotoUrls(gp, 3);
      const resolvedImages: Dossier['images'] =
        photos.length > 0
          ? photos.map((url) => ({
              url,
              width: 800,
              height: 600,
              license: 'Geoapify / Wikipedia',
              attribution: gp.name,
              sourceUrl: null,
            }))
          : gpPhotosFallback.length > 0
            ? gpPhotosFallback
            : wiki?.thumbnailUrl
              ? [
                  {
                    url: wiki.thumbnailUrl,
                    width: 800,
                    height: 600,
                    license: 'Wikipedia / Wikimedia Commons',
                    attribution: `Wikipedia: ${wiki.title}`,
                    sourceUrl: wiki.pageUrl,
                  },
                ]
              : [];
      const historyText = wiki?.historyExcerpt || wiki?.summary || gp.formatted_address;
      const summaryText = wiki?.summary || gp.vicinity || gp.formatted_address;

      const sources: Dossier['sources'] = [];
      if (wiki) {
        sources.push({
          id: 'src-wiki',
          grade: 'B',
          kind: 'Wikipedia',
          title: `Wikipedia: ${wiki.title}`,
          url: wiki.pageUrl,
          retrievedAt: new Date().toISOString().slice(0, 10),
          notes: 'Location overview and historical background.',
        });
      }
      sources.push({
        id: 'src-geoapify',
        grade: 'B',
        kind: 'Geoapify Places (OpenStreetMap)',
        title: gp.name,
        url: `https://www.openstreetmap.org/?mlat=${point.lat}&mlon=${point.lon}#map=17/${point.lat}/${point.lon}`,
        retrievedAt: new Date().toISOString().slice(0, 10),
        notes: gp.formatted_address || null,
      });

      const dossier: Dossier = {
        slug,
        name: { en: gp.name, ta: gp.name },
        summary: { en: summaryText, ta: summaryText },
        story: { en: historyText, ta: historyText },
        body: {
          documented: {
            en: gp.formatted_address,
            ta: gp.formatted_address,
          },
          lore: wiki ? { en: wiki.historyExcerpt || wiki.summary, ta: wiki.historyExcerpt || wiki.summary } : null,
          gettingThere: { en: gp.formatted_address, ta: gp.formatted_address },
          practical: gp.opening_hours?.weekday_text?.length
            ? {
                en: gp.opening_hours.weekday_text.join('\n'),
                ta: gp.opening_hours.weekday_text.join('\n'),
              }
            : null,
        },
        facets: mapPlaceTypesToFacets(gp.types, gp.name),
        accessStatus: gp.opening_hours?.open_now === false ? 'SEASONAL' : 'OPEN',
        accessPoint: point,
        accessPointLabel: { en: gp.vicinity || gp.formatted_address, ta: gp.vicinity || gp.formatted_address },
        safetyClass: 'LOW',
        culturalStatus: 'SECULAR',
        confidence: wiki ? 'PARTIAL' : 'UNVERIFIED',
        lastVerifiedAt: new Date().toISOString().slice(0, 10),
        verifiedBy: 'Geoapify & Wikipedia',
        sources,
        claims: [],
        images: resolvedImages,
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
        narrativeScore: null,
      };

      return jsonResponse(
        { place: dossier, wikipedia: wiki, lang: getLang(request) },
        { cache: CACHE_CONTROL.noStore },
      );
    }

    const result = await getDossier(slug);
    if (result.status === 'not_found') throw notFound('Place not found.');
    if (result.status === 'not_public') throw unprocessable('PLACE_NOT_PUBLIC');
    if (result.status === 'gone') throw gone('This place has been retired.');

    const [wiki, onlineImages] = await Promise.all([
      getLocationWikipediaHistory(
        result.dossier.name.en,
        result.dossier.accessPoint,
      ).catch(() => null),
      result.dossier.images.length === 0
        ? fetchOnlinePlaceImages({
            slug,
            name: result.dossier.name.en,
            lat: result.dossier.accessPoint.lat,
            lon: result.dossier.accessPoint.lon,
            facets: result.dossier.facets,
            limit: 3,
          }).catch(() => [])
        : Promise.resolve([]),
    ]);

    const dossier = { ...result.dossier };
    if (dossier.images.length === 0) {
      if (onlineImages.length > 0) {
        dossier.images = onlineImages;
      } else if (wiki?.thumbnailUrl) {
        dossier.images = [
          {
            url: wiki.thumbnailUrl,
            width: 800,
            height: 600,
            license: 'Wikipedia / Wikimedia Commons',
            attribution: `Wikipedia: ${wiki.title}`,
            sourceUrl: wiki.pageUrl,
          },
        ];
      }
    }
    if (wiki) {
      if (!dossier.body.lore) {
        const wikiText = wiki.historyExcerpt || wiki.summary;
        dossier.body = {
          ...dossier.body,
          lore: { en: wikiText, ta: wikiText },
        };
      }
      if (!dossier.sources.some((s) => /wikipedia\.org/i.test(s.url ?? ''))) {
        dossier.sources = [
          ...dossier.sources,
          {
            id: `wiki-${slug}`,
            grade: 'B',
            kind: 'Wikipedia',
            title: `Wikipedia: ${wiki.title}`,
            url: wiki.pageUrl,
            retrievedAt: new Date().toISOString().slice(0, 10),
            notes: 'Historical background via Wikipedia API.',
          },
        ];
      }
    }

    return jsonResponse(
      { place: dossier, wikipedia: wiki, lang: getLang(request) },
      {
        cache: CACHE_CONTROL.dossier,
        headers: { 'x-wild-atlas-tag': `place:${slug}` },
      },
    );
  });
}
