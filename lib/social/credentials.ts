import { desc, eq } from 'drizzle-orm';
import { db } from '@/db/client';
import { integrationCredential } from '@/db/schema/media';
import { env } from '@/lib/env';
import { resolveInstagramAccountId } from './account-id';

export interface PlatformAuth {
  token: string;
  accountId?: string;
  accountName?: string;
  source: 'database' | 'environment';
  expiresAt?: Date | null;
  metadata?: Record<string, unknown> | null;
}

const isExpired = (expiresAt: Date | null | undefined): boolean =>
  Boolean(expiresAt && expiresAt.getTime() <= Date.now() + 60_000);

async function readCredential(provider: 'INSTAGRAM' | 'FACEBOOK' | 'YOUTUBE'): Promise<PlatformAuth | null> {
  try {
    const rows = await db
      .select()
      .from(integrationCredential)
      .where(eq(integrationCredential.provider, provider))
      .orderBy(desc(integrationCredential.updatedAt))
      .limit(1);
    const row = rows[0];
    if (!row?.accessToken || isExpired(row.expiresAt)) return null;
    return {
      token: row.accessToken,
      accountId: row.accountId || undefined,
      accountName: row.accountName ?? undefined,
      source: 'database',
      expiresAt: row.expiresAt,
      metadata: row.metadata,
    };
  } catch {
    // The table may not exist before the media migration is applied. Env
    // credentials still work, so discovery should not fail because of this.
    return null;
  }
}

export async function getInstagramAuth(): Promise<PlatformAuth | null> {
  const stored = await readCredential('INSTAGRAM');
  if (stored) {
    const businessId = resolveInstagramAccountId({
      accountId: stored.accountId,
      metadata: stored.metadata,
      envAccountId: env.INSTAGRAM_BUSINESS_ACCOUNT_ID,
    });
    return businessId
      ? { ...stored, accountId: businessId }
      : { ...stored, accountId: undefined };
  }

  if (env.INSTAGRAM_ACCESS_TOKEN && env.INSTAGRAM_BUSINESS_ACCOUNT_ID) {
    return {
      token: env.INSTAGRAM_ACCESS_TOKEN,
      accountId: env.INSTAGRAM_BUSINESS_ACCOUNT_ID,
      source: 'environment',
    };
  }
  return null;
}

export async function getFacebookAuth(): Promise<PlatformAuth | null> {
  const stored = await readCredential('FACEBOOK');
  if (stored) return stored;

  if (env.FACEBOOK_ACCESS_TOKEN) {
    return { token: env.FACEBOOK_ACCESS_TOKEN, source: 'environment' };
  }

  // A Meta Business Login token can also search places and read public pages.
  // Do not reuse the Instagram account id as a Facebook page id.
  const instagram = await getInstagramAuth();
  if (instagram) {
    return {
      token: instagram.token,
      source: instagram.source,
      metadata: instagram.metadata,
    };
  }
  return null;
}

export const getYouTubeApiKey = (): string | null =>
  env.YOUTUBE_API_KEY ? env.YOUTUBE_API_KEY : null;

export interface MetaCredentialInput {
  accessToken: string;
  instagramBusinessAccountId?: string | null;
  instagramUsername?: string | null;
  pages?: Array<{
    id: string;
    name?: string;
    accessToken?: string;
    instagramBusinessAccountId?: string | null;
  }>;
  scopes?: string[];
  expiresInSeconds?: number | null;
}

/**
 * Persists a Meta OAuth result. Instagram uses the user token; each Facebook
 * Page gets its own row when Meta returns a Page access token.
 */
export async function saveMetaCredentials(input: MetaCredentialInput): Promise<void> {
  const expiresAt = input.expiresInSeconds
    ? new Date(Date.now() + input.expiresInSeconds * 1000)
    : null;
  const metadata: Record<string, unknown> = {
    instagramUsername: input.instagramUsername ?? null,
    instagramBusinessAccountId: input.instagramBusinessAccountId ?? null,
    pages: (input.pages ?? []).map((page) => ({
      id: page.id,
      name: page.name ?? null,
      instagramBusinessAccountId: page.instagramBusinessAccountId ?? null,
    })),
  };

  await db
    .insert(integrationCredential)
    .values({
      provider: 'INSTAGRAM',
      accountId: input.instagramBusinessAccountId ?? 'default',
      accountName: input.instagramUsername ?? null,
      accessToken: input.accessToken,
      tokenType: 'bearer',
      scopes: input.scopes ?? [],
      expiresAt,
      metadata,
      updatedAt: new Date(),
    })
    .onConflictDoUpdate({
      target: [integrationCredential.provider, integrationCredential.accountId],
      set: {
        accountName: input.instagramUsername ?? null,
        accessToken: input.accessToken,
        scopes: input.scopes ?? [],
        expiresAt,
        metadata,
        updatedAt: new Date(),
      },
    });

  for (const page of input.pages ?? []) {
    await db
      .insert(integrationCredential)
      .values({
        provider: 'FACEBOOK',
        accountId: page.id,
        accountName: page.name ?? null,
        accessToken: page.accessToken ?? input.accessToken,
        tokenType: 'bearer',
        scopes: input.scopes ?? [],
        expiresAt,
        metadata: {
          instagramBusinessAccountId: page.instagramBusinessAccountId ?? null,
        },
        updatedAt: new Date(),
      })
      .onConflictDoUpdate({
        target: [integrationCredential.provider, integrationCredential.accountId],
        set: {
          accountName: page.name ?? null,
          accessToken: page.accessToken ?? input.accessToken,
          scopes: input.scopes ?? [],
          expiresAt,
          updatedAt: new Date(),
        },
      });
  }
}

export interface IntegrationStatus {
  instagram: {
    configured: boolean;
    source: 'database' | 'environment' | null;
    accountId: string | null;
    hasBusinessAccount: boolean;
  };
  facebook: {
    configured: boolean;
    source: 'database' | 'environment' | null;
    pageId: string | null;
  };
  youtube: {
    configured: boolean;
    mode: 'official' | 'firecrawl_oembed';
  };
  firecrawl: {
    configured: boolean;
  };
  metaOAuth: {
    appIdConfigured: boolean;
    configIdConfigured: boolean;
    appSecretConfigured: boolean;
    redirectUri: string | null;
  };
}

export const getIntegrationStatus = async (): Promise<IntegrationStatus> => {
  const [instagram, facebook] = await Promise.all([getInstagramAuth(), getFacebookAuth()]);
  return {
    instagram: {
      configured: Boolean(instagram?.token),
      source: instagram?.source ?? null,
      accountId: instagram?.accountId ?? null,
      hasBusinessAccount: Boolean(instagram?.accountId),
    },
    facebook: {
      configured: Boolean(facebook?.token),
      source: facebook?.source ?? null,
      pageId: facebook?.accountId ?? null,
    },
    youtube: {
      configured: Boolean(env.YOUTUBE_API_KEY),
      mode: env.YOUTUBE_API_KEY ? 'official' : 'firecrawl_oembed',
    },
    firecrawl: {
      configured: Boolean(env.FIRECRAWL_API_KEY),
    },
    metaOAuth: {
      appIdConfigured: Boolean(env.META_APP_ID),
      configIdConfigured: Boolean(env.META_CONFIG_ID),
      appSecretConfigured: Boolean(env.META_APP_SECRET),
      redirectUri: env.META_REDIRECT_URI || null,
    },
  };
};
