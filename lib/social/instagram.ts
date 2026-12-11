import { env } from '@/lib/env';
import { fetchOpenGraphMetadata } from '@/lib/media/online-images';
import { isTourismSocialContent } from './tourism';
import { firecrawlScrape, firecrawlSearch } from './firecrawl';
import {
  scInstagramPostInfo,
  scInstagramReelsSearch,
  hasScrapeCreators,
} from './scrapecreators';

export interface InstagramSignalItem {
  id: string;
  shortcode: string;
  url: string;
  title: string;
  caption: string;
  hashtags: string[];
  mentionedLocations: string[];
  thumbnailUrl?: string;
  source: 'graph_api' | 'scrapecreators' | 'firecrawl' | 'public_rss' | 'url_analysis';
  publishedAt?: string;
}

export interface MetaOAuthConfig {
  clientId: string;
  configId: string;
  redirectUri: string;
  hasAppSecret: boolean;
  hasInstagramToken: boolean;
  hasBusinessAccountId: boolean;
}

export interface MetaOAuthPage {
  id: string;
  name?: string;
  accessToken?: string;
  instagramBusinessAccountId?: string | null;
  instagramUsername?: string | null;
}

const REGION_PLACE_HINTS = [
  'Coimbatore',
  'Valparai',
  'Siruvani',
  'Kovai Kutralam',
  'Monkey Falls',
  'Thirumoorthy',
  'Aliyar',
  'Topslip',
  'Anamalai',
  'Anaimalai',
  'Pollachi',
  'Marudhamalai',
  'Isha',
  'Velliangiri',
  'Chinnakallar',
  'Sholayar',
  'Athirappilly',
  'Mettupalayam',
  'Kallar',
  'Kodiveri',
  'Bhavani Sagar',
  'Parambikulam',
  'Nallamudi',
  'Balaji Temple',
  'Gedee Car Museum',
  'Gass Forest Museum',
  'Black Thunder',
];

export const getMetaOAuthConfig = (): MetaOAuthConfig => ({
  clientId: env.META_APP_ID || '2133308093945557',
  configId: env.META_CONFIG_ID || '2229863315080135',
  redirectUri: env.META_REDIRECT_URI || 'https://travelseek.vercel.app/',
  hasAppSecret: Boolean(env.META_APP_SECRET),
  hasInstagramToken: Boolean(env.INSTAGRAM_ACCESS_TOKEN),
  hasBusinessAccountId: Boolean(env.INSTAGRAM_BUSINESS_ACCOUNT_ID),
});

/**
 * Builds the exact Meta Business Login OAuth dialog URL configured for Instagram integration.
 * Pass `redirectUri` when the callback route must use the current HTTPS origin.
 */
export const buildMetaInstagramOAuthUrl = (state: string, redirectUri?: string): string => {
  const cfg = getMetaOAuthConfig();
  const params = new URLSearchParams({
    client_id: cfg.clientId,
    config_id: cfg.configId,
    display: 'popup',
    override_default_response_type: 'true',
    redirect_uri: redirectUri || cfg.redirectUri,
    response_type: 'code',
    state,
    prompt: 'login',
  });
  return `https://www.facebook.com/dialog/oauth?${params.toString()}`;
};

export type MetaTokenExchangeResult =
  | {
      ok: true;
      accessToken: string;
      expiresInSeconds: number | null;
      instagramBusinessAccountId: string | null;
      instagramUsername: string | null;
      pagesCount: number;
      pages: MetaOAuthPage[];
    }
  | {
      ok: false;
      reason: 'MISSING_SECRET' | 'OAUTH_ERROR';
      message: string;
    };

/**
 * Exchanges an authorization code from Meta Business Login redirect (`redirect_uri`)
 * for an access token and resolves linked Instagram Business Account when deployed with META_APP_SECRET.
 */
