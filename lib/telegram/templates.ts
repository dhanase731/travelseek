import { env } from '@/lib/env';
import { googleMapsDirectionsUrl } from '@/lib/maps/directions';
import {
  CATEGORY_LABELS,
  SEVERITY_LABELS,
  type PlanTier,
  type SafetyAlertDto,
} from '@/lib/alerts/types';
import { ACCESS_META, type Language } from '@/lib/taxonomy';
import type { AccessWindowDto, LastMileDto, Localized, PlaceCard, UnverifiedDiscoverySpot } from '@/lib/types';
import { accessReality, formatDistanceM } from '@/lib/places/access-reality';
import {
  escapeHtml,
  type TelegramKeyboard,
  type TelegramReplyKeyboard,
} from './api';
import type { WebTourismVideoSignal } from '@/lib/places/web-tourism-discovery';

export type DigestPlace = PlaceCard & {
  distanceBand?: string | null;
  distanceM?: number | null;
  socialVideos?: WebTourismVideoSignal[];
};

export type DigestContext = {
  lat: number;
  lon: number;
  radiusM?: number | null;
  searchQuery?: string | null;
};

const siteUrl = (): string => env.SITE_URL.replace(/\/$/, '');

/** Native name of the message language, shown in /settings and the picker. */
export const languageName = (lang: Language): string =>
  lang === 'en' ? 'English' : 'தமிழ்';

const placeName = (place: PlaceCard, lang: Language): string =>
  lang === 'en' ? place.name.en : place.name.ta;

const statusLabel = (place: PlaceCard, lang: Language): string => {
  const meta = ACCESS_META[place.accessStatus];
  return meta ? (lang === 'en' ? meta.en : meta.ta) : place.accessStatus;
};

/** Only web/social leads can be partial or unverified; DB places are verified. */
const verificationTag = (place: PlaceCard, lang: Language): string | null => {
  if (place.verificationStatus === 'UNVERIFIED') {
    return lang === 'en' ? 'Unverified' : 'சரிபார்க்கப்படாதது';
  }
  if (place.verificationStatus === 'PARTIAL') {
    return lang === 'en' ? 'Partial' : 'பகுதி சரிபார்ப்பு';
  }
  return null;
};

/** Compact distance: `2.1 km`, never a sentence. */
const distanceLabel = (place: DigestPlace, lang: Language): string => {
  const unit = lang === 'en' ? 'km' : 'கி.மீ';
  if (place.distanceBand) return `${place.distanceBand} ${unit}`;
  if (place.distance?.kind === 'CROW') {
    return `${(place.distance.crowM / 1000).toFixed(1)} ${unit}`;
  }
  if (place.distance?.kind === 'ROAD') {
    return `${place.distance.roadKm} ${unit}`;
  }
  return '';
};

const directionsUrl = (
  place: PlaceCard,
  origin?: { lat: number; lon: number } | null,
): string =>
  googleMapsDirectionsUrl({
    origin: origin ?? null,
    destination: place.accessPoint,
  });

/** Keep the caption under the 1000-character budget and the 1024 hard cap. */
export const clampCaption = (text: string, budget = 1000): string => {
  if (text.length <= budget) return text;
  const cut = text.slice(0, budget - 1);
  const lastNewline = cut.lastIndexOf('\n');
  return `${(lastNewline > 400 ? cut.slice(0, lastNewline) : cut).trimEnd()}…`;
};

const pinnedLocationUrl = (
  place: DigestPlace,
  origin?: { lat: number; lon: number } | null,
): string =>
  googleMapsDirectionsUrl({
    origin: origin ?? null,
    destination: place.accessPoint,
  });

export type ArrivalPost = {
  platform: 'YOUTUBE' | 'INSTAGRAM' | 'FACEBOOK';
  title: string;
  url: string;
  thumbnailUrl?: string | null;
  postedAt?: string | null;
};

const arrivalPostLine = (post: ArrivalPost): string => {
  const label = SOCIAL_LINK_LABELS[post.platform];
  const title = post.title?.trim() || 'View post';
  const short = title.length > 74 ? `${title.slice(0, 73).trimEnd()}…` : title;
  return `${label} <a href="${escapeHtml(post.url)}">${escapeHtml(short)}</a>`;
};

/** Album caption for the first photo of a place card (arrival or digest). */
export const renderPlaceAlbumCaption = (
  place: DigestPlace,
  access: { window: AccessWindowDto; lastMile: LastMileDto },
  lang: Language,
): string => {
  const summary = accessReality(
    { window: access.window, lastMile: access.lastMile },
    new Date(),
  ).summary[lang];
  const name = escapeHtml(placeName(place, lang));
  return summary ? `<b>${name}</b>\n${escapeHtml(summary)}` : `<b>${name}</b>`;
};

/**
 * The arrival card: one distance line, the gate countdown, one access-reality
 * line, then what creators posted this week. Links stay in the body; the
 * inline keyboard is reserved for place actions because Telegram albums
 * cannot carry buttons.
 */
