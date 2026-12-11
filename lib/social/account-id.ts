const PLACEHOLDER_ACCOUNT_ID = 'default';

/**
 * Resolves the real Instagram Business account ID from the DB row, its
 * metadata, or the deployment environment.
 *
 * `saveMetaCredentials` writes `default` when Meta does not return a linked
 * page. That placeholder must never be sent to Graph as a user id, because
 * every Instagram API call would fail with "Unsupported get request".
 */
export const resolveInstagramAccountId = (input: {
  accountId?: string | null;
  metadata?: Record<string, unknown> | null;
  envAccountId?: string | null;
}): string | undefined => {
  const candidates = [
    input.accountId,
    typeof input.metadata?.instagramBusinessAccountId === 'string'
      ? input.metadata.instagramBusinessAccountId
      : null,
    input.envAccountId,
  ];
  for (const candidate of candidates) {
    const value = candidate?.trim();
    if (value && value !== PLACEHOLDER_ACCOUNT_ID) return value;
  }
  return undefined;
};
