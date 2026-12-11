import { randomUUID } from 'node:crypto';
import { ensureHomeGeohash } from '@/db/queries/devices';
import { deactivateChatConnection } from '@/db/queries/location';
import { ensurePreference, getPreferenceForTelegram, recordDigest, recordSearchCell } from '@/db/queries/preferences';
import {
  getLastNotificationAt,
  getNotificationBudget,
  getNearbyCandidates,
  getPlaceIdBySlug,
  getRecentlyNotifiedPlaceIds,
  insertNotificationBatch,
} from '@/db/queries/telegram';
import { hasActiveTrip } from '@/db/queries/trips';
import { getDossier } from '@/db/queries/dossier';
import { env } from '@/lib/env';
import { decodeGeohash, distanceBand, encodeGeohash, haversineMeters, inRegion } from '@/lib/geo';
import { logEvent } from '@/lib/logger';
import { sendSafetyAlertsForDevice } from '@/lib/alerts/deliver';
import { loadStoredMediaSpots } from '@/lib/media/discover';
import { searchPlacesNearby, toNearbyPlaceCard } from '@/lib/places/geoapify';
import {
  discoverSocialVideoSignals,
  type SocialVideoSignalSet,
} from '@/lib/social/recommend';
import { fenceSocialItems } from '@/lib/social/fence';
import type { Facet, Language } from '@/lib/taxonomy';
import type { Dossier, PlaceCard } from '@/lib/types';
import { sendMediaGroup, sendMessage } from './api';
import { evaluateBudget, type BudgetReason } from './budget';
import { selectTopCandidates, type RecommendationCandidate } from './recommend';
import { routeDistanceMeters } from './route';
import {
  renderArrivalCard,
  renderDigest,
  renderPlaceAlbumCaption,
  renderUnverifiedOnly,
  type ArrivalPost,
  type DigestPlace,
} from './templates';
import {
  discoverTourismSpotsNearby,
  mergeNearbyDiscovery,
} from '@/lib/places/web-tourism-discovery';
import type {
  WebTourismSpot,
  WebTourismVideoSignal,
} from '@/lib/places/web-tourism-discovery';
import type { UnverifiedDiscoverySpot } from '@/lib/types';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** An arrival card is only honest within 2 km of the access point. */
const ARRIVAL_RADIUS_M = 2_000;
const RECENT_POST_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;

const TELEGRAM_IMAGE_HOST_RE = /^https:\/\//i;

/** Telegram fetches photos itself, so relative/proxy URLs need an HTTPS origin. */
const absoluteTelegramImage = (url: string | null | undefined, siteUrl: string): string | null => {
  if (!url) return null;
  const trimmed = url.trim();
  if (TELEGRAM_IMAGE_HOST_RE.test(trimmed)) return trimmed;
  if (trimmed.startsWith('/') && TELEGRAM_IMAGE_HOST_RE.test(siteUrl)) {
    return `${siteUrl.replace(/\/$/, '')}${trimmed}`;
  }
  return null;
};

const uniqueStrings = (values: Array<string | null | undefined>): string[] => {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const value of values) {
    if (!value || seen.has(value)) continue;
    seen.add(value);
    out.push(value);
  }
  return out;
};

const postTimestamp = (value: Date | string | null | undefined): string | null => {
  if (!value) return null;
  const date = value instanceof Date ? value : new Date(value);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
};

const normalizePlaceName = (value: string): string =>
  value
    .toLowerCase()
    .replace(/\b(the|sri|shri|arulmigu)\b/g, ' ')
    .replace(/[^a-z0-9]/g, '');

export const candidateFromPlace = (
  place: PlaceCard,
  center: { lat: number; lon: number },
): RecommendationCandidate => {
  const distanceM =
    place.distance?.kind === 'CROW'
      ? place.distance.crowM
      : haversineMeters(center, place.accessPoint);
  const gem = place.hiddenGemScore ?? 55;
  return {
    ...place,
    id: place.slug,
    distanceM,
    obscurityScore: Math.min(1, Math.max(0, gem / 100)),
    narrativeScore: Math.min(1, place.summary.en.length / 180),
    risingScore: place.verificationStatus === 'VERIFIED' ? 0.8 : 0.5,
  };
};

/**
 * Matches a radius place to its own web/social discovery spot (by name or proximity)
 * and merges any source video links already attached to the place card.
 */