export const renderArrivalCard = (
  place: DigestPlace,
  input: {
    distanceM: number;
    lang: Language;
    window: AccessWindowDto;
    lastMile: LastMileDto;
    recentPosts: ArrivalPost[];
    olderPosts?: ArrivalPost[];
    mapUrl?: string | null;
    origin?: { lat: number; lon: number } | null;
  },
): { text: string; keyboard: TelegramKeyboard } => {
  const lang = input.lang;
  const name = escapeHtml(placeName(place, lang));
  const distance = formatDistanceM(input.distanceM, lang);
  const reality = accessReality(
    { window: input.window, lastMile: input.lastMile },
    new Date(),
  );

  const header =
    lang === 'en'
      ? `<b>You're ${distance} from ${name}.</b>`
      : `<b>நீங்கள் ${name} இலிருந்து ${distance} தொலைவில் உள்ளீர்கள்.</b>`;

  const blocks: string[] = [header];
  if (reality.gateLine) blocks.push(escapeHtml(reality.gateLine[lang]));
  if (reality.hazards[lang]) blocks.push(escapeHtml(reality.hazards[lang]));

  const recent = input.recentPosts.slice(0, 3);
  const older = (input.olderPosts ?? []).slice(0, 2);
  const heading =
    lang === 'en'
      ? '<b>What creators posted this week</b>'
      : '<b>இந்த வாரம் உருவாக்குநர்கள் பகிர்ந்தவை</b>';
  if (recent.length > 0) {
    blocks.push([heading, ...recent.map(arrivalPostLine)].join('\n'));
  } else {
    blocks.push(
      lang === 'en'
        ? [
            heading,
            '<i>No creator posts from the last 7 days are indexed yet.</i>',
          ].join('\n')
        : [
            heading,
            '<i>கடந்த 7 நாட்களில் உருவாக்குநர்களின் பதிவுகள் எதுவும் இன்னும் பட்டியலிடப்படவில்லை.</i>',
          ].join('\n'),
    );
    if (older.length > 0) {
      blocks.push(
        [
          lang === 'en' ? '<b>Latest indexed posts</b>' : '<b>கடைசியாகப் பட்டியலிடப்பட்டவை</b>',
          ...older.map(arrivalPostLine),
        ].join('\n'),
      );
    }
  }

  const mapUrl =
    input.mapUrl ??
    `${siteUrl()}/map?focusLat=${place.accessPoint.lat}&focusLon=${place.accessPoint.lon}`;
  blocks.push(
    lang === 'en'
      ? `🗺 <a href="${escapeHtml(mapUrl)}">Open map at this access point</a>`
      : `🗺 <a href="${escapeHtml(mapUrl)}">அணுகல் புள்ளியில் வரைபடம்</a>`,
  );
  blocks.push(
    lang === 'en'
      ? `<a href="${siteUrl()}/method">How we verify</a> · /stop`
      : `<a href="${siteUrl()}/method">சரிபார்ப்பு</a> · /stop`,
  );

  const publicSite = /^https:\/\//i.test(siteUrl());
  const actions: Array<{ text: string; url: string }> = [];
  if (publicSite) {
    actions.push({
      text: lang === 'en' ? 'Open dossier' : 'ஆவணம் திற',
      url: `${siteUrl()}/place/${place.slug}`,
    });
  }
  actions.push({
    text: lang === 'en' ? 'Directions' : 'வழி',
    url: directionsUrl(place, input.origin),
  });
  actions.push({
    text: lang === 'en' ? '📍 Pinned' : '📍 இருப்பிடம்',
    url: pinnedLocationUrl(place, input.origin),
  });

  const keyboard: TelegramKeyboard = {
    inline_keyboard: [
      actions,
      [{ text: lang === 'en' ? '🗺 Map' : '🗺 வரைபடம்', url: mapUrl }],
    ],
  };

  return {
    text: clampCaption(blocks.join('\n\n')),
    keyboard,
  };
};

const getSocialVideoButtons = (
  place: DigestPlace,
  lang: Language,
): Array<{ text: string; url: string }> => {
  if (!place.socialVideos || place.socialVideos.length === 0) return [];

  const buttons: Array<{ text: string; url: string }> = [];
  const seenPlatforms = new Set<string>();

  for (const video of place.socialVideos) {
    if (seenPlatforms.has(video.platform)) continue;
    seenPlatforms.add(video.platform);

    let text = '';
    const url = video.url;

    switch (video.platform) {
      case 'YOUTUBE':
        text = lang === 'en' ? '▶️ YouTube' : '▶️ YouTube';
        break;
      case 'INSTAGRAM':
        text = lang === 'en' ? '📷 Instagram' : '📷 Instagram';
        break;
      case 'FACEBOOK':
        text = lang === 'en' ? '📘 Facebook' : '📘 Facebook';
        break;
      default:
        continue;
    }

    buttons.push({ text, url });
    if (buttons.length >= 3) break;
  }

  return buttons;
};

const SOCIAL_LINK_LABELS = {
  YOUTUBE: '▶️ YouTube',
  INSTAGRAM: '📷 Instagram',
  FACEBOOK: '📘 Facebook',
} as const;