export const exchangeMetaOAuthCode = async (
  code: string,
  redirectUriOverride?: string,
): Promise<MetaTokenExchangeResult> => {
  const cfg = getMetaOAuthConfig();
  if (!env.META_APP_SECRET) {
    return {
      ok: false,
      reason: 'MISSING_SECRET',
      message:
        'Add META_APP_SECRET in the deployment environment to exchange Meta OAuth codes. The redirect URI itself can be configured now.',
    };
  }

  try {
    const redirectUri = redirectUriOverride || cfg.redirectUri;
    const tokenParams = new URLSearchParams({
      client_id: cfg.clientId,
      redirect_uri: redirectUri,
      client_secret: env.META_APP_SECRET,
      code,
    });
    const tokenRes = await fetch(
      `https://graph.facebook.com/v21.0/oauth/access_token?${tokenParams.toString()}`,
      { cache: 'no-store' },
    );
    const tokenJson = (await tokenRes.json()) as {
      access_token?: string;
      expires_in?: number;
      error?: { message?: string };
    };

    if (!tokenRes.ok || !tokenJson.access_token) {
      return {
        ok: false,
        reason: 'OAUTH_ERROR',
        message: tokenJson.error?.message ?? 'Failed to exchange Meta OAuth code.',
      };
    }

    const pagesRes = await fetch(
      `https://graph.facebook.com/v21.0/me/accounts?fields=id,name,access_token,instagram_business_account{id,username}&access_token=${encodeURIComponent(tokenJson.access_token)}`,
      { cache: 'no-store' },
    );
    const pagesJson = (await pagesRes.json()) as {
      data?: Array<{
        id: string;
        name?: string;
        access_token?: string;
        instagram_business_account?: { id: string; username?: string };
      }>;
      error?: { message?: string };
    };

    const pages: MetaOAuthPage[] = (pagesJson.data ?? []).map((page) => ({
      id: page.id,
      name: page.name,
      accessToken: page.access_token,
      instagramBusinessAccountId: page.instagram_business_account?.id ?? null,
      instagramUsername: page.instagram_business_account?.username ?? null,
    }));
    const igPage = pages.find((page) => page.instagramBusinessAccountId);

    return {
      ok: true,
      accessToken: tokenJson.access_token,
      expiresInSeconds: tokenJson.expires_in ?? null,
      instagramBusinessAccountId: igPage?.instagramBusinessAccountId ?? null,
      instagramUsername: igPage?.instagramUsername ?? null,
      pagesCount: pages.length,
      pages,
    };
  } catch (error) {
    return {
      ok: false,
      reason: 'OAUTH_ERROR',
      message: error instanceof Error ? error.message : 'Meta OAuth exchange failed.',
    };
  }
};

export const extractHashtags = (text: string): string[] => {
  const matches = text.match(/#[a-zA-Z0-9_]+/g) ?? [];
  return Array.from(new Set(matches.slice(0, 12)));
};

/**
 * Pulls place labels out of a caption/title.
 *
 * `knownLabels` comes from the nearest reviewed catalog places and Google
 * anchors, so discovery can recognise the actual spot that was searched (for
 * example "Puthuthottam") rather than only the static district list below.
 */
export const extractMentionedLocations = (text: string, knownLabels: string[] = []): string[] => {
  const found: string[] = [];
  const lower = text.toLowerCase();
  const labels = Array.from(
    new Set([...knownLabels, ...REGION_PLACE_HINTS].map((label) => label.trim()).filter(Boolean)),
  );
  for (const hint of labels) {
    if (lower.includes(hint.toLowerCase()) && !found.some((f) => f.toLowerCase() === hint.toLowerCase())) {
      found.push(hint);
    }
  }
  const capitalizedMatches =
    text.match(
      /\b([A-Z][a-zA-Z'’-]+(?:\s+[A-Z][a-zA-Z'’-]+){0,3})\s+(?:Falls|Waterfalls|Waterfall|Dam|Lake|River|Hills|Hill|Temple|Kovil|Koil|Mandir|Peak|Forest|Trek|Trail|Viewpoint|View\s*Point|Beach|Sanctuary|Reserve|Park|Garden|Museum|Fort|Palace|Road|Bridge|Cave|Caves|Check\s*Dam|Ashram|Estate)\b/g,
    ) ?? [];
  for (const m of capitalizedMatches) {
    if (!found.some((f) => f.toLowerCase() === m.toLowerCase())) {
      found.push(m);
    }
  }
  return found.slice(0, 8);
};

const extractShortcode = (url: string): string => {
  const match = url.match(/instagram\.com\/(?:p|reel|tv)\/([A-Za-z0-9_-]+)/i);
  if (match?.[1]) return match[1];
  return Buffer.from(url).toString('base64url').slice(0, 24);
};