export const socialVideosForPlace = (
  place: PlaceCard,
  webSpots: Array<{
    name: string;
    lat: number;
    lon: number;
    videos: WebTourismVideoSignal[];
  }>,
): WebTourismVideoSignal[] => {
  const key = normalizePlaceName(place.name.en);
  const matched = webSpots.find((spot) => {
    const spotKey = normalizePlaceName(spot.name);
    if (
      key.length >= 4 &&
      (spotKey === key || spotKey.includes(key) || key.includes(spotKey))
    ) {
      return true;
    }
    return haversineMeters(place.accessPoint, { lat: spot.lat, lon: spot.lon }) <= 250;
  });

  const videos: WebTourismVideoSignal[] = [];
  const seen = new Set<string>();
  const push = (video: WebTourismVideoSignal): void => {
    if (!video.url || seen.has(video.url)) return;
    seen.add(video.url);
    videos.push(video);
  };

  for (const video of matched?.videos ?? []) push(video);
  for (const link of place.sourceLinks ?? []) {
    push({
      platform: link.platform,
      title: link.title,
      url: link.url,
      thumbnailUrl: link.thumbnailUrl ?? null,
      channelTitle: link.channelOrHandle ?? null,
    });
  }

  return videos.slice(0, 6);
};

export type DigestSource = 'TELEGRAM' | 'TELEGRAM_LIVE' | 'PWA';

export type NotifyDigestInput = {
  deviceId: string;
  chatId: string;
  lat: number;
  lon: number;
  source: DigestSource;
  /** True when the user explicitly shared location via Telegram /nearby or attachment. */
  explicitNearby?: boolean;
  /** What triggered this notification */
  trigger?: 'DIGEST' | 'ARRIVAL' | 'SEARCH' | 'RADIUS_EXPAND';
  /** Merged map places (DB + Google + web/social) so the digest matches the visible radius. */
  extraCandidates?: PlaceCard[];
  /** Effective radius of the live-location request; defaults to the saved preference. */
  radiusM?: number;
  /**
   * The place the user is looking at. Arrival triggers use it to build a
   * gate-countdown card instead of a generic radius digest.
   */
  focusPlace?: Dossier | null;
};

export type NotifyDigestResult =
  | {
      sent: true;
      placesCount: number;
      topSlug?: string;
      distanceBand?: string;
      unverifiedCount?: number;
      platforms: { youtube: number; instagram: number; facebook: number };
    }
  | {
      sent: false;
      reason:
        | 'NOTIFICATIONS_OFF'
        | 'OUTSIDE_REGION'
        | 'NO_PLACES'
        | 'QUIET_HOURS'
        | 'PAUSED'
        | 'HOME_AREA'
        | 'DAILY_LIMIT'
        | 'COOLDOWN'
        | 'OUTSIDE_RADIUS'
        | 'SEND_FAILED'
        | 'SEND_SKIPPED';
      language: Language;
      sendReason?: string;
    };

const toIso = (value: Date | string | null): string | null => {
  if (!value) return null;
  const date = value instanceof Date ? value : new Date(value);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
};

const mapBudgetReason = (
  reason: BudgetReason,
): Extract<NotifyDigestResult, { sent: false }>['reason'] => {
  switch (reason) {
    case 'QUIET_HOURS':
      return 'QUIET_HOURS';
    case 'PAUSED':
      return 'PAUSED';
    case 'HOME_RADIUS_WITHOUT_TRIP':
      return 'HOME_AREA';
    case 'DAILY_LIMIT':
      return 'DAILY_LIMIT';
    case 'BATCH_DEFER':
      return 'COOLDOWN';
    case 'NOTIFICATIONS_OFF':
      return 'NOTIFICATIONS_OFF';
    default:
      return 'OUTSIDE_RADIUS';
  }
};

/**
 * Evaluates arrival proximity candidates, anti-spam budgets, road-route distances, and sends
 * up to 3 nearby recommendations to the user's linked Telegram chat without persisting lat/lon.
 */