const SOCIAL_PLATFORMS = ['YOUTUBE', 'INSTAGRAM', 'FACEBOOK'] as const;

/** Fallback when a platform has no loaded video for this radius. */
const platformSearchUrl = (
  platform: (typeof SOCIAL_PLATFORMS)[number],
  query: string,
): string | null => {
  const trimmed = query.trim();
  if (!trimmed) return null;
  const encoded = encodeURIComponent(`${trimmed} tourism`);
  switch (platform) {
    case 'YOUTUBE':
      return `https://www.youtube.com/results?search_query=${encoded}`;
    case 'INSTAGRAM': {
      const tag = trimmed.split(/\s+/)[0]?.replace(/[^\p{L}\p{N}]/gu, '');
      return tag ? `https://www.instagram.com/explore/tags/${encodeURIComponent(tag)}/` : null;
    }
    case 'FACEBOOK':
      return `https://www.facebook.com/search/top?q=${encoded}`;
    default:
      return null;
  }
};

/** One clickable video link per platform, rendered inside the digest body. */
const socialLinksLine = (place: DigestPlace): string => {
  const links: string[] = [];
  const seen = new Set<string>();

  for (const video of place.socialVideos ?? []) {
    if (seen.has(video.platform)) continue;
    seen.add(video.platform);
    const label = SOCIAL_LINK_LABELS[video.platform];
    if (!label) continue;
    links.push(`<a href="${escapeHtml(video.url)}">${label}</a>`);
    if (links.length >= 3) break;
  }

  return links.join(' · ');
};

const unverifiedHeading = (lang: Language): string =>
  lang === 'en'
    ? '⚠️ <b>Unverified leads</b> (check before going)'
    : '⚠️ <b>சரிபார்க்கப்படாத இடங்கள்</b> (செல்லும் முன் சரிபார்க்கவும்)';

const unverifiedLeadLine = (spot: UnverifiedDiscoverySpot): string => {
  const sourceUrl = spot.sourceLinks?.find((link) => link.url)?.url;
  const name = escapeHtml(spot.name);
  const linkedName = sourceUrl
    ? `<a href="${escapeHtml(sourceUrl)}">${name}</a>`
    : name;
  const category = spot.category ? ` · ${escapeHtml(spot.category)}` : '';
  return `• ${linkedName}${category}`;
};

