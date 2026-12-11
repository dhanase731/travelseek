import { create } from 'zustand';
import { persist } from 'zustand/middleware';
import type {
  BaseTownDto,
  ClaimDto,
  Distance,
  Dossier,
  HiddenSpotDto,
  HiddenSpotMediaDto,
  HiddenSpotsResponse,
  ImageDto,
  LastMileDto,
  AccessWindowDto,
  Localized,
  MediaSpotDTO,
  NearbyResponse,
  PlaceCard,
  PlaceSourceVideoLink,
  PlaceVerificationStatus,
  PlacesResponse,
  PreferenceDto,
  ReachResponse,
  SearchIntent,
  SearchResponse,
  SourceDto,
  SuggestResponse,
  Suggestion,
  TaxonomyResponse,
  TownDto,
  UnverifiedDiscoverySpot,
  ZeroResult,
} from '@/lib/types';
import type { AccessStatus, Facet, Language } from '@/lib/taxonomy';
import type { PackManifest, PackSummary } from '@/lib/trip/manifest';

export type {
  AccessStatus,
  AccessWindowDto,
  BaseTownDto,
  ClaimDto,
  Distance,
  Dossier,
  Facet,
  HiddenSpotDto,
  HiddenSpotMediaDto,
  HiddenSpotsResponse,
  ImageDto,
  Language,
  LastMileDto,
  Localized,
  NearbyResponse,
  PackManifest,
  PackSummary,
  PlaceCard,
  PlaceSourceVideoLink,
  PlaceVerificationStatus,
  PlacesResponse,
  PreferenceDto,
  ReachResponse,
  SearchIntent,
  SearchResponse,
  SourceDto,
  SuggestResponse,
  Suggestion,
  TaxonomyResponse,
  UnverifiedDiscoverySpot,
  ZeroResult,
};

export type DistanceKind = Distance['kind'];

export type TownCard = TownDto;

export type TownsResponse = {
  count: number;
  towns: TownCard[];
};

export type TripStatus = 'PLANNED' | 'CANCELLED' | 'COMPLETED';

export type TripDto = {
  tripId: string;
  corridor: string;
  corridorLabel: Localized;
  startsAt: string;
  endsAt: string;
  status: TripStatus;
  createdAt: string;
};

export type TripStopDto = {
  slug: string;
  name: Localized;
  order: number;
  driveMinutes: number | null;
  notifiedAt: string | null;
};

export type TelegramLinkResponse = {
  token: string;
  code: string;
  deepLink: string;
  expiresIn: number;
  expiresAt: string;
  botUsername: string;
};

export type TelegramLinkStatus = {
  status: 'PENDING' | 'LINKED' | 'EXPIRED' | 'INVALID';
  expiresAt: string | null;
  linkedAt: string | null;
  botUsername: string;
};

export type TelegramArrivalResponse = {
  sent: boolean;
  reason?: string;
  placesCount?: number;
  topSlug?: string;
};

export type CorrectionStatus = 'OPEN' | 'TRIAGED' | 'ACCEPTED' | 'REJECTED';

export type LocationSessionDto = {
  id: string;
  deviceId: string;
  source: 'PWA' | 'TELEGRAM_LIVE';
  startedAt: string;
  lastLocationAt: string;
  expiresAt: string;
  status: 'ACTIVE' | 'EXPIRED';
};

export type LocationUpdateResponse = {
  session: LocationSessionDto;
  inRegion: boolean;
  radiusM: number;
  count: number;
  places: NearbyResponse['places'];
  unverifiedSpots?: NearbyResponse['unverifiedSpots'];
  hull: NearbyResponse['hull'];
  telegramLinked: boolean;
  telegram: {
    sent: boolean;
    reason?: string;
    placesCount?: number;
    topSlug?: string;
    distanceBand?: string;
    platforms?: { youtube: number; instagram: number; facebook: number };
  };
};

export type LocationStatusResponse = {
  active: boolean;
  session: LocationSessionDto | null;
  telegramLinked: boolean;
  notificationsEnabled: boolean;
};

export type SocialRecommendedPlaceDto = {
  id: string;
  slug: string;
  name: string;
  nameTa: string;
  summary: string;
  lat: number;
  lon: number;
  distanceM: number | null;
  rating: number | null;
  reviewCount: number | null;
  photos: string[];
  source: 'CATALOG' | 'GEOAPIFY' | 'WEB_TOURISM';
  dossierUrl: string | null;
  directionsUrl: string;
  wikipedia: {
    title: string;
    summary: string;
    historyExcerpt: string | null;
    pageUrl: string;
    thumbnailUrl: string | null;
  } | null;
  matchedSignals: Array<{ platform: 'YOUTUBE' | 'INSTAGRAM' | 'FACEBOOK'; title: string; url: string }>;
  recommendationScore: number;
};

export type PlaceSocialMediaDto = {
  id: string;
  platform: 'INSTAGRAM' | 'FACEBOOK' | 'YOUTUBE' | 'TIKTOK';
  platformId: string;
  mediaType: string;
  url: string;
  thumbnailUrl: string | null;
  caption: string | null;
  title: string | null;
  authorHandle: string | null;
  locationLabel: string | null;
  engagement: {
    views?: number;
    likes?: number;
    comments?: number;
    shares?: number;
    plays?: number;
  };
  postedAt: string | null;
  distanceM: number | null;
};

