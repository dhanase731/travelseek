'use client';

import { Suspense, useCallback, useEffect, useMemo, useState } from 'react';
import Link from 'next/link';
import { useRouter, useSearchParams } from 'next/navigation';
import { AppShell } from '@/components/layout/AppShell';
import { MapCanvas } from '@/components/map/MapCanvas';
import { FilterModal } from '@/components/filters/FilterModal';
import { AccessBadge, FacetBadge } from '@/components/ui/Badges';
import { PlaceThumbnail } from '@/components/place/PlaceThumbnail';
import { api } from '@/lib/api-client';
import { FACETS, FACET_META } from '@/lib/taxonomy';
import { getRecentSearches, pushRecentSearch } from '@/lib/recent-searches';
import {
  useAppStore,
  type Facet,
  type PlaceCard,
  type SearchResponse,
  type SocialRecommendResponse,
  type SocialRecommendedPlaceDto,
  type Suggestion,
  type TownCard,
} from '@/lib/store';
import type { PlaceGeoJSONProperties } from '@/lib/types';

export const dynamic = 'force-dynamic';

type SocialPlatform = 'YOUTUBE' | 'INSTAGRAM' | 'FACEBOOK';

type SocialSignal = {
  platform: SocialPlatform;
  title: string;
  url: string;
};

type SurveyRecord =
  | {
      kind: 'place';
      key: string;
      place: PlaceCard;
      signals: SocialSignal[];
      minutes: number | null;
      date: string | null;
      order: number;
    }
  | {
      kind: 'recommendation';
      key: string;
      place: SocialRecommendedPlaceDto;
      minutes: number | null;
      date: string | null;
      order: number;
    }
  | {
      kind: 'social';
      key: string;
      platform: SocialPlatform;
      title: string;
      caption: string;
      url: string;
      thumbnailUrl: string | null;
      author: string | null;
      locations: string[];
      publishedAt: string | null;
      /** Every social card is filed under a place inside the requested radius. */
      placeSlug: string | null;
      placeName: string | null;
      placeNameTa: string | null;
      minutes: number | null;
      date: string | null;
      order: number;
    };

const SOCIAL_PLATFORM_META: Record<SocialPlatform, { label: string; badge: string }> = {
  YOUTUBE: {
    label: 'YOUTUBE',
    badge: 'bg-[#fbe9e5] border-[#f0c7bd] text-[#8e2c1b]',
  },
  INSTAGRAM: {
    label: 'INSTAGRAM',
    badge: 'bg-[#f4e8df] border-[#e4cbb8] text-[#7b3f2a]',
  },
  FACEBOOK: {
    label: 'FACEBOOK',
    badge: 'bg-[#e5edf6] border-[#c9d9ec] text-[#284b77]',
  },
};

function driveMinutes(place: PlaceCard): number | null {
  return place.distance?.kind === 'ROAD' ? place.distance.driveMinutes : null;
}

function socialRecordMinutes(locations: string[], places: PlaceCard[]): number | null {
  const terms = locations
    .map((term) => term.toLowerCase().trim())
    .filter((term) => term.length >= 4 && term !== 'coimbatore');
  if (terms.length === 0) return null;

  let best: number | null = null;
  for (const place of places) {
    const minutes = driveMinutes(place);
    if (minutes === null) continue;
    const name = place.name.en.toLowerCase();
    if (terms.some((term) => term.includes(name) || name.includes(term))) {
      if (best === null || minutes < best) best = minutes;
    }
  }
  return best;
}

function formatSocialDate(value: string | null): string | null {
  if (!value) return null;
  const parsed = new Date(value);
  if (Number.isNaN(parsed.getTime())) return value.slice(0, 10);
  return parsed.toISOString().slice(0, 10);
}

function socialThumbnailUrl(url: string | null, platform: SocialPlatform): string | null {
  if (!url) return null;
  if (platform === 'YOUTUBE') return url;
  // Instagram and Facebook CDNs block cross-origin embedding, so route their
  // covers through the allowlisted same-origin image proxy.
  return `/api/media/thumbnail?url=${encodeURIComponent(url)}`;
}

function formatDriveDuration(minutes: number): string {
  const h = Math.floor(minutes / 60);
  const m = minutes % 60;
  return h > 0 ? `${h} h ${m} m` : `${m} min`;
}