export const renderDigest = (
  places: DigestPlace[],
  lang: Language,
  socialRoundup: WebTourismVideoSignal[] = [],
  context?: DigestContext,
  unverified: UnverifiedDiscoverySpot[] = [],
): { text: string; keyboard: TelegramKeyboard } => {
  const header =
    lang === 'en'
      ? `<b>Wild Atlas</b> · ${places.length} nearby ${places.length === 1 ? 'place' : 'places'}`
      : `<b>வைல்ட் அட்லஸ்</b> · அருகில் ${places.length} இடங்கள்`;

  const mapUrl = context
    ? `${siteUrl()}/map?focusLat=${context.lat}&focusLon=${context.lon}${
        context.radiusM ? `&radiusM=${context.radiusM}` : ''
      }`
    : null;
  const mapLine = mapUrl
    ? lang === 'en'
      ? `🗺 <a href="${escapeHtml(mapUrl)}">Open map with these videos</a>`
      : `🗺 <a href="${escapeHtml(mapUrl)}">இந்த வீடியோக்களுடன் வரைபடம்</a>`
    : '';

  const lines = places.slice(0, 3).map((place, index) => {
    const name = escapeHtml(placeName(place, lang));
    const distance = distanceLabel(place, lang);
    const meta = [statusLabel(place, lang), distance, verificationTag(place, lang)]
      .filter((part): part is string => Boolean(part))
      .map(escapeHtml)
      .join(' · ');
    const social = socialLinksLine(place);
    const socialLine = social ? `\n${social}` : '';
    return `${index + 1}. <b>${name}</b> · ${meta}${socialLine}`;
  });

  // One link for each platform not already shown above, so YouTube, Instagram
  // and Facebook all appear when nearby discovery found them.
  const shownPlatforms = new Set<string>();
  for (const place of places.slice(0, 3)) {
    for (const video of place.socialVideos ?? []) shownPlatforms.add(video.platform);
  }
  const extraLinks: string[] = [];
  for (const video of socialRoundup) {
    if (shownPlatforms.has(video.platform)) continue;
    const label = SOCIAL_LINK_LABELS[video.platform];
    if (!label) continue;
    shownPlatforms.add(video.platform);
    extraLinks.push(`<a href="${escapeHtml(video.url)}">${label}</a>`);
    if (extraLinks.length >= 3) break;
  }
  const roundupLine =
    extraLinks.length > 0
      ? lang === 'en'
        ? `🎬 More videos: ${extraLinks.join(' · ')}`
        : `🎬 மேலும் வீடியோ: ${extraLinks.join(' · ')}`
      : '';

  const top = places[0];
  const searchTarget = context?.searchQuery?.trim() || placeName(top, 'en');
  const searchLinks: string[] = [];
  for (const platform of SOCIAL_PLATFORMS) {
    if (shownPlatforms.has(platform)) continue;
    const url = platformSearchUrl(platform, searchTarget);
    if (!url) continue;
    shownPlatforms.add(platform);
    const label = SOCIAL_LINK_LABELS[platform];
    searchLinks.push(`<a href="${escapeHtml(url)}">${label}</a>`);
  }
  const searchLine =
    searchLinks.length > 0
      ? lang === 'en'
        ? `🔎 Search: ${searchLinks.join(' · ')}`
        : `🔎 தேடு: ${searchLinks.join(' · ')}`
      : '';

  const footer =
    lang === 'en'
      ? `<a href="${siteUrl()}/method">How we verify</a> · /stop`
      : `<a href="${siteUrl()}/method">சரிபார்ப்பு</a> · /stop`;

  const blocks = [header, ...lines];
  if (unverified.length > 0) {
    blocks.push(
      [unverifiedHeading(lang), ...unverified.slice(0, 2).map(unverifiedLeadLine)].join('\n'),
    );
  }
  if (roundupLine) blocks.push(roundupLine);
  if (searchLine) blocks.push(searchLine);
  if (mapLine) blocks.push(mapLine);
  blocks.push(footer);
  const text = clampCaption(blocks.join('\n\n'));

  const publicSite = /^https:\/\//i.test(siteUrl());

  // Build keyboard: Explore/Directions/Pinned, map, social videos, feedback.

  const row1 = publicSite
    ? [
        { text: lang === 'en' ? 'Explore' : 'பார்க்க', url: `${siteUrl()}/place/${top.slug}` },
        { text: lang === 'en' ? 'Directions' : 'வழி', url: directionsUrl(top, context) },
        { text: lang === 'en' ? '📍 Pinned' : '📍 இருப்பிடம்', url: pinnedLocationUrl(top, context) },
      ]
    : [
        { text: lang === 'en' ? 'Directions' : 'வழி', url: directionsUrl(top, context) },
        { text: lang === 'en' ? '📍 Pinned' : '📍 இருப்பிடம்', url: pinnedLocationUrl(top, context) },
      ];

  const socialVideoButtons = getSocialVideoButtons(
    { ...top, socialVideos: [...(top.socialVideos ?? []), ...socialRoundup] },
    lang,
  );
  const row2 = socialVideoButtons.length > 0 ? socialVideoButtons : [];

  const row3 = [
    { text: '👍', callback_data: `fb:useful:${top.slug}` },
    { text: '👎', callback_data: `fb:notnow:${top.slug}` },
    { text: '⛔', callback_data: `fb:closed:${top.slug}` },
    { text: '✏️', callback_data: `fb:wrong:${top.slug}` },
  ];

  const mapRow = mapUrl
    ? [{ text: lang === 'en' ? '🗺 Map' : '🗺 வரைபடம்', url: mapUrl }]
    : [];

  const keyboard: TelegramKeyboard = {
    inline_keyboard: [
      row1,
      ...(mapRow.length > 0 ? [mapRow] : []),
      ...(row2.length > 0 ? [row2] : []),
      row3,
    ],
  };

  if (publicSite) {
    for (const place of places.slice(1, 3)) {
      const row: Array<{ text: string; url: string }> = [
        {
          text: lang === 'en' ? `Open ${placeName(place, 'en')}` : `திற ${placeName(place, 'ta')}`,
          url: `${siteUrl()}/place/${place.slug}`,
        },
      ];
      for (const button of getSocialVideoButtons(place, lang)) {
        row.push(button);
        if (row.length >= 4) break;
      }
      keyboard.inline_keyboard.push(row);
    }
  }

  return { text, keyboard };
};