export type PlaceMediaResponse = {
  slug: string;
  media: PlaceSocialMediaDto[];
  count: number;
  generatedAt: string;
};

export type { MediaSpotDTO } from '@/lib/media/types';

export type SocialFenceLinkDto = {
  /** Recommendation id; for catalog/web places this equals the slug. */
  placeId: string;
  placeSlug: string;
  placeName: string;
  placeNameTa: string | null;
  matchedBy: 'NAME' | 'LOCATION_TAG' | 'HASHTAG';
  matchScore: number;
};

export type SocialFenceStatsDto = {
  kept: number;
  noPlace: number;
  outsideRadius: number;
  duplicate: number;
};

export type SocialRecommendResponse = {
  query: string;
  analyzedInstagramUrl: {
    id: string;
    shortcode: string;
    url: string;
    title: string;
    caption: string;
    hashtags: string[];
    mentionedLocations: string[];
    source: string;
  } | null;
  places: SocialRecommendedPlaceDto[];
  youtube: Array<
    {
      videoId: string;
      url: string;
      title: string;
      channelTitle: string;
      description: string;
      thumbnailUrl?: string;
      mentionedLocations: string[];
      source: string;
      publishedAt?: string;
    } & SocialFenceLinkDto
  >;
  instagram: Array<
    {
      id: string;
      shortcode: string;
      url: string;
      title: string;
      caption: string;
      hashtags: string[];
      mentionedLocations: string[];
      thumbnailUrl?: string;
      source: string;
      publishedAt?: string;
    } & SocialFenceLinkDto
  >;
  facebook: Array<
    {
      id: string;
      url: string;
      title: string;
      caption: string;
      authorHandle: string | null;
      thumbnailUrl?: string;
      mentionedLocations: string[];
      hashtags: string[];
      source: string;
      publishedAt?: string;
    } & SocialFenceLinkDto
  >;
  /** Social posts already stored in the database, grouped by their spot. */
  mediaSpots: MediaSpotDTO[];
  providers: {
    geoapify: 'active' | 'unconfigured';
    youtube: 'youtube_api' | 'firecrawl_oembed' | 'none';
    instagram: 'graph_api' | 'firecrawl' | 'public_rss' | 'none';
    facebook: 'firecrawl' | 'none';
    stored: {
      spots: number;
      media: number;
      byPlatform: Record<string, number>;
    };
    live: {
      spots: number;
      media: number;
      byPlatform: Record<string, number>;
      cached: boolean;
      runId: string | null;
    };
    instagramOAuth: {
      configuredForDeploy: boolean;
      redirectUri: string;
      connected: boolean;
    };
    fence?: {
      radiusM: number | null;
      youtube: SocialFenceStatsDto;
      instagram: SocialFenceStatsDto;
      facebook: SocialFenceStatsDto;
      mediaSpots: { kept: number; dropped: number };
    };
  };
};

export type MetaInstagramOAuthInfo = {
  authUrl: string;
  state: string;
  clientId: string;
  configId: string;
  redirectUri: string;
  hasAppSecret: boolean;
  hasInstagramToken: boolean;
  hasBusinessAccountId: boolean;
  postDeployNote: string;
};

interface AppState {
  language: Language;
  setLanguage: (lang: Language) => void;
  deviceId: string | null;
  setDeviceId: (id: string) => void;
  isFilterOpen: boolean;
  setFilterOpen: (open: boolean) => void;
  activeBaseTown: string | null;
  setActiveBaseTown: (town: string | null) => void;
  activeFacets: Facet[];
  setActiveFacets: (facets: Facet[]) => void;
  activeWithinMinutes: number;
  setActiveWithinMinutes: (minutes: number) => void;
  liveLocationEnabled: boolean;
  setLiveLocationEnabled: (enabled: boolean) => void;
  liveUserLocation: { lat: number; lon: number; accuracy?: number } | null;
  setLiveUserLocation: (pos: { lat: number; lon: number; accuracy?: number } | null) => void;
}

export const useAppStore = create<AppState>()(
  persist(
    (set) => ({
      language: 'en',
      setLanguage: (lang) => set({ language: lang }),
      deviceId: null,
      setDeviceId: (id) => set({ deviceId: id }),
      isFilterOpen: false,
      setFilterOpen: (open) => set({ isFilterOpen: open }),
      activeBaseTown: null,
      setActiveBaseTown: (town) => set({ activeBaseTown: town }),
      activeFacets: [],
      setActiveFacets: (facets) => set({ activeFacets: facets }),
      activeWithinMinutes: 60,
      setActiveWithinMinutes: (minutes) => set({ activeWithinMinutes: minutes }),
      liveLocationEnabled: false,
      setLiveLocationEnabled: (enabled) => set({ liveLocationEnabled: enabled }),
      liveUserLocation: null,
      setLiveUserLocation: (pos) => set({ liveUserLocation: pos }),
    }),
    {
      name: 'wild-atlas-app',
      partialize: (state) => ({
        language: state.language,
        activeBaseTown: state.activeBaseTown,
        activeFacets: state.activeFacets,
        activeWithinMinutes: state.activeWithinMinutes,
      }),
    },
  ),
);
