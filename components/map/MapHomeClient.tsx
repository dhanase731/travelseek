'use client';

import { Fragment, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import Link from 'next/link';
import { useRouter, useSearchParams } from 'next/navigation';
import { AppShell } from '@/components/layout/AppShell';
import { MapCanvas, type MapAlertPin, type SocialMediaPin } from '@/components/map/MapCanvas';
import { SocialMediaPreviewCard } from '@/components/map/SocialMediaPreviewCard';
import { SpotProbePanel } from '@/components/map/SpotProbePanel';
import { SearchOverlay } from '@/components/search/SearchOverlay';
import { FilterModal } from '@/components/filters/FilterModal';
import { PreviewCard } from '@/components/place/PreviewCard';
import { PlaceThumbnail } from '@/components/place/PlaceThumbnail';
import { LocationExplainer } from '@/components/location/LocationExplainerModal';
import { AccessBadge, FacetBadge } from '@/components/ui/Badges';
import { api, ApiError } from '@/lib/api-client';
import { PlaceSocialMediaPanel } from '@/components/place/PlaceSocialMediaPanel';
import { FACETS, FACET_META } from '@/lib/taxonomy';
import {
  useAppStore,
  type Facet,
  type LocationUpdateResponse,
  type MediaSpotDTO,
  type NearbyResponse,
  type PlaceCard,
  type PlaceSocialMediaDto,
  type SocialRecommendedPlaceDto,
  type SocialRecommendResponse,
  type TownCard,
  type UnverifiedDiscoverySpot,
} from '@/lib/store';
import type { GeoJSONGeometry, PlaceGeoJSONProperties } from '@/lib/types';

const metersBetween = (lat1: number, lon1: number, lat2: number, lon2: number): number => {
  const toRad = (deg: number) => (deg * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1);
  const dLon = toRad(lon2 - lon1);
  const sinLat = Math.sin(dLat / 2);
  const sinLon = Math.sin(dLon / 2);
  const h = sinLat * sinLat + Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * sinLon * sinLon;
  return 2 * 6_371_008.8 * Math.asin(Math.min(1, Math.sqrt(h)));
};

const normalizeSocialLabel = (value: string): string =>
  value
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();

/** Labels that point at the whole city, not a specific spot. */
const GENERIC_AREA_LABELS = new Set(['coimbatore', 'kovai', 'tamil nadu', 'india']);

const hashString = (value: string): number => {
  let hash = 2166136261;
  for (let index = 0; index < value.length; index += 1) {
    hash ^= value.charCodeAt(index);
    hash = Math.imul(hash, 16777619);
  }
  return hash >>> 0;
};

/** Small deterministic offset so posts sharing a label do not stack. */
const offsetPoint = (
  lat: number,
  lon: number,
  key: string,
  distanceM: number,
): { lat: number; lon: number } => {
  const angle = ((hashString(key) % 360) * Math.PI) / 180;
  const latDelta = (Math.cos(angle) * distanceM) / 111_320;
  const lonDelta =
    (Math.sin(angle) * distanceM) /
    (111_320 * Math.max(0.2, Math.cos((lat * Math.PI) / 180)));
  return { lat: lat + latDelta, lon: lon + lonDelta };
};

const NEARBY_RADII = [5000, 10000, 15000, 25000] as const;
type NearbyRadius = (typeof NEARBY_RADII)[number];

const isNearbyRadius = (value: number): value is NearbyRadius =>
  (NEARBY_RADII as readonly number[]).includes(value);

/** Keeps the selected radius comfortably inside the viewport. */
const zoomForRadius = (radiusM: number): number => {
  if (radiusM <= 5000) return 12.4;
  if (radiusM <= 10000) return 11.7;
  if (radiusM <= 15000) return 11.2;
  return 10.7;
};

export function MapHomeClient() {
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
    liveLocationEnabled,
    setLiveLocationEnabled,
    liveUserLocation,
    setLiveUserLocation,
  } = useAppStore();

  const [places, setPlaces] = useState<PlaceCard[]>([]);
  const [unverifiedSpots, setUnverifiedSpots] = useState<UnverifiedDiscoverySpot[]>([]);
  const [selectedUnverifiedName, setSelectedUnverifiedName] = useState<string | null>(null);
  const [socialPlaces, setSocialPlaces] = useState<SocialRecommendedPlaceDto[]>([]);
  const [socialMediaResponse, setSocialMediaResponse] = useState<SocialRecommendResponse | null>(null);
  const [socialMediaPins, setSocialMediaPins] = useState<SocialMediaPin[]>([]);
  const [selectedMediaPin, setSelectedMediaPin] = useState<SocialMediaPin | null>(null);
  const [towns, setTowns] = useState<TownCard[]>([]);
  const [hull, setHull] = useState<GeoJSONGeometry | null>(null);
  const [isLoading, setIsLoading] = useState(true);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [outOfRegionMsg, setOutOfRegionMsg] = useState<string | null>(null);

  const [selectedPlace, setSelectedPlace] = useState<PlaceCard | null>(null);
  const [probeTarget, setProbeTarget] = useState<{
    lat: number;
    lon: number;
    name?: string | null;
  } | null>(null);
  const [selectedSocialSpot, setSelectedSocialSpot] = useState<{
    id: string;
    slug: string;
    name: string;
    lat: number;
    lon: number;
    media: PlaceSocialMediaDto[];
    discoveredSpots: MediaSpotDTO[];
  } | null>(null);
  const [isSocialSpotLoading, setIsSocialSpotLoading] = useState(false);
  const [socialSpotError, setSocialSpotError] = useState<string | null>(null);
  const [isSearchOpen, setIsSearchOpen] = useState(false);
  const [isFilterOpen, setIsFilterOpen] = useState(false);
  const [isLocationModalOpen, setIsLocationModalOpen] = useState(false);
  const [mapMode, setMapMode] = useState<'survey' | 'contour'>('survey');
  const [mapCenter, setMapCenter] = useState<[number, number]>(() =>
    liveUserLocation ? [liveUserLocation.lon, liveUserLocation.lat] : [76.9558, 10.66],
  );
  const [mapZoom, setMapZoom] = useState<number>(() => (liveUserLocation ? 12.4 : 9.5));
  const [nearbyActive, setNearbyActive] = useState(Boolean(liveUserLocation));
  const [nearbyRadiusM, setNearbyRadiusM] = useState<NearbyRadius>(5000);
  const [userPosition, setUserPosition] = useState<{ lat: number; lon: number } | null>(
    liveUserLocation ? { lat: liveUserLocation.lat, lon: liveUserLocation.lon } : null,
  );
  const [isNearbyLoading, setIsNearbyLoading] = useState(false);
  const [liveUpdatedAt, setLiveUpdatedAt] = useState<string | null>(null);
  const [liveTelegramNote, setLiveTelegramNote] = useState<string | null>(null);
  const [resolvedThumbnails, setResolvedThumbnails] = useState<Record<string, string>>({});
  const attemptedThumbsRef = useRef<Set<string>>(new Set());
  const [mapAlerts, setMapAlerts] = useState<MapAlertPin[]>([]);

  const watchIdRef = useRef<number | null>(null);
  const sessionIdRef = useRef<string | null>(null);
  const lastSentRef = useRef<{ lat: number; lon: number; ts: number } | null>(null);
  const digestSentRef = useRef(false);
  const emaPosRef = useRef<{ lat: number; lon: number } | null>(
    liveUserLocation ? { lat: liveUserLocation.lat, lon: liveUserLocation.lon } : null,
  );
  const hiddenTimeoutRef = useRef<number | null>(null);
  const userPositionRef = useRef<{ lat: number; lon: number } | null>(
    liveUserLocation ? { lat: liveUserLocation.lat, lon: liveUserLocation.lon } : null,
  );
  const nearbyRadiusRef = useRef<NearbyRadius>(5000);
  const socialGeocodeCacheRef = useRef(new Map<string, { lat: number; lon: number } | null>());
  // ~1 km precision is plenty for a 5–25 km alert radius and avoids a request
  // on every GPS jitter.
  const alertAnchor = userPosition
    ? `${userPosition.lat.toFixed(2)}:${userPosition.lon.toFixed(2)}`
    : 'regional';

  // Keep a small alert layer on the map. It follows the current position when
  // one exists and otherwise falls back to the regional feed.
  useEffect(() => {
    let cancelled = false;
    api
      .alerts({
        lat: userPosition?.lat ?? null,
        lon: userPosition?.lon ?? null,
        radiusM: nearbyRadiusM,
        lang: language,
      })
      .then((response) => {
        if (cancelled) return;
        setMapAlerts(
          response.alerts.map((alert) => ({
            id: alert.id,
            severity: alert.severity,
            headline: alert.headline[language] || alert.headline.en || alert.headline.ta,
            lat: alert.lat,
            lon: alert.lon,
          })),
        );
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
    // liveUpdatedAt refreshes the layer when a new live position is applied.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [language, nearbyRadiusM, liveUpdatedAt, alertAnchor]);

  // Handle Meta / Instagram OAuth redirect on deployed root URL (https://urimaiguide-ten.vercel.app/)
  useEffect(() => {
    const code = searchParams.get('code');
    const state = searchParams.get('state');
    if (!code) return;

    api
      .exchangeInstagramOAuthCode(code, state ?? undefined)
      .then((res) => {
        setLiveTelegramNote(
          res.ok
            ? `Instagram Graph API connected${res.instagramUsername ? ` (@${res.instagramUsername})` : ''}.`
            : res.message ?? 'Meta OAuth code received.',
        );
      })
      .catch(() => {})
      .finally(() => {
        router.replace('/', { scroll: false });
      });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Hydrate URL query parameters once on mount
  useEffect(() => {
    const urlTown = searchParams.get('town');
    const urlWithin = searchParams.get('within');
    const urlFacets = searchParams.get('facets');
    const focusLatRaw = searchParams.get('focusLat');
    const focusLonRaw = searchParams.get('focusLon');
    const focusQuery = searchParams.get('q');
    const focusRadiusRaw = Number(searchParams.get('radiusM'));
    const validRadius: NearbyRadius = isNearbyRadius(focusRadiusRaw) ? focusRadiusRaw : 5000;

    if (urlTown !== null) setActiveBaseTown(urlTown || null);
    if (urlWithin) {
      const parsed = Number(urlWithin);
      if ([30, 60, 90, 120].includes(parsed)) setActiveWithinMinutes(parsed);
    }
    if (urlFacets) {
      const valid = urlFacets
        .split(',')
        .filter((f): f is Facet => (FACETS as readonly string[]).includes(f));
      setActiveFacets(valid);
    }

    const focusLat = focusLatRaw !== null ? Number(focusLatRaw) : NaN;
    const focusLon = focusLonRaw !== null ? Number(focusLonRaw) : NaN;
    if (Number.isFinite(focusLat) && Number.isFinite(focusLon)) {
      const targetPos = { lat: focusLat, lon: focusLon };
      setUserPosition(targetPos);
      setLiveUserLocation(targetPos);
      userPositionRef.current = targetPos;
      setNearbyRadiusM(validRadius);
      nearbyRadiusRef.current = validRadius;
      setNearbyActive(true);
      setMapCenter([focusLon, focusLat]);
      setMapZoom(zoomForRadius(validRadius));
    } else if (focusQuery?.trim()) {
      api
        .search({ q: focusQuery.trim(), radiusM: validRadius, lang: language })
        .then((res) => {
          if (res.searchCenter) {
            const targetPos = { lat: res.searchCenter.lat, lon: res.searchCenter.lon };
            setUserPosition(targetPos);
            setLiveUserLocation(targetPos);
            userPositionRef.current = targetPos;
            setNearbyRadiusM(validRadius);
            nearbyRadiusRef.current = validRadius;
            setNearbyActive(true);
            setMapCenter([res.searchCenter.lon, res.searchCenter.lat]);
            setMapZoom(zoomForRadius(validRadius));
          }
          setPlaces(res.places);
          setUnverifiedSpots(res.unverifiedSpots ?? []);
          setIsLoading(false);
        })
        .catch(() => {});
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // CMD+K / Ctrl+K opens S2 Search Overlay; Escape dismisses active media/preview
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        setIsSearchOpen(true);
      } else if (e.key === 'Escape' && !isSearchOpen && !isFilterOpen && !isLocationModalOpen) {
        setSelectedPlace(null);
        setSelectedSocialSpot(null);
        setSelectedMediaPin(null);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [isSearchOpen, isFilterOpen, isLocationModalOpen]);

  // Load eligible base towns
  useEffect(() => {
    api
      .towns(true)
      .then((res) => setTowns(res.towns))
      .catch(() => {
        // Keep empty list silently if offline
      });
  }, []);

  // Load places / reach whenever filters change. Once a position is known the
  // list stays in nearby mode so facet changes re-scan the active radius.
  const loadPlaces = useCallback(async () => {
    setIsLoading(true);
    setErrorMsg(null);
    setOutOfRegionMsg(null);

    const origin = userPositionRef.current;
    if (origin) {
      try {
        const nearby = await api.nearby({
          lat: origin.lat,
          lon: origin.lon,
          radiusM: nearbyRadiusRef.current,
          facets: activeFacets.length > 0 ? activeFacets : undefined,
          lang: language,
        });
        if (!nearby.inRegion) {
          setOutOfRegionMsg(
            language === 'ta'
              ? 'கோயம்புத்தூர் 60 கி.மீ எல்லைக்கு வெளியே — உங்கள் அருகிலுள்ள இடங்கள் காட்டப்படுகின்றன.'
              : 'Outside Coimbatore 60 km survey area — showing your live position & nearest landmarks.',
          );
        } else {
          setOutOfRegionMsg(null);
        }
        setPlaces(nearby.places);
        setUnverifiedSpots(nearby.unverifiedSpots ?? []);
        setHull(nearby.hull);
        setNearbyActive(true);
      } catch (err) {
        setErrorMsg(
          err instanceof Error ? err.message : 'Unable to scan the nearby radius right now.',
        );
      } finally {
        setIsLoading(false);
      }
      return;
    }

    setNearbyActive(false);

    try {
      if (activeBaseTown) {
        try {
          const reachRes = await api.reach(
            activeBaseTown,
            activeWithinMinutes,
            activeFacets.length > 0 ? activeFacets : undefined,
          );
          setPlaces(reachRes.places);
          setHull(reachRes.hull);
        } catch (err) {
          if (err instanceof ApiError && err.message === 'MATRIX_UNAVAILABLE') {
            const fallback = await api.places({
              facets: activeFacets.length > 0 ? activeFacets : undefined,
              limit: 200,
            });
            setPlaces(fallback.places);
            setHull(null);
          } else {
            throw err;
          }
        }
      } else {
        const res = await api.places({
          facets: activeFacets.length > 0 ? activeFacets : undefined,
          limit: 200,
        });
        setPlaces(res.places);
        setHull(null);
      }
    } catch (err) {
      setErrorMsg(
        err instanceof Error ? err.message : 'Unable to load published dossiers right now.',
      );
    } finally {
      setIsLoading(false);
    }
  }, [activeBaseTown, activeWithinMinutes, activeFacets, language]);

  useEffect(() => {
    loadPlaces();
  }, [loadPlaces]);

  // Fetch social media recommendations for the current map view
  useEffect(() => {
    let cancelled = false;

    const fetchSocialPlaces = async () => {
      try {
        const params: {
          query?: string;
          lat?: number;
          lon?: number;
          radiusM?: NearbyRadius;
          facets?: Facet[];
        } = {};

        // Use user location if available, otherwise use map center (strict 5 km default)
        if (liveUserLocation) {
          params.lat = liveUserLocation.lat;
          params.lon = liveUserLocation.lon;
          params.radiusM = nearbyRadiusM || 5000;
        } else if (mapCenter) {
          params.lat = mapCenter[1];
          params.lon = mapCenter[0];
          params.radiusM = 5000;
        }

        // Include active facets if any
        if (activeFacets.length > 0) {
          params.facets = activeFacets;
        }

        const response = await api.socialRecommend(params);
        if (!cancelled) {
          setSocialPlaces(response.places || []);
          setSocialMediaResponse(response);
        }
      } catch (err) {
        // Silent fail - social places are optional
        if (!cancelled) {
          setSocialPlaces([]);
        }
      }
    };

    fetchSocialPlaces();

    return () => {
      cancelled = true;
    };
  }, [liveUserLocation, mapCenter, nearbyRadiusM, activeFacets]);

  // Convert social media items (YouTube, Instagram, Facebook) into map pins.
  // Coordinates from the social response's matched places win; geocoding is a
  // cache-backed second pass; a deterministic area offset keeps ungeocoded
  // posts visible so Instagram/Facebook links stay reachable from the map.
  useEffect(() => {
    if (!socialMediaResponse) {
      setSocialMediaPins([]);
      return;
    }

    let cancelled = false;
    const centerLat = liveUserLocation?.lat ?? mapCenter?.[1] ?? 11.0168;
    const centerLon = liveUserLocation?.lon ?? mapCenter?.[0] ?? 76.9558;
    const radius = nearbyRadiusM ?? 5000;
    const geocodeCache = socialGeocodeCacheRef.current;
    const coordinateUses = new Map<string, number>();

    const knownPlaceCoords = new Map<string, { lat: number; lon: number }>();
    for (const place of socialMediaResponse.places ?? []) {
      const coords = { lat: place.lat, lon: place.lon };
      if (!Number.isFinite(coords.lat) || !Number.isFinite(coords.lon)) continue;
      for (const label of [place.name, place.nameTa, place.slug]) {
        const key = normalizeSocialLabel(label);
        if (key) knownPlaceCoords.set(key, coords);
      }
    }

    const geocodeLocation = async (label: string): Promise<{ lat: number; lon: number } | null> => {
      const normalized = normalizeSocialLabel(label);
      if (!normalized) return null;
      if (geocodeCache.has(normalized)) return geocodeCache.get(normalized) ?? null;

      const known = knownPlaceCoords.get(normalized);
      if (known) {
        geocodeCache.set(normalized, known);
        return known;
      }

      try {
        const latDelta = radius / 111_320;
        const lonDelta =
          radius / (111_320 * Math.max(0.2, Math.cos((centerLat * Math.PI) / 180)));
        const searchParams = new URLSearchParams({
          q: `${label}, India`,
          format: 'jsonv2',
          limit: '3',
          addressdetails: '1',
          countrycodes: 'in',
          lat: String(centerLat),
          lon: String(centerLon),
          radiusM: String(radius),
          viewbox: `${(centerLon - lonDelta).toFixed(4)},${(centerLat + latDelta).toFixed(4)},${(centerLon + lonDelta).toFixed(4)},${(centerLat - latDelta).toFixed(4)}`,
          bounded: '1',
        });
        const res = await fetch(`/api/geocode?${searchParams.toString()}`, {
          signal: AbortSignal.timeout(15_000),
        });
        if (!res.ok) {
          geocodeCache.set(normalized, null);
          return null;
        }
        const { results } = (await res.json()) as {
          results?: Array<{ lat?: unknown; lon?: unknown }>;
        };
        const best = results?.[0];
        const coords = best ? { lat: Number(best.lat), lon: Number(best.lon) } : null;
        if (
          !coords ||
          !Number.isFinite(coords.lat) ||
          !Number.isFinite(coords.lon) ||
          metersBetween(centerLat, centerLon, coords.lat, coords.lon) > radius * 1.3
        ) {
          geocodeCache.set(normalized, null);
          return null;
        }
        geocodeCache.set(normalized, coords);
        return coords;
      } catch {
        geocodeCache.set(normalized, null);
        return null;
      }
    };

    const pinCoords = (
      coords: { lat: number; lon: number },
      id: string,
      label: string,
    ): { lat: number; lon: number } => {
      const coordinateKey = `${coords.lat.toFixed(4)},${coords.lon.toFixed(4)}`;
      const uses = coordinateUses.get(coordinateKey) ?? 0;
      coordinateUses.set(coordinateKey, uses + 1);
      if (uses === 0) return coords;
      const generic = GENERIC_AREA_LABELS.has(normalizeSocialLabel(label));
      return offsetPoint(coords.lat, coords.lon, id, generic ? 320 + uses * 160 : 110 + uses * 80);
    };

    const resolvePin = async (
      locations: string[],
      id: string,
    ): Promise<{ coords: { lat: number; lon: number }; locationName: string }> => {
      const unique = Array.from(
        new Set(locations.map((location) => location.trim()).filter(Boolean)),
      );
      const ordered = [...unique].sort((a, b) => {
        const aGeneric = GENERIC_AREA_LABELS.has(normalizeSocialLabel(a)) ? 1 : 0;
        const bGeneric = GENERIC_AREA_LABELS.has(normalizeSocialLabel(b)) ? 1 : 0;
        return aGeneric - bGeneric;
      });

      for (const label of ordered.slice(0, 3)) {
        const coords = await geocodeLocation(label);
        if (coords) {
          return { coords: pinCoords(coords, id, label), locationName: label };
        }
      }

      // Never drop a social find entirely: show it inside the searched area
      // so the Instagram/Facebook post is still reachable from the map.
      return {
        coords: offsetPoint(centerLat, centerLon, id, 250 + (hashString(id) % 900)),
        locationName: ordered[0] ?? 'Nearby social post',
      };
    };

    const processItems = async () => {
      const pins: typeof socialMediaPins = [];

      // Process YouTube items
      for (const yt of socialMediaResponse.youtube.slice(0, 8)) {
        const pin = await resolvePin(yt.mentionedLocations, `yt-${yt.videoId}`);
        if (cancelled) return;
        pins.push({
          id: `yt-${yt.videoId}-${pin.locationName}`,
          type: 'youtube',
          title: yt.title,
          url: yt.url,
          thumbnailUrl: yt.thumbnailUrl,
          lat: pin.coords.lat,
          lon: pin.coords.lon,
          locationName: pin.locationName,
          channelTitle: yt.channelTitle,
        });
      }

      // Process Instagram items
      for (const ig of socialMediaResponse.instagram.slice(0, 8)) {
        const pin = await resolvePin(ig.mentionedLocations, `ig-${ig.shortcode}`);
        if (cancelled) return;
        pins.push({
          id: `ig-${ig.shortcode}-${pin.locationName}`,
          type: 'instagram',
          title: ig.title,
          url: ig.url,
          thumbnailUrl: ig.thumbnailUrl
            ? `/api/media/thumbnail?url=${encodeURIComponent(ig.thumbnailUrl)}`
            : undefined,
          lat: pin.coords.lat,
          lon: pin.coords.lon,
          locationName: pin.locationName,
        });
      }

      // Process Facebook items
      for (const fb of socialMediaResponse.facebook.slice(0, 8)) {
        const pin = await resolvePin(fb.mentionedLocations, `fb-${fb.id}`);
        if (cancelled) return;
        pins.push({
          id: `fb-${fb.id}-${pin.locationName}`,
          type: 'facebook',
          title: fb.title,
          url: fb.url,
          thumbnailUrl: fb.thumbnailUrl
            ? `/api/media/thumbnail?url=${encodeURIComponent(fb.thumbnailUrl)}`
            : undefined,
          lat: pin.coords.lat,
          lon: pin.coords.lon,
          locationName: pin.locationName,
          channelTitle: fb.authorHandle ?? undefined,
        });
      }

      // Process stored/DB-backed media spots strictly inside active radius
      for (const spot of socialMediaResponse.mediaSpots ?? []) {
        if (!Number.isFinite(spot.lat) || !Number.isFinite(spot.lon)) continue;
        if (metersBetween(centerLat, centerLon, spot.lat, spot.lon) > radius) {
          continue;
        }
        // Only show spots with tourism content
        const tourismMedia = spot.media.filter((item) => item.platform !== 'TIKTOK');
        if (tourismMedia.length === 0) continue;

        for (const item of tourismMedia.slice(0, 3)) {
          const platform = item.platform.toLowerCase() as 'youtube' | 'instagram' | 'facebook';
          pins.push({
            id: `stored-${spot.slug}-${item.id}`,
            type: platform,
            title: item.title || item.caption?.slice(0, 100) || spot.name,
            url: item.url,
            thumbnailUrl:
              item.thumbnailUrl && platform !== 'youtube'
                ? `/api/media/thumbnail?url=${encodeURIComponent(item.thumbnailUrl)}`
                : item.thumbnailUrl ?? undefined,
            lat: spot.lat,
            lon: spot.lon,
            locationName: spot.name,
            channelTitle: item.authorHandle ?? undefined,
          });
        }
      }

      if (!cancelled) {
        setSocialMediaPins(pins);
      }
    };

    void processItems();

    return () => {
      cancelled = true;
    };
  }, [socialMediaResponse, liveUserLocation, mapCenter, nearbyRadiusM]);

  // Load social spot media and discover nearby tourist spots with social content
  const loadSocialSpotMedia = useCallback(
    async (spotId: string, center: { lat: number; lon: number }) => {
      setIsSocialSpotLoading(true);
      setSocialSpotError(null);
      setSelectedSocialSpot(null);

      try {
        // 1. Fetch the specific social spot's media
        const spotRes = await fetch(
          `/api/media/spots/${encodeURIComponent(spotId)}?lat=${center.lat}&lon=${center.lon}`,
        );
        if (!spotRes.ok) throw new Error('Failed to load spot media');
        const spotData = await spotRes.json();
        const spot = spotData.spot;

        // 2. Deep discovery: find nearby tourist spots with social media content
        // Use the spot's location as center, search in a 10km radius
        const discoverRes = await fetch(
          `/api/media/discover?lat=${spot.lat}&lon=${spot.lon}&radiusM=10000&platforms=instagram,facebook,youtube`,
        );
        let discoveredSpots: MediaSpotDTO[] = [];
        if (discoverRes.ok) {
          const discoverData = await discoverRes.json();
          discoveredSpots = discoverData.spots ?? [];
        }

        // 3. Filter out the current spot from discovered spots
        const otherSpots = discoveredSpots.filter((s) => s.id !== spot.id);

        // 4. Sort current spot's media by engagement, fallback to timestamp
        const sortedMedia = [...(spot.media ?? [])].sort((a, b) => {
          const engA = a.engagement?.views ?? a.engagement?.likes ?? 0;
          const engB = b.engagement?.views ?? b.engagement?.likes ?? 0;
          if (engA !== engB) return engB - engA;
          // Fallback to timestamp (newest first)
          const dateA = a.postedAt ? new Date(a.postedAt).getTime() : 0;
          const dateB = b.postedAt ? new Date(b.postedAt).getTime() : 0;
          return dateB - dateA;
        });

        setSelectedSocialSpot({
          id: spot.id,
          slug: spot.slug,
          name: spot.name,
          lat: spot.lat,
          lon: spot.lon,
          media: sortedMedia,
          discoveredSpots: otherSpots,
        });
      } catch (err) {
        setSocialSpotError(err instanceof Error ? err.message : 'Failed to load social spot');
      } finally {
        setIsSocialSpotLoading(false);
      }
    },
    [],
  );

  // Normalize social recommendations into the same card shape as verified
  // places so the list, map pin selection and keyboard handlers stay uniform.
  const visibleSocialPlaces = useMemo(() => {
    const verified = new Set(places.map((place) => place.slug));
    return socialPlaces.filter((place) => {
      if (verified.has(place.slug)) return false;
      if (nearbyActive && userPosition) {
        return metersBetween(userPosition.lat, userPosition.lon, place.lat, place.lon) <= nearbyRadiusM;
      }
      return true;
    });
  }, [places, socialPlaces, nearbyActive, userPosition, nearbyRadiusM]);

  const socialCards = useMemo<PlaceCard[]>(
    () =>
      visibleSocialPlaces.map((place) => ({
        slug: place.slug,
        name: { en: place.name, ta: place.nameTa },
        summary: { en: place.summary, ta: place.summary },
        facets: [],
        // Social recommendations are not access-audited. The list renders a
        // SOCIAL chip instead of an access badge for these cards.
        accessStatus: 'OPEN',
        accessPoint: { lon: place.lon, lat: place.lat },
        accessPointLabel: { en: '', ta: '' },
        lastVerifiedAt: '',
        thumbnailUrl: place.photos[0] ?? place.wikipedia?.thumbnailUrl ?? null,
        photos: place.photos.length > 0 ? place.photos : (place.wikipedia?.thumbnailUrl ? [place.wikipedia.thumbnailUrl] : []),
        distance:
          place.distanceM !== null
            ? { kind: 'CROW' as const, crowM: Math.max(0, Math.round(place.distanceM)) }
            : null,
        verificationStatus:
          place.source === 'CATALOG'
            ? 'VERIFIED'
            : place.source === 'GEOAPIFY'
            ? 'PARTIAL'
            : 'PARTIAL',
        sourceLinks: place.matchedSignals.slice(0, 4).map((s) => ({
          platform: s.platform,
          title: s.title,
          url: s.url,
        })),
      })),
    [visibleSocialPlaces],
  );

  const socialSlugs = useMemo(
    () => new Set(visibleSocialPlaces.map((place) => place.slug)),
    [visibleSocialPlaces],
  );

  const rawListPlaces = useMemo(() => [...places, ...socialCards], [places, socialCards]);

  // Batch-resolve missing thumbnails online in parallel whenever places or nearby spots load
  useEffect(() => {
    const missing = rawListPlaces
      .filter((item) => !item.thumbnailUrl && !resolvedThumbnails[item.slug] && !attemptedThumbsRef.current.has(item.slug))
      .slice(0, 24);
    if (missing.length === 0) return;

    for (const item of missing) attemptedThumbsRef.current.add(item.slug);
    let cancelled = false;

    fetch('/api/places/images', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        places: missing.map((item) => ({
          key: item.slug,
          slug: item.slug,
          name: item.name.en,
          lat: item.accessPoint.lat,
          lon: item.accessPoint.lon,
          facets: item.facets,
        })),
      }),
    })
      .then((res) => (res.ok ? res.json() : null))
      .then((data: { images?: Record<string, string | null> } | null) => {
        if (cancelled || !data?.images) return;
        const updates: Record<string, string> = {};
        for (const [key, url] of Object.entries(data.images)) {
          if (typeof url === 'string' && url.length > 0) updates[key] = url;
        }
        if (Object.keys(updates).length > 0) {
          setResolvedThumbnails((prev) => ({ ...prev, ...updates }));
        }
      })
      .catch(() => {
        // PlaceThumbnail still falls back individually via /api/places/image?raw=1
      });

    return () => {
      cancelled = true;
    };
  }, [rawListPlaces, resolvedThumbnails]);

  const listPlaces = useMemo(
    () =>
      rawListPlaces
        .filter((item) => {
          if (!nearbyActive || !userPosition) return true;
          return (
            metersBetween(
              userPosition.lat,
              userPosition.lon,
              item.accessPoint.lat,
              item.accessPoint.lon,
            ) <= nearbyRadiusM
          );
        })
        .map((item) =>
          item.thumbnailUrl || !resolvedThumbnails[item.slug]
            ? item
            : { ...item, thumbnailUrl: resolvedThumbnails[item.slug] },
        ),
    [rawListPlaces, resolvedThumbnails, nearbyActive, userPosition, nearbyRadiusM],
  );

  // Handle ?place=slug deep link
  useEffect(() => {
    const placeSlug = searchParams.get('place');
    if (!placeSlug || places.length === 0) return;
    const match = places.find((p) => p.slug === placeSlug);
    if (match) {
      setSelectedPlace(match);
      setMapCenter([match.accessPoint.lon, match.accessPoint.lat]);
      setMapZoom(11.5);
    }
  }, [searchParams, places]);

  const handleMapProbe = useCallback(
    (point: { lat: number; lon: number }, name?: string | null) => {
      setSelectedPlace(null);
      setSelectedSocialSpot(null);
      setSelectedMediaPin(null);
      setProbeTarget({ lat: point.lat, lon: point.lon, name: name ?? null });
    },
    [],
  );

  const handlePinClick = useCallback(
    (properties: PlaceGeoJSONProperties) => {
      setProbeTarget(null);
      // A social media pin opens a media-only preview card for that exact
      // video/reel/short; no place details or other posts appear in it.
      if (properties.mediaUrl) {
        const pin = socialMediaPins.find((p) => p.id === properties.slug);
        if (pin) {
          setSelectedPlace(null);
          setSelectedSocialSpot(null);
          setSelectedMediaPin((current) => (current?.id === pin.id ? null : pin));
          setMapCenter([pin.lon, pin.lat]);
          setMapZoom((zoom) => Math.max(zoom, 11.5));
          return;
        }
        // Last-resort fallback if the pin is no longer in the pin set.
        window.open(properties.mediaUrl, '_blank', 'noopener,noreferrer');
        return;
      }
      setSelectedMediaPin(null);
      const verifiedMatch = places.find((p) => p.slug === properties.slug);
      if (verifiedMatch) {
        setSelectedSocialSpot(null);
        setSelectedPlace(verifiedMatch);
        return;
      }
      const socialCardMatch = socialCards.find((p) => p.slug === properties.slug);
      if (socialCardMatch) {
        const socialPlace = socialPlaces.find((p) => p.slug === properties.slug);
        if (socialPlace) {
          loadSocialSpotMedia(socialPlace.slug, { lat: socialPlace.lat, lon: socialPlace.lon });
        }
        setSelectedPlace(socialCardMatch);
        return;
      }
      const coords = properties.accessPoint ?? [76.9558, 10.66];
      setSelectedSocialSpot(null);
      setSelectedPlace({
        slug: properties.slug,
        name: { en: properties.nameEn, ta: properties.nameTa },
        summary: { en: '', ta: '' },
        facets: properties.facets ?? [],
        accessStatus: properties.accessStatus,
        accessPoint: { lon: coords[0], lat: coords[1] },
        accessPointLabel: { en: '', ta: '' },
        lastVerifiedAt: properties.lastVerifiedAt ?? '',
        thumbnailUrl: properties.thumbnailUrl ?? null,
        distance: null,
      });
    },
    [places, socialCards, socialPlaces, socialMediaPins, loadSocialSpotMedia],
  );

  const handleApplyFilters = (next: {
    baseTown: string | null;
    withinMinutes: number;
    facets: Facet[];
  }) => {
    setActiveBaseTown(next.baseTown);
    setActiveWithinMinutes(next.withinMinutes);
    setActiveFacets(next.facets);

    // A base-town change is an explicit search: send the linked Telegram chat a
    // concise digest with the nearby spots and their social video links.
    if (next.baseTown && next.baseTown !== activeBaseTown) {
      api.telegramDigest({ town: next.baseTown }).catch(() => {});
    }

    const params = new URLSearchParams();
    if (next.baseTown) params.set('town', next.baseTown);
    if (next.withinMinutes !== 60) params.set('within', String(next.withinMinutes));
    if (next.facets.length) params.set('facets', next.facets.join(','));
    const qs = params.toString();
    router.replace(qs ? `/map?${qs}` : '/map', { scroll: false });
  };

  const handleAlertClick = useCallback(
    (alert: MapAlertPin) => {
      router.push(`/alerts?lat=${alert.lat}&lon=${alert.lon}`);
    },
    [router],
  );

  const handleLocationSuccess = (
    nearby: NearbyResponse,
    origin?: { lat: number; lon: number },
  ) => {
    setIsLocationModalOpen(false);
    if (origin) {
      setUserPosition(origin);
      setLiveUserLocation(origin);
      userPositionRef.current = origin;
    }

    const radius = isNearbyRadius(nearby.meta.radiusM)
      ? nearby.meta.radiusM
      : nearbyRadiusRef.current;
    setNearbyRadiusM(radius);
    nearbyRadiusRef.current = radius;

    if (origin) {
      api
        .telegramDigest({ lat: origin.lat, lon: origin.lon, radiusM: radius })
        .catch(() => {});
    }

    if (!nearby.inRegion) {
      setOutOfRegionMsg(
        language === 'ta'
          ? 'கோயம்புத்தூர் 60 கி.மீ எல்லைக்கு வெளியே — உங்கள் அருகிலுள்ள இடங்கள் காட்டப்படுகின்றன.'
          : 'Outside Coimbatore 60 km survey area — showing your live position & nearest landmarks.',
      );
    } else {
      setOutOfRegionMsg(null);
    }

    setPlaces(nearby.places);
    setUnverifiedSpots(nearby.unverifiedSpots ?? []);
    setHull(nearby.hull);
    setNearbyActive(true);

    if (origin) {
      setMapCenter([origin.lon, origin.lat]);
      setMapZoom(zoomForRadius(radius));
    } else if (nearby.places.length > 0) {
      setMapCenter([nearby.places[0].accessPoint.lon, nearby.places[0].accessPoint.lat]);
      setMapZoom(zoomForRadius(radius));
    }
  };

  const handleRadiusChange = useCallback(
    async (radius: NearbyRadius) => {
      setNearbyRadiusM(radius);
      nearbyRadiusRef.current = radius;

      const origin = userPositionRef.current;

      // Changing the radius is an explicit search: notify the linked chat with
      // the spots inside the new radius, including their social video links.
      // Without a live fix, use the selected base town center instead.
      if (origin) {
        api
          .telegramDigest({ lat: origin.lat, lon: origin.lon, radiusM: radius })
          .catch(() => {});
      } else if (activeBaseTown) {
        api.telegramDigest({ town: activeBaseTown, radiusM: radius }).catch(() => {});
      }

      if (!origin) return;

      setIsNearbyLoading(true);
      setErrorMsg(null);
      try {
        const nearby = await api.nearby({
          lat: origin.lat,
          lon: origin.lon,
          radiusM: radius,
          facets: activeFacets.length > 0 ? activeFacets : undefined,
          lang: language,
        });

        if (!nearby.inRegion) {
          setOutOfRegionMsg(
            language === 'ta'
              ? 'கோயம்புத்தூர் 60 கி.மீ எல்லைக்கு வெளியே — உங்கள் அருகிலுள்ள இடங்கள் காட்டப்படுகின்றன.'
              : 'Outside Coimbatore 60 km survey area — showing your live position & nearest landmarks.',
          );
        } else {
          setOutOfRegionMsg(null);
        }
        setPlaces(nearby.places);
        setUnverifiedSpots(nearby.unverifiedSpots ?? []);
        setHull(nearby.hull);
        setNearbyActive(true);

        setMapCenter([origin.lon, origin.lat]);
        setMapZoom(zoomForRadius(radius));
      } catch (err) {
        setErrorMsg(
          err instanceof Error ? err.message : 'Unable to scan the nearby radius right now.',
        );
      } finally {
        setIsNearbyLoading(false);
      }
    },
    [activeBaseTown, activeFacets, language],
  );

  const clearNearby = useCallback(() => {
    setUserPosition(null);
    setLiveUserLocation(null);
    userPositionRef.current = null;
    emaPosRef.current = null;
    setNearbyRadiusM(5000);
    nearbyRadiusRef.current = 5000;
    setNearbyActive(false);
    setUnverifiedSpots([]);
    setMapCenter([76.9558, 10.66]);
    setMapZoom(9.5);
    void loadPlaces();
  }, [loadPlaces, setLiveUserLocation]);

  const applyLiveUpdateResult = useCallback(
    (res: LocationUpdateResponse, coords?: { lat: number; lon: number }) => {
      sessionIdRef.current = res.session.id;
      const nowLabel = new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
      setLiveUpdatedAt(nowLabel);

      if (coords) {
        setUserPosition(coords);
        setLiveUserLocation(coords);
        userPositionRef.current = coords;
      }

      if (isNearbyRadius(res.radiusM)) {
        setNearbyRadiusM(res.radiusM);
        nearbyRadiusRef.current = res.radiusM;
      }

      if (res.telegram.sent) {
        digestSentRef.current = true;
        const platforms = res.telegram.platforms;
        const platformLabel = platforms
          ? [
              platforms.youtube > 0 ? 'YouTube' : null,
              platforms.instagram > 0 ? 'Instagram' : null,
              platforms.facebook > 0 ? 'Facebook' : null,
            ]
              .filter(Boolean)
              .join(' · ')
          : '';
        setLiveTelegramNote(
          language === 'ta'
            ? `@travelseekbot அறிவிப்பு அனுப்பப்பட்டது${platformLabel ? ` · ${platformLabel}` : ''}`
            : `Digest sent to @travelseekbot${platformLabel ? ` · ${platformLabel}` : ''}`,
        );
      } else if (res.telegramLinked) {
        // Later tracking updates are intentionally throttled; don't replace a
        // successful "digest sent" note with "connected" on the next tick.
        if (!digestSentRef.current) {
          setLiveTelegramNote(
            language === 'ta'
              ? '@travelseekbot நேரலை இணைக்கப்பட்டுள்ளது'
              : '@travelseekbot live alerts connected',
          );
        }
      } else {
        digestSentRef.current = false;
        setLiveTelegramNote(null);
      }

      if (!res.inRegion) {
        setOutOfRegionMsg(
          language === 'ta'
            ? 'கோயம்புத்தூர் 60 கி.மீ எல்லைக்கு வெளியே — உங்கள் அருகிலுள்ள இடங்கள் காட்டப்படுகின்றன.'
            : 'Outside Coimbatore 60 km survey area — showing your live position & nearest landmarks.',
        );
      } else {
        setOutOfRegionMsg(null);
      }

      setPlaces(res.places);
      setUnverifiedSpots(res.unverifiedSpots ?? []);
      setHull(res.hull);
      setNearbyActive(true);
      if (coords) {
        setMapCenter([coords.lon, coords.lat]);
        setMapZoom(zoomForRadius(res.radiusM));
      } else if (res.places.length > 0) {
        setMapCenter([res.places[0].accessPoint.lon, res.places[0].accessPoint.lat]);
        setMapZoom(zoomForRadius(res.radiusM));
      }
    },
    [language, setLiveUserLocation],
  );

  const stopLiveTracking = useCallback(() => {
    if (watchIdRef.current !== null && typeof navigator !== 'undefined' && 'geolocation' in navigator) {
      navigator.geolocation.clearWatch(watchIdRef.current);
      watchIdRef.current = null;
    }
    if (hiddenTimeoutRef.current !== null) {
      window.clearTimeout(hiddenTimeoutRef.current);
      hiddenTimeoutRef.current = null;
    }
    const sid = sessionIdRef.current ?? undefined;
    sessionIdRef.current = null;
    lastSentRef.current = null;
    digestSentRef.current = false;
    emaPosRef.current = null;
    setLiveUpdatedAt(null);
    setLiveTelegramNote(null);
    setLiveLocationEnabled(false);
    setLiveUserLocation(null);
    api.stopLocation(sid).catch(() => {});
  }, [setLiveLocationEnabled, setLiveUserLocation]);

  const handleStartLive = useCallback(
    (initial: LocationUpdateResponse, origin?: { lat: number; lon: number }) => {
      setIsLocationModalOpen(false);
      lastSentRef.current = origin ? { lat: origin.lat, lon: origin.lon, ts: Date.now() } : null;
      emaPosRef.current = origin ? { lat: origin.lat, lon: origin.lon } : null;
      applyLiveUpdateResult(initial, origin);
      setLiveLocationEnabled(true);
    },
    [applyLiveUpdateResult, setLiveLocationEnabled],
  );

  // If device/browser location permission is already granted, sync live position automatically
  useEffect(() => {
    if (typeof navigator === 'undefined' || !('geolocation' in navigator) || !('permissions' in navigator)) {
      return;
    }
    let cancelled = false;
    let permStatus: PermissionStatus | null = null;

    const activateGrantedLocation = () => {
      if (cancelled || userPositionRef.current) return;
      navigator.geolocation.getCurrentPosition(
        async (pos) => {
          if (cancelled) return;
          const coords = { lat: pos.coords.latitude, lon: pos.coords.longitude };
          setUserPosition(coords);
          setLiveUserLocation({ ...coords, accuracy: pos.coords.accuracy });
          userPositionRef.current = coords;
          setMapCenter([coords.lon, coords.lat]);
          setMapZoom(zoomForRadius(nearbyRadiusRef.current));
          setLiveLocationEnabled(true);
          try {
            const started = await api.startLocation({ source: 'PWA' });
            const res = await api.updateLocation({
              lat: coords.lat,
              lon: coords.lon,
              accuracy: pos.coords.accuracy,
              sessionId: started.session.id,
              radiusM: nearbyRadiusRef.current,
              facets: activeFacets.length > 0 ? activeFacets : undefined,
              // Restoring live tracking on page load is automatic: keep the
              // normal digest budget. Only the explicit "Turn on Live Location
              // + Telegram Alerts" click bypasses it.
            });
            if (!cancelled) {
              lastSentRef.current = { lat: coords.lat, lon: coords.lon, ts: Date.now() };
              applyLiveUpdateResult(res, coords);
            }
          } catch {
            // Keep marker visible even if network call fails
          }
        },
        () => {},
        { enableHighAccuracy: true, timeout: 15_000, maximumAge: 5_000 },
      );
    };

    navigator.permissions
      .query({ name: 'geolocation' })
      .then((status) => {
        if (cancelled) return;
        permStatus = status;
        if (status.state === 'granted') {
          activateGrantedLocation();
        }
        status.onchange = () => {
          if (status.state === 'granted') {
            activateGrantedLocation();
          }
        };
      })
      .catch(() => {});

    return () => {
      cancelled = true;
      if (permStatus) permStatus.onchange = null;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    if (!liveLocationEnabled) return;
    if (typeof navigator === 'undefined' || !('geolocation' in navigator)) {
      setLiveLocationEnabled(false);
      return;
    }

    const handleFix = async (pos: GeolocationPosition) => {
      if (
        typeof pos.coords.accuracy === 'number' &&
        Number.isFinite(pos.coords.accuracy) &&
        pos.coords.accuracy > 50
      ) {
        return;
      }

      const alpha = 0.35;
      const prevEma = emaPosRef.current;
      const lat = prevEma
        ? alpha * pos.coords.latitude + (1 - alpha) * prevEma.lat
        : pos.coords.latitude;
      const lon = prevEma
        ? alpha * pos.coords.longitude + (1 - alpha) * prevEma.lon
        : pos.coords.longitude;
      emaPosRef.current = { lat, lon };

      const now = Date.now();
      const last = lastSentRef.current;

      setUserPosition({ lat, lon });
      setLiveUserLocation({ lat, lon, accuracy: pos.coords.accuracy });
      userPositionRef.current = { lat, lon };
      if (!last || metersBetween(last.lat, last.lon, lat, lon) >= 50) {
        setMapCenter([lon, lat]);
        setMapZoom(zoomForRadius(nearbyRadiusRef.current));
      }

      if (last) {
        const elapsed = now - last.ts;
        if (elapsed < 10_000) return;
        const movedM = metersBetween(last.lat, last.lon, lat, lon);
        if (movedM < 100 && elapsed < 60_000) return;
      }

      lastSentRef.current = { lat, lon, ts: now };
      try {
        const res = await api.updateLocation({
          lat,
          lon,
          accuracy: pos.coords.accuracy,
          sessionId: sessionIdRef.current ?? undefined,
          radiusM: nearbyRadiusRef.current,
          facets: activeFacets.length > 0 ? activeFacets : undefined,
        });
        applyLiveUpdateResult(res, { lat, lon });
      } catch {
        // Keep watch active through transient network hiccups
      }
    };

    watchIdRef.current = navigator.geolocation.watchPosition(
      handleFix,
      (err) => {
        if (err.code === 1) {
          setErrorMsg('Browser location permission denied. Allow location in site settings.');
          stopLiveTracking();
        }
      },
      { enableHighAccuracy: true, maximumAge: 5_000, timeout: 20_000 },
    );

    const onVisibilityChange = () => {
      if (document.visibilityState === 'hidden') {
        if (hiddenTimeoutRef.current === null) {
          hiddenTimeoutRef.current = window.setTimeout(() => {
            stopLiveTracking();
          }, 5 * 60_000);
        }
      } else if (hiddenTimeoutRef.current !== null) {
        window.clearTimeout(hiddenTimeoutRef.current);
        hiddenTimeoutRef.current = null;
      }
    };

    document.addEventListener('visibilitychange', onVisibilityChange);

    return () => {
      document.removeEventListener('visibilitychange', onVisibilityChange);
      if (watchIdRef.current !== null) {
        navigator.geolocation.clearWatch(watchIdRef.current);
        watchIdRef.current = null;
      }
      if (hiddenTimeoutRef.current !== null) {
        window.clearTimeout(hiddenTimeoutRef.current);
        hiddenTimeoutRef.current = null;
      }
    };
  }, [liveLocationEnabled, activeFacets, applyLiveUpdateResult, stopLiveTracking, setLiveLocationEnabled]);

  const activeTownObj = useMemo(
    () => towns.find((t) => t.slug === activeBaseTown) ?? null,
    [towns, activeBaseTown],
  );

  const activeTownLabel = activeTownObj
    ? language === 'ta'
      ? activeTownObj.name.ta
      : activeTownObj.name.en
    : language === 'ta'
      ? 'அனைத்து நகரங்கள்'
      : 'All Towns';

  const latestVerifiedDate = useMemo(() => {
    const dates = places
      .map((p) => p.lastVerifiedAt)
      .filter(Boolean)
      .sort()
      .reverse();
    if (!dates[0]) return '12 Oct 2026';
    return new Date(dates[0]).toLocaleDateString('en-GB', {
      day: '2-digit',
      month: 'short',
      year: 'numeric',
    });
  }, [places]);

  const activeFilterCount =
    (activeBaseTown ? 1 : 0) + (activeBaseTown ? 1 : 0) + activeFacets.length;

  const hasRedAlert = mapAlerts.some((alert) => alert.severity === 'RED');
  const hasAmberAlert = mapAlerts.some((alert) => alert.severity === 'AMBER');

  return (
    <AppShell activeNav="map">
      <div className="atlas-container pb-8 lg:pb-10">
        {/* Recessed Editorial Control Bar */}
        <div className="bg-[#f2efe9]/90 border border-[#e6e1d8] rounded-[14px] px-3.5 md:px-5 py-3 my-4 atlas-shadow-sm">
          <div className="flex flex-wrap items-center gap-2.5">
            {/* Search Input Trigger -> S2 */}
            <button
              type="button"
              onClick={() => setIsSearchOpen(true)}
              className="flex-1 min-w-[220px] xl:max-w-[620px] min-h-[46px] bg-white border border-[#e6e1d8] hover:border-[#153e31]/40 rounded-[10px] px-4 py-2 atlas-shadow-sm flex items-center gap-3 text-left transition-all duration-200 atlas-ease cursor-pointer group"
            >
              <img
                src="/assets/figma/v2/s1-imgContainer.svg"
                alt=""
                width={15}
                height={15}
                className="shrink-0 opacity-75 group-hover:opacity-100 transition-opacity"
              />
              <div className="flex-1 min-w-0">
                <p className="text-[14px] text-[#181917] leading-[18px] truncate">
                  {language === 'ta'
                    ? 'இடம், நகரம், அருவி தேடுங்கள்…'
                    : 'Search a place, a town, a waterfall…'}
                </p>
                <p className="font-tamil text-[11px] text-[#525650] leading-[15px] truncate mt-0.5">
                  {language === 'ta'
                    ? 'தமிழ் அல்லது ஆங்கிலத்தில் தேடுங்கள்'
                    : 'இடம், நகரம், அருவி தேடுங்கள்…'}
                </p>
              </div>
              <span className="hidden sm:inline-block bg-[#f2efe9] border border-[#e6e1d8] px-2 py-0.5 rounded-[6px] font-mono text-[10px] text-[#525650]">
                CMD+K
              </span>
            </button>

            {/* Controls Group */}
            <div className="flex flex-wrap items-center gap-2">
              {/* Base Town Chip */}
              <button
                type="button"
                onClick={() => setIsFilterOpen(true)}
                className="min-h-[46px] bg-white border border-[#e6e1d8] hover:border-[#153e31]/40 rounded-[10px] px-3.5 py-1.5 atlas-shadow-sm flex items-center gap-2.5 transition-all duration-200 atlas-ease cursor-pointer"
              >
                <img src="/assets/figma/v2/s1-imgContainer1.svg" alt="" width={14} height={14} />
                <div className="text-left">
                  <div className="flex items-center gap-1.5 text-[12.5px] font-semibold text-[#181917] leading-[16px]">
                    <span>
                      {language === 'ta' ? activeTownLabel : `Base: ${activeTownLabel}`}
                    </span>
                    <img src="/assets/figma/v2/s1-imgContainer2.svg" alt="" width={7} height={4} />
                  </div>
                  <p className="font-tamil text-[10px] text-[#525650] leading-[13px] mt-0.5">
                    அடித்தள நகரம்
                  </p>
                </div>
              </button>

              {/* Within Minutes Chip */}
              <button
                type="button"
                onClick={() => setIsFilterOpen(true)}
                className="min-h-[46px] bg-white border border-[#e6e1d8] hover:border-[#153e31]/40 rounded-[10px] px-3.5 py-1.5 atlas-shadow-sm flex items-center gap-2.5 transition-all duration-200 atlas-ease cursor-pointer"
              >
                <img src="/assets/figma/v2/s1-imgContainer3.svg" alt="" width={15} height={15} />
                <div className="text-left">
                  <div className="flex items-center gap-1.5 text-[12.5px] font-semibold text-[#181917] leading-[16px] tabular-nums">
                    <span>
                      {language === 'ta'
                        ? `${activeWithinMinutes} நிமி`
                        : `Within ${activeWithinMinutes} min`}
                    </span>
                    <img src="/assets/figma/v2/s1-imgContainer2.svg" alt="" width={7} height={4} />
                  </div>
                  <p className="font-tamil text-[10px] text-[#525650] leading-[13px] mt-0.5">
                    {activeWithinMinutes} நிமிடங்களுக்குள்
                  </p>
                </div>
              </button>

              {/* Filters Button -> S4 */}
              <button
                type="button"
                onClick={() => setIsFilterOpen(true)}
                className="min-h-[46px] bg-[#153e31] hover:bg-[#0e2c22] text-[#faf8f4] rounded-[10px] px-4 py-2 flex items-center gap-2 cursor-pointer transition-all duration-200 atlas-ease atlas-shadow-sm"
              >
                <img
                  src="/assets/figma/v2/s1-imgContainer4.svg"
                  alt=""
                  width={13}
                  height={13}
                  className="brightness-0 invert"
                />
                <div className="text-left">
                  <div className="flex items-center gap-1.5 text-[12.5px] font-semibold">
                    <span>{language === 'ta' ? 'வடிகட்டி' : 'Filters'}</span>
                    {activeFilterCount > 0 && (
                      <span className="bg-[#e1ede7] text-[#153e31] rounded-full px-1.5 py-0 text-[10px] font-mono font-bold">
                        {activeFilterCount}
                      </span>
                    )}
                  </div>
                </div>
              </button>

              {/* Survey / Contour Mode Switch */}
              <div className="hidden lg:flex items-center h-[46px] bg-[#eae6de] rounded-[10px] p-1 border border-[#e6e1d8]">
                <button
                  type="button"
                  onClick={() => setMapMode('survey')}
                  className={`h-full px-3 rounded-[7px] font-mono text-[10.5px] font-semibold uppercase tracking-[0.04em] cursor-pointer transition-all duration-200 atlas-ease ${
                    mapMode === 'survey'
                      ? 'bg-white text-[#181917] atlas-shadow-sm'
                      : 'text-[#525650] hover:text-[#181917]'
                  }`}
                >
                  SURVEY
                </button>
                <button
                  type="button"
                  onClick={() => setMapMode('contour')}
                  className={`h-full px-3 rounded-[7px] font-mono text-[10.5px] font-semibold uppercase tracking-[0.04em] cursor-pointer transition-all duration-200 atlas-ease ${
                    mapMode === 'contour'
                      ? 'bg-white text-[#181917] atlas-shadow-sm'
                      : 'text-[#525650] hover:text-[#181917]'
                  }`}
                >
                  CONTOUR
                </button>
              </div>

              {/* Use My Location -> S9 */}
              {liveLocationEnabled ? (
                <div className="min-h-[46px] bg-[#e1ede7] border border-[#b9d6c8] rounded-[10px] px-3.5 py-1.5 flex items-center gap-2 text-[11px] font-mono text-[#153e31]">
                  <span className="size-[7px] rounded-full bg-[#1d7a4c] animate-pulse shrink-0" />
                  <span className="font-semibold uppercase tabular-nums">
                    {userPosition
                      ? `LIVE · ${userPosition.lat.toFixed(4)}°, ${userPosition.lon.toFixed(4)}°`
                      : liveUpdatedAt
                        ? `LIVE · ${liveUpdatedAt}`
                        : 'LIVE ON'}
                  </span>
                  {liveTelegramNote && (
                    <span className="hidden xl:inline text-[#1e4e3f]">· {liveTelegramNote}</span>
                  )}
                  {userPosition && (
                    <button
                      type="button"
                      onClick={() => {
                        setMapCenter([userPosition.lon, userPosition.lat]);
                        setMapZoom(zoomForRadius(nearbyRadiusRef.current));
                      }}
                      className="px-2 py-1 rounded-[6px] bg-white border border-[#b9d6c8] text-[#153e31] font-semibold uppercase hover:bg-[#faf8f4] cursor-pointer transition-colors"
                    >
                      {language === 'ta' ? 'மையம்' : 'Center'}
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={stopLiveTracking}
                    className="px-2 py-1 rounded-[6px] bg-white border border-[#cfc9bd] text-[#181917] font-semibold uppercase hover:bg-[#f2efe9] cursor-pointer transition-colors"
                  >
                    {language === 'ta' ? 'நிறுத்து' : 'Stop'}
                  </button>
                </div>
              ) : (
                <button
                  type="button"
                  onClick={() => setIsLocationModalOpen(true)}
                  className="min-h-[46px] bg-white border border-[#e6e1d8] hover:border-[#153e31]/40 rounded-[10px] px-3.5 py-2 atlas-shadow-sm flex items-center gap-2 text-[12px] font-semibold text-[#153e31] cursor-pointer transition-all duration-200 atlas-ease"
                >
                  <img src="/assets/figma/v2/s1-imgContainer13.svg" alt="" width={13} height={13} />
                  <span>{language === 'ta' ? 'என் இடம்' : 'Use my location'}</span>
                </button>
              )}
            </div>

            {/* Nearby radius control, shown once the device position is known */}
            {userPosition && (
              <div className="w-full flex flex-wrap items-center gap-x-3 gap-y-2 pt-3 mt-1 border-t border-[#e6e1d8]">
                <span className="font-mono text-[10.5px] uppercase tracking-[0.04em] text-[#525650]">
                  {language === 'ta' ? 'அருகிலுள்ள சுற்றளவு' : 'Nearby radius'}
                </span>
                <div className="flex items-center bg-[#eae6de] rounded-[8px] p-0.5 border border-[#e6e1d8]">
                  {NEARBY_RADII.map((radius) => (
                    <button
                      key={radius}
                      type="button"
                      disabled={isNearbyLoading}
                      onClick={() => handleRadiusChange(radius)}
                      aria-pressed={nearbyRadiusM === radius}
                      className={`px-2.5 py-1 rounded-[6px] font-mono text-[10.5px] font-semibold uppercase cursor-pointer transition-all duration-200 disabled:opacity-60 ${
                        nearbyRadiusM === radius
                          ? 'bg-white text-[#153e31] atlas-shadow-sm'
                          : 'text-[#525650] hover:text-[#181917]'
                      }`}
                    >
                      {radius / 1000} km
                    </button>
                  ))}
                </div>
                <span className="font-mono text-[11px] text-[#41453f] tabular-nums">
                  {isNearbyLoading
                    ? language === 'ta'
                      ? 'தேடுகிறது…'
                      : 'SCANNING…'
                    : language === 'ta'
                      ? `${places.length} சுற்றுலா இடங்கள்`
                      : `${places.length} tourist spots`}
                </span>
                <button
                  type="button"
                  onClick={clearNearby}
                  className="ml-auto font-mono text-[11px] uppercase text-[#525650] underline underline-offset-2 hover:text-[#153e31] cursor-pointer"
                >
                  {language === 'ta' ? 'அழி' : 'Clear'}
                </button>
              </div>
            )}
          </div>
        </div>

        {outOfRegionMsg && (
          <div className="mb-4 px-4 py-3 rounded-[10px] bg-[#fbf1dc] border border-[#f0dba8] flex items-center justify-between gap-4 text-[13px] text-[#855108]">
            <span>{outOfRegionMsg}</span>
            <button
              type="button"
              onClick={() => {
                setOutOfRegionMsg(null);
                setIsFilterOpen(true);
              }}
              className="font-mono text-[11px] font-bold uppercase underline cursor-pointer shrink-0"
            >
              {language === 'ta' ? 'நகரத்தைத் தேர்ந்தெடு' : 'Choose Base Town'}
            </button>
          </div>
        )}

        {/* Main Split Grid: Left Verified Places List + Right Map Canvas */}
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-5 items-stretch">
          {/* Left Panel (4 cols on desktop) */}
          <aside className="lg:col-span-5 xl:col-span-4 2xl:col-span-3 flex flex-col bg-[#f2efe9]/75 border border-[#e6e1d8] rounded-[14px] overflow-hidden min-h-0 atlas-split-panel atlas-shadow-sm">
            {/* Count & Perimeter Header */}
            <div className="px-5 pt-5 pb-4 bg-white border-b border-[#e6e1d8]">
              <div className="flex items-center justify-between gap-2 mb-1.5">
                <div className="flex items-center gap-2">
                  <span className="size-[8px] rounded-full bg-[#153e31]" />
                  <h1 className="font-display text-[19px] font-semibold tracking-[-0.015em] text-[#181917] tabular-nums">
                    {language === 'ta'
                      ? `${places.length} வெளியிடப்பட்ட ஆவணங்கள்`
                      : `${places.length} published dossiers`}
                  </h1>
                </div>
                <span className="font-mono text-[10px] font-medium uppercase px-2.5 py-1 bg-[#f2efe9] border border-[#e6e1d8] rounded-full text-[#525650]">
                  {nearbyActive
                    ? `RADIAL ${Math.round(nearbyRadiusM / 1000)}KM`
                    : 'RADIAL 60KM'}
                </span>
              </div>

              <p className="text-[12.5px] leading-[1.45] text-[#525650]">
                {nearbyActive
                  ? language === 'ta'
                    ? 'உங்கள் தற்போதைய இருப்பிடத்திலிருந்து நேர் தூரப்படி'
                    : 'Sorted by straight-line distance from your position'
                  : activeTownObj
                    ? language === 'ta'
                      ? `${activeTownObj.name.ta} இலிருந்து ${activeWithinMinutes} நிமிடங்களில்`
                      : `Within ${activeWithinMinutes} min drive perimeter of ${activeTownObj.name.en}`
                    : language === 'ta'
                      ? 'கோயம்புத்தூர் மாவட்டம் மற்றும் 60 கி.மீ சுற்றளவு'
                      : 'Coimbatore District & 60 km sourced perimeter'}
              </p>

              <div className="mt-2 flex items-center justify-between text-[11px] text-[#7d8179]">
                <span className="tabular-nums">
                  {language === 'ta'
                    ? `ஆதார மதிப்பாய்வு ${latestVerifiedDate}`
                    : `Last source review ${latestVerifiedDate}`}
                </span>
              </div>

              {/* Quick Facet Strip */}
              <div className="mt-3.5 flex items-center gap-1.5 overflow-x-auto pb-1 atlas-scroll">
                <button
                  type="button"
                  onClick={() => setActiveFacets([])}
                  className={`px-3 py-1.5 rounded-full text-[11px] font-semibold uppercase tracking-[0.03em] whitespace-nowrap cursor-pointer transition-all duration-200 atlas-ease ${
                    activeFacets.length === 0
                      ? 'bg-[#153e31] text-[#faf8f4] atlas-shadow-sm'
                      : 'bg-[#f2efe9] text-[#525650] hover:bg-[#eae6de]'
                  }`}
                >
                  {language === 'ta' ? `அனைத்து (${places.length})` : `ALL (${places.length})`}
                </button>
                {FACETS.map((facet) => {
                  const selected = activeFacets.includes(facet);
                  const label = language === 'ta' ? FACET_META[facet].ta : FACET_META[facet].en;
                  return (
                    <button
                      key={facet}
                      type="button"
                      onClick={() =>
                        setActiveFacets(
                          selected
                            ? activeFacets.filter((f) => f !== facet)
                            : [...activeFacets, facet],
                        )
                      }
                      className={`px-3 py-1.5 rounded-full text-[11px] font-semibold uppercase tracking-[0.03em] whitespace-nowrap cursor-pointer transition-all duration-200 atlas-ease ${
                        selected
                          ? 'bg-[#e1ede7] text-[#153e31] border border-[#b9d6c8]'
                          : 'bg-[#f2efe9] text-[#525650] border border-transparent hover:bg-[#eae6de]'
                      } ${language === 'ta' ? 'font-tamil' : ''}`}
                    >
                      {label}
                    </button>
                  );
                })}
              </div>
            </div>

            {/* Scrollable Places List */}
            <div className="flex-1 overflow-y-auto p-3.5 space-y-3 atlas-scroll">
              {isLoading && (
                <>
                  {[1, 2, 3].map((i) => (
                    <div
                      key={i}
                      className="bg-white rounded-[12px] p-3.5 border border-[#e6e1d8] animate-pulse flex gap-3.5"
                    >
                      <div className="size-[76px] rounded-[10px] bg-[#eae6de] shrink-0" />
                      <div className="flex-1 space-y-2 py-1">
                        <div className="h-4 bg-[#eae6de] rounded w-3/4" />
                        <div className="h-3 bg-[#f2efe9] rounded w-1/2" />
                        <div className="h-3 bg-[#f2efe9] rounded w-2/3" />
                      </div>
                    </div>
                  ))}
                </>
              )}

              {!isLoading && errorMsg && (
                <div className="bg-white rounded-[12px] p-5 border border-[#e6e1d8] text-center atlas-shadow-sm">
                  <p className="text-[13px] text-[#8e2c1b] mb-3">{errorMsg}</p>
                  <button
                    type="button"
                    onClick={loadPlaces}
                    className="px-4 py-2 rounded-[10px] bg-[#153e31] hover:bg-[#0e2c22] text-[#faf8f4] text-[12px] font-semibold cursor-pointer transition-colors"
                  >
                    Retry
                  </button>
                </div>
              )}

              {!isLoading && !errorMsg && places.length === 0 && (
                <div className="bg-white rounded-[12px] p-6 border border-[#e6e1d8] text-center space-y-3 atlas-shadow-sm">
                  <p className="text-[14px] font-medium text-[#181917]">
                    {language === 'ta'
                      ? 'பொருந்தும் இடங்கள் இல்லை. நேரத்தை அதிகரிக்கவும்.'
                      : 'No published dossiers match. Try a wider reach or another base town.'}
                  </p>
                  <button
                    type="button"
                    onClick={() => handleApplyFilters({ baseTown: null, withinMinutes: 60, facets: [] })}
                    className="px-4 py-2 rounded-[10px] bg-[#153e31] hover:bg-[#0e2c22] text-[#faf8f4] text-[12px] font-semibold cursor-pointer transition-colors"
                  >
                    {language === 'ta' ? 'அனைத்தையும் காட்டு' : 'Reset Filters'}
                  </button>
                </div>
              )}

              {!isLoading &&
                // Combine verified places and social places for display
                listPlaces.map((item, index) => {
                  // Determine if this is a social place or verified place
                  const isSocial = socialSlugs.has(item.slug);
                  const isSelected = selectedPlace?.slug === item.slug;

                  let distText: string;
                  if (item.distance?.kind === 'ROAD') {
                    distText = `${item.distance.roadKm.toFixed(1)} km · ${item.distance.driveMinutes} min`;
                  } else if (item.distance?.kind === 'CROW') {
                    distText = `${(item.distance.crowM / 1000).toFixed(2)} km`;
                  } else if (userPosition) {
                    const crowdM = metersBetween(
                      userPosition.lat,
                      userPosition.lon,
                      item.accessPoint.lat,
                      item.accessPoint.lon,
                    );
                    distText = `${(crowdM / 1000).toFixed(2)} km`;
                  } else {
                    distText = 'COIMBATORE';
                  }

                  const matchedLinks =
                    item.sourceLinks && item.sourceLinks.length > 0
                      ? item.sourceLinks
                      : (socialPlaces.find((p) => p.slug === item.slug)?.matchedSignals ?? []).map(
                          (s) => ({ platform: s.platform, title: s.title, url: s.url }),
                        );
                  const coordsLabel =
                    Number.isFinite(item.accessPoint.lat) && Number.isFinite(item.accessPoint.lon)
                      ? `${item.accessPoint.lat.toFixed(4)}, ${item.accessPoint.lon.toFixed(4)}`
                      : null;
                  const verifyBadge =
                    item.verificationStatus === 'PARTIAL'
                      ? { label: language === 'ta' ? 'பகுதி சரிபார்ப்பு' : 'PARTIAL', cls: 'border-[#e8d5a8] bg-[#fbf5e6] text-[#7c530e]' }
                      : item.verificationStatus === 'UNVERIFIED'
                        ? { label: language === 'ta' ? 'சரிபார்க்கப்படாதது' : 'UNVERIFIED', cls: 'border-[#e4c3bc] bg-[#f9ece9] text-[#8e2c1b]' }
                        : { label: language === 'ta' ? 'ஆதாரம் பெற்றது' : 'SOURCED', cls: 'border-[#b9d6c8] bg-[#e1ede7] text-[#153e31]' };

                  const handleClick = () => {
                    setSelectedMediaPin(null);
                    // For social places, load their media spot and do deep discovery
                    if (isSocial) {
                      const socialPlace = socialPlaces.find((p) => p.slug === item.slug);
                      if (socialPlace) {
                        // Social places from recommendations have lat/lon in the place object
                        loadSocialSpotMedia(socialPlace.slug, { lat: socialPlace.lat, lon: socialPlace.lon });
                      }
                      setSelectedPlace(isSelected ? null : item);
                      if (item.accessPoint.lon && item.accessPoint.lat) {
                        setMapCenter([item.accessPoint.lon, item.accessPoint.lat]);
                        setMapZoom(11.5);
                      }
                    } else {
                      // Verified catalog place
                      setSelectedPlace(isSelected ? null : item);
                      setSelectedSocialSpot(null); // Clear social spot when selecting verified place
                      if (item.accessPoint.lon && item.accessPoint.lat) {
                        setMapCenter([item.accessPoint.lon, item.accessPoint.lat]);
                        setMapZoom(11.5);
                      }
                    }
                  };

                  return (
                    <Fragment key={item.slug}>
                      <div
                        onClick={handleClick}
                        role="button"
                        tabIndex={0}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter' || e.key === ' ') {
                            e.preventDefault();
                            handleClick();
                          }
                        }}
                        className={`group bg-white rounded-[12px] p-3.5 border transition-all duration-200 atlas-ease cursor-pointer flex gap-3.5 ${
                          isSelected
                            ? 'border-[#153e31] ring-1 ring-[#153e31]/30 atlas-shadow-card'
                            : 'border-[#e6e1d8] hover:border-[#cfc9bd] hover:-translate-y-[1px] hover:shadow-[0_6px_18px_-6px_rgba(21,62,49,0.12)] atlas-shadow-sm'
                        }`}
                      >
                      <div className="size-[76px] rounded-[10px] bg-[#eae6de] border border-[#e6e1d8] overflow-hidden shrink-0 flex items-center justify-center">
                        <PlaceThumbnail
                          src={item.thumbnailUrl}
                          slug={item.slug}
                          name={item.name.en}
                          lat={item.accessPoint.lat}
                          lon={item.accessPoint.lon}
                          facets={item.facets}
                          alt={item.name[language] || item.name.en}
                          className="w-full h-full object-cover transition-transform duration-300 atlas-ease group-hover:scale-[1.05]"
                        />
                      </div>

                      <div className="flex-1 min-w-0 flex flex-col justify-between">
                        <div className="flex items-start justify-between gap-2">
                          <div className="min-w-0">
                            <h2 className="font-display text-[15.5px] leading-[1.25] font-semibold tracking-[-0.01em] text-[#181917] truncate">
                              {item.name[language]}
                            </h2>
                            <p className="font-tamil text-[12px] leading-[1.45] text-[#525650] truncate mt-0.5">
                              {item.categoryLabel ?? item.name[language === 'ta' ? 'en' : 'ta']}
                            </p>
                          </div>
                          <div className="flex items-center gap-1 shrink-0">
                            <span className={`inline-flex items-center rounded-full border px-2 py-0.5 font-mono text-[8.5px] font-semibold uppercase tracking-[0.04em] ${verifyBadge.cls}`}>
                              {verifyBadge.label}
                            </span>
                            {isSocial ? (
                              <span className="inline-flex shrink-0 items-center rounded-full border border-[#e4cbb8] bg-[#f4e8df] px-2 py-0.5 font-mono text-[8.5px] font-semibold uppercase tracking-[0.04em] text-[#7b3f2a]">
                                SOCIAL
                              </span>
                            ) : (
                              <AccessBadge status={item.accessStatus} lang={language} size="xs" />
                            )}
                          </div>
                        </div>

                        {item.summary.en && (
                          <p className="mt-1 text-[11.5px] leading-[1.35] text-[#525650] line-clamp-2">
                            {item.summary[language] || item.summary.en}
                          </p>
                        )}

                        <div className="mt-1.5 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[11.5px] font-medium text-[#41453f] tabular-nums">
                          <span className="inline-flex items-center gap-1">
                            <img
                              src="/assets/figma/v2/s1-imgContainer6.svg"
                              alt=""
                              width={9}
                              height={10}
                              className="shrink-0 opacity-75"
                            />
                            <span>{distText}</span>
                          </span>
                          {coordsLabel && (
                            <span className="font-mono text-[10px] text-[#6a6e67]">
                              · {coordsLabel}
                            </span>
                          )}
                        </div>

                        {matchedLinks.length > 0 && (
                          <div className="mt-1.5 flex flex-wrap items-center gap-1">
                            {matchedLinks.slice(0, 2).map((sig, sIdx) => (
                              <a
                                key={`${sig.url}-${sIdx}`}
                                href={sig.url}
                                target="_blank"
                                rel="noopener noreferrer"
                                onClick={(e) => e.stopPropagation()}
                                className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded-[5px] border border-[#e2ddd3] bg-[#faf8f4] hover:bg-[#f2efe9] font-mono text-[9.5px] text-[#153e31] no-underline max-w-[140px] truncate"
                                title={sig.title}
                              >
                                <span className="font-bold">
                                  {sig.platform === 'INSTAGRAM' ? 'IG REEL' : sig.platform === 'YOUTUBE' ? 'YT VIDEO' : 'FB'}
                                </span>
                                <span className="truncate">{sig.title}</span>
                              </a>
                            ))}
                          </div>
                        )}

                        <div className="mt-2 flex items-center justify-between gap-2">
                          <div className="flex items-center gap-1.5 overflow-hidden">
                            {/* Show facet badges only for verified places; social places have empty facets */}
                            {!isSocial && item.facets?.length > 0 && item.facets.slice(0, 2).map((facet) => (
                              <FacetBadge key={facet} facet={facet} lang={language} />
                            ))}
                            {isSocial && (
                              <span className="text-[10px] text-[#7d8179]">
                                <span className="opacity-50">social</span>
                              </span>
                            )}
                          </div>
                          <span className="font-mono text-[10px] text-[#7d8179] shrink-0">
                            #{String(index + 1).padStart(2, '0')}
                          </span>
                        </div>
                      </div>
                    </div>
                    {isSelected && !isSocial && (
                      <PlaceSocialMediaPanel
                        slug={item.slug}
                        name={item.name[language]}
                        language={language}
                        signals={
                          socialPlaces.find((place) => place.slug === item.slug)?.matchedSignals ??
                          []
                        }
                        onClose={() => {
                          setSelectedPlace(null);
                          setSelectedSocialSpot(null);
                        }}
                      />
                    )}
                    {isSelected && isSocial && selectedSocialSpot && selectedSocialSpot.slug === item.slug && (
                      <PlaceSocialMediaPanel
                        slug={selectedSocialSpot.slug}
                        name={selectedSocialSpot.name}
                        language={language}
                        signals={[]}
                        socialSpotMedia={selectedSocialSpot.media}
                        discoveredSpots={selectedSocialSpot.discoveredSpots}
                        isLoading={isSocialSpotLoading}
                        error={socialSpotError}
                        onClose={() => {
                          setSelectedPlace(null);
                          setSelectedSocialSpot(null);
                        }}
                      />
                    )}
                  </Fragment>
                );
              })}

              {!isLoading && nearbyActive && unverifiedSpots.length > 0 && (
                <div className="mt-4 pt-3 border-t border-[#e6e1d8] space-y-2.5">
                  <div className="flex items-center justify-between px-1">
                    <span className="font-mono text-[10px] font-semibold uppercase tracking-[0.05em] text-[#7b3f2a]">
                      {language === 'ta'
                        ? `சரிபார்க்கப்படாத வீடியோ இடங்கள் (${unverifiedSpots.length})`
                        : `Unverified Video Leads (${unverifiedSpots.length})`}
                    </span>
                    <span className="font-mono text-[9.5px] text-[#7d8179]">NO FAKE PINS</span>
                  </div>
                  {unverifiedSpots.map((spot) => {
                    const isCrawlOpen = selectedUnverifiedName === spot.name;
                    const syntheticSlug = `web-${spot.name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60)}`;
                    return (
                      <div
                        key={spot.name}
                        className="bg-[#fbf8f3] rounded-[12px] p-3 border border-[#e8dfd1] space-y-2"
                      >
                        <div className="flex items-start justify-between gap-2">
                          <div className="min-w-0">
                            <h3 className="font-display text-[14px] font-semibold text-[#181917] truncate">
                              {spot.name}
                            </h3>
                            <p className="text-[11px] font-mono text-[#6a6e67]">
                              {spot.category}
                            </p>
                          </div>
                          <span className="inline-flex shrink-0 items-center rounded-full border border-[#e4c3bc] bg-[#f9ece9] px-2 py-0.5 font-mono text-[8.5px] font-semibold uppercase tracking-[0.04em] text-[#8e2c1b]">
                            UNVERIFIED
                          </span>
                        </div>
                        <p className="text-[11.5px] leading-[1.35] text-[#525650] line-clamp-2">
                          {spot.description}
                        </p>
                        {spot.crawledKeywords && spot.crawledKeywords.length > 0 && (
                          <div className="flex flex-wrap gap-1">
                            {spot.crawledKeywords.map((kw) => (
                              <span
                                key={kw}
                                className="px-1.5 py-0.5 rounded-[4px] bg-[#eae6de] font-mono text-[9px] text-[#525650]"
                              >
                                #{kw}
                              </span>
                            ))}
                          </div>
                        )}
                        <p className="font-mono text-[9.5px] text-[#7d8179]">{spot.reason}</p>
                        <div className="flex flex-wrap items-center justify-between gap-1.5 pt-0.5">
                          <div className="flex flex-wrap gap-1">
                            {spot.sourceLinks.map((sig, idx) => (
                              <a
                                key={`${sig.url}-${idx}`}
                                href={sig.url}
                                target="_blank"
                                rel="noopener noreferrer"
                                className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded-[5px] border border-[#e2ddd3] bg-white hover:bg-[#f2efe9] font-mono text-[9.5px] text-[#153e31] no-underline max-w-[150px] truncate"
                                title={sig.title}
                              >
                                <span className="font-bold">
                                  {sig.platform === 'INSTAGRAM' ? 'IG REEL' : 'YT VIDEO'}
                                </span>
                                <span className="truncate">{sig.title}</span>
                              </a>
                            ))}
                          </div>
                          <button
                            type="button"
                            onClick={() =>
                              handleMapProbe(
                                { lat: mapCenter[1], lon: mapCenter[0] },
                                spot.name,
                              )
                            }
                            className="px-2 py-1 rounded-[6px] border border-[#e87947]/50 bg-[#fff4f0] hover:bg-[#ffe7de] font-mono text-[9px] font-semibold uppercase text-[#7b3f2a] cursor-pointer transition-colors"
                          >
                            {language === 'ta' ? 'ஆதாரம் தேடு' : 'Probe sources'}
                          </button>
                          <button
                            type="button"
                            onClick={() =>
                              setSelectedUnverifiedName(isCrawlOpen ? null : spot.name)
                            }
                            className="px-2 py-1 rounded-[6px] border border-[#153e31]/30 bg-white hover:bg-[#e1ede7] font-mono text-[9px] font-semibold uppercase text-[#153e31] cursor-pointer transition-colors"
                          >
                            {isCrawlOpen
                              ? language === 'ta'
                                ? 'மறை'
                                : 'Hide crawl'
                              : language === 'ta'
                                ? 'சுற்றுலா தேடல்'
                                : 'Tourism crawl'}
                          </button>
                        </div>
                        {isCrawlOpen && (
                          <PlaceSocialMediaPanel
                            slug={syntheticSlug}
                            name={`${spot.name} ${spot.category}`}
                            language={language}
                            signals={spot.sourceLinks.map((l) => ({
                              platform: l.platform,
                              title: l.title,
                              url: l.url,
                            }))}
                            onClose={() => setSelectedUnverifiedName(null)}
                          />
                        )}
                      </div>
                    );
                  })}
                </div>
              )}
            </div>

            {/* Bottom Coverage Bar */}
            <div className="px-5 py-3 bg-[#eae6de]/75 border-t border-[#e6e1d8] flex items-center justify-between font-mono text-[11px]">
              <span className="text-[#525650] tabular-nums">
                PUBLISHED DOSSIERS: {places.length}
                {socialCards.length > 0 ? ` · SOCIAL: ${socialCards.length}` : ''}
              </span>
              <Link
                href="/trip-pack"
                className="text-[#153e31] font-semibold hover:underline no-underline"
              >
                {language === 'ta' ? 'பயணத் தொகுப்பு ↓' : 'TRIP PACK ↓'}
              </Link>
            </div>
          </aside>

          {/* Right Map Canvas (7/8/9 cols on desktop) */}
          <section className="lg:col-span-7 xl:col-span-8 2xl:col-span-9 relative h-[460px] atlas-split-panel rounded-[14px] overflow-hidden border border-[#e6e1d8] bg-[#eae6de] atlas-shadow-sm">
            <MapCanvas
              initialCenter={mapCenter}
              initialZoom={mapZoom}
              places={places}
              selectedSlug={selectedMediaPin?.id ?? selectedPlace?.slug ?? null}
              hull={hull}
              variant={mapMode}
              onPlaceClick={handlePinClick}
              onMapClick={handleMapProbe}
              probePoint={probeTarget}
              onUseLocationClick={() => setIsLocationModalOpen(true)}
              userLocation={userPosition}
              nearbyRadiusM={nearbyActive ? nearbyRadiusM : null}
              socialPlaces={visibleSocialPlaces}
              socialMediaPins={socialMediaPins}
              alerts={mapAlerts}
              onAlertClick={handleAlertClick}
            />

            {mapAlerts.length > 0 && (
              <Link
                href="/alerts"
                className={`absolute top-4 left-4 z-10 max-w-[260px] rounded-[10px] border backdrop-blur-sm px-3.5 py-2.5 no-underline atlas-shadow-sm transition-colors ${
                  hasRedAlert
                    ? 'border-[#f2c6bc] bg-[#fbe9e5]/95 hover:bg-[#fbe9e5]'
                    : hasAmberAlert
                      ? 'border-[#eed4a8] bg-[#fdf2df]/95 hover:bg-[#fdf2df]'
                      : 'border-[#d5d8d0] bg-[#eef0ec]/95 hover:bg-[#eef0ec]'
                }`}
              >
                <p
                  className={`font-mono text-[10px] font-semibold uppercase tracking-[0.05em] ${
                    hasRedAlert
                      ? 'text-[#8e2c1b]'
                      : hasAmberAlert
                        ? 'text-[#7a4c09]'
                        : 'text-[#41453f]'
                  }`}
                >
                  {hasRedAlert ? '🚨' : hasAmberAlert ? '⚠️' : '👀'}{' '}
                  {hasRedAlert
                    ? language === 'en'
                      ? 'Immediate danger'
                      : 'உடனடி ஆபத்து'
                    : hasAmberAlert
                      ? language === 'en'
                        ? 'Safety advisory'
                        : 'பாதுகாப்பு எச்சரிக்கை'
                      : language === 'en'
                        ? 'Safety watch'
                        : 'பாதுகாப்பு கண்காணிப்பு'}
                </p>
                <p className="text-[12px] font-semibold text-[#181917] truncate">
                  {mapAlerts[0]?.headline}
                </p>
                <p className="font-mono text-[10px] text-[#525650]">
                  {language === 'en'
                    ? `${mapAlerts.length} active · open feed →`
                    : `${mapAlerts.length} செயலில் · பார் →`}
                </p>
              </Link>
            )}

            {/* Cartographic Legend Overlay */}
            <div className="hidden sm:block absolute top-4 right-4 z-10 bg-white/95 backdrop-blur-md border border-[#e6e1d8] rounded-[12px] atlas-shadow-card p-3.5 max-w-[235px]">
              <div className="flex items-center justify-between gap-3 pb-2 mb-2 border-b border-[#e6e1d8] font-mono text-[10px] text-[#525650]">
                <span className="font-semibold tracking-[0.04em]">CARTOGRAPHIC LEGEND</span>
                <span>WGS84</span>
              </div>
              <div className="space-y-1.5 text-[11.5px] text-[#181917]">
                <div className="flex items-center gap-2">
                  <span className="size-[8px] rounded-[2px] bg-[#784b1c] shrink-0" />
                  <span>Regional Base Town</span>
                </div>
                <div className="flex items-center gap-2">
                  <span className="size-[8px] rounded-full bg-[#153e31] shrink-0" />
                  <span>Sourced dossier (OPEN)</span>
                </div>
                <div className="flex items-center gap-2">
                  <span className="size-[8px] rounded-full bg-[#c98212] shrink-0" />
                  <span>Seasonal / Permit</span>
                </div>
                <div className="flex items-center gap-2">
                  <span className="w-3 border-t border-dashed border-[#153e31] shrink-0" />
                  <span>Transit Isocline ({activeWithinMinutes}m)</span>
                </div>
                <div className="flex items-center gap-2 border-t border-[#e6e1d8] pt-1.5 mt-1">
                  <span className="size-[8px] rounded-full bg-[#e87947] shrink-0" />
                  <span>Tap bare map → field probe</span>
                </div>
                {userPosition && (
                  <>
                    <div className="flex items-center gap-2">
                      <span className="size-[8px] rounded-full bg-[#1d6ff2] ring-2 ring-white shrink-0" />
                      <span>Your location</span>
                    </div>
                    {nearbyActive && (
                      <div className="flex items-center gap-2">
                        <span className="w-3 border-t-2 border-dashed border-[#153e31] shrink-0" />
                        <span>Nearby radius ({Math.round(nearbyRadiusM / 1000)} km)</span>
                      </div>
                    )}
                  </>
                )}
              </div>
            </div>

            {probeTarget && (
              <SpotProbePanel
                point={{ lat: probeTarget.lat, lon: probeTarget.lon }}
                name={probeTarget.name}
                language={language}
                onClose={() => setProbeTarget(null)}
              />
            )}

            {/* Media-only preview card: exactly one Instagram/Facebook/YouTube
                 post for the social pin that was clicked. No other items are
                 rendered in this card. */}
            {selectedMediaPin && !selectedPlace && (
              <div className="absolute bottom-4 left-4 right-4 sm:right-auto z-30">
                <SocialMediaPreviewCard
                  pin={selectedMediaPin}
                  language={language}
                  onDismiss={() => setSelectedMediaPin(null)}
                />
              </div>
            )}

            {/* S5 Floating Preview Card */}
            {selectedPlace && (
              <div className="absolute bottom-4 left-4 right-4 sm:right-auto z-20">
                <PreviewCard
                  place={
                    selectedPlace.thumbnailUrl || !resolvedThumbnails[selectedPlace.slug]
                      ? selectedPlace
                      : { ...selectedPlace, thumbnailUrl: resolvedThumbnails[selectedPlace.slug] }
                  }
                  language={language}
                  onDismiss={() => {
                    setSelectedPlace(null);
                    setSelectedSocialSpot(null);
                  }}
                />
              </div>
            )}

            {/* Floating media panel for social recommendation pins. Shown only
                 when the selection came from a recommended social place, not a
                 raw video/reel pin (those use the single-media card above). */}
            {selectedSocialSpot && !selectedPlace && !selectedMediaPin && (
              <div className="absolute bottom-4 left-4 right-4 sm:right-auto z-20 w-full max-w-md sm:max-w-lg">
                <PlaceSocialMediaPanel
                  slug={selectedSocialSpot.slug}
                  name={selectedSocialSpot.name}
                  language={language}
                  socialSpotMedia={selectedSocialSpot.media}
                  discoveredSpots={selectedSocialSpot.discoveredSpots}
                  isLoading={isSocialSpotLoading}
                  error={socialSpotError}
                  onClose={() => setSelectedSocialSpot(null)}
                />
              </div>
            )}

          </section>
        </div>
      </div>

      {/* S2 Search Entry Overlay */}
      <SearchOverlay isOpen={isSearchOpen} onClose={() => setIsSearchOpen(false)} />

      {/* S4 Filter Sheet Modal */}
      <FilterModal
        isOpen={isFilterOpen}
        onClose={() => setIsFilterOpen(false)}
        onApply={handleApplyFilters}
        baseTowns={towns}
        activeBaseTown={activeBaseTown}
        activeWithinMinutes={activeWithinMinutes}
        activeFacets={activeFacets}
        language={language}
        initialCount={places.length}
      />

      {/* S9 Location Explainer Modal */}
      {isLocationModalOpen && (
        <LocationExplainer
          asModal
          language={language}
          radiusM={nearbyRadiusM}
          onSuccess={handleLocationSuccess}
          onStartLive={handleStartLive}
          onChooseBaseTown={() => {
            setIsLocationModalOpen(false);
            setIsFilterOpen(true);
          }}
          onClose={() => setIsLocationModalOpen(false)}
        />
      )}
    </AppShell>
  );
}