/** Compact reply when the radius has only unverified video leads. */
export const renderUnverifiedOnly = (
  unverified: UnverifiedDiscoverySpot[],
  lang: Language,
  context?: DigestContext,
): { text: string; keyboard: TelegramKeyboard } => {
  const radiusKm = context?.radiusM ? Math.round(context.radiusM / 1000) : null;
  const header =
    lang === 'en'
      ? `<b>Wild Atlas</b> · no sourced place${radiusKm ? ` within ${radiusKm} km` : ' nearby'}`
      : `<b>வைல்ட் அட்லஸ்</b> · ${
          radiusKm ? `${radiusKm} கி.மீ தூரத்தில் ` : 'அருகில் '
        }சரிபார்க்கப்பட்ட இடம் இல்லை`;

  const leads = [
    unverifiedHeading(lang),
    ...unverified.slice(0, 3).map(unverifiedLeadLine),
  ].join('\n');

  const searchTarget = context?.searchQuery?.trim() || '';
  const searchLinks: string[] = [];
  for (const platform of SOCIAL_PLATFORMS) {
    const url = searchTarget ? platformSearchUrl(platform, searchTarget) : null;
    if (!url) continue;
    searchLinks.push(`<a href="${escapeHtml(url)}">${SOCIAL_LINK_LABELS[platform]}</a>`);
  }
  const searchLine =
    searchLinks.length > 0
      ? lang === 'en'
        ? `🔎 Search: ${searchLinks.join(' · ')}`
        : `🔎 தேடு: ${searchLinks.join(' · ')}`
      : '';

  const mapUrl = context
    ? `${siteUrl()}/map?focusLat=${context.lat}&focusLon=${context.lon}${
        context.radiusM ? `&radiusM=${context.radiusM}` : ''
      }`
    : null;
  const mapLine = mapUrl
    ? lang === 'en'
      ? `🗺 <a href="${escapeHtml(mapUrl)}">Open map with these videos</a>`
      : `🗺 <a href="${escapeHtml(mapUrl)}">இந்த வீடியோக்களுடன் வரைபடம்</a>`
    : '';

  const footer =
    lang === 'en'
      ? `<a href="${siteUrl()}/method">How we verify</a> · /stop`
      : `<a href="${siteUrl()}/method">சரிபார்ப்பு</a> · /stop`;

  const blocks = [header, leads];
  if (searchLine) blocks.push(searchLine);
  if (mapLine) blocks.push(mapLine);
  blocks.push(footer);
  const text = clampCaption(blocks.join('\n\n'));

  const keyboard: TelegramKeyboard = mapUrl
    ? {
        inline_keyboard: [
          [{ text: lang === 'en' ? '🗺 Map' : '🗺 வரைபடம்', url: mapUrl }],
        ],
      }
    : { inline_keyboard: [] };

  return { text, keyboard };
};

export const renderWelcome = (lang: Language): string =>
  lang === 'en'
    ? '<b>Wild Atlas</b>\nSourced, bilingual dossiers for Coimbatore district and 60 km around it.\n\nLink this chat from the website to receive one digest with up to three places. Use /help for commands. Change the message language anytime with /language.'
    : '<b>வைல்ட் அட்லஸ்</b>\nகோயம்புத்தூர் மாவட்டம் மற்றும் 60 கி.மீ சுற்றளவுக்கான ஆதாரப்பூர்வ, இருமொழி ஆவணங்கள்.\n\nஇணையதளத்திலிருந்து இந்த அரட்டையை இணைத்தால், மூன்று இடங்கள் வரை ஒரு சுருக்கம் பெறலாம். கட்டளைகளுக்கு /help. செய்தி மொழியை /language மூலம் மாற்றலாம்.';

export const renderLanguagePicker = (
  lang: Language,
): { text: string; keyboard: TelegramKeyboard } => {
  const text =
    lang === 'en'
      ? [
          '🌐 <b>Telegram message language</b> · <b>டெலிகிராம் செய்தி மொழி</b>',
          'Choose English or Tamil for digests, arrival cards and safety alerts.',
          'சுருக்கங்கள், வருகை அறிவிப்புகள் மற்றும் பாதுகாப்பு எச்சரிக்கைகளுக்கான மொழியைத் தேர்ந்தெடுக்கவும்.',
        ].join('\n\n')
      : [
          '🌐 <b>டெலிகிராம் செய்தி மொழி</b> · <b>Telegram message language</b>',
          'சுருக்கங்கள், வருகை அறிவிப்புகள் மற்றும் பாதுகாப்பு எச்சரிக்கைகளுக்கான மொழியைத் தேர்ந்தெடுக்கவும்.',
          'Choose English or Tamil for digests, arrival cards and safety alerts.',
        ].join('\n\n');

  const mark = (target: Language): string => (lang === target ? '✅ ' : '');
  return {
    text,
    keyboard: {
      inline_keyboard: [
        [
          { text: `${mark('en')}English`, callback_data: 'lang:en' },
          { text: `${mark('ta')}தமிழ்`, callback_data: 'lang:ta' },
        ],
      ],
    },
  };
};

export const renderLanguageSaved = (lang: Language): string =>
  lang === 'en'
    ? '✅ <b>Language set to English.</b>\nNew Wild Atlas messages will arrive in English. Change it anytime with /language.'
    : '✅ <b>மொழி தமிழ் ஆக அமைக்கப்பட்டது.</b>\nவைல்ட் அட்லஸின் புதிய செய்திகள் தமிழில் வரும். /language மூலம் எப்போது வேண்டுமானாலும் மாற்றலாம்.';

export const renderLanguageNeedsLink = (lang: Language): string =>
  lang === 'en'
    ? `🔗 <b>Link this chat first</b>\nOpen <a href="${siteUrl()}/settings/telegram">Settings → Telegram</a> on the website, link this chat, then send /language again.`
    : `🔗 <b>முதலில் இந்த அரட்டையை இணைக்கவும்</b>\nஇணையதளத்தில் <a href="${siteUrl()}/settings/telegram">Settings → Telegram</a> திறந்து இணைத்த பிறகு /language மீண்டும் அனுப்பவும்.`;

export const renderAskCode = (lang: Language): string =>
  lang === 'en'
    ? 'Token received. Enter the 4-character code shown on the Wild Atlas page to finish linking.'
    : 'டோக்கன் பெறப்பட்டது. இணைப்பை முடிக்க வைல்ட் அட்லஸ் பக்கத்தில் காட்டப்படும் 4 எழுத்துக் குறியீட்டை உள்ளிடவும்.';

