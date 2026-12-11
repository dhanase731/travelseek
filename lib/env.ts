import { z } from 'zod';

/**
 * Server-side environment. Every key has a safe default so that importing this
 * module during `next build` never throws. Endpoints that truly need a key
 * (database, ORS, Telegram) fail with a typed 503 instead of a stack trace.
 */
const envSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  DATABASE_URL: z.string().default(''),
  DATABASE_URL_UNPOOLED: z.string().default(''),
  DEFAULT_LANG: z.enum(['en', 'ta']).default('ta'),
  REGION_BBOX: z.string().default('75.8,10.2,77.8,11.8'),
  SITE_URL: z.string().default('http://localhost:3000'),
  CRON_SECRET: z.string().default(''),
  RATE_LIMIT_SALT: z.string().default('wild-atlas-rate-limit'),

  ORS_API_KEY: z.string().default(''),
  ORS_MATRIX_URL: z.string().default('https://api.heigit.org/openrouteservice/v2/matrix/driving-car'),

  TELEGRAM_BOT_TOKEN: z.string().default(''),
  TELEGRAM_BOT_USERNAME: z.string().default('WildAtlasBot'),
  TELEGRAM_WEBHOOK_SECRET: z.string().default(''),
  TELEGRAM_WEBHOOK_URL: z.string().default(''),
  TELEGRAM_SEND_ENABLED: z
    .string()
    .default('true')
    .transform((value) => value.toLowerCase() !== 'false'),

  PACK_BASE_URL: z.string().default(''),
  IMAGE_BASE_URL: z.string().default(''),
  PMTILES_URL: z.string().default(''),

  // Geoapify replaces the paid Google Places API for place search and photos.
  GEOAPIFY_API_KEY: z.string().default(''),
  // Kept only so legacy Google photo references can still be proxied.
  GOOGLE_PLACES_API_KEY: z.string().default(''),
  YOUTUBE_API_KEY: z.string().default(''),
  FIRECRAWL_API_KEY: z.string().default(''),
  FIRECRAWL_API_BASE: z.string().default('https://api.firecrawl.dev/v2'),

  // ScrapeCreators (social & video JSON layer)
  SCRAPECREATORS_API_KEY: z.string().default(''),
  SCRAPECREATORS_API_BASE: z.string().default('https://api.scrapecreators.com'),
  SCRAPECREATORS_TRANSCRIPTS_ENABLED: z
    .string()
    .default('true')
    .transform((value) => value.toLowerCase() !== 'false'),
  SCRAPECREATORS_MAX_CALLS_PER_RUN: z.coerce.number().int().min(1).max(100).default(15),

  META_APP_ID: z.string().default('2133308093945557'),
  META_CONFIG_ID: z.string().default('2229863315080135'),
  META_REDIRECT_URI: z.string().default('https://travelseek.vercel.app/'),
  META_APP_SECRET: z.string().default(''),
  META_WEBHOOK_VERIFY_TOKEN: z.string().default(''),
  INSTAGRAM_ACCESS_TOKEN: z.string().default(''),
  INSTAGRAM_BUSINESS_ACCOUNT_ID: z.string().default(''),
  FACEBOOK_ACCESS_TOKEN: z.string().default(''),

  // Location media discovery. These are intentionally conservative so a public
  // request cannot burn the whole Firecrawl/Graph quota in one call.
  MEDIA_DISCOVERY_CACHE_MINUTES: z.coerce.number().int().min(0).max(1440).default(20),
  MEDIA_DISCOVERY_MAX_TERMS: z.coerce.number().int().min(1).max(8).default(4),
  MEDIA_DISCOVERY_MAX_ITEMS: z.coerce.number().int().min(1).max(120).default(60),
  MEDIA_DISCOVERY_MAX_SCRAPES: z.coerce.number().int().min(0).max(12).default(3),
  MEDIA_DISCOVERY_ENRICH_IMAGES: z
    .string()
    .default('true')
    .transform((value) => value.toLowerCase() !== 'false'),
  NOMINATIM_URL: z.string().default('https://nominatim.openstreetmap.org'),
  NOMINATIM_USER_AGENT: z.string().default('WildAtlas/1.0 (field-companion; contact@wildatlas.app)'),

  // Safety alerts. The weather feed needs no key; every other source is optional.
  OPEN_METEO_API_BASE: z.string().default('https://api.open-meteo.com/v1'),
  ALERT_WEATHER_REFRESH_MINUTES: z.coerce.number().int().min(5).max(120).default(10),
  ALERT_NEWS_REFRESH_MINUTES: z.coerce.number().int().min(5).max(360).default(30),
  ALERT_RSS_FEEDS: z
    .string()
    .default(
      [
        'https://www.thehindu.com/news/cities/Coimbatore/feeder/default.rss',
        'https://www.thehindu.com/news/national/tamil-nadu/feeder/default.rss',
        'https://tamil.oneindia.com/rss/feeds/tamil-news-fb.xml',
      ].join(','),
    ),
  ALERT_OFFICIAL_FEEDS: z.string().default(''),
  ALERT_FIRECRAWL_ENABLED: z
    .string()
    .default('true')
    .transform((value) => value.toLowerCase() !== 'false'),
  ALERT_WEATHER_POINTS: z.string().default(''),
  ALERT_MAX_NEWS_PER_RUN: z.coerce.number().int().min(1).max(40).default(10),

  // Monetization: a pilot invite code flips a device to PRO without payments.
  BETA_PRO_CODE: z.string().default(''),
});

export type ServerEnv = z.infer<typeof envSchema>;

const CLOUDFLARE_CONTEXT_SYMBOL = Symbol.for('__cloudflare-context__');

const readProcessAndCloudflareEnv = (): Record<string, unknown> => {
  const cfCtx = (
    globalThis as Record<symbol, { env?: Record<string, unknown> } | undefined>
  )[CLOUDFLARE_CONTEXT_SYMBOL];

  if (!cfCtx?.env) return process.env;

  const merged: Record<string, unknown> = { ...process.env };
  for (const [key, value] of Object.entries(cfCtx.env)) {
    if (typeof value === 'string') {
      merged[key] = value;
    }
  }
  return merged;
};

function readEnv(): ServerEnv {
  const parsed = envSchema.safeParse(readProcessAndCloudflareEnv());
  if (parsed.success) return parsed.data;

  // A malformed value should not take down the whole server. Fall back to
  // defaults and keep the report available for /api/health diagnostics.
  const fallback = envSchema.parse({});
  return fallback;
}

/**
 * Dynamic proxy over runtime environment so Cloudflare Worker secrets and
 * request-scoped bindings are resolved at request time rather than frozen
 * during `next build` or isolate cold start.
 */
export const env: ServerEnv = new Proxy({} as ServerEnv, {
  get(_target, prop) {
    if (typeof prop !== 'string') return undefined;
    return readEnv()[prop as keyof ServerEnv];
  },
  has(_target, prop) {
    return typeof prop === 'string' && prop in readEnv();
  },
  ownKeys() {
    return Reflect.ownKeys(readEnv());
  },
  getOwnPropertyDescriptor(_target, prop) {
    const current = readEnv();
    if (typeof prop === 'string' && prop in current) {
      return {
        enumerable: true,
        configurable: true,
        value: current[prop as keyof ServerEnv],
      };
    }
    return undefined;
  },
});

export const isProduction = process.env.NODE_ENV === 'production';

export const hasDatabase = () => env.DATABASE_URL.length > 0;

export const requireDatabase = () => {
  if (!env.DATABASE_URL) {
    throw new Error('DATABASE_URL is not configured');
  }
  return env.DATABASE_URL;
};
