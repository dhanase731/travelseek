import { randomBytes } from 'node:crypto';
import { z } from 'zod';
import { runApi } from '@/lib/api/errors';
import { parseJsonBody } from '@/lib/api/request';
import { CACHE_CONTROL, jsonResponse } from '@/lib/api/respond';
import { getInstagramAuth } from '@/lib/social/credentials';
import {
  buildMetaInstagramOAuthUrl,
  exchangeMetaOAuthCode,
  getMetaOAuthConfig,
} from '@/lib/social/instagram';

export const runtime = 'nodejs';

const callbackSchema = z.object({
  code: z.string().min(4).max(2048),
  state: z.string().max(128).optional(),
});

export async function GET(): Promise<Response> {
  const state = randomBytes(16).toString('hex');
  const authUrl = buildMetaInstagramOAuthUrl(state);
  const cfg = getMetaOAuthConfig();
  const connected = await getInstagramAuth();

  const response = jsonResponse(
    {
      authUrl,
      state,
      ...cfg,
      hasInstagramToken: Boolean(connected?.token),
      hasBusinessAccountId: Boolean(connected?.accountId),
      postDeployNote:
        connected?.token
          ? 'Instagram Business Login is connected. Reconnect only to refresh the access token.'
          : 'Set META_APP_SECRET in the deployment environment to complete Meta Business Login.',
    },
    { cache: CACHE_CONTROL.noStore },
  );

  response.headers.append(
    'set-cookie',
    `wa_meta_state=${state}; Path=/; HttpOnly; SameSite=Lax; Max-Age=600`,
  );
  return response;
}

export async function POST(request: Request): Promise<Response> {
  return runApi('POST /api/social/instagram/oauth', request, async () => {
    const body = callbackSchema.parse(await parseJsonBody(request, 8 * 1024));
    const result = await exchangeMetaOAuthCode(body.code);

    return jsonResponse(result, {
      status: result.ok ? 200 : 202,
      cache: CACHE_CONTROL.noStore,
    });
  });
}