export const renderLinked = (lang: Language): string =>
  lang === 'en'
    ? 'Linked. Send /nearby and share a one-time location to receive a digest. Live location cannot be started by a bot; open Telegram’s Attach menu if you want to share it.'
    : 'இணைக்கப்பட்டது. /nearby அனுப்பி ஒரு முறை இருப்பிடத்தைப் பகிர்ந்தால் சுருக்கம் பெறலாம். போட் நேரடி இருப்பிடத்தைத் தொடங்க முடியாது; பகிர விரும்பினால் Telegram-இன் Attach பட்டியைத் திறக்கவும்.';

export const renderLinkExpired = (lang: Language): string =>
  lang === 'en'
    ? 'That link token is invalid or expired. Open Settings → Telegram on the website and create a new code.'
    : 'அந்த இணைப்பு டோக்கன் தவறானது அல்லது காலாவதியானது. இணையதளத்தில் Settings → Telegram திறந்து புதிய குறியீட்டை உருவாக்கவும்.';

export const renderBadCode = (lang: Language, attemptsLeft: number): string =>
  lang === 'en'
    ? `That code did not match. ${attemptsLeft} attempt${attemptsLeft === 1 ? '' : 's'} left.`
    : `குறியீடு பொருந்தவில்லை. இன்னும் ${attemptsLeft} முயற்சி${attemptsLeft === 1 ? '' : 'கள்'} உள்ளன.`;

export const renderHelp = (lang: Language): string =>
  lang === 'en'
    ? [
        '<b>Commands</b>',
        '/nearby — share a one-time location for a digest',
        '/radius 5|10|15|25 — set the radius in km',
        '/pause — pause alerts for 24 hours',
        '/resume — resume alerts',
        '/language — English or Tamil for every message',
        '/settings — show your current settings',
        '/stop — disable alerts and unlink',
        '/help — this message',
        '',
        'A bot cannot start live location. Use Attach → Location → Share Live Location, or the one-time button.',
      ].join('\n')
    : [
        '<b>கட்டளைகள்</b>',
        '/nearby — ஒரு முறை இருப்பிடத்தைப் பகிர்ந்து சுருக்கம் பெறுங்கள்',
        '/radius 5|10|15|25 — கி.மீ ஆரத்தை அமைக்கவும்',
        '/pause — 24 மணி நேரம் அறிவிப்புகளை நிறுத்தவும்',
        '/resume — அறிவிப்புகளை மீண்டும் தொடங்கவும்',
        '/language — அனைத்து செய்திகளுக்கும் ஆங்கிலம் அல்லது தமிழ்',
        '/settings — தற்போதைய அமைப்புகளைக் காட்டவும்',
        '/stop — அறிவிப்புகளை நிறுத்தி இணைப்பை நீக்கவும்',
        '/help — இந்தச் செய்தி',
        '',
        'போட் நேரடி இருப்பிடத்தைத் தொடங்க முடியாது. Attach → Location → Share Live Location அல்லது ஒரு முறை பொத்தானைப் பயன்படுத்தவும்.',
      ].join('\n');

export const renderNearbyPrompt = (lang: Language): {
  text: string;
  keyboard: TelegramReplyKeyboard;
} => ({
  text:
    lang === 'en'
      ? 'Share a one-time location and I will check sourced places inside your radius. I keep your last search point for up to 24 hours so /radius can re-check; it is never shown or shared. A bot cannot start live location; use Attach → Location if you want to share it.'
      : 'ஒரு முறை இருப்பிடத்தைப் பகிருங்கள்; உங்கள் ஆரத்திற்குள் உள்ள சரிபார்க்கப்பட்ட இடங்களைப் பார்ப்பேன். /radius மீண்டும் தேட உங்கள் கடைசி இருப்பிடத்தை 24 மணி நேரம் வரை வைத்திருப்பேன்; அது யாருக்கும் காட்டப்படாது, பகிரப்படாது. போட் நேரடி இருப்பிடத்தைத் தொடங்க முடியாது; பகிர விரும்பினால் Attach → Location பயன்படுத்தவும்.',
  keyboard: {
    keyboard: [[{ text: lang === 'en' ? 'Share one-time location' : 'ஒரு முறை இருப்பிடம் பகிர்', request_location: true }]],
    resize_keyboard: true,
    one_time_keyboard: true,
  },
});

export const renderPlanningMode = (lang: Language): string =>
  lang === 'en'
    ? 'Wild Atlas covers Coimbatore district and 60 km around it. This location is outside that area, so I will not send a digest. You can still plan a trip from the website.'
    : 'வைல்ட் அட்லஸ் கோயம்புத்தூர் மாவட்டம் மற்றும் 60 கி.மீ சுற்றளவை மட்டுமே கொண்டுள்ளது. இந்த இடம் அந்தப் பகுதிக்கு வெளியே உள்ளது; எனவே சுருக்கம் அனுப்பமாட்டேன். இணையதளத்தில் பயணத்தைத் திட்டமிடலாம்.';