function SearchPageContent() {
  const router = useRouter();
  const searchParams = useSearchParams();
  const {
    language,
    activeBaseTown,
    setActiveBaseTown,
    activeWithinMinutes,
    setActiveWithinMinutes,
    activeFacets,
    setActiveFacets,
  } = useAppStore();

  const urlQuery = searchParams.get('q') ?? '';
  const urlTown = searchParams.get('town');
  const urlWithin = searchParams.get('within');
  const urlFacets = searchParams.get('facets');
  const urlRadiusRaw = Number(searchParams.get('radiusM'));
  const searchRadiusM: 5000 | 10000 | 15000 | 25000 = ([5000, 10000, 15000, 25000] as const).includes(
    urlRadiusRaw as 5000 | 10000 | 15000 | 25000,
  )
    ? (urlRadiusRaw as 5000 | 10000 | 15000 | 25000)
    : 5000;

  const [inputQuery, setInputQuery] = useState(urlQuery);
  const [results, setResults] = useState<SearchResponse | null>(null);
  const [suggestions, setSuggestions] = useState<Suggestion[]>([]);
  const [recentSearches, setRecentSearches] = useState<string[]>([]);
  const [towns, setTowns] = useState<TownCard[]>([]);
  const [isLoading, setIsLoading] = useState(false);
  const [apiError, setApiError] = useState<string | null>(null);
  const [sortBy, setSortBy] = useState<'drive' | 'verified'>('drive');
  const [isFilterOpen, setIsFilterOpen] = useState(false);
  const [selectedSlug, setSelectedSlug] = useState<string | null>(null);
  const [socialData, setSocialData] = useState<SocialRecommendResponse | null>(null);
  const [socialLoading, setSocialLoading] = useState(false);
  const [instagramUrlInput, setInstagramUrlInput] = useState('');

  const loadSocialRecommendations = useCallback(
    async (opts?: { query?: string; instagramUrl?: string; lat?: number; lon?: number }) => {
      setSocialLoading(true);
      try {
        const trimmedQ = opts?.query?.trim();
        const isIgLink = Boolean(trimmedQ && /instagram\.com/i.test(trimmedQ));
        const res = await api.socialRecommend({
          query: isIgLink ? undefined : trimmedQ || undefined,
          instagramUrl: opts?.instagramUrl?.trim() || (isIgLink ? trimmedQ : undefined),
          lat: opts?.lat,
          lon: opts?.lon,
          radiusM: searchRadiusM,
          facets: activeFacets.length > 0 ? activeFacets : undefined,
        });
        setSocialData(res);
      } catch {
        // Keep catalog search resilient if external social APIs time out
      } finally {
        setSocialLoading(false);
      }
    },
    [activeFacets, searchRadiusM],
  );

  const handleUseNearestSocial = () => {
    if (typeof navigator === 'undefined' || !('geolocation' in navigator)) return;
    setSocialLoading(true);
    navigator.geolocation.getCurrentPosition(
      (pos) => {
        void loadSocialRecommendations({
          lat: pos.coords.latitude,
          lon: pos.coords.longitude,
          query: inputQuery || undefined,
        });
      },
      () => {
        setSocialLoading(false);
      },
      { enableHighAccuracy: false, timeout: 10000, maximumAge: 30000 },
    );
  };

  useEffect(() => {
    void loadSocialRecommendations({ query: urlQuery || undefined });
  }, [urlQuery, loadSocialRecommendations]);

  // Sync URL params into local/store state on change
  useEffect(() => {
    setInputQuery(urlQuery);
    if (urlTown !== null) setActiveBaseTown(urlTown || null);
    if (urlWithin) {
      const parsed = Number(urlWithin);
      if ([30, 60, 90, 120].includes(parsed)) setActiveWithinMinutes(parsed);
    }
    if (urlFacets !== null) {
      const parsedFacets = urlFacets
        .split(',')
        .filter((f): f is Facet => (FACETS as readonly string[]).includes(f));
      setActiveFacets(parsedFacets);
    }
  }, [urlQuery, urlTown, urlWithin, urlFacets, setActiveBaseTown, setActiveWithinMinutes, setActiveFacets]);

  useEffect(() => {
    setRecentSearches(getRecentSearches());
    api
      .towns(true)
      .then((res) => setTowns(res.towns))
      .catch(() => {});
  }, []);

  const executeSearch = useCallback(async () => {
    const q = urlQuery.trim();
    if (!q) {
      setResults(null);
      setApiError(null);
      return;
    }

    setIsLoading(true);
    setApiError(null);
    try {
      const res = await api.search({
        q,
        town: activeBaseTown || undefined,
        withinMinutes: activeWithinMinutes,
        facets: activeFacets.length > 0 ? activeFacets : undefined,
        radiusM: searchRadiusM,
        lang: language,
      });
      setResults(res);
      pushRecentSearch(q);
      setRecentSearches(getRecentSearches());

      const missing = res.places.filter((p) => !p.thumbnailUrl).slice(0, 24);
      if (missing.length > 0) {
        fetch('/api/places/images', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            places: missing.map((p) => ({
              key: p.slug,
              slug: p.slug,
              name: p.name.en,
              lat: p.accessPoint.lat,
              lon: p.accessPoint.lon,
              facets: p.facets,
            })),
          }),
        })
          .then((r) => (r.ok ? r.json() : null))
          .then((data: { images?: Record<string, string | null> } | null) => {
            const imgs = data?.images;
            if (!imgs) return;
            setResults((prev) =>
              prev
                ? {
                    ...prev,
                    places: prev.places.map((p) =>
                      !p.thumbnailUrl && imgs[p.slug]
                        ? { ...p, thumbnailUrl: imgs[p.slug] }
                        : p,
                    ),
                  }
                : prev,
            );
          })
          .catch(() => {});
      }
    } catch (err) {
      setApiError(err instanceof Error ? err.message : 'Something went wrong.');
    } finally {
      setIsLoading(false);
    }
  }, [urlQuery, activeBaseTown, activeWithinMinutes, activeFacets, searchRadiusM, language]);

  useEffect(() => {
    executeSearch();
  }, [executeSearch]);

  // Suggestions while typing on empty/entry state
  useEffect(() => {
    if (urlQuery.trim()) return;
    const trimmed = inputQuery.trim();
    if (!trimmed) {
      setSuggestions([]);
      return;
    }
    const t = setTimeout(async () => {
      try {
        const res = await api.suggest(trimmed, language);
        setSuggestions(res.suggestions);
      } catch {
        setSuggestions([]);
      }
    }, 200);
    return () => clearTimeout(t);
  }, [inputQuery, urlQuery, language]);

  const navigateWithParams = (next: {
    q?: string;
    town?: string | null;
    within?: number;
    facets?: Facet[];
    radiusM?: 5000 | 10000 | 15000 | 25000;
  }) => {
    const params = new URLSearchParams();
    const qVal = next.q !== undefined ? next.q : urlQuery;
    const tVal = next.town !== undefined ? next.town : activeBaseTown;
    const wVal = next.within !== undefined ? next.within : activeWithinMinutes;
    const fVal = next.facets !== undefined ? next.facets : activeFacets;
    const rVal = next.radiusM !== undefined ? next.radiusM : searchRadiusM;

    if (qVal.trim()) params.set('q', qVal.trim());
    if (tVal) params.set('town', tVal);
    if (wVal && wVal !== 60) params.set('within', String(wVal));
    if (fVal.length > 0) params.set('facets', fVal.join(','));
    if (rVal && rVal !== 5000) params.set('radiusM', String(rVal));
    const qs = params.toString();
    router.push(qs ? `/search?${qs}` : '/search');
  };

  const sortedPlaces = useMemo(() => {
    if (!results) return [];
    const list = [...results.places];
    if (sortBy === 'verified') {
      return list.sort((a, b) => (b.lastVerifiedAt || '').localeCompare(a.lastVerifiedAt || ''));
    }
    return list.sort((a, b) => {
      const da =
        a.distance?.kind === 'ROAD'
          ? a.distance.driveMinutes
          : a.distance?.kind === 'CROW'
            ? a.distance.crowM / 100
            : Number.MAX_SAFE_INTEGER;
      const db =
        b.distance?.kind === 'ROAD'
          ? b.distance.driveMinutes
          : b.distance?.kind === 'CROW'
            ? b.distance.crowM / 100
            : Number.MAX_SAFE_INTEGER;
      return da - db;
    });
  }, [results, sortBy]);

  const socialPlaceBySlug = useMemo(() => {
    const map = new Map<string, SocialRecommendedPlaceDto>();
    for (const place of socialData?.places ?? []) map.set(place.slug, place);
    return map;
  }, [socialData]);

  /**
   * One chronological/distance-sorted record stream for the left column.
   * Verified dossiers, extra place recommendations and live Instagram,
   * Facebook and YouTube finds all share the same "Sort Survey Records" list
   * instead of being split into platform-specific sections.
   */
  const surveyRecords = useMemo<SurveyRecord[]>(() => {
    const verifiedPlaces = sortedPlaces;
    const verifiedSlugs = new Set(verifiedPlaces.map((place) => place.slug));
    const recommendationPlaces = (socialData?.places ?? []).filter(
      (place) => !verifiedSlugs.has(place.slug),
    );

    const records: SurveyRecord[] = [];
    let order = 0;

    for (const place of verifiedPlaces) {
      records.push({
        kind: 'place',
        key: `place:${place.slug}`,
        place,
        signals: socialPlaceBySlug.get(place.slug)?.matchedSignals ?? [],
        minutes: driveMinutes(place),
        date: place.lastVerifiedAt || null,
        order: order++,
      });
    }

    for (const place of recommendationPlaces) {
      records.push({
        kind: 'recommendation',
        key: `recommendation:${place.slug}`,
        place,
        minutes: null,
        date: null,
        order: order++,
      });
    }

    for (const yt of socialData?.youtube ?? []) {
      records.push({
        kind: 'social',
        key: `youtube:${yt.videoId}`,
        platform: 'YOUTUBE',
        title: yt.title,
        caption: yt.description,
        url: yt.url,
        thumbnailUrl:
          yt.thumbnailUrl ?? `https://i.ytimg.com/vi/${yt.videoId}/hqdefault.jpg`,
        author: yt.channelTitle,
        locations: yt.mentionedLocations,
        publishedAt: yt.publishedAt ?? null,
        placeSlug: yt.placeSlug,
        placeName: yt.placeName,
        placeNameTa: yt.placeNameTa,
        minutes: socialRecordMinutes(yt.mentionedLocations, verifiedPlaces),
        date: yt.publishedAt ?? null,
        order: order++,
      });
    }

    for (const ig of socialData?.instagram ?? []) {
      records.push({
        kind: 'social',
        key: `instagram:${ig.shortcode}`,
        platform: 'INSTAGRAM',
        title: ig.title,
        caption: ig.caption,
        url: ig.url,
        thumbnailUrl: socialThumbnailUrl(ig.thumbnailUrl ?? null, 'INSTAGRAM'),
        author: null,
        locations: ig.mentionedLocations,
        publishedAt: ig.publishedAt ?? null,
        placeSlug: ig.placeSlug,
        placeName: ig.placeName,
        placeNameTa: ig.placeNameTa,
        minutes: socialRecordMinutes(ig.mentionedLocations, verifiedPlaces),
        date: ig.publishedAt ?? null,
        order: order++,
      });
    }

    for (const fb of socialData?.facebook ?? []) {
      records.push({
        kind: 'social',
        key: `facebook:${fb.id}`,
        platform: 'FACEBOOK',
        title: fb.title,
        caption: fb.caption,
        url: fb.url,
        thumbnailUrl: socialThumbnailUrl(fb.thumbnailUrl ?? null, 'FACEBOOK'),
        author: fb.authorHandle,
        locations: fb.mentionedLocations,
        publishedAt: fb.publishedAt ?? null,
        placeSlug: fb.placeSlug,
        placeName: fb.placeName,
        placeNameTa: fb.placeNameTa,
        minutes: socialRecordMinutes(fb.mentionedLocations, verifiedPlaces),
        date: fb.publishedAt ?? null,
        order: order++,
      });
    }

    // Stored/DB-backed media spots from seeded data
    // These are already filtered for tourism content and linked to verified places.
    for (const spot of socialData?.mediaSpots ?? []) {
      // Each spot can have multiple media items; emit them as individual records
      for (const item of spot.media.slice(0, 6)) {
        // item.platform can be 'INSTAGRAM' | 'FACEBOOK' | 'YOUTUBE' | 'TIKTOK'
        // SocialPlatform only includes the first three
        if (item.platform === 'TIKTOK') continue;
        const platform = item.platform as SocialPlatform;
        records.push({
          kind: 'social',
          key: `stored:${spot.slug}:${item.id}`,
          platform,
          title: item.title || item.caption?.slice(0, 100) || spot.name,
          caption: item.caption ?? '',
          url: item.url,
          thumbnailUrl: socialThumbnailUrl(item.thumbnailUrl ?? null, platform),
          author: item.authorHandle,
          locations: spot.place ? [spot.place.nameEn] : [spot.name],
          publishedAt: item.postedAt ?? spot.lastSeenAt,
          placeSlug: spot.place?.slug ?? null,
          placeName: spot.place?.nameEn ?? spot.name,
          placeNameTa: spot.place?.nameTa ?? null,
          minutes: null,
          date: item.postedAt ?? spot.lastSeenAt,
          order: order++,
        });
      }
    }

    return records.sort((a, b) => {
      if (sortBy === 'drive') {
        const am = a.minutes ?? Number.MAX_SAFE_INTEGER;
        const bm = b.minutes ?? Number.MAX_SAFE_INTEGER;
        if (am !== bm) return am - bm;
        return a.order - b.order;
      }
      const ad = a.date ?? '';
      const bd = b.date ?? '';
      if (ad !== bd) return bd.localeCompare(ad);
      return a.order - b.order;
    });
  }, [sortedPlaces, socialData, socialPlaceBySlug, sortBy]);

  const socialRecordCount = surveyRecords.filter((record) => record.kind === 'social').length;
  const recommendedPlaceCount = surveyRecords.filter(
    (record) => record.kind === 'recommendation',
  ).length;
  const hasSupplementalRecords = socialRecordCount > 0 || recommendedPlaceCount > 0;

  const effectiveFacets = useMemo(() => {
    if (activeFacets.length > 0) return activeFacets;
    return results?.intent.facets ?? [];
  }, [activeFacets, results]);

  const effectiveTownSlug = activeBaseTown || results?.intent.townHint || null;

  const mapCenter = useMemo<[number, number]>(() => {
    if (results?.searchCenter) {
      return [results.searchCenter.lon, results.searchCenter.lat];
    }
    const firstSocial = socialData?.places?.[0];
    if (firstSocial && firstSocial.lon && firstSocial.lat) {
      return [firstSocial.lon, firstSocial.lat];
    }
    const first = sortedPlaces[0];
    if (first && first.accessPoint.lon && first.accessPoint.lat) {
      return [first.accessPoint.lon, first.accessPoint.lat];
    }
    return [76.9558, 10.66];
  }, [results, socialData, sortedPlaces]);

  const mapZoomForSearch = searchRadiusM <= 5000 ? 12.2 : searchRadiusM <= 10000 ? 11.4 : searchRadiusM <= 15000 ? 10.9 : 10.3;

  const handlePinClick = (props: PlaceGeoJSONProperties) => {
    setSelectedSlug(props.slug);
    router.push(`/place/${props.slug}`);
  };

  const hasCautionPlaces = sortedPlaces.some((p) => p.accessStatus !== 'OPEN');

  // Empty ?q= -> S2 inline search entry surface
  if (!urlQuery.trim()) {
    const placeSuggestions = suggestions.filter((s) => s.type === 'place');
    const townSuggestions = suggestions.filter((s) => s.type === 'town');
    const facetSuggestions = suggestions.filter((s) => s.type === 'facet');

    return (
      <AppShell activeNav="search">
        <div className="max-w-[896px] mx-auto px-4 md:px-6 py-8">
          <div className="bg-white rounded-[16px] border border-[#e6e1d8] atlas-shadow-card p-6 md:p-10 min-h-[540px] flex flex-col justify-between">
            <div>
              <form
                onSubmit={(e) => {
                  e.preventDefault();
                  if (inputQuery.trim()) navigateWithParams({ q: inputQuery });
                }}
                className="flex items-start gap-4 pb-6 border-b border-[#e6e1d8]"
              >
                <Link
                  href="/map"
                  aria-label="Back to map"
                  className="size-[42px] rounded-[10px] flex items-center justify-center hover:bg-[#f2efe9] shrink-0 transition-colors"
                >
                  <img src="/assets/figma/v2/s2-imgContainer.svg" alt="" width={16} height={16} />
                </Link>
                <div className="flex-1 min-w-0">
                  <input
                    type="text"
                    autoFocus
                    enterKeyHint="search"
                    value={inputQuery}
                    onChange={(e) => setInputQuery(e.target.value)}
                    placeholder='Try "waterfall near Valparai"'
                    className="w-full bg-transparent border-none outline-none font-display font-semibold text-[22px] tracking-[-0.015em] text-[#181917] placeholder:text-[#7d8179]"
                  />
                  <p className="font-tamil text-[15px] text-[#525650] mt-1">
                    &ldquo;வால்பாறை அருகில் அருவி&rdquo; என்று முயற்சிக்கவும்
                  </p>
                </div>
                {inputQuery && (
                  <button
                    type="button"
                    onClick={() => {
                      setInputQuery('');
                      setSuggestions([]);
                    }}
                    aria-label="Clear search"
                    className="size-[42px] rounded-[10px] flex items-center justify-center hover:bg-[#f2efe9] cursor-pointer transition-colors"
                  >
                    <img src="/assets/figma/v2/s2-imgContainer1.svg" alt="" width={13} height={13} />
                  </button>
                )}
              </form>

              {!inputQuery.trim() ? (
                <div className="divide-y divide-[#e6e1d8]">
                  {recentSearches.length > 0 && (
                    <section className="py-6">
                      <div className="flex items-center justify-between mb-3 font-mono text-[11px] text-[#525650]">
                        <span>RECENT SEARCHES / சமீபத்திய தேடல்கள்</span>
                        <span>SEC.00</span>
                      </div>
                      {recentSearches.map((item) => (
                        <button
                          key={item}
                          type="button"
                          onClick={() => navigateWithParams({ q: item })}
                          className="w-full min-h-[44px] px-3 py-2 flex items-center justify-between hover:bg-[#f2efe9] rounded-[10px] cursor-pointer text-left transition-colors"
                        >
                          <span className="text-[15px] font-medium text-[#181917]">{item}</span>
                          <img src="/assets/figma/v2/s2-imgContainer2.svg" alt="" width={11} height={11} />
                        </button>
                      ))}
                    </section>
                  )}
                  <section className="py-6">
                    <div className="flex items-center justify-between mb-3 font-mono text-[11px] text-[#525650]">
                      <span>SUGGESTED QUERIES / தலைப்புகள்</span>
                      <span>SEC.01</span>
                    </div>
                    {[
                      { label: 'waterfalls near Valparai', sub: 'வால்பாறை அருகில் அருவி' },
                      { label: 'Siruvani', sub: 'சிறுவாணி அருவி' },
                      { label: 'sacred sites', sub: 'தெய்வீக இடங்கள்' },
                    ].map((ex) => (
                      <button
                        key={ex.label}
                        type="button"
                        onClick={() => navigateWithParams({ q: ex.label })}
                        className="w-full min-h-[44px] px-3 py-2 flex items-center justify-between hover:bg-[#f2efe9] rounded-[10px] cursor-pointer text-left transition-colors"
                      >
                        <div className="flex items-center gap-2 flex-wrap">
                          <span className="text-[15.5px] font-semibold text-[#181917]">
                            {ex.label}
                          </span>
                          <span className="font-mono text-[#cfc9bd]">/</span>
                          <span className="font-tamil text-[14px] text-[#525650]">{ex.sub}</span>
                        </div>
                        <img src="/assets/figma/v2/s2-imgContainer2.svg" alt="" width={11} height={11} />
                      </button>
                    ))}
                  </section>
                </div>
              ) : (
                <div className="divide-y divide-[#e6e1d8]">
                  {placeSuggestions.length > 0 && (
                    <section className="py-5">
                      <div className="flex items-center justify-between mb-2 font-mono text-[11px] text-[#525650]">
                        <span>PLACES / இடங்கள்</span>
                        <span>SEC.01</span>
                      </div>
                      {placeSuggestions.map((s, i) => (
                        <button
                          key={i}
                          type="button"
                          onClick={() => s.slug && router.push(`/place/${s.slug}`)}
                          className="w-full min-h-[44px] px-3 py-2 flex items-center justify-between hover:bg-[#f2efe9] rounded-[10px] cursor-pointer text-left transition-colors"
                        >
                          <span className="text-[15.5px] font-semibold text-[#181917]">
                            {s.label} <span className="text-[#525650] font-normal">/ {s.subLabel}</span>
                          </span>
                          <img src="/assets/figma/v2/s2-imgContainer2.svg" alt="" width={11} height={11} />
                        </button>
                      ))}
                    </section>
                  )}
                  {townSuggestions.length > 0 && (
                    <section className="py-5">
                      <div className="flex items-center justify-between mb-2 font-mono text-[11px] text-[#525650]">
                        <span>TOWNS / நகரங்கள்</span>
                        <span>SEC.02</span>
                      </div>
                      {townSuggestions.map((s, i) => (
                        <button
                          key={i}
                          type="button"
                          onClick={() => navigateWithParams({ q: s.label, town: s.slug })}
                          className="w-full min-h-[44px] px-3 py-2 flex items-center justify-between hover:bg-[#f2efe9] rounded-[10px] cursor-pointer text-left transition-colors"
                        >
                          <span className="text-[15.5px] font-semibold text-[#181917]">{s.label}</span>
                          <img src="/assets/figma/v2/s2-imgContainer2.svg" alt="" width={11} height={11} />
                        </button>
                      ))}
                    </section>
                  )}
                  {facetSuggestions.length > 0 && (
                    <section className="py-5">
                      <div className="flex items-center justify-between mb-2 font-mono text-[11px] text-[#525650]">
                        <span>TOPICS / தலைப்புகள்</span>
                        <span>SEC.03</span>
                      </div>
                      {facetSuggestions.map((s, i) => (
                        <button
                          key={i}
                          type="button"
                          onClick={() => navigateWithParams({ q: s.label })}
                          className="w-full min-h-[44px] px-3 py-2 flex items-center justify-between hover:bg-[#f2efe9] rounded-[10px] cursor-pointer text-left transition-colors"
                        >
                          <span className="text-[15.5px] font-semibold text-[#181917]">{s.label}</span>
                          <span className="font-mono text-[12px] text-[#525650]">{s.subLabel}</span>
                        </button>
                      ))}
                    </section>
                  )}
                  <div className="py-4">
                    <button
                      type="button"
                      onClick={() => navigateWithParams({ q: inputQuery })}
                      className="w-full min-h-[46px] px-4 py-2 bg-[#f2efe9] hover:bg-[#eae6de] rounded-[10px] flex items-center justify-between cursor-pointer transition-colors"
                    >
                      <span className="text-[14px] font-medium text-[#181917]">
                        {language === 'ta' ? `"${inputQuery}" தேடு` : `Search for "${inputQuery}"`}
                      </span>
                      <img src="/assets/figma/v2/s2-imgContainer2.svg" alt="" width={11} height={11} />
                    </button>
                  </div>
                </div>
              )}
            </div>

            <div className="pt-6 border-t border-[#e6e1d8] flex flex-wrap items-center justify-between gap-2 text-[12px] text-[#525650]">
              <div className="flex items-center gap-2">
                <img src="/assets/figma/v2/s2-imgContainer3.svg" alt="" width={15} height={13} />
                <span>Tamil or English. Both work. · தமிழ் அல்லது ஆங்கிலம். இரண்டும் வேலை செய்யும்.</span>
              </div>
              <span className="font-mono text-[10.5px]">QUERY PARSER ACTIVE</span>
            </div>
          </div>
        </div>
      </AppShell>
    );
  }

  // S7 Zero Results / Out of Region View. A catalog miss can still have live
  // Instagram/Facebook/YouTube finds, so only take over the page when there is
  // nothing left to show (or the request is genuinely outside the region).
  if (
    !isLoading &&
    results &&
    results.count === 0 &&
    results.zeroResult &&
    (results.zeroResult.reason === 'OUT_OF_REGION' || (!socialLoading && !hasSupplementalRecords))
  ) {
    const zr = results.zeroResult;
    return (
      <AppShell activeNav="search">
        {/* Recessed Utility Search Strip */}
        <div className="bg-[#f2efe9] border-b border-[#e6e1d8] py-4">
          <div className="atlas-container flex flex-wrap items-center justify-between gap-4">
            <div className="flex items-center gap-2">
              <span className="size-[8px] rounded-full bg-[#153e31]" />
              <span className="font-mono text-[11px] tracking-[0.06em] uppercase text-[#525650]">
                QUERY DISPATCH: 11.0168° N, 76.9558° E
              </span>
            </div>

            <form
              onSubmit={(e) => {
                e.preventDefault();
                if (inputQuery.trim()) navigateWithParams({ q: inputQuery });
              }}
              className="flex-1 max-w-[448px] bg-white border border-[#e6e1d8] rounded-[10px] px-3.5 py-2 flex items-center justify-between gap-2 atlas-shadow-sm"
            >
              <div className="flex items-center gap-2 flex-1 min-w-0">
                <img src="/assets/figma/v2/s7-imgContainer.svg" alt="" width={14} height={14} />
                <input
                  type="text"
                  value={inputQuery}
                  onChange={(e) => setInputQuery(e.target.value)}
                  className="w-full bg-transparent border-none outline-none font-mono text-[13.5px] text-[#181917]"
                />
              </div>
              <button
                type="button"
                onClick={() => navigateWithParams({ q: '' })}
                aria-label="Clear search"
                className="size-[22px] rounded-full bg-[#f2efe9] flex items-center justify-center cursor-pointer"
              >
                <img src="/assets/figma/v2/s7-imgContainer1.svg" alt="" width={8} height={8} />
              </button>
            </form>

            <span className="font-mono text-[11px] text-[#525650]">
              STATUS: {zr.reason === 'OUT_OF_REGION' ? 'OUT_OF_REGION' : 'RESOLVED_NEAREST'}
            </span>
          </div>
        </div>

        {/* Diagnostic Canvas */}
        <div className="max-w-[780px] mx-auto px-4 md:px-6 py-12 space-y-8">
          <div className="space-y-2">
            <div className="flex items-center gap-2">
              <span className="bg-[#eae6de] px-2 py-0.5 rounded-[6px] font-mono text-[10.5px] uppercase tracking-[0.04em] text-[#525650]">
                DIAGNOSTIC ENTRY
              </span>
              <span className="font-mono text-[11px] text-[#7d8179]">REF // INDX-ERR-00</span>
            </div>
            <h1 className="font-display text-[30px] md:text-[34px] font-semibold tracking-[-0.02em] text-[#181917]">
              {zr.message.en}
            </h1>
            <p className="font-tamil text-[16px] text-[#525650] leading-[28px]">
              {zr.message.ta}
            </p>
            <p className="text-[14.5px] text-[#41453f] pt-1">
              Wild Atlas records remain limited to Coimbatore district and its sourced 60 km perimeter.
              {zr.nearest.length > 0 && ' Nearest published sites:'}
            </p>
          </div>

          {/* 3 Nearest Cards */}
          {zr.nearest.length > 0 && (
            <div className="space-y-3.5">
              {zr.nearest.slice(0, 3).map((place) => {
                const distLabel =
                  place.distance?.kind === 'ROAD'
                    ? `${place.distance.fromTown} · ${place.distance.roadKm} km · ${formatDriveDuration(place.distance.driveMinutes)}`
                    : place.distance?.kind === 'CROW'
                      ? `${(place.distance.crowM / 1000).toFixed(1)} km (${language === 'ta' ? 'நேர் தூரம்' : 'straight-line'})`
                      : language === 'ta'
                        ? 'பயண நேரம் சரிபார்க்கப்படவில்லை'
                        : 'Drive time not verified';
                return (
                  <Link
                    key={place.slug}
                    href={`/place/${place.slug}`}
                    className="block bg-white rounded-[14px] border border-[#e6e1d8] p-5 hover:border-[#153e31] hover:-translate-y-[1px] hover:shadow-[0_8px_20px_-6px_rgba(21,62,49,0.12)] transition-all duration-200 atlas-ease no-underline atlas-shadow-sm"
                  >
                    <div className="flex flex-wrap items-start justify-between gap-4">
                      <div className="space-y-2">
                        <h2 className="font-display text-[19px] font-semibold text-[#181917]">
                          <span className="font-tamil">{place.name.ta}</span>
                          <span className="text-[#cfc9bd] mx-2">/</span>
                          <span>{place.name.en}</span>
                        </h2>
                        <div className="flex items-center gap-2 text-[12.5px] font-medium text-[#525650] tabular-nums">
                          <img src="/assets/figma/v2/s7-imgContainer2.svg" alt="" width={13} height={13} />
                          <span>{distLabel}</span>
                        </div>
                        <div className="flex flex-wrap items-center gap-2 pt-1">
                          {place.facets.map((f) => (
                            <FacetBadge key={f} facet={f} lang={language} />
                          ))}
                          {place.lastVerifiedAt && (
                            <span className="font-mono text-[11px] text-[#7d8179] ml-1 tabular-nums">
                              SOURCE REVIEW: {place.lastVerifiedAt}
                            </span>
                          )}
                        </div>
                      </div>

                      <div className="flex flex-col items-end gap-1.5">
                        <AccessBadge status={place.accessStatus} lang={language} />
                        {place.accessStatus !== 'RESTRICTED' && (
                          <span className="font-mono text-[11px] text-[#7d8179] tabular-nums">
                            {place.accessPoint.lat.toFixed(4)}° N, {place.accessPoint.lon.toFixed(4)}° E
                          </span>
                        )}
                      </div>
                    </div>
                  </Link>
                );
              })}
            </div>
          )}

          {/* Expand Investigation Perimeter */}
          <div className="bg-[#e1ede7]/65 border border-[#b9d6c8] rounded-[16px] p-6 space-y-4">
            <div className="flex items-start gap-3">
              <img src="/assets/figma/v2/s7-imgMargin.svg" alt="" width={15} height={17} className="mt-0.5" />
              <div>
                <h2 className="font-display text-[17px] font-semibold text-[#181917]">
                  Expand Investigation Perimeter
                </h2>
                <p className="text-[13.5px] text-[#41453f] mt-1">
                  The current survey may restrict results by reach time or filters. Broaden the
                  perimeter to search across the full Coimbatore region.
                </p>
              </div>
            </div>

            <div className="flex flex-wrap items-center gap-4 pt-1">
              <button
                type="button"
                onClick={() => {
                  setActiveWithinMinutes(90);
                  navigateWithParams({ within: 90 });
                }}
                className="bg-[#153e31] hover:bg-[#0e2c22] text-[#faf8f4] px-5 py-3 rounded-[10px] font-semibold text-[12.5px] cursor-pointer flex items-center gap-2 transition-colors atlas-shadow-sm"
              >
                <span>Widen to 90 min</span>
                <span>/</span>
                <span className="font-tamil">90 நிமிடங்களாக விரிவுபடுத்து</span>
              </button>

              <button
                type="button"
                onClick={() => {
                  setActiveBaseTown(null);
                  setActiveFacets([]);
                  setActiveWithinMinutes(90);
                  navigateWithParams({ town: null, facets: [], within: 90 });
                }}
                className="text-[12.5px] font-semibold text-[#153e31] underline underline-offset-4 cursor-pointer flex items-center gap-2"
              >
                <span>Search the whole region</span>
                <span>/</span>
                <span className="font-tamil">முழு பகுதியிலும் தேடு</span>
              </button>
            </div>
          </div>
        </div>
      </AppShell>
    );
  }

  // S3 Search Results Split View
  return (
    <AppShell activeNav="search">
      <div className="atlas-container py-6 space-y-6">
        {/* Query Header & Intent Bar */}
        <div className="bg-[#f2efe9]/90 rounded-[14px] border border-[#e6e1d8] p-5 md:p-6 atlas-shadow-sm space-y-3.5">
          <div className="flex flex-wrap items-center justify-between gap-4">
            <form
              onSubmit={(e) => {
                e.preventDefault();
                if (inputQuery.trim()) navigateWithParams({ q: inputQuery });
              }}
              className="bg-white rounded-[10px] border border-[#e6e1d8] focus-within:border-[#153e31] px-3.5 py-2 flex items-center gap-2.5 atlas-shadow-sm min-w-[260px] flex-1 max-w-[460px] transition-colors"
            >
              <img src="/assets/figma/v2/s3-imgContainer.svg" alt="" width={14} height={14} />
              <input
                type="text"
                value={inputQuery}
                onChange={(e) => setInputQuery(e.target.value)}
                className="flex-1 bg-transparent border-none outline-none text-[13.5px] text-[#181917]"
              />
              <button
                type="button"
                onClick={() => navigateWithParams({ q: '' })}
                aria-label="Clear search input"
                className="p-1 hover:bg-[#f2efe9] rounded-[6px] cursor-pointer"
              >
                <img src="/assets/figma/v2/s3-imgContainer1.svg" alt="" width={10} height={10} />
              </button>
            </form>

            <div className="flex flex-wrap items-center gap-2">
              <div className="flex items-center bg-white rounded-[8px] p-0.5 border border-[#e6e1d8]">
                {([5000, 10000, 15000, 25000] as const).map((r) => (
                  <button
                    key={r}
                    type="button"
                    onClick={() => navigateWithParams({ radiusM: r })}
                    className={`px-2 py-1 rounded-[6px] font-mono text-[10px] font-semibold uppercase cursor-pointer transition-colors ${
                      searchRadiusM === r
                        ? 'bg-[#153e31] text-[#faf8f4]'
                        : 'text-[#525650] hover:text-[#181917]'
                    }`}
                  >
                    {r / 1000} km
                  </button>
                ))}
              </div>
              <Link
                href={`/map?focusLat=${mapCenter[1].toFixed(5)}&focusLon=${mapCenter[0].toFixed(5)}&focusName=${encodeURIComponent(results?.searchCenter?.name || urlQuery)}&radiusM=${searchRadiusM}`}
                className="px-2.5 py-1.5 rounded-[8px] bg-[#153e31] hover:bg-[#0e2c22] text-[#faf8f4] font-mono text-[10px] font-semibold uppercase no-underline transition-colors"
              >
                Open on Live Map ↗
              </Link>
              <span className="size-[8px] rounded-full bg-[#153e31]" />
              <span className="font-mono text-[10.5px] font-semibold tracking-[0.06em] uppercase text-[#525650]">
                {results?.searchCenter
                  ? `${results.searchCenter.name.toUpperCase()} · ${searchRadiusM / 1000}KM`
                  : effectiveTownSlug
                    ? `${effectiveTownSlug.toUpperCase()} QUADRANT`
                    : 'COIMBATORE 60KM QUADRANT'}
              </span>
            </div>
          </div>

          {/* Active Filter Chips */}
          <div className="flex flex-wrap items-center gap-2 pt-1">
            <span className="text-[11px] font-semibold uppercase tracking-[0.04em] text-[#525650] mr-1">
              ACTIVE FILTERS:
            </span>

            {effectiveFacets.map((facet) => (
              <button
                key={facet}
                type="button"
                onClick={() => {
                  const next = effectiveFacets.filter((f) => f !== facet);
                  setActiveFacets(next);
                  navigateWithParams({ facets: next });
                }}
                className="bg-[#e1ede7] border border-[#b9d6c8] text-[#153e31] px-3 py-1 rounded-full text-[12px] font-semibold flex items-center gap-1.5 cursor-pointer transition-colors"
              >
                <span className={language === 'ta' ? 'font-tamil' : ''}>
                  {language === 'ta' ? FACET_META[facet].ta : FACET_META[facet].en}
                </span>
                <img src="/assets/figma/v2/s3-imgContainer2.svg" alt="" width={8} height={8} />
              </button>
            ))}

            {effectiveTownSlug && (
              <button
                type="button"
                onClick={() => {
                  setActiveBaseTown(null);
                  navigateWithParams({ town: null });
                }}
                className="bg-[#e1ede7] border border-[#b9d6c8] text-[#153e31] px-3 py-1 rounded-full text-[12px] font-semibold flex items-center gap-1.5 cursor-pointer transition-colors"
              >
                <span className="capitalize">{effectiveTownSlug}</span>
                <img src="/assets/figma/v2/s3-imgContainer2.svg" alt="" width={8} height={8} />
              </button>
            )}

            {effectiveTownSlug && (
              <button
                type="button"
                onClick={() => setIsFilterOpen(true)}
                className="bg-[#e1ede7] border border-[#b9d6c8] text-[#153e31] px-3 py-1 rounded-full text-[12px] font-semibold flex items-center gap-1.5 cursor-pointer transition-colors"
              >
                <span>&lt; {activeWithinMinutes} min drive</span>
              </button>
            )}

            <button
              type="button"
              onClick={() => setIsFilterOpen(true)}
              className="px-3 py-1 rounded-full bg-white border border-[#e6e1d8] hover:border-[#153e31]/40 text-[11.5px] font-semibold text-[#181917] cursor-pointer transition-colors"
            >
              + Filters
            </button>

            {(effectiveFacets.length > 0 || effectiveTownSlug) && (
              <button
                type="button"
                onClick={() => {
                  setActiveBaseTown(null);
                  setActiveFacets([]);
                  setActiveWithinMinutes(60);
                  navigateWithParams({ town: null, facets: [], within: 60 });
                }}
                className="ml-2 text-[11px] font-semibold uppercase tracking-[0.06em] text-[#525650] hover:text-[#153e31] underline cursor-pointer"
              >
                RESET ALL
              </button>
            )}
          </div>

          {/* Results Count Line */}
          <div
            aria-live="polite"
            className="pt-1 flex flex-wrap items-baseline gap-3"
          >
            <h1 className="font-display text-[22px] font-semibold tracking-[-0.015em] text-[#181917] tabular-nums">
              {isLoading
                ? language === 'ta'
                  ? 'தேடுகிறது…'
                  : 'Searching…'
                : `${surveyRecords.length} ${surveyRecords.length === 1 ? 'survey record' : 'survey records'} ‘${urlQuery}’`}
            </h1>
            {!isLoading && (
              <span className="font-mono text-[10.5px] uppercase tracking-[0.04em] text-[#525650]">
                {sortedPlaces.length + recommendedPlaceCount} PLACE RECORDS · {socialRecordCount} SOCIAL FINDS
              </span>
            )}
            {!isLoading && (
              <span className="font-tamil text-[14px] text-[#525650]">
                “{urlQuery}”க்கு {surveyRecords.length} ஆய்வுப் பதிவுகள்
              </span>
            )}
          </div>
        </div>

        {apiError && (
          <div className="p-4 rounded-[10px] bg-[#fbe9e5] border border-[#f2c6bc] flex items-center justify-between gap-4 text-[13px] text-[#8e2c1b]">
            <span>Something went wrong. {apiError}</span>
            <button
              type="button"
              onClick={executeSearch}
              className="px-3 py-1.5 rounded-[8px] bg-[#8e2c1b] text-white font-mono text-[11px] uppercase cursor-pointer"
            >
              Retry
            </button>
          </div>
        )}

        {/* Split View: Left 7 cols Results + Right 5 cols Topographic Cartogram */}
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 items-start">
          {/* Left Column */}
          <div className="lg:col-span-7 space-y-4">
            <details className="bg-white border border-[#e6e1d8] rounded-[12px] atlas-shadow-sm overflow-hidden">
              <summary className="list-none cursor-pointer px-4 py-2.5 flex flex-wrap items-center justify-between gap-2 hover:bg-[#faf8f4] transition-colors">
                <span className="flex items-center gap-2 font-mono text-[10.5px] font-semibold uppercase tracking-[0.04em] text-[#181917]">
                  <span
                    className={`size-[7px] rounded-full ${
                      socialLoading ? 'bg-[#b58a2b] animate-pulse' : 'bg-[#153e31]'
                    }`}
                  />
                  {socialLoading ? 'Sweeping social platforms…' : 'Live social sweep'}
                </span>
                <span className="flex flex-wrap items-center gap-1.5 font-mono text-[9.5px] uppercase text-[#525650]">
                  {socialData ? (
                    <>
                      <span>IG {socialData.providers.instagram}</span>
                      <span className="text-[#cfc9bd]">·</span>
                      <span>FB {socialData.providers.facebook}</span>
                      <span className="text-[#cfc9bd]">·</span>
                      <span>YT {socialData.providers.youtube}</span>
                      <span className="text-[#cfc9bd]">/</span>
                    </>
                  ) : null}
                  <span className="text-[#153e31] font-semibold">scan a URL +</span>
                </span>
              </summary>

              <div className="px-4 pb-4 pt-3 border-t border-[#e6e1d8] space-y-2.5">
                <form
                  onSubmit={(e) => {
                    e.preventDefault();
                    void loadSocialRecommendations({
                      query: inputQuery || undefined,
                      instagramUrl: instagramUrlInput || undefined,
                    });
                  }}
                  className="flex flex-wrap items-center gap-2"
                >
                  <input
                    type="url"
                    value={instagramUrlInput}
                    onChange={(e) => setInstagramUrlInput(e.target.value)}
                    placeholder="Paste an Instagram reel/post URL (https://www.instagram.com/reel/...)"
                    className="flex-1 min-w-[220px] h-[40px] px-3 rounded-[9px] border border-[#cfc9bd] bg-[#faf8f4] text-[12.5px] text-[#181917] placeholder:text-[#7d8179] focus:outline-none focus:border-[#153e31] focus:bg-white transition-colors"
                  />
                  <button
                    type="submit"
                    disabled={socialLoading}
                    className="h-[40px] px-3.5 rounded-[9px] bg-[#153e31] hover:bg-[#0e2c22] disabled:opacity-60 text-[#faf8f4] text-[11.5px] font-semibold cursor-pointer transition-colors"
                  >
                    {socialLoading ? 'Analyzing…' : 'Scan URL'}
                  </button>
                  <button
                    type="button"
                    disabled={socialLoading}
                    onClick={handleUseNearestSocial}
                    className="h-[40px] px-3 rounded-[9px] bg-white border border-[#153e31] text-[#153e31] hover:bg-[#e1ede7]/60 disabled:opacity-60 text-[11.5px] font-semibold cursor-pointer transition-colors"
                  >
                    Nearest to Me
                  </button>
                </form>

                {socialData?.analyzedInstagramUrl && (
                  <div className="p-3 rounded-[9px] bg-[#f2efe9] border border-[#e6e1d8] text-[12.5px] space-y-0.5">
                    <p className="font-mono text-[10px] font-semibold uppercase text-[#153e31]">
                      EXTRACTED FROM INSTAGRAM URL
                    </p>
                    <p className="font-semibold text-[#181917]">
                      {socialData.analyzedInstagramUrl.title}
                    </p>
                    {socialData.analyzedInstagramUrl.mentionedLocations.length > 0 && (
                      <p className="text-[11.5px] text-[#41453f]">
                        Matched locations:{' '}
                        {socialData.analyzedInstagramUrl.mentionedLocations.join(', ')}
                      </p>
                    )}
                  </div>
                )}
              </div>
            </details>

            <div className="bg-[#eae6de] px-4 py-2 rounded-[10px] border border-[#e6e1d8] flex flex-wrap items-center justify-between gap-2">
              <span className="font-mono text-[10.5px] uppercase tracking-[0.04em] text-[#525650]">
                SORT SURVEY RECORDS:
              </span>
              <div className="flex items-center gap-1.5">
                <button
                  type="button"
                  onClick={() => setSortBy('drive')}
                  className={`px-3 py-1.5 rounded-[8px] font-mono text-[10.5px] font-semibold uppercase cursor-pointer transition-all duration-200 ${
                    sortBy === 'drive'
                      ? 'bg-[#153e31] text-[#faf8f4] atlas-shadow-sm'
                      : 'bg-white text-[#525650] hover:text-[#181917]'
                  }`}
                >
                  {language === 'ta' ? 'பயண நேரம்' : 'DRIVE TIME'}
                </button>
                <button
                  type="button"
                  onClick={() => setSortBy('verified')}
                  className={`px-3 py-1.5 rounded-[8px] font-mono text-[10.5px] font-semibold uppercase cursor-pointer transition-all duration-200 ${
                    sortBy === 'verified'
                      ? 'bg-[#153e31] text-[#faf8f4] atlas-shadow-sm'
                      : 'bg-white text-[#525650] hover:text-[#181917]'
                  }`}
                >
                  {language === 'ta' ? 'சமீபத்தில் மதிப்பாய்வு' : 'RECENTLY REVIEWED'}
                </button>
              </div>
            </div>

            {isLoading && (
              <div className="space-y-3">
                {[1, 2, 3].map((i) => (
                  <div
                    key={i}
                    className="bg-white rounded-[14px] border border-[#e6e1d8] p-5 animate-pulse flex gap-4"
                  >
                    <div className="size-[96px] rounded-[10px] bg-[#eae6de] shrink-0" />
                    <div className="flex-1 space-y-2.5">
                      <div className="h-5 bg-[#eae6de] rounded w-2/3" />
                      <div className="h-4 bg-[#f2efe9] rounded w-1/3" />
                      <div className="h-4 bg-[#f2efe9] rounded w-full" />
                    </div>
                  </div>
                ))}
              </div>
            )}

            {!isLoading && socialLoading && surveyRecords.length === 0 && (
              <div className="bg-white rounded-[14px] border border-[#e6e1d8] p-5 flex gap-4 atlas-shadow-sm">
                <div className="size-[96px] rounded-[10px] bg-[#eae6de] shrink-0 animate-pulse" />
                <div className="flex-1 min-w-0 space-y-2">
                  <div className="h-4 bg-[#eae6de] rounded w-3/5 animate-pulse" />
                  <div className="h-3 bg-[#f2efe9] rounded w-4/5 animate-pulse" />
                  <p className="font-mono text-[10px] uppercase tracking-[0.05em] text-[#7d8179] pt-1">
                    Sweeping Instagram · Facebook · YouTube
                  </p>
                </div>
              </div>
            )}

            {!isLoading &&
              surveyRecords.map((record) => {
                if (record.kind === 'social') {
                  const meta = SOCIAL_PLATFORM_META[record.platform];
                  const posted = formatSocialDate(record.publishedAt);
                  return (
                    <div
                      key={record.key}
                      className="group block bg-white rounded-[14px] border border-[#e6e1d8] hover:border-[#cfc9bd] hover:-translate-y-[1px] hover:shadow-[0_8px_22px_-6px_rgba(21,62,49,0.10)] p-5 transition-all duration-200 atlas-ease atlas-shadow-sm"
                    >
                      <div className="flex gap-4">
                        <div className="relative size-[96px] rounded-[10px] bg-[#eae6de] border border-[#e6e1d8] overflow-hidden shrink-0 flex items-center justify-center">
                          <PlaceThumbnail
                            src={record.thumbnailUrl}
                            name={record.title}
                            alt={record.title}
                            className="w-full h-full object-cover transition-transform duration-300 atlas-ease group-hover:scale-[1.05]"
                          />
                        </div>

                        <div className="flex-1 min-w-0">
                          <div className="flex items-start justify-between gap-2">
                            <span
                              className={`inline-flex items-center gap-1.5 px-2 py-0.5 rounded-full border font-mono text-[9.5px] font-semibold uppercase tracking-[0.04em] ${meta.badge}`}
                            >
                              {meta.label} ↗
                            </span>
                            <span className="font-mono text-[10px] uppercase text-[#7d8179] tabular-nums shrink-0">
                              {posted ?? 'LIVE FIND'}
                            </span>
                          </div>

                          <a
                            href={record.url}
                            target="_blank"
                            rel="noopener noreferrer"
                            className="block mt-1.5 no-underline"
                          >
                            <h2 className="text-[17.5px] font-semibold text-[#181917] leading-[1.3] line-clamp-2 hover:underline">
                              {record.title}
                            </h2>
                          </a>

                          {record.caption && record.caption !== record.title && (
                            <p className="mt-1.5 text-[12.5px] leading-[1.5] text-[#41453f] line-clamp-2">
                              {record.caption}
                            </p>
                          )}

                          <div className="mt-2.5 flex flex-wrap items-center gap-1.5">
                            {record.locations.slice(0, 3).map((location) => (
                              <span
                                key={location}
                                className="px-2 py-0.5 rounded-[6px] bg-[#f2efe9] border border-[#e6e1d8] font-mono text-[9.5px] uppercase text-[#525650]"
                              >
                                {location}
                              </span>
                            ))}
                          </div>

                          {record.placeSlug && record.placeName && (
                            <a
                              href={`/place/${record.placeSlug}`}
                              className="mt-2 inline-flex items-center gap-1.5 rounded-[6px] border border-[#b9d6c8] bg-[#e1ede7] px-2 py-1 font-mono text-[9.5px] font-semibold uppercase tracking-[0.04em] text-[#153e31] no-underline hover:bg-[#d5e6dd]"
                            >
                              {language === 'ta' ? 'இடம்' : 'Filed under'} ·{' '}
                              {language === 'ta'
                                ? record.placeNameTa ?? record.placeName
                                : record.placeName}
                            </a>
                          )}

                          <div className="mt-3 pt-2.5 border-t border-[#e6e1d8] flex flex-wrap items-center justify-between gap-2 font-mono text-[10.5px]">
                            <span className="text-[#7d8179]">
                              {record.author ? `@${record.author}` : meta.label}
                            </span>
                            <a
                              href={record.url}
                              target="_blank"
                              rel="noopener noreferrer"
                              className="text-[#153e31] font-semibold uppercase hover:underline no-underline"
                            >
                              OPEN ON {meta.label} ↗
                            </a>
                          </div>
                        </div>
                      </div>
                    </div>
                  );
                }

                if (record.kind === 'recommendation') {
                  const place = record.place;
                  return (
                    <div
                      key={record.key}
                      className="bg-white rounded-[14px] border border-[#e6e1d8] p-5 atlas-shadow-sm"
                    >
                      <div className="flex gap-4">
                        <div className="relative size-[96px] rounded-[10px] bg-[#eae6de] border border-[#e6e1d8] overflow-hidden shrink-0 flex items-center justify-center">
                          <PlaceThumbnail
                            src={place.photos[0] ?? place.wikipedia?.thumbnailUrl}
                            slug={place.slug}
                            name={place.name}
                            lat={place.lat}
                            lon={place.lon}
                            alt={language === 'ta' ? place.nameTa : place.name}
                            className="w-full h-full object-cover"
                          />
                        </div>

                        <div className="flex-1 min-w-0">
                          <div className="flex items-start justify-between gap-2">
                            <div className="min-w-0">
                              <div className="flex flex-wrap items-center gap-1.5">
                                <span className="px-2 py-0.5 rounded-full bg-[#e1ede7] border border-[#b9d6c8] text-[#153e31] font-mono text-[9.5px] font-semibold uppercase">
                                  {place.source === 'GEOAPIFY'
                                    ? 'GEOAPIFY'
                                    : place.source === 'WEB_TOURISM'
                                    ? 'WEB DISCOVERY'
                                    : 'SOURCED DOSSIER'}
                                </span>
                                {place.distanceM !== null && (
                                  <span className="font-mono text-[10.5px] text-[#153e31] tabular-nums">
                                    {(place.distanceM / 1000).toFixed(1)} km away
                                  </span>
                                )}
                                {place.rating !== null && (
                                  <span className="font-mono text-[10.5px] text-[#7d8179] tabular-nums">
                                    ★ {place.rating.toFixed(1)}
                                    {place.reviewCount ? ` (${place.reviewCount})` : ''}
                                  </span>
                                )}
                              </div>
                              <h2 className={`mt-1 text-[18.5px] font-semibold text-[#181917] leading-[1.3] ${language === 'ta' ? 'font-tamil' : 'font-display'}`}>
                                {language === 'ta' ? place.nameTa : place.name}{' '}
                                <span className={`text-[14.5px] font-normal text-[#525650] ${language === 'ta' ? 'font-sans' : 'font-tamil'}`}>
                                  {language === 'ta' ? place.name : place.nameTa}
                                </span>
                              </h2>
                            </div>
                          </div>

                          <p className="mt-2.5 text-[13.5px] leading-[1.55] text-[#41453f] line-clamp-2">
                            {place.summary}
                          </p>

                          <div className="mt-3 pt-2.5 border-t border-[#e6e1d8] flex flex-wrap items-center justify-between gap-2">
                            <div className="flex flex-wrap items-center gap-1.5">
                              {place.matchedSignals.slice(0, 3).map((signal) => (
                                <a
                                  key={`${signal.platform}:${signal.url}`}
                                  href={signal.url}
                                  target="_blank"
                                  rel="noopener noreferrer"
                                  className="font-mono text-[9.5px] px-2 py-0.5 rounded-[6px] bg-white border border-[#e6e1d8] text-[#153e31] hover:underline no-underline"
                                >
                                  {signal.platform} ↗
                                </a>
                              ))}
                              {place.wikipedia && (
                                <a
                                  href={place.wikipedia.pageUrl}
                                  target="_blank"
                                  rel="noopener noreferrer"
                                  className="font-mono text-[9.5px] px-2 py-0.5 rounded-[6px] bg-white border border-[#e6e1d8] text-[#153e31] hover:underline no-underline"
                                >
                                  WIKI ↗
                                </a>
                              )}
                            </div>
                            <div className="flex items-center gap-3 font-mono text-[10.5px]">
                              {place.dossierUrl && (
                                <Link
                                  href={place.dossierUrl}
                                  className="text-[#153e31] font-semibold uppercase hover:underline no-underline"
                                >
                                  OPEN DOSSIER →
                                </Link>
                              )}
                              <a
                                href={place.directionsUrl}
                                target="_blank"
                                rel="noopener noreferrer"
                                className="text-[#181917] font-semibold uppercase hover:underline no-underline"
                              >
                                DIRECTIONS ↗
                              </a>
                            </div>
                          </div>
                        </div>
                      </div>
                    </div>
                  );
                }

                const place = record.place;
                const isVerified = place.verificationStatus === 'VERIFIED';
                const isEstimate = place.distance?.kind === 'ROAD' && place.distance.engine === 'seed-haversine-v1';
                const distLine =
                  place.distance?.kind === 'ROAD'
                    ? `${place.distance.fromTown} · ${isEstimate ? 'est. ' : ''}${place.distance.roadKm} km · ${formatDriveDuration(place.distance.driveMinutes)}`
                    : place.distance?.kind === 'CROW'
                      ? `${(place.distance.crowM / 1000).toFixed(1)} km · ${language === 'ta' ? 'நேர் தூரம்' : 'Straight-line distance'}`
                      : language === 'ta'
                        ? 'பயண நேரம் சரிபார்க்கப்படவில்லை'
                        : 'Drive time not verified';

                return (
                  <div key={record.key} className="space-y-1.5">
                    <Link
                      href={`/place/${place.slug}`}
                      onMouseEnter={() => setSelectedSlug(place.slug)}
                      className="group block bg-white rounded-[14px] border border-[#e6e1d8] hover:border-[#cfc9bd] hover:-translate-y-[1px] hover:shadow-[0_8px_22px_-6px_rgba(21,62,49,0.10)] p-5 transition-all duration-200 atlas-ease no-underline atlas-shadow-sm"
                    >
                      <div className="flex gap-4">
                        <div className="relative size-[96px] rounded-[10px] bg-[#eae6de] border border-[#e6e1d8] overflow-hidden shrink-0 flex items-center justify-center">
                          <PlaceThumbnail
                            src={place.thumbnailUrl}
                            slug={place.slug}
                            name={place.name.en}
                            lat={place.accessPoint.lat}
                            lon={place.accessPoint.lon}
                            facets={place.facets}
                            alt={place.name[language] || place.name.en}
                            className="w-full h-full object-cover transition-transform duration-300 atlas-ease group-hover:scale-[1.05]"
                          />
                        </div>

                        <div className="flex-1 min-w-0">
                          <div className="flex items-start justify-between gap-2">
                            <div className="min-w-0">
                              <h2 className={`text-[18.5px] font-semibold text-[#181917] leading-[1.3] ${language === 'ta' ? 'font-tamil' : 'font-display'}`}>
                                {language === 'ta' ? place.name.ta : place.name.en}{' '}
                                <span className={`text-[14.5px] font-normal text-[#525650] ${language === 'ta' ? 'font-sans' : 'font-tamil'}`}>
                                  {language === 'ta' ? place.name.en : place.name.ta}
                                </span>
                              </h2>
                              <div className="mt-1 flex items-center gap-1.5 text-[12.5px] font-medium tabular-nums">
                                <img src="/assets/figma/v2/s3-imgContainer3.svg" alt="" width={11} height={10} />
                                <span className={isEstimate ? 'text-[#8e2c1b]' : 'text-[#525650]'}>
                                  {distLine}
                                </span>
                                {isEstimate && (
                                  <span className="text-[10px] text-[#8e2c1b] font-medium px-1.5 py-0.5 rounded bg-[#fbe9e5] border border-[#f2c6bc]">
                                    ESTIMATE
                                  </span>
                                )}
                              </div>
                            </div>
                            <AccessBadge status={place.accessStatus} lang={language} />
                          </div>

                          <p className="mt-2.5 text-[13.5px] leading-[1.55] text-[#41453f] line-clamp-2">
                            {place.summary[language] || place.summary.en}
                          </p>

                          <div className="mt-3 pt-2.5 border-t border-[#e6e1d8] flex flex-wrap items-center justify-between gap-2">
                            <div className="flex flex-wrap items-center gap-1.5">
                              {place.facets.slice(0, 3).map((facet) => (
                                <FacetBadge key={facet} facet={facet} lang={language} />
                              ))}
                            </div>
                            <div className="flex items-center gap-1 text-[11.5px] tabular-nums">
                              {isVerified ? (
                                <>
                                  <img src="/assets/figma/v2/s3-imgContainer4.svg" alt="" width={11} height={11} />
                                  <span className="text-[#1d7a4c]">
                                    Sourced {place.lastVerifiedAt}
                                  </span>
                                </>
                              ) : (
                                <>
                                  <svg className="w-3.5 h-3.5 text-[#8e2c1b]" fill="none" stroke="currentColor" viewBox="0 0 20 20">
                                    <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={1.6} d="M10 18a8 8 0 100-16 8 8 0 000 16zM8.707 7.293a1 1 0 00-1.414 1.414L8.586 10l-1.293 1.293a1 1 0 101.414 1.414L10 11.414l1.293 1.293a1 1 0 001.414-1.414L11.414 10l1.293-1.293a1 1 0 00-1.414-1.414L10 8.586 8.707 7.293z" />
                                  </svg>
                                  <span className="text-[#8e2c1b]">
                                    {place.verificationStatus === 'PARTIAL' ? 'Partly sourced' : 'Unverified lead'}
                                  </span>
                                </>
                              )}
                            </div>
                          </div>
                        </div>
                      </div>
                    </Link>

                    {record.signals.length > 0 && (
                      <div className="flex flex-wrap items-center gap-1.5 px-1">
                        <span className="font-mono text-[9.5px] uppercase tracking-[0.05em] text-[#7d8179]">
                          Seen on
                        </span>
                        {record.signals.slice(0, 6).map((signal) => (
                          <a
                            key={`${signal.platform}:${signal.url}`}
                            href={signal.url}
                            target="_blank"
                            rel="noopener noreferrer"
                            title={signal.title}
                            className="font-mono text-[9.5px] px-2 py-0.5 rounded-[6px] bg-white border border-[#e6e1d8] text-[#153e31] hover:border-[#153e31] hover:underline no-underline transition-colors"
                          >
                            {signal.platform} ↗
                          </a>
                        ))}
                      </div>
                    )}
                  </div>
                );
              })}

            {!isLoading && hasCautionPlaces && (
              <div className="bg-[#e1ede7]/70 border border-[#b9d6c8] rounded-[14px] p-4.5 flex items-start gap-3">
                <img src="/assets/figma/v2/s3-imgMargin.svg" alt="" width={18} height={15} className="mt-0.5 shrink-0" />
                <div className="text-[13px] text-[#181917]">
                  <p className="font-semibold mb-1">
                    {language === 'ta'
                      ? 'அணுகல் எச்சரிக்கை · Access Protocol'
                      : 'Field Access Caution · அணுகல் எச்சரிக்கை'}
                  </p>
                  <p className="text-[#41453f] leading-[1.55]">
                    {language === 'ta'
                      ? 'பருவகால அல்லது அனுமதி தேவைப்படும் இடங்களுக்கு செல்வதற்கு முன் முழு ஆவணத்தில் நேரத்தையும் சோதனைச்சாவடி விதிகளையும் சரிபார்க்கவும்.'
                      : 'Some matched records carry seasonal, permit, or restricted access conditions. Open the full dossier to review forest checkpost windows before travel.'}
                  </p>
                </div>
              </div>
            )}
          </div>

          {/* Right Column: Topographic Cartogram */}
          <div className="lg:col-span-5 bg-white rounded-[14px] border border-[#e6e1d8] overflow-hidden atlas-shadow-card lg:sticky lg:top-[84px]">
            <div className="px-4 py-3 bg-[#f2efe9] border-b border-[#e6e1d8] flex items-center justify-between font-mono text-[10.5px] text-[#525650]">
              <div className="flex items-center gap-2 font-semibold text-[#181917]">
                <img src="/assets/figma/v2/s3-imgContainer5.svg" alt="" width={14} height={14} />
                <span>TOPOGRAPHIC CARTOGRAM</span>
              </div>
              <span>DATUM: WGS84</span>
            </div>

            <div className="h-[380px] relative">
              <MapCanvas
                initialCenter={mapCenter}
                initialZoom={results?.searchCenter ? mapZoomForSearch : 10}
                places={sortedPlaces}
                socialPlaces={socialData?.places ?? []}
                userLocation={
                  results?.searchCenter
                    ? { lat: results.searchCenter.lat, lon: results.searchCenter.lon }
                    : null
                }
                nearbyRadiusM={results?.searchCenter ? results.searchCenter.radiusM : null}
                selectedSlug={selectedSlug}
                onPlaceClick={handlePinClick}
              />
            </div>

            <div className="p-4 bg-[#f2efe9] border-t border-[#e6e1d8] grid grid-cols-2 gap-3 font-mono text-[11px] text-[#525650] tabular-nums">
              <div>
                <p className="text-[#181917] font-semibold">
                  {mapCenter[1].toFixed(4)}° N, {mapCenter[0].toFixed(4)}° E
                </p>
                <p>
                  {sortedPlaces.length} ACTIVE PINS
                  {socialRecordCount > 0 ? ` · ${socialRecordCount} SOCIAL` : ''}
                </p>
              </div>
              <div className="text-right">
                <p className="text-[#181917] font-semibold">
                  {results?.searchCenter
                    ? `${results.searchCenter.name.toUpperCase()} (${results.searchCenter.radiusM / 1000}KM)`
                    : effectiveTownSlug
                      ? effectiveTownSlug.toUpperCase()
                      : 'COIMBATORE 60KM'}
                </p>
                <p>ACCESS POINTS ONLY</p>
              </div>
            </div>
          </div>
        </div>
      </div>

      <FilterModal
        isOpen={isFilterOpen}
        onClose={() => setIsFilterOpen(false)}
        onApply={(next) => {
          setActiveBaseTown(next.baseTown);
          setActiveWithinMinutes(next.withinMinutes);
          setActiveFacets(next.facets);
          navigateWithParams({
            town: next.baseTown,
            within: next.withinMinutes,
            facets: next.facets,
          });
        }}
        baseTowns={towns}
        activeBaseTown={activeBaseTown}
        activeWithinMinutes={activeWithinMinutes}
        activeFacets={activeFacets}
        language={language}
        initialCount={sortedPlaces.length}
      />
    </AppShell>
  );
}

export default function SearchPage() {
  return (
    <Suspense fallback={<div className="min-h-screen bg-[#faf8f4]" />}>
      <SearchPageContent />
    </Suspense>
  );
}
