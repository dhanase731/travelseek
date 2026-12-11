import { NextRequest } from 'next/server';
import { env } from '@/lib/env';

export const runtime = 'nodejs';

const ALLOWED_IMAGE_HOSTS = [
  /(^|\.)wikimedia\.org$/i,
  /(^|\.)wikipedia\.org$/i,
  /(^|\.)staticflickr\.com$/i,
  /(^|\.)openverse\.org$/i,
  /(^|\.)ytimg\.com$/i,
  /(^|\.)unsplash\.com$/i,
  /(^|\.)pexels\.com$/i,
  /(^|\.)archive\.org$/i,
  /(^|\.)googleusercontent\.com$/i,
  /(^|\.)ggpht\.com$/i,
];

const isSafeRemoteImage = (value: string): URL | null => {
  try {
    const url = new URL(value);
    if (url.protocol !== 'https:' && url.protocol !== 'http:') return null;
    if (!ALLOWED_IMAGE_HOSTS.some((pattern) => pattern.test(url.hostname))) return null;
    return url;
  } catch {
    return null;
  }
};

const imageResponse = async (target: string): Promise<Response> => {
  const upstream = await fetch(target, {
    redirect: 'follow',
    cache: 'force-cache',
    headers: {
      'user-agent': 'WildAtlasFieldCompanion/1.0 (https://travelseek.vercel.app)',
      accept: 'image/avif,image/webp,image/apng,image/*,*/*;q=0.8',
    },
    signal: AbortSignal.timeout(8_000),
  });
  if (!upstream.ok || !upstream.body) {
    return new Response(null, { status: upstream.status || 502 });
  }
  const contentType = upstream.headers.get('content-type') ?? '';
  if (!contentType.startsWith('image/')) {
    return new Response(null, { status: 502 });
  }
  return new Response(upstream.body, {
    status: 200,
    headers: {
      'content-type': contentType,
      'cache-control': 'public, max-age=86400, s-maxage=86400',
    },
  });
};

const resolveWikipediaImage = async (
  language: string,
  title: string,
  width: number,
): Promise<string | null> => {
  const lang = /^[a-z]{2,3}$/i.test(language) ? language.toLowerCase() : 'en';
  const api = new URL(`https://${lang}.wikipedia.org/w/api.php`);
  api.searchParams.set('action', 'query');
  api.searchParams.set('format', 'json');
  api.searchParams.set('prop', 'pageimages');
  api.searchParams.set('piprop', 'thumbnail');
  api.searchParams.set('pithumbsize', String(width));
  api.searchParams.set('redirects', '1');
  api.searchParams.set('titles', title);

  try {
    const response = await fetch(api, {
      cache: 'force-cache',
      headers: {
        'user-agent': 'WildAtlasFieldCompanion/1.0 (https://travelseek.vercel.app)',
      },
      signal: AbortSignal.timeout(6_000),
    });
    if (!response.ok) return null;
    const data = (await response.json()) as {
      query?: {
        pages?: Record<string, { thumbnail?: { source?: string } }>;
      };
    };
    const page = Object.values(data.query?.pages ?? {})[0];
    return page?.thumbnail?.source ?? null;
  } catch {
    return null;
  }
};

export async function GET(request: NextRequest): Promise<Response> {
  const rawRef = request.nextUrl.searchParams.get('ref')?.trim();
  const maxWidth = Number(request.nextUrl.searchParams.get('maxwidth') ?? '800');
  const safeWidth = Number.isFinite(maxWidth)
    ? Math.min(Math.max(Math.round(maxWidth), 100), 1600)
    : 800;

  if (!rawRef || rawRef.length > 2_000) {
    return new Response(null, { status: 404 });
  }

  try {
    // Geoapify / Wikipedia reference. `wiki:<lang>:<title>` is resolved through
    // the Wikipedia page-image API before the binary is proxied.
    if (rawRef.startsWith('wiki:')) {
      const match = /^wiki:([^:]+):(.+)$/.exec(rawRef);
      if (!match) return new Response(null, { status: 404 });
      const source = await resolveWikipediaImage(match[1], match[2], safeWidth);
      const safeSource = source ? isSafeRemoteImage(source) : null;
      if (!safeSource) return new Response(null, { status: 404 });
      return imageResponse(safeSource.toString());
    }

    // Trusted direct image URL returned by Geoapify's wiki_and_media payload.
    if (rawRef.startsWith('url:')) {
      const safeSource = isSafeRemoteImage(rawRef.slice(4));
      if (!safeSource) return new Response(null, { status: 404 });
      return imageResponse(safeSource.toString());
    }

    // Legacy Google Places photo references. Google is no longer configured in
    // production, but keeping the branch lets old links resolve if a key exists.
    if (!env.GOOGLE_PLACES_API_KEY) {
      return new Response(null, { status: 404 });
    }
    const upstreamUrl = rawRef.startsWith('places/')
      ? `https://places.googleapis.com/v1/${rawRef}/media?maxWidthPx=${safeWidth}&key=${encodeURIComponent(env.GOOGLE_PLACES_API_KEY)}`
      : `https://maps.googleapis.com/maps/api/place/photo?maxwidth=${safeWidth}&photo_reference=${encodeURIComponent(rawRef)}&key=${encodeURIComponent(env.GOOGLE_PLACES_API_KEY)}`;

    const upstream = await fetch(upstreamUrl, { redirect: 'follow', cache: 'force-cache' });
    if (!upstream.ok || !upstream.body) {
      return new Response(null, { status: upstream.status || 502 });
    }
    return new Response(upstream.body, {
      status: 200,
      headers: {
        'content-type': upstream.headers.get('content-type') ?? 'image/jpeg',
        'cache-control': 'public, max-age=86400, s-maxage=86400',
      },
    });
  } catch {
    return new Response(null, { status: 502 });
  }
}