export const renderExpiredLocation = (lang: Language): string =>
  lang === 'en'
    ? 'That location session expired after 5 minutes without an update. Send /nearby to share a fresh one-time location.'
    : 'புதுப்பிப்பு இல்லாமல் 5 நிமிடங்களுக்குப் பிறகு அந்த இருப்பிட அமர்வு காலாவதியானது. புதிய ஒரு முறை இருப்பிடத்தைப் பகிர /nearby அனுப்பவும்.';

export const renderNoPlaces = (lang: Language): string =>
  lang === 'en'
    ? 'No sourced place matched inside your radius right now. Try /radius 25, or open the map to plan a wider trip.'
    : 'இப்போது உங்கள் ஆரத்திற்குள் சரிபார்க்கப்பட்ட இடம் எதுவும் பொருந்தவில்லை. /radius 25 முயற்சிக்கவும் அல்லது வரைபடத்தில் பரந்த பயணத்தைத் திட்டமிடவும்.';

/** After /radius re-runs the last location and still finds nothing at all. */
export const renderRadiusNoPlaces = (radiusM: number, lang: Language): string => {
  const km = radiusM / 1000;
  return lang === 'en'
    ? `Radius set to ${km} km, but no sourced or unverified place matched near your last shared location. Share a fresh location with /nearby, or open the map to plan wider.`
    : `ஆரம் ${km} கி.மீ ஆக அமைக்கப்பட்டது; ஆனால் உங்கள் கடைசி இருப்பிடத்திற்கு அருகில் சரிபார்க்கப்பட்ட அல்லது சரிபார்க்கப்படாத இடம் எதுவும் கிடைக்கவில்லை. புதிய இருப்பிடத்தை /nearby மூலம் பகிரவும் அல்லது வரைபடத்தில் பரந்த பயணத்தைத் திட்டமிடவும்.`;
};

export const renderSettings = (
  settings: {
    radiusM: number;
    notificationsEnabled: boolean;
    digestMode: boolean;
    quietStart: string | null;
    quietEnd: string | null;
    pausedUntil: string | null;
    language: Language;
    linked: boolean;
  },
  lang: Language,
): string => {
  const on = lang === 'en' ? 'on' : 'இயக்கம்';
  const off = lang === 'en' ? 'off' : 'நிறுத்தம்';
  const lines =
    lang === 'en'
      ? [
          '<b>Your settings</b>',
          `Telegram: ${settings.linked ? 'linked' : 'not linked'}`,
          `Alerts: ${settings.notificationsEnabled ? on : off}`,
          `Digest: ${settings.digestMode ? 'one message, up to 3 places' : 'single alerts'}`,
          `Radius: ${settings.radiusM / 1000} km`,
          `Quiet hours: ${settings.quietStart ?? '—'}–${settings.quietEnd ?? '—'}`,
          `Paused until: ${settings.pausedUntil ?? '—'}`,
          `Language: ${languageName(settings.language)} · /language to change`,
        ]
      : [
          '<b>உங்கள் அமைப்புகள்</b>',
          `Telegram: ${settings.linked ? 'இணைக்கப்பட்டது' : 'இணைக்கப்படவில்லை'}`,
          `அறிவிப்புகள்: ${settings.notificationsEnabled ? on : off}`,
          `சுருக்கம்: ${settings.digestMode ? 'ஒரு செய்தி, 3 இடங்கள் வரை' : 'தனி அறிவிப்புகள்'}`,
          `ஆரம்: ${settings.radiusM / 1000} கி.மீ`,
          `அமைதி நேரம்: ${settings.quietStart ?? '—'}–${settings.quietEnd ?? '—'}`,
          `இடைநிறுத்தம்: ${settings.pausedUntil ?? '—'}`,
          `மொழி: ${languageName(settings.language)} · மாற்ற /language`,
        ];
  return lines.join('\n');
};

export const renderUnlinked = (lang: Language): string =>
  lang === 'en'
    ? 'Alerts are off and this chat is unlinked. You can link again from Settings → Telegram on the website.'
    : 'அறிவிப்புகள் நிறுத்தப்பட்டு இந்த அரட்டை இணைப்பு நீக்கப்பட்டது. இணையதளத்தில் Settings → Telegram இலிருந்து மீண்டும் இணைக்கலாம்.';

const severityIcon = (severity: SafetyAlertDto['severity']): string => {
  if (severity === 'RED') return '🚨';
  if (severity === 'AMBER') return '⚠️';
  return '👀';
};

const alertAge = (minutes: number, lang: Language): string => {
  if (minutes < 60) {
    return lang === 'en' ? `${Math.max(1, minutes)} min ago` : `${Math.max(1, minutes)} நிமிடங்களுக்கு முன்`;
  }
  const hours = Math.round(minutes / 60);
  return lang === 'en' ? `${hours} hr ago` : `${hours} மணி நேரத்திற்கு முன்`;
};

