import type {
  CorrectionStatus,
  Dossier,
  Facet,
  HiddenSpotsResponse,
  Language,
  LocationSessionDto,
  LocationStatusResponse,
  LocationUpdateResponse,
  MetaInstagramOAuthInfo,
  NearbyResponse,
  PlaceMediaResponse,
  SocialRecommendResponse,
  PackManifest,
  PackSummary,
  PlacesResponse,
  PreferenceDto,
  ReachResponse,
  SearchResponse,
  SuggestResponse,
  TaxonomyResponse,
  TelegramLinkResponse,
  TelegramLinkStatus,
  TownsResponse,
  TripDto,
  TripStopDto,
} from '@/lib/store';
import type { AlertVideoPreference } from '@/lib/types';
import type { AlertIngestResult, AlertVideoDto, AlertsResponse } from '@/lib/alerts/types';
import type { CorrectionField } from '@/lib/corrections';

const API_BASE = '/api';

export class ApiError extends Error {
  status: number;
  code?: string;
  constructor(status: number, message: string, code?: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

async function fetchJson<T>(url: string, options?: RequestInit): Promise<T> {
  const res = await fetch(url, {
    ...options,
    headers: {
      'Content-Type': 'application/json',
      ...options?.headers,
    },
  });

  if (!res.ok) {
    const error = await res.json().catch(() => ({ error: { message: res.statusText } }));
    throw new ApiError(
      res.status,
      error.error?.message || `HTTP ${res.status}`,
      error.error?.code,
    );
  }

  return res.json();
}

export const api = {
  // Health
  health: () =>
    fetchJson<{ ok: boolean; db: string; latencyMs: number; version: string; time: string }>(
      `${API_BASE}/health`,
    ),

  // Taxonomy
  taxonomy: (lang: Language = 'ta') =>
    fetchJson<TaxonomyResponse>(`${API_BASE}/taxonomy?lang=${lang}`),

  // Towns
  towns: (eligible = true) =>
    fetchJson<TownsResponse>(`${API_BASE}/towns?eligible=${eligible}`),

  // Places
  places: (params: {
    town?: string;
    withinMinutes?: number;
    facets?: Facet[];
    bbox?: [number, number, number, number];
    limit?: number;
  }) => {
    const searchParams = new URLSearchParams();
    if (params.town) searchParams.set('town', params.town);
    if (params.withinMinutes) searchParams.set('within', params.withinMinutes.toString());
    if (params.facets?.length) searchParams.set('facets', params.facets.join(','));
    if (params.bbox) searchParams.set('bbox', params.bbox.join(','));
    if (params.limit) searchParams.set('limit', params.limit.toString());

    return fetchJson<PlacesResponse>(`${API_BASE}/places?${searchParams}`);
  },

  place: (slug: string, lang?: Language) => {
    const suffix = lang ? `?lang=${lang}` : '';
    return fetchJson<{ place: Dossier; lang: Language }>(`${API_BASE}/places/${slug}${suffix}`, {
      // Dossiers change when a place is re-verified; revalidate instead of
      // letting the browser serve a stale copy with old images or access data.
      cache: 'no-cache',
    });
  },

  // Social posts indexed against a verified place
  placeMedia: (slug: string, name?: string) => {
    const suffix = name?.trim() ? `?name=${encodeURIComponent(name.trim())}` : '';
    return fetchJson<PlaceMediaResponse>(
      `${API_BASE}/places/${encodeURIComponent(slug)}/media${suffix}`,
    );
  },

  // Hidden-gem tourism spots discovered around a selected place
  hiddenSpots: (params: {
    slug: string;
    name?: string;
    lat?: number;
    lon?: number;
    q?: string;
    limit?: number;
  }) => {
    const searchParams = new URLSearchParams();
    if (params.name?.trim()) searchParams.set('name', params.name.trim());
    if (typeof params.lat === 'number' && Number.isFinite(params.lat)) {
      searchParams.set('lat', String(params.lat));
    }
    if (typeof params.lon === 'number' && Number.isFinite(params.lon)) {
      searchParams.set('lon', String(params.lon));
    }
    if (params.q?.trim()) searchParams.set('q', params.q.trim());
    if (params.limit) searchParams.set('limit', String(params.limit));
    const qs = searchParams.toString();
    return fetchJson<HiddenSpotsResponse>(
      `${API_BASE}/places/${encodeURIComponent(params.slug)}/hidden-spots${qs ? `?${qs}` : ''}`,
    );
  },

  // Search
  search: (params: {
    q: string;
    town?: string;
    withinMinutes?: number;
    facets?: Facet[];
    radiusM?: 5000 | 10000 | 15000 | 25000;
    lang?: Language;
  }) => {
    const searchParams = new URLSearchParams();
    searchParams.set('q', params.q);
    if (params.town) searchParams.set('town', params.town);
    if (params.withinMinutes) searchParams.set('within', params.withinMinutes.toString());
    if (params.facets?.length) searchParams.set('facets', params.facets.join(','));
    if (params.radiusM) searchParams.set('radiusM', params.radiusM.toString());
    if (params.lang) searchParams.set('lang', params.lang);

    return fetchJson<SearchResponse>(`${API_BASE}/search?${searchParams}`);
  },

  suggest: (q: string, lang: Language = 'ta') =>
    fetchJson<SuggestResponse>(
      `${API_BASE}/search/suggest?q=${encodeURIComponent(q)}&lang=${lang}`,
    ),

  // Reach
  reach: (townSlug: string, withinMinutes: number, facets?: Facet[]) => {
    const searchParams = new URLSearchParams();
    searchParams.set('town', townSlug);
    searchParams.set('within', withinMinutes.toString());
    if (facets?.length) searchParams.set('facets', facets.join(','));

    return fetchJson<ReachResponse>(`${API_BASE}/reach?${searchParams}`);
  },

  // Nearby
  nearby: (params: {
    lat: number;
    lon: number;
    radiusM: 5000 | 10000 | 15000 | 25000;
    facets?: Facet[];
    lang?: Language;
  }) =>
    fetchJson<NearbyResponse>(`${API_BASE}/nearby`, {
      method: 'POST',
      body: JSON.stringify(params),
    }),

  // Foreground Live Location
  startLocation: (params?: { source?: 'PWA'; ttlSeconds?: number }) =>
    fetchJson<{
      session: LocationSessionDto;
      telegramLinked: boolean;
      notificationsEnabled: boolean;
    }>(`${API_BASE}/location/start`, {
      method: 'POST',
      body: JSON.stringify(params ?? {}),
    }),

  updateLocation: (params: {
    lat: number;
    lon: number;
    accuracy?: number;
    sessionId?: string;
    radiusM?: 5000 | 10000 | 15000 | 25000;
    facets?: Facet[];
    limit?: number;
    /** True for a user-initiated share, which should answer immediately. */
    explicit?: boolean;
  }) =>
    fetchJson<LocationUpdateResponse>(`${API_BASE}/location/update`, {
      method: 'POST',
      body: JSON.stringify(params),
    }),

  stopLocation: (sessionId?: string) =>
    fetchJson<{ stopped: boolean }>(`${API_BASE}/location/stop`, {
      method: 'POST',
      body: JSON.stringify(sessionId ? { sessionId } : {}),
    }),

  locationStatus: () => fetchJson<LocationStatusResponse>(`${API_BASE}/location/status`),

  // Ask the linked Telegram chat for a nearby digest after a website search action.
  telegramDigest: (params: {
    lat?: number;
    lon?: number;
    radiusM?: 5000 | 10000 | 15000 | 25000;
    town?: string;
  }) =>
    fetchJson<{ queued: boolean; reason?: string }>(`${API_BASE}/telegram/digest`, {
      method: 'POST',
      body: JSON.stringify(params),
    }),

  // Social Media Recommendations (Geoapify Places + YouTube + Instagram + Facebook)
  socialRecommend: (params?: {
    query?: string;
    instagramUrl?: string;
    lat?: number;
    lon?: number;
    radiusM?: 5000 | 10000 | 15000 | 25000;
    facets?: Facet[];
  }) => {
    if (!params?.instagramUrl) {
      const sp = new URLSearchParams();
      if (params?.query) sp.set('q', params.query);
      if (typeof params?.lat === 'number') sp.set('lat', String(params.lat));
      if (typeof params?.lon === 'number') sp.set('lon', String(params.lon));
      if (params?.radiusM) sp.set('radiusM', String(params.radiusM));
      if (params?.facets?.length) sp.set('facets', params.facets.join(','));
      const qs = sp.toString();
      return fetchJson<SocialRecommendResponse>(
        `${API_BASE}/social/recommend${qs ? `?${qs}` : ''}`,
      );
    }
    return fetchJson<SocialRecommendResponse>(`${API_BASE}/social/recommend`, {
      method: 'POST',
      body: JSON.stringify(params),
    });
  },

  getInstagramOAuthInfo: () =>
    fetchJson<MetaInstagramOAuthInfo>(`${API_BASE}/social/instagram/oauth`),

  exchangeInstagramOAuthCode: (code: string, state?: string) =>
    fetchJson<{ ok: boolean; reason?: string; message?: string; instagramUsername?: string | null }>(
      `${API_BASE}/social/instagram/oauth`,
      {
        method: 'POST',
        body: JSON.stringify({ code, state }),
      },
    ),

  // Pack
  packManifest: (corridor: string) =>
    fetchJson<PackManifest>(`${API_BASE}/trip/${corridor}/pack`),

  // Preferences
  getPreferences: () => fetchJson<PreferenceDto>(`${API_BASE}/preferences`),

  updatePreferences: (patch: Partial<{
    radiusM: 5000 | 10000 | 15000 | 25000;
    facets: Facet[];
    language: Language;
    quietStart: string | null;
    quietEnd: string | null;
    notificationsEnabled: boolean;
    digestMode: boolean;
    pausedUntil: string | null;
    notifyOnArrival: boolean;
    notifyOnSearch: boolean;
    safetyAlertsEnabled: boolean;
    safetyRadiusM: 5000 | 10000 | 15000 | 25000;
    safetyVideoLanguage: AlertVideoPreference;
  }>) =>
    fetchJson<PreferenceDto>(`${API_BASE}/preferences`, {
      method: 'PATCH',
      body: JSON.stringify(patch),
    }),

  // Safety alerts
  alerts: (params?: { lat?: number | null; lon?: number | null; radiusM?: number; lang?: Language }) => {
    const searchParams = new URLSearchParams();
    if (params?.lat != null && params?.lon != null) {
      searchParams.set('lat', params.lat.toString());
      searchParams.set('lon', params.lon.toString());
    }
    if (params?.radiusM) searchParams.set('radiusM', params.radiusM.toString());
    if (params?.lang) searchParams.set('lang', params.lang);
    const suffix = searchParams.size > 0 ? `?${searchParams.toString()}` : '';
    return fetchJson<AlertsResponse>(`${API_BASE}/alerts${suffix}`);
  },

  refreshAlerts: (params?: { lat?: number; lon?: number; radiusM?: number }) =>
    fetchJson<AlertsResponse>(`${API_BASE}/alerts`, {
      method: 'POST',
      body: JSON.stringify(params ?? {}),
    }),

  activatePlan: (code: string) =>
    fetchJson<{ planTier: 'PRO'; activated: boolean; message: string }>(
      `${API_BASE}/plan/activate`,
      {
        method: 'POST',
        body: JSON.stringify({ code }),
      },
    ),

  alertVideo: (alertId: string, language: string) =>
    fetchJson<{ video: AlertVideoDto | null }>(
      `${API_BASE}/alerts/${encodeURIComponent(alertId)}/video?language=${encodeURIComponent(language)}`,
    ),

  // Trips
  createTrip: (params: { corridor: string; startsAt: string; endsAt: string }) =>
    fetchJson<TripDto & { pack: PackSummary; homeRadiusBypassed: boolean }>(`${API_BASE}/trips`, {
      method: 'POST',
      body: JSON.stringify(params),
    }),

  getTrip: (tripId: string) =>
    fetchJson<TripDto & { stops: TripStopDto[]; pack: PackSummary }>(`${API_BASE}/trips/${tripId}`),

  cancelTrip: (tripId: string) =>
    fetchJson<{ deleted: boolean; tripId: string }>(`${API_BASE}/trips/${tripId}`, {
      method: 'DELETE',
    }),

  // Telegram
  createTelegramLink: () =>
    fetchJson<TelegramLinkResponse>(`${API_BASE}/telegram/link`, {
      method: 'POST',
    }),

  checkTelegramLink: (token: string) =>
    fetchJson<TelegramLinkStatus>(`${API_BASE}/telegram/link/status`, {
      method: 'POST',
      body: JSON.stringify({ token }),
    }),

  unlinkTelegram: () =>
    fetchJson<{ unlinked: boolean; notificationsEnabled: boolean }>(`${API_BASE}/telegram/unlink`, {
      method: 'POST',
    }),

  telegramArrival: (params: {
    /** Optional legacy field; the device cookie is authoritative. */
    deviceId?: string;
    placeId: string;
    lat: number;
    lon: number;
    source: 'PWA' | 'TELEGRAM_LIVE';
    trigger: 'GEOFENCE' | 'MANUAL_CHECKIN' | 'SEARCH' | 'RADIUS_EXPAND';
  }) =>
    fetchJson<{
      sent: boolean;
      reason?: string;
      placesCount?: number;
      topSlug?: string;
    }>(`${API_BASE}/telegram/arrival`, {
      method: 'POST',
      body: JSON.stringify(params),
    }),

  // Corrections
  submitCorrection: (params: {
    placeSlug: string;
    field: CorrectionField;
    message: string;
    channel?: 'WEB';
    website?: string;
  }) =>
    fetchJson<{
      id?: string;
      status: CorrectionStatus;
      receivedAt: string;
      message: { en: string; ta: string };
    }>(`${API_BASE}/corrections`, {
      method: 'POST',
      body: JSON.stringify(params),
    }),
};