export const evaluateAndSendTelegramDigest = async (
  input: NotifyDigestInput,
): Promise<NotifyDigestResult> => {
  await ensurePreference(input.deviceId);
  const preference = await getPreferenceForTelegram(input.deviceId);
  const lang: Language = preference?.language ?? 'ta';

  if (!preference) {
    return { sent: false, reason: 'NOTIFICATIONS_OFF', language: lang };
  }

  // Check trigger-specific preferences. A manual check-in is an explicit
  // request, so it can still send even when passive arrival alerts are off.
  const trigger = input.trigger ?? (input.explicitNearby ? 'SEARCH' : 'DIGEST');

  // Safety is evaluated before every travel-notification gate. A RED alert
  // must still arrive when place notifications, quiet hours or pause are on.
  // AMBER only rides an explicit search/arrival; passive live-location pings
  // only look for RED so an advisory cannot become a ping stream.
  await sendSafetyAlertsForDevice({
    deviceId: input.deviceId,
    chatId: input.chatId,
    lat: input.lat,
    lon: input.lon,
    language: lang,
    only:
      input.explicitNearby || trigger === 'ARRIVAL' || trigger === 'SEARCH'
        ? ['RED', 'AMBER']
        : ['RED'],
    max: 2,
  }).catch((error) => {
    logEvent('warn', {
      outcome: 'safety_alert_delivery_failed',
      reason: error instanceof Error ? error.message : 'unknown',
    });
  });

  if (trigger === 'ARRIVAL' && !input.explicitNearby && !preference.notify_on_arrival) {
    return { sent: false, reason: 'NOTIFICATIONS_OFF', language: lang };
  }
  if (trigger === 'SEARCH' && !input.explicitNearby && !preference.notify_on_search) {
    return { sent: false, reason: 'NOTIFICATIONS_OFF', language: lang };
  }

  if (!input.explicitNearby && !preference.notifications_enabled) {
    return { sent: false, reason: 'NOTIFICATIONS_OFF', language: lang };
  }

  const homeGeohash5 = await ensureHomeGeohash(input.deviceId, input.lat, input.lon);
  const homeCenter = decodeGeohash(homeGeohash5);
  const homeDistanceM = homeCenter
    ? haversineMeters({ lat: input.lat, lon: input.lon }, homeCenter)
    : null;

  if (!inRegion(input.lat, input.lon)) {
    return { sent: false, reason: 'OUTSIDE_REGION', language: lang };
  }

  // Keep the exact search point (geohash cell ≈ a few metres) so a later
  // /radius retry runs the same area. It is only used for retries and is
  // cleared from use after 24 hours.
  await recordSearchCell(input.deviceId, encodeGeohash(input.lat, input.lon, 9));

  /**
   * A per-place arrival card. This path is deliberately separate from the
   * radius digest: it answers "I am at this place", not "what else is near
   * me", and it refuses to claim arrival from far away.
   */
  const sendArrivalCard = async (): Promise<NotifyDigestResult | null> => {
    const focus = input.focusPlace;
    if (!focus) return null;

    const distanceM = haversineMeters(
      { lat: input.lat, lon: input.lon },
      focus.accessPoint,
    );
    if (distanceM > ARRIVAL_RADIUS_M) {
      return { sent: false, reason: 'OUTSIDE_RADIUS', language: lang };
    }

    const placeId = await getPlaceIdBySlug(focus.slug).catch(() => null);

    if (!input.explicitNearby) {
      const budget = await getNotificationBudget(input.deviceId);
      const activeTrip = await hasActiveTrip(input.deviceId);
      const decision = evaluateBudget({
        notificationsEnabled: preference.notifications_enabled,
        quietStart: preference.quiet_start,
        quietEnd: preference.quiet_end,
        pausedUntil: toIso(preference.paused_until),
        hasActiveTrip: activeTrip,
        // Arrival happens away from home by definition; home-radius suppression
        // would otherwise block every card near the user's own city.
        homeDistanceM: null,
        sentToday: budget.sentToday,
        lastSentAt: budget.lastSentAt,
        placeLastSentAt: null,
        distanceM,
        radiusM: ARRIVAL_RADIUS_M,
        recommendable: true,
        timezone: preference.timezone,
      });
      if (!decision.allowed) {
        logEvent('info', {
          outcome: 'telegram_arrival_blocked',
          kind: input.source,
          reason: decision.reason,
        });
        return { sent: false, reason: mapBudgetReason(decision.reason), language: lang };
      }
    }

    const focusCard: PlaceCard = {
      slug: focus.slug,
      name: focus.name,
      summary: focus.summary,
      facets: focus.facets,
      accessStatus: focus.accessStatus,
      accessPoint: focus.accessPoint,
      accessPointLabel: focus.accessPointLabel,
      lastVerifiedAt: focus.lastVerifiedAt,
      thumbnailUrl: focus.images[0]?.url ?? null,
      distance: { kind: 'CROW', crowM: Math.round(distanceM) },
    };

    const [storedSpots, liveSignals] = await Promise.all([
      loadStoredMediaSpots({ placeSlugs: [focus.slug], limit: 4 }).catch(() => []),
      discoverSocialVideoSignals({
        anchors: [
          {
            name: focus.name.en,
            nameTa: focus.name.ta,
            facets: focus.facets,
          },
        ],
        areaName: focus.name.en,
        limit: 4,
      }).catch((): SocialVideoSignalSet => ({ youtube: [], instagram: [], facebook: [] })),
    ]);

    const storedPosts: ArrivalPost[] = storedSpots.flatMap((spot) =>
      spot.media
        .filter((item) => item.platform !== 'TIKTOK')
        .map((item) => ({
          platform: item.platform as ArrivalPost['platform'],
          title: item.title || item.caption || spot.name,
          url: item.url,
          thumbnailUrl: item.thumbnailUrl,
          postedAt: postTimestamp(item.postedAt),
        })),
    );

    const liveCandidates: ArrivalPost[] = [
      ...liveSignals.youtube.map((video) => ({
        platform: 'YOUTUBE' as const,
        title: video.title,
        url: video.url,
        thumbnailUrl: video.thumbnailUrl,
        postedAt: postTimestamp(video.publishedAt),
      })),
      ...liveSignals.instagram.map((video) => ({
        platform: 'INSTAGRAM' as const,
        title: video.title,
        url: video.url,
        thumbnailUrl: video.thumbnailUrl,
        postedAt: postTimestamp(video.publishedAt),
      })),
      ...liveSignals.facebook.map((video) => ({
        platform: 'FACEBOOK' as const,
        title: video.title,
        url: video.url,
        thumbnailUrl: video.thumbnailUrl,
        postedAt: postTimestamp(video.publishedAt),
      })),
    ];

    const fenced = fenceSocialItems(
      liveCandidates,
      [
        {
          id: focus.slug,
          slug: focus.slug,
          name: focus.name.en,
          nameTa: focus.name.ta,
          distanceM,
        },
      ],
      { radiusM: ARRIVAL_RADIUS_M },
    );

    const byUrl = new Map<string, ArrivalPost>();
    for (const post of [...storedPosts, ...fenced.kept]) {
      if (!post.url || byUrl.has(post.url)) continue;
      byUrl.set(post.url, post);
    }
    const allPosts = Array.from(byUrl.values()).sort((a, b) => {
      const aTime = a.postedAt ? Date.parse(a.postedAt) : 0;
      const bTime = b.postedAt ? Date.parse(b.postedAt) : 0;
      return (Number.isFinite(bTime) ? bTime : 0) - (Number.isFinite(aTime) ? aTime : 0);
    });
    const nowMs = Date.now();
    const recentPosts = allPosts
      .filter((post) => {
        if (!post.postedAt) return false;
        const time = Date.parse(post.postedAt);
        return Number.isFinite(time) && nowMs - time <= RECENT_POST_WINDOW_MS;
      })
      .slice(0, 3);
    const olderPosts = allPosts
      .filter((post) => !recentPosts.some((recent) => recent.url === post.url))
      .slice(0, 2);

    const siteUrl = env.SITE_URL.replace(/\/$/, '');
    const imageUrls = uniqueStrings([
      ...focus.images.map((image) => image.url),
      ...recentPosts.map((post) => post.thumbnailUrl ?? null),
    ])
      .map((url) => absoluteTelegramImage(url, siteUrl))
      .filter((url): url is string => Boolean(url))
      .slice(0, 3);

    let albumMessageId: number | null = null;
    if (imageUrls.length >= 2) {
      const album = await sendMediaGroup({
        chatId: input.chatId,
        media: imageUrls.map((url, index) => ({
          type: 'photo' as const,
          media: url,
          ...(index === 0
            ? {
                caption: renderPlaceAlbumCaption(
                  focusCard,
                  { window: focus.accessWindow, lastMile: focus.lastMile },
                  lang,
                ),
                parse_mode: 'HTML' as const,
              }
            : {}),
        })),
      });
      if (album.ok) {
        albumMessageId = album.firstMessageId;
      } else {
        logEvent('warn', {
          outcome: 'telegram_arrival_album_failed',
          reason: album.reason,
        });
      }
    }

    const { text, keyboard } = renderArrivalCard(focusCard, {
      distanceM,
      lang,
      window: focus.accessWindow,
      lastMile: focus.lastMile,
      recentPosts,
      olderPosts,
      origin: { lat: input.lat, lon: input.lon },
    });
    const sent = await sendMessage({
      chatId: input.chatId,
      text,
      replyMarkup: keyboard,
      replyToMessageId: albumMessageId,
    });

    const platforms = {
      youtube: allPosts.filter((post) => post.platform === 'YOUTUBE').length,
      instagram: allPosts.filter((post) => post.platform === 'INSTAGRAM').length,
      facebook: allPosts.filter((post) => post.platform === 'FACEBOOK').length,
    };

    if (!sent.ok) {
      if (sent.skipped) {
        return { sent: false, reason: 'SEND_SKIPPED', language: lang, sendReason: sent.reason };
      }
      if (sent.blocked) {
        await deactivateChatConnection(input.chatId);
      }
      await insertNotificationBatch({
        deviceId: input.deviceId,
        batchId: randomUUID(),
        places: [{ placeId, distanceM, score: 100 }],
        status: 'FAILED',
      });
      logEvent('warn', { outcome: 'telegram_arrival_send_failed', reason: sent.reason });
      return { sent: false, reason: 'SEND_FAILED', language: lang, sendReason: sent.reason };
    }

    await insertNotificationBatch({
      deviceId: input.deviceId,
      batchId: randomUUID(),
      places: [{ placeId, distanceM, score: 100 }],
      status: 'SENT',
    });
    await recordDigest(input.deviceId, encodeGeohash(input.lat, input.lon, 5));
    logEvent('info', {
      outcome: 'telegram_arrival_sent',
      kind: input.source,
      album: Boolean(albumMessageId),
      recentPosts: recentPosts.length,
      youtube: platforms.youtube,
      instagram: platforms.instagram,
      facebook: platforms.facebook,
    });

    return {
      sent: true,
      placesCount: 1,
      topSlug: focus.slug,
      distanceBand: distanceBand(distanceM) ?? undefined,
      platforms,
    };
  };

  if (trigger === 'ARRIVAL' && input.focusPlace) {
    const arrivalResult = await sendArrivalCard();
    if (arrivalResult) return arrivalResult;
  }

  const facets = (preference.facets ?? []) as Facet[];
  const effectiveRadiusM = input.radiusM ?? preference.radius_m;

  // Fetch web/social spots once. They feed both the candidate list and the
  // per-place video links, so the bot digest matches the map.
  let webSpots: WebTourismSpot[] = [];
  let unverifiedSpots: UnverifiedDiscoverySpot[] = [];
  let socialVideos: WebTourismVideoSignal[] = [];
  let areaLabel: string | null = null;
  try {
    const webDiscovery = await discoverTourismSpotsNearby({
      lat: input.lat,
      lon: input.lon,
      radiusM: effectiveRadiusM,
      facets,
    });
    webSpots = webDiscovery.spots;
    unverifiedSpots = webDiscovery.unverifiedSpots;
    socialVideos = webDiscovery.socialVideos;
    areaLabel = webDiscovery.areaLabel;
  } catch {
    // Social discovery is optional.
  }

  const candidates: RecommendationCandidate[] = await getNearbyCandidates({
    lat: input.lat,
    lon: input.lon,
    radiusM: effectiveRadiusM,
    facets,
    timezone: preference.timezone,
    limit: 20,
  });

  // Include the same web/social spots that the map shows, so a radius digest is
  // not limited to the small DB catalog. DB candidates come first and keep their
  // UUID ids (needed for route distance + notification history). Callers that
  // already merged the map places (PWA) pass them in; bot shares build them here.
  const extraPlaces: PlaceCard[] = input.extraCandidates?.length
    ? input.extraCandidates
    : mergeNearbyDiscovery({
        center: { lat: input.lat, lon: input.lon },
        radiusM: effectiveRadiusM,
        facets,
        dbPlaces: [],
        gpCards: [],
        webSpots,
        limit: 30,
      });

  for (const place of extraPlaces) {
    const distanceM = haversineMeters(
      { lat: input.lat, lon: input.lon },
      place.accessPoint,
    );
    if (distanceM > effectiveRadiusM) continue;

    const key = normalizePlaceName(place.name.en);
    const duplicate = candidates.some((candidate) => {
      const candidateKey = normalizePlaceName(candidate.name.en);
      if (
        key.length >= 4 &&
        (candidateKey === key ||
          candidateKey.includes(key) ||
          key.includes(candidateKey))
      ) {
        return true;
      }
      return haversineMeters(candidate.accessPoint, place.accessPoint) <= 250;
    });
    if (!duplicate) {
      candidates.push(
        candidateFromPlace(place, { lat: input.lat, lon: input.lon }),
      );
    }
  }

  // An explicit location share is a direct request: don't hide places that were
  // part of a recent automatic digest. Passive updates keep the 7-day filter.
  const recentlySent = input.explicitNearby
    ? new Set<string>()
    : await getRecentlyNotifiedPlaceIds(input.deviceId, 7);
  let eligible: RecommendationCandidate[] = candidates.filter(
    (candidate) => !recentlySent.has(candidate.id),
  );

  /**
   * A direct location share or /radius can still return unverified video leads
   * when no verified place matches. They are always labelled as unverified.
   */
  const sendUnverifiedOnly = async (): Promise<Extract<
    NotifyDigestResult,
    { sent: true }
  > | null> => {
    if (!input.explicitNearby || unverifiedSpots.length === 0) return null;

    const { text, keyboard } = renderUnverifiedOnly(unverifiedSpots, lang, {
      lat: input.lat,
      lon: input.lon,
      radiusM: effectiveRadiusM,
      searchQuery: areaLabel ?? null,
    });
    const sent = await sendMessage({ chatId: input.chatId, text, replyMarkup: keyboard });
    if (!sent.ok) {
      logEvent('warn', {
        outcome: 'telegram_unverified_send_failed',
        reason: sent.reason,
      });
      return null;
    }

    const platforms = { youtube: 0, instagram: 0, facebook: 0 };
    for (const spot of unverifiedSpots) {
      for (const link of spot.sourceLinks ?? []) {
        if (link.platform === 'YOUTUBE') platforms.youtube += 1;
        else if (link.platform === 'INSTAGRAM') platforms.instagram += 1;
        else if (link.platform === 'FACEBOOK') platforms.facebook += 1;
      }
    }

    await recordDigest(input.deviceId, encodeGeohash(input.lat, input.lon, 5));
    logEvent('info', {
      outcome: 'telegram_unverified_sent',
      kind: input.source,
      trigger: input.trigger,
      leads: unverifiedSpots.length,
      youtube: platforms.youtube,
      instagram: platforms.instagram,
      facebook: platforms.facebook,
    });

    return {
      sent: true,
      placesCount: 0,
      unverifiedCount: unverifiedSpots.length,
      platforms,
    };
  };

  if (eligible.length === 0) {
    const gpNearby = await searchPlacesNearby(
      input.lat,
      input.lon,
      effectiveRadiusM,
      undefined,
      undefined,
      'DISTANCE',
    );
    eligible = gpNearby.slice(0, 8).map((gp) => {
      const card = toNearbyPlaceCard(gp, { lat: input.lat, lon: input.lon });
      const dist = card.distance?.kind === 'CROW' ? card.distance.crowM : 5000;
      return {
        ...card,
        id: gp.place_id,
        distanceM: dist,
        obscurityScore: 0.4,
        narrativeScore: 0.5,
        risingScore: Math.min(1, (gp.rating ?? 4) / 5),
      };
    });
  }

  if (eligible.length === 0) {
    const unverifiedResult = await sendUnverifiedOnly();
    if (unverifiedResult) return unverifiedResult;
    return { sent: false, reason: 'NO_PLACES', language: lang };
  }

  const ranked = selectTopCandidates(
    eligible,
    { facets, radiusM: effectiveRadiusM },
    3,
  );

  const budget = await getNotificationBudget(input.deviceId);
  const activeTrip = await hasActiveTrip(input.deviceId);

  const winners: Array<(typeof ranked)[number] & { distanceM: number }> = [];
  let firstBlockedReason: BudgetReason = 'OUTSIDE_RADIUS';

  for (const candidate of ranked) {
    const isUuid = UUID_RE.test(candidate.id);
    const routed = isUuid
      ? await routeDistanceMeters({
          originLat: input.lat,
          originLon: input.lon,
          placeId: candidate.id,
          destinationLat: candidate.accessPoint.lat,
          destinationLon: candidate.accessPoint.lon,
        })
      : null;
    const placeLastSentAt = isUuid
      ? await getLastNotificationAt(input.deviceId, candidate.id)
      : null;
    const distanceM = routed ?? candidate.distanceM;

    // An explicit location share or /nearby is a direct request for a reply, so
    // it bypasses every notification limit (quiet hours, pause, daily cap,
    // batch window, place suppression). Automatic alerts keep all limits.
    const decision = evaluateBudget({
      notificationsEnabled: input.explicitNearby ? true : preference.notifications_enabled,
      quietStart: input.explicitNearby ? null : preference.quiet_start,
      quietEnd: input.explicitNearby ? null : preference.quiet_end,
      pausedUntil: input.explicitNearby ? null : toIso(preference.paused_until),
      hasActiveTrip: activeTrip,
      homeDistanceM: input.explicitNearby ? null : homeDistanceM,
      sentToday: input.explicitNearby ? 0 : budget.sentToday,
      lastSentAt: input.explicitNearby ? null : budget.lastSentAt,
      placeLastSentAt: input.explicitNearby ? null : placeLastSentAt,
      distanceM,
      radiusM: effectiveRadiusM,
      // Only DB places (UUID id) are recommendable; external web/Google leads are not
      recommendable: isUuid,
      timezone: preference.timezone,
    });

    if (decision.allowed) {
      winners.push({ ...candidate, distanceM });
    } else if (winners.length === 0) {
      firstBlockedReason = decision.reason;
    }

    if (winners.length >= 3) break;
  }

  if (winners.length === 0) {
    const unverifiedResult = await sendUnverifiedOnly();
    if (unverifiedResult) return unverifiedResult;
    const reason = mapBudgetReason(firstBlockedReason);
    logEvent('info', {
      outcome: 'telegram_budget_blocked',
      kind: input.source,
      reason: firstBlockedReason,
    });
    return { sent: false, reason, language: lang };
  }

  type SocialSignal = {
    platform: 'YOUTUBE' | 'INSTAGRAM' | 'FACEBOOK';
    title: string;
    url: string;
    thumbnailUrl?: string | null;
    channelTitle?: string | null;
    caption?: string;
    mentionedLocations?: string[];
  };

  // The web-tourism crawl is YouTube-heavy. Pull Instagram and Facebook from
  // the same social pipeline the map uses, then merge all three platforms.
  const socialSignals = await discoverSocialVideoSignals({
    anchors: [
      ...winners.map((winner) => ({
        name: winner.name.en,
        nameTa: winner.name.ta,
        facets: winner.facets,
      })),
      ...webSpots.slice(0, 8).map((spot) => ({
        name: spot.name,
        nameTa: null,
        facets: spot.facets,
      })),
    ],
    areaName: areaLabel,
    limit: 6,
  }).catch(
    (): SocialVideoSignalSet => ({ youtube: [], instagram: [], facebook: [] }),
  );

  const rawSocialSignals: SocialSignal[] = [
    ...socialSignals.youtube.map((video) => ({
      platform: 'YOUTUBE' as const,
      title: video.title,
      url: video.url,
      thumbnailUrl: video.thumbnailUrl,
      channelTitle: video.channelTitle,
      mentionedLocations: video.mentionedLocations,
    })),
    ...socialSignals.instagram.map((video) => ({
      platform: 'INSTAGRAM' as const,
      title: video.title,
      url: video.url,
      thumbnailUrl: video.thumbnailUrl,
      caption: video.caption,
      mentionedLocations: video.mentionedLocations,
    })),
    ...socialSignals.facebook.map((video) => ({
      platform: 'FACEBOOK' as const,
      title: video.title,
      url: video.url,
      thumbnailUrl: video.thumbnailUrl,
      channelTitle: video.authorHandle,
      caption: video.caption,
      mentionedLocations: video.mentionedLocations,
    })),
  ];

  const toVideoSignal = (signal: SocialSignal): WebTourismVideoSignal => ({
    platform: signal.platform,
    title: signal.title,
    url: signal.url,
    thumbnailUrl: signal.thumbnailUrl ?? null,
    channelTitle: signal.channelTitle ?? null,
  });

  const GENERIC_NAME_WORDS = new Set([
    'falls',
    'water',
    'temple',
    'hills',
    'view',
    'point',
    'lake',
    'park',
    'forest',
    'river',
  ]);

  const signalMatchesPlace = (place: PlaceCard, signal: SocialSignal): boolean => {
    const name = place.name.en.toLowerCase().trim();
    if (name.length < 4) return false;
    if (
      signal.mentionedLocations?.some((location) => {
        const loc = location.toLowerCase().trim();
        return loc.length >= 4 && (loc.includes(name) || name.includes(loc));
      })
    ) {
      return true;
    }
    const text = `${signal.title} ${signal.caption ?? ''}`.toLowerCase();
    if (text.includes(name)) return true;
    const distinctive = name
      .split(/\s+/)
      .find((word) => word.length >= 5 && !GENERIC_NAME_WORDS.has(word));
    return Boolean(distinctive && text.includes(distinctive));
  };

  const socialSignalsForPlace = (place: PlaceCard): WebTourismVideoSignal[] => {
    const matched: WebTourismVideoSignal[] = [];
    const seenPlatforms = new Set<string>();
    for (const signal of rawSocialSignals) {
      if (seenPlatforms.has(signal.platform)) continue;
      if (!signalMatchesPlace(place, signal)) continue;
      seenPlatforms.add(signal.platform);
      matched.push(toVideoSignal(signal));
      if (matched.length >= 3) break;
    }
    return matched;
  };

  const allSocialVideos: WebTourismVideoSignal[] = [];
  const seenSocialUrls = new Set<string>();
  for (const video of [...rawSocialSignals.map(toVideoSignal), ...socialVideos]) {
    if (!video.url || seenSocialUrls.has(video.url)) continue;
    seenSocialUrls.add(video.url);
    allSocialVideos.push(video);
  }

  const platformCounts = {
    youtube: allSocialVideos.filter((video) => video.platform === 'YOUTUBE').length,
    instagram: allSocialVideos.filter((video) => video.platform === 'INSTAGRAM').length,
    facebook: allSocialVideos.filter((video) => video.platform === 'FACEBOOK').length,
  };

  const digestPlaces: DigestPlace[] = winners.map((winner) => ({
    ...winner,
    distanceBand: distanceBand(winner.distanceM),
    distanceM: winner.distanceM,
    socialVideos: [
      ...socialVideosForPlace(winner, webSpots),
      ...socialSignalsForPlace(winner),
    ],
  }));

  // Rich digest card: a 2–3 photo album for the top place, then the digest text
  // with the inline keyboard as a reply. Telegram albums cannot carry buttons,
  // so the order matters. If fewer than two images resolve, skip the album.
  let digestAlbumMessageId: number | null = null;
  const topDigestPlace = digestPlaces[0] ?? null;
  if (topDigestPlace) {
    const topDossier = await getDossier(topDigestPlace.slug).catch(() => null);
    if (topDossier?.status === 'ok') {
      const siteUrl = env.SITE_URL.replace(/\/$/, '');
      const imageUrls = uniqueStrings([
        ...topDossier.dossier.images.map((image) => image.url),
        ...(topDigestPlace.socialVideos ?? []).map((video) => video.thumbnailUrl ?? null),
      ])
        .map((url) => absoluteTelegramImage(url, siteUrl))
        .filter((url): url is string => Boolean(url))
        .slice(0, 3);

      if (imageUrls.length >= 2) {
        const album = await sendMediaGroup({
          chatId: input.chatId,
          media: imageUrls.map((url, index) => ({
            type: 'photo' as const,
            media: url,
            ...(index === 0
              ? {
                  caption: renderPlaceAlbumCaption(
                    topDigestPlace,
                    {
                      window: topDossier.dossier.accessWindow,
                      lastMile: topDossier.dossier.lastMile,
                    },
                    lang,
                  ),
                  parse_mode: 'HTML' as const,
                }
              : {}),
          })),
        });
        if (album.ok) {
          digestAlbumMessageId = album.firstMessageId;
        } else {
          logEvent('warn', {
            outcome: 'telegram_digest_album_failed',
            reason: album.reason,
          });
        }
      }
    }
  }

  const { text, keyboard } = renderDigest(
    digestPlaces,
    lang,
    allSocialVideos,
    {
      lat: input.lat,
      lon: input.lon,
      radiusM: effectiveRadiusM,
      searchQuery: areaLabel ?? winners[0]?.name.en ?? null,
    },
    unverifiedSpots,
  );
  const sent = await sendMessage({
    chatId: input.chatId,
    text,
    replyMarkup: keyboard,
    replyToMessageId: digestAlbumMessageId,
  });

  if (!sent.ok) {
    if (sent.skipped) {
      return { sent: false, reason: 'SEND_SKIPPED', language: lang, sendReason: sent.reason };
    }
    if (sent.blocked) {
      await deactivateChatConnection(input.chatId);
    }
    await insertNotificationBatch({
      deviceId: input.deviceId,
      batchId: randomUUID(),
      places: winners.map((winner) => ({
        placeId: UUID_RE.test(winner.id) ? winner.id : null,
        distanceM: winner.distanceM,
        score: winner.score,
      })),
      status: 'FAILED',
    });
    logEvent('warn', { outcome: 'telegram_send_failed', reason: sent.reason });
    return { sent: false, reason: 'SEND_FAILED', language: lang, sendReason: sent.reason };
  }

  await insertNotificationBatch({
    deviceId: input.deviceId,
    batchId: randomUUID(),
    places: winners.map((winner) => ({
      placeId: UUID_RE.test(winner.id) ? winner.id : null,
      distanceM: winner.distanceM,
      score: winner.score,
    })),
    status: 'SENT',
  });
  await recordDigest(input.deviceId, encodeGeohash(input.lat, input.lon, 5));
  logEvent('info', {
    outcome: 'telegram_digest_sent',
    kind: input.source,
    trigger: input.trigger,
    places: winners.length,
    youtube: platformCounts.youtube,
    instagram: platformCounts.instagram,
    facebook: platformCounts.facebook,
  });

  return {
    sent: true,
    placesCount: winners.length,
    topSlug: winners[0].slug,
    distanceBand: digestPlaces[0].distanceBand ?? distanceBand(winners[0].distanceM),
    platforms: platformCounts,
  };
};