const alertHeadline = (alert: SafetyAlertDto, lang: Language): string => {
  const text = alert.headline[lang] || alert.headline.en || alert.headline.ta;
  return text || (lang === 'en' ? 'Safety notice' : 'பாதுகாப்பு அறிவிப்பு');
};

const alertBody = (alert: SafetyAlertDto, lang: Language): string =>
  alert.body[lang] || alert.body.en || alert.body.ta || '';

/**
 * A safety message is deliberately separate from the travel digest: it must be
 * readable on a locked phone at a glance, and its buttons must navigate rather
 * than open a travel dossier.
 */
export const renderSafetyAlert = (
  alert: SafetyAlertDto,
  input: {
    lang: Language;
    planTier: PlanTier;
    origin?: { lat: number; lon: number } | null;
    video?: { url: string; title: string; language: string } | null;
  },
): { text: string; keyboard: TelegramKeyboard } => {
  const lang = input.lang;
  const severity = SEVERITY_LABELS[alert.severity][lang];
  const category = CATEGORY_LABELS[alert.category][lang];
  const headline = escapeHtml(alertHeadline(alert, lang));
  const body = escapeHtml(alertBody(alert, lang));
  const area = alert.areaLabel ? escapeHtml(alert.areaLabel) : null;
  const sourceLabel = alert.verified
    ? lang === 'en'
      ? 'Official / verified source'
      : 'அதிகாரப்பூர்வ ஆதாரம்'
    : lang === 'en'
      ? 'Media report — unconfirmed'
      : 'ஊடக செய்தி — உறுதி செய்யப்படவில்லை';

  const header = `${severityIcon(alert.severity)} <b>${escapeHtml(severity)} · ${escapeHtml(category)}</b>`;
  const lines: string[] = [header];
  if (area) lines.push(`📍 ${area}`);
  lines.push(`<b>${headline}</b>`);
  if (body) lines.push(body);
  lines.push(
    `${escapeHtml(sourceLabel)}: ${escapeHtml(alert.sourceName)} · ${escapeHtml(
      alertAge(alert.ageMinutes, lang),
    )}`,
  );

  const mapsUrl = googleMapsDirectionsUrl({
    origin: input.origin ?? null,
    destination: { lat: alert.lat, lon: alert.lon },
  });
  lines.push(
    lang === 'en'
      ? `🧭 <a href="${escapeHtml(mapsUrl)}">Navigate to this area</a>`
      : `🧭 <a href="${escapeHtml(mapsUrl)}">இந்தப் பகுதிக்கு வழிகாட்டு</a>`,
  );

  if (input.video?.url) {
    lines.push(
      lang === 'en'
        ? `🎬 <a href="${escapeHtml(input.video.url)}">Watch in ${escapeHtml(input.video.language)}</a>`
        : `🎬 <a href="${escapeHtml(input.video.url)}">${escapeHtml(input.video.language)} மொழியில் பார்க்க</a>`,
    );
  }

  const plansUrl = `${siteUrl()}/plans?from=alert&alert=${alert.id}`;
  const alertsUrl = `${siteUrl()}/alerts?lat=${alert.lat}&lon=${alert.lon}`;
  if (input.planTier !== 'PRO') {
    lines.push(
      lang === 'en'
        ? `🛡 <a href="${escapeHtml(plansUrl)}">Safety Pass</a> adds multilingual video and wider advisories. Immediate danger alerts stay free.`
        : `🛡 <a href="${escapeHtml(plansUrl)}">Safety Pass</a> மூலம் பலமொழி வீடியோ மற்றும் பரந்த எச்சரிக்கைகள். உடனடி ஆபத்து அறிவிப்புகள் எப்போதும் இலவசம்.`,
    );
  }

  lines.push(
    lang === 'en'
      ? `<a href="${escapeHtml(alertsUrl)}">All alerts</a> · <a href="${siteUrl()}/method">How we verify</a> · /settings`
      : `<a href="${escapeHtml(alertsUrl)}">அனைத்து எச்சரிக்கைகள்</a> · <a href="${siteUrl()}/method">சரிபார்ப்பு</a> · /settings`,
  );

  const actionRow: Array<{ text: string; url: string }> = [
    { text: lang === 'en' ? '🧭 Navigate' : '🧭 வழிகாட்டு', url: mapsUrl },
  ];
  if (input.video?.url) {
    actionRow.push({ text: lang === 'en' ? '▶️ Video' : '▶️ வீடியோ', url: input.video.url });
  }
  const keyboard: TelegramKeyboard = {
    inline_keyboard: [
      actionRow,
      [{ text: lang === 'en' ? '🛡 Safety alerts' : '🛡 பாதுகாப்பு அறிவிப்புகள்', url: alertsUrl }],
      ...(input.planTier !== 'PRO'
        ? [[{ text: lang === 'en' ? 'Safety Pass' : 'Safety Pass', url: plansUrl }]]
        : []),
    ],
  };

  return { text: clampCaption(lines.join('\n\n')), keyboard };
};

export const localizedMessage = (message: Localized, lang: Language): string =>
  lang === 'en' ? message.en : message.ta;
