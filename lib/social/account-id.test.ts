import { describe, expect, it } from 'vitest';
import { resolveInstagramAccountId } from './account-id';

describe('resolveInstagramAccountId', () => {
  it('uses a real stored account id first', () => {
    expect(
      resolveInstagramAccountId({
        accountId: '17841414324367988',
        metadata: { instagramBusinessAccountId: '999' },
        envAccountId: '111',
      }),
    ).toBe('17841414324367988');
  });

  it('ignores the default placeholder and reads metadata', () => {
    expect(
      resolveInstagramAccountId({
        accountId: 'default',
        metadata: { instagramBusinessAccountId: '17841414324367988' },
        envAccountId: '111',
      }),
    ).toBe('17841414324367988');
  });

  it('falls back to the deployment env id when metadata is empty', () => {
    expect(
      resolveInstagramAccountId({
        accountId: 'default',
        metadata: { instagramBusinessAccountId: null },
        envAccountId: '17841414324367988',
      }),
    ).toBe('17841414324367988');
  });

  it('returns undefined when only placeholder values exist', () => {
    expect(
      resolveInstagramAccountId({
        accountId: 'default',
        metadata: { instagramBusinessAccountId: '  ' },
        envAccountId: '',
      }),
    ).toBeUndefined();
  });
});
