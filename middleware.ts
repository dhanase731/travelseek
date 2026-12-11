import { NextResponse, type NextRequest } from 'next/server';
import { env } from '@/lib/env';

const originOf = (value: string): string | null => {
  if (!value) return null;
  try {
    return new URL(value).origin;
  } catch {
    return null;
  }
};

const isDev = process.env.NODE_ENV !== 'production';

export function middleware(request: NextRequest): NextResponse {
  // Meta Business Login is registered with the site root as its redirect URI.
  // Forward the OAuth code to the callback route without changing the URI that
  // is sent to (and verified by) Meta during the token exchange.
  const { pathname, searchParams } = request.nextUrl;
  if (pathname === '/' && searchParams.has('code') && searchParams.has('state')) {
    const callback = request.nextUrl.clone();
    callback.pathname = '/api/integrations/instagram/callback';
    return NextResponse.redirect(callback);
  }

  const response = NextResponse.next();

  const assets =
    originOf(env.PMTILES_URL) ??
    originOf(process.env.NEXT_PUBLIC_PMTILES_URL ?? '') ??
    'https://assets.protomaps.com';
  const mapAssets =
    originOf(process.env.NEXT_PUBLIC_MAP_ASSETS_URL ?? '') ??
    'https://protomaps.github.io';
  const packs = originOf(env.PACK_BASE_URL);
  const images = originOf(env.IMAGE_BASE_URL);
  const posthog = originOf(process.env.NEXT_PUBLIC_POSTHOG_HOST ?? '') ?? 'https://eu.i.posthog.com';
  const googleFonts = 'https://fonts.googleapis.com';
  const googleFontsStatic = 'https://fonts.gstatic.com';
  const siteUrl = request.nextUrl.origin;
  const osmTiles = 'https://tile.openstreetmap.org';
  const nominatim = originOf(env.NOMINATIM_URL) ?? 'https://nominatim.openstreetmap.org';

  // Live-discovered posts link to images on the platform CDNs. Keep this list
  // explicit so img-src stays narrow instead of allowing the whole web.
  const socialImages = [
    'https://www.instagram.com',
    'https://*.cdninstagram.com',
    'https://*.fbcdn.net',
    'https://lookaside.fbsbx.com',
    'https://*.ytimg.com',
    'https://img.youtube.com',
    'https://*.ggpht.com',
    'https://upload.wikimedia.org',
    'https://thumb.wikimedia.org',
    'https://commons.wikimedia.org',
  ];

  const extraOrigins = [packs, images].filter((value): value is string => Boolean(value));
  const connect = ["'self'", assets, mapAssets, posthog, siteUrl, osmTiles, nominatim, googleFonts, googleFontsStatic, 'ws:', 'wss:'].join(' ');
  const img = ["'self'", 'data:', 'blob:', assets, mapAssets, posthog, osmTiles, ...extraOrigins, ...socialImages].join(' ');
  // Inline playback for a single social post in the map preview card.
  const frame = [
    "'self'",
    'https://www.youtube.com',
    'https://www.youtube-nocookie.com',
    'https://www.instagram.com',
    'https://www.facebook.com',
    'https://web.facebook.com',
  ].join(' ');
  const font = ["'self'", googleFontsStatic, mapAssets].join(' ');
  const style = ["'self'", "'unsafe-inline'", googleFonts].join(' ');
  const script = isDev ? "'self' 'unsafe-inline' 'unsafe-eval'" : "'self' 'unsafe-inline'";

  const csp = [
    "default-src 'self'",
    `script-src ${script}`,
    `style-src ${style}`,
    `img-src ${img}`,
    `font-src ${font}`,
    `connect-src ${connect}`,
    `frame-src ${frame}`,
    `child-src ${frame}`,
    "worker-src 'self' blob:",
    "frame-ancestors 'none'",
    "base-uri 'self'",
    "object-src 'none'",
    "form-action 'self'",
  ].join('; ');

  response.headers.set('Content-Security-Policy', csp);
  response.headers.set('X-Content-Type-Options', 'nosniff');
  response.headers.set('Referrer-Policy', 'strict-origin-when-cross-origin');
  response.headers.set('Permissions-Policy', 'geolocation=(self)');
  response.headers.set('X-Frame-Options', 'DENY');

  return response;
}

export const config = {
  matcher: ['/((?!_next/static|_next/image|favicon.ico).*)'],
};