async function searchInstagramViaGraphApi(
  hashtag: string,
  limit: number,
  knownLabels: string[] = [],
): Promise<InstagramSignalItem[]> {
  const token = env.INSTAGRAM_ACCESS_TOKEN;
  const igUserId = env.INSTAGRAM_BUSINESS_ACCOUNT_ID;
  if (!token || !igUserId) return [];

  const cleanTag = hashtag.replace(/^#/, '').replace(/\s+/g, '').toLowerCase() || 'coimbatore';
  try {
    const searchUrl = `https://graph.facebook.com/v21.0/ig_hashtag_search?user_id=${encodeURIComponent(igUserId)}&q=${encodeURIComponent(cleanTag)}&access_token=${encodeURIComponent(token)}`;
    const searchRes = await fetch(searchUrl, { cache: 'no-store' });
    const searchJson = (await searchRes.json()) as { data?: Array<{ id: string }> };
    const hashtagId = searchJson.data?.[0]?.id;
    if (!hashtagId) return [];

    const mediaUrl = `https://graph.facebook.com/v21.0/${hashtagId}/top_media?user_id=${encodeURIComponent(igUserId)}&fields=id,caption,permalink,media_url,timestamp&access_token=${encodeURIComponent(token)}`;
    const mediaRes = await fetch(mediaUrl, { cache: 'no-store' });
    const mediaJson = (await mediaRes.json()) as {
      data?: Array<{
        id: string;
        caption?: string;
        permalink?: string;
        media_url?: string;
        timestamp?: string;
      }>;
    };

    return (mediaJson.data ?? []).slice(0, limit).map((item) => {
      const caption = item.caption ?? '';
      const permalink = item.permalink ?? 'https://www.instagram.com/';
      return {
        id: item.id,
        shortcode: extractShortcode(permalink),
        url: permalink,
        title: caption.split('\n')[0]?.slice(0, 120) || `Instagram #${cleanTag}`,
        caption,
        hashtags: extractHashtags(caption),
        mentionedLocations: extractMentionedLocations(caption, knownLabels),
        thumbnailUrl: item.media_url,
        source: 'graph_api' as const,
        publishedAt: item.timestamp,
      };
    });
  } catch {
    return [];
  }
}

/**
 * ScrapeCreators public JSON search. Works without OAuth and returns real
 * reels with captions, engagement counts and (when public) location tags.
 */
async function searchInstagramViaScrapeCreators(
  query: string,
  limit: number,
  knownLabels: string[] = [],
): Promise<InstagramSignalItem[]> {
  const search = await scInstagramReelsSearch(query, { limit, includeTranscript: false });
  if (!search.ok) return [];

  return (search.data?.items ?? []).slice(0, limit).map((reel) => {
    const caption = reel.caption ?? '';
    const shortcode = reel.shortcode || extractShortcode(reel.url ?? '') || reel.id;
    const locationName = reel.location?.name ?? '';
    return {
      id: reel.id || shortcode,
      shortcode,
      url: reel.url || `https://www.instagram.com/reel/${shortcode}/`,
      title: caption.split('\n')[0]?.slice(0, 120) || `Instagram ${query}`,
      caption,
      hashtags: extractHashtags(caption),
      mentionedLocations: extractMentionedLocations(`${caption} ${locationName}`, knownLabels),
      thumbnailUrl: reel.thumbnail_url ?? reel.media_url,
      source: 'scrapecreators' as const,
      publishedAt: reel.taken_at ? new Date(reel.taken_at * 1000).toISOString() : undefined,
    };
  });
}

const decodeXmlEntities = (value: string): string =>
  value
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

export async function searchInstagramViaBingRss(
  query: string,
  limit = 6,
  knownLabels: string[] = [],
): Promise<InstagramSignalItem[]> {
  const cleanQuery = query.replace(/#/g, '').replace(/\s+/g, ' ').trim();
  if (!cleanQuery) return [];
  try {
    const searchUrl = `https://www.bing.com/search?q=${encodeURIComponent(`site:instagram.com/reel ${cleanQuery}`)}&format=rss`;
    const res = await fetch(searchUrl, {
      headers: {
        'user-agent': 'WildAtlasFieldCompanion/1.0 (+https://travelseek.pages.dev)',
        accept: 'application/rss+xml, application/xml, text/xml',
      },
      signal: AbortSignal.timeout(3_500),
      cache: 'no-store',
    });
    if (!res.ok) return [];
    const xml = await res.text();
    const itemMatches = xml.match(/<item>[\s\S]*?<\/item>/g) ?? [];
    const byShortcode = new Map<string, InstagramSignalItem>();

    for (const rawItem of itemMatches) {
      const link = decodeXmlEntities(rawItem.match(/<link>([\s\S]*?)<\/link>/i)?.[1] ?? '');
      if (!/instagram\.com\/(?:reel|p|tv)\//i.test(link)) continue;
      const cleanUrl = link.split('?')[0];
      const shortcode = extractShortcode(cleanUrl);
      if (byShortcode.has(shortcode)) continue;

      const title =
        decodeXmlEntities(rawItem.match(/<title>([\s\S]*?)<\/title>/i)?.[1] ?? '') ||
        'Instagram travel reel';
      const caption =
        decodeXmlEntities(rawItem.match(/<description>([\s\S]*?)<\/description>/i)?.[1] ?? '') ||
        title;
      const pubDate = decodeXmlEntities(rawItem.match(/<pubDate>([\s\S]*?)<\/pubDate>/i)?.[1] ?? '');

      if (!isTourismSocialContent(`${title} ${caption}`)) continue;
      const combined = `${title} ${caption}`;
      byShortcode.set(shortcode, {
        id: shortcode,
        shortcode,
        url: cleanUrl,
        title,
        caption,
        hashtags: extractHashtags(combined),
        mentionedLocations: extractMentionedLocations(combined, knownLabels),
        thumbnailUrl: `https://www.instagram.com/p/${shortcode}/media/?size=l`,
        source: 'public_rss',
        publishedAt: pubDate || undefined,
      });
      if (byShortcode.size >= limit) break;
    }
    return Array.from(byShortcode.values());
  } catch {
    return [];
  }
}

/**
 * Discovers public Instagram reels/posts mentioning tourism places
 * via Graph API (post-deploy OAuth), Firecrawl search, or public RSS fallback.
 */
export async function discoverInstagramMedia(options: {
  query?: string;
  queries?: string[];
  knownLabels?: string[];
  limit?: number;
} = {}): Promise<{
  items: InstagramSignalItem[];
  mode: 'graph_api' | 'scrapecreators' | 'firecrawl' | 'public_rss' | 'none';
}> {
  const limit = Math.min(Math.max(options.limit ?? 6, 1), 15);
  const supplied = (options.queries?.length ? options.queries : [options.query])
    .map((query) => query?.trim())
    .filter((query): query is string => Boolean(query));
  const searchQueries = (
    supplied.length > 0 ? supplied : ['Coimbatore waterfalls hidden gems']
  ).slice(0, 2);

  if (env.INSTAGRAM_ACCESS_TOKEN && env.INSTAGRAM_BUSINESS_ACCOUNT_ID) {
    const byShortcode = new Map<string, InstagramSignalItem>();
    const hashtags = Array.from(
      new Set(
        searchQueries
          .map((query) => query.split(/\s+/)[0]?.replace(/[^\p{L}\p{N}]/gu, ''))
          .filter((tag): tag is string => Boolean(tag && tag.length >= 3)),
      ),
    ).slice(0, 2);
    for (const hashtag of hashtags) {
      const graphItems = await searchInstagramViaGraphApi(hashtag, limit, options.knownLabels);
      for (const item of graphItems) {
        if (!isTourismSocialContent(`${item.title} ${item.caption}`)) continue;
        if (!byShortcode.has(item.shortcode)) byShortcode.set(item.shortcode, item);
      }
    }
    if (byShortcode.size > 0) {
      return { items: [...byShortcode.values()].slice(0, limit), mode: 'graph_api' };
    }
  }

  // Public JSON search through ScrapeCreators: no OAuth required, returns
  // real reels with captions, engagement and location tags.
  if (hasScrapeCreators()) {
    const byShortcode = new Map<string, InstagramSignalItem>();
    for (const query of searchQueries) {
      const items = await searchInstagramViaScrapeCreators(query, limit, options.knownLabels);
      for (const item of items) {
        if (!isTourismSocialContent(`${item.title} ${item.caption}`)) continue;
        if (!byShortcode.has(item.shortcode)) byShortcode.set(item.shortcode, item);
      }
      if (byShortcode.size >= limit) break;
    }
    if (byShortcode.size > 0) {
      return { items: [...byShortcode.values()].slice(0, limit), mode: 'scrapecreators' };
    }
  }

  // Keyless fallback: search public Instagram Reels via permitted web RSS feed
  const fcKey = env.FIRECRAWL_API_KEY;
  if (!fcKey) {
    const rssBatches = await Promise.all(
      searchQueries.map((q) => searchInstagramViaBingRss(q, limit, options.knownLabels)),
    );
    const byShortcode = new Map<string, InstagramSignalItem>();
    for (const list of rssBatches) {
      for (const item of list) {
        if (!byShortcode.has(item.shortcode)) byShortcode.set(item.shortcode, item);
      }
    }
    const items = [...byShortcode.values()].slice(0, limit);
    return { items, mode: items.length > 0 ? 'public_rss' : 'none' };
  }

  const byShortcode = new Map<string, InstagramSignalItem>();
  for (const queryText of searchQueries.slice(0, 2)) {
    const search = await firecrawlSearch({
      query: `site:instagram.com (${queryText})`,
      limit,
      sources: ['web'],
    });
    if (!search.ok) continue;

    for (const entry of search.web) {
      // Only real post/reel/TV pages have a public cover and a stable
      // shortcode. Discovery indexes occasionally return `/popular/...`,
      // profile pages and hashtag landing pages, which are not openable posts.
      if (!/instagram\.com\/(?:p|reel|tv)\//i.test(entry.url)) continue;
      const url = entry.url;
      const title = entry.title ?? 'Instagram travel highlight';
      const caption = entry.description ?? title;
      if (!isTourismSocialContent(`${title} ${caption}`)) continue;
      const combined = `${title} ${caption}`;
      const shortcode = extractShortcode(url);
      if (byShortcode.has(shortcode)) continue;
      const isPostUrl = /instagram\.com\/(?:p|reel|tv)\//i.test(url);
      byShortcode.set(shortcode, {
        id: shortcode,
        shortcode,
        url,
        title,
        caption,
        hashtags: extractHashtags(combined),
        mentionedLocations: extractMentionedLocations(combined, options.knownLabels),
        // Instagram serves the public cover without a token for post/reel URLs.
        thumbnailUrl: isPostUrl
          ? `https://www.instagram.com/p/${shortcode}/media/?size=l`
          : undefined,
        source: 'firecrawl' as const,
      });
    }
  }

  return { items: [...byShortcode.values()].slice(0, limit), mode: 'firecrawl' };
}

/**
 * Analyzes a pasted Instagram post/reel URL to extract caption hints & mentioned Coimbatore locations.
 * Prefers ScrapeCreators for accurate JSON data, falls back to Firecrawl, then OG.
 */
export async function analyzeInstagramUrl(postUrl: string): Promise<InstagramSignalItem | null> {
  if (!/instagram\.com/i.test(postUrl)) return null;
  const cleanUrl = postUrl.trim().split('?')[0];
  const shortcode = extractShortcode(cleanUrl);
  let title = `Instagram post ${shortcode}`;
  let caption = '';
  let thumbnailUrl: string | undefined = /instagram\.com\/(?:p|reel|tv)\//i.test(cleanUrl)
    ? `https://www.instagram.com/p/${shortcode}/media/?size=l`
    : undefined;

  // 1. Try ScrapeCreators first (most accurate JSON)
  if (hasScrapeCreators()) {
    const postInfo = await scInstagramPostInfo(cleanUrl, {
      includeTranscript: env.SCRAPECREATORS_TRANSCRIPTS_ENABLED,
    });
    if (postInfo.ok && postInfo.data) {
      const reel = postInfo.data;
      title = reel.caption?.split('\n')[0]?.slice(0, 120) || title;
      caption = reel.caption ?? '';
      thumbnailUrl = reel.thumbnail_url ?? reel.media_url ?? thumbnailUrl;
    }
  }

  // 2. Fallback to Firecrawl
  if (!caption && env.FIRECRAWL_API_KEY) {
    const scraped = await firecrawlScrape({ url: cleanUrl, timeoutMs: 20_000 });
    if (scraped.ok) {
      const metadata = scraped.metadata ?? {};
      const metaTitle = typeof metadata.title === 'string' ? metadata.title : '';
      const metaDescription =
        typeof metadata.ogDescription === 'string'
          ? metadata.ogDescription
          : typeof metadata.description === 'string'
            ? metadata.description
            : '';
      title = metaTitle || title;
      caption = metaDescription || scraped.markdown?.slice(0, 900) || '';
    }
  }

  // 3. Fallback to OpenGraph
  if (!caption) {
    const og = await fetchOpenGraphMetadata(cleanUrl);
    if (og) {
      if (og.title) title = og.title;
      if (og.description) caption = og.description;
      if (og.image) thumbnailUrl = og.image;
    }
  }

  // 4. Last resort: Firecrawl search
  if (!caption && env.FIRECRAWL_API_KEY) {
    const search = await firecrawlSearch({
      query: `site:instagram.com "${shortcode}"`,
      limit: 3,
      sources: ['web'],
    });
    const first = search.web[0];
    if (first) {
      title = first.title || title;
      caption = first.description || '';
    }
  }

  const combined = `${title} ${caption} ${cleanUrl}`;
  const mentioned = extractMentionedLocations(combined);

  return {
    id: shortcode,
    shortcode,
    url: cleanUrl,
    title,
    caption: caption || 'Instagram URL queued for place matching.',
    hashtags: extractHashtags(combined),
    mentionedLocations: mentioned.length > 0 ? mentioned : ['Coimbatore'],
    thumbnailUrl,
    source: 'url_analysis',
  };
}
