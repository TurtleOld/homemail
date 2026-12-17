/**
 * Quota selection and presentation helpers.
 *
 * RFC 9425 reports several quotas of different resource types and scopes;
 * the mailbox storage block has to pick the octets quota of the mail data
 * types and warn before the hard limit is reached.
 */

import { describe, expect, it } from 'vitest';
import { formatQuotaBytes, isQuotaWarning, selectMailboxQuota } from '@/lib/quota';

describe('selectMailboxQuota', () => {
  it('picks the octets quota that covers mail of the account', () => {
    const quota = selectMailboxQuota([
      {
        id: 'count',
        resourceType: 'count',
        used: 120,
        hardLimit: 500,
        scope: 'account',
        name: 'messages',
        types: ['Mail'],
      },
      {
        id: 'octets-domain',
        resourceType: 'octets',
        used: 100,
        hardLimit: 900,
        scope: 'domain',
        name: 'domain-storage',
        types: ['Mail'],
      },
      {
        id: 'octets-account',
        resourceType: 'octets',
        used: 300,
        hardLimit: 1000,
        scope: 'account',
        name: 'account-storage',
        types: ['Mail'],
      },
    ]);

    expect(quota).toEqual({ used: 300, hardLimit: 1000 });
  });

  it('keeps the advisory limits reported by the server', () => {
    const quota = selectMailboxQuota([
      {
        id: 'octets',
        resourceType: 'octets',
        used: 700,
        hardLimit: 1000,
        warnLimit: 800,
        softLimit: 900,
        scope: 'account',
        name: 'account-storage',
        types: ['Email'],
      },
    ]);

    expect(quota).toEqual({ used: 700, hardLimit: 1000, warnLimit: 800, softLimit: 900 });
  });

  it('ignores an octets quota whose non-empty types contain no mail type', () => {
    const quota = selectMailboxQuota([
      {
        id: 'octets',
        resourceType: 'octets',
        used: 10,
        hardLimit: 40,
        scope: 'account',
        name: 'other',
        types: ['Calendar'],
      },
    ]);

    expect(quota).toBeNull();
  });

  it('accepts an octets quota that does not narrow its types', () => {
    const quota = selectMailboxQuota([
      {
        id: 'octets',
        resourceType: 'octets',
        used: 10,
        hardLimit: 40,
        scope: 'account',
        name: 'storage',
        types: [],
      },
    ]);

    expect(quota).toEqual({ used: 10, hardLimit: 40 });
  });

  it('prefers an explicit mail quota over an untyped one regardless of order', () => {
    const untyped = {
      id: 'untyped',
      resourceType: 'octets',
      used: 10,
      hardLimit: 40,
      scope: 'account',
      name: 'storage',
      types: [],
    };
    const mail = {
      id: 'mail',
      resourceType: 'octets',
      used: 20,
      hardLimit: 50,
      scope: 'account',
      name: 'mail-storage',
      types: ['Email'],
    };

    expect(selectMailboxQuota([untyped, mail])).toEqual({ used: 20, hardLimit: 50 });
    expect(selectMailboxQuota([mail, untyped])).toEqual({ used: 20, hardLimit: 50 });
  });

  it('returns null when the server reports no octets quota', () => {
    expect(
      selectMailboxQuota([
        {
          id: 'count',
          resourceType: 'count',
          used: 1,
          hardLimit: 10,
          scope: 'account',
          name: 'messages',
          types: ['Mail'],
        },
      ])
    ).toBeNull();
    expect(selectMailboxQuota([])).toBeNull();
  });
});

describe('isQuotaWarning', () => {
  it('uses the server warn limit when it is reported', () => {
    expect(isQuotaWarning({ used: 799, hardLimit: 1000, warnLimit: 800 })).toBe(false);
    expect(isQuotaWarning({ used: 800, hardLimit: 1000, warnLimit: 800 })).toBe(true);
  });

  it('falls back to a ratio of the hard limit', () => {
    expect(isQuotaWarning({ used: 799, hardLimit: 1000 })).toBe(false);
    expect(isQuotaWarning({ used: 800, hardLimit: 1000 })).toBe(true);
    expect(isQuotaWarning({ used: 1200, hardLimit: 1000 })).toBe(true);
  });

  it('warns once the soft limit is reached', () => {
    expect(isQuotaWarning({ used: 899, hardLimit: 1000, softLimit: 900 })).toBe(false);
    expect(isQuotaWarning({ used: 900, hardLimit: 1000, softLimit: 900 })).toBe(true);
  });

  it('never warns without a positive hard limit', () => {
    expect(isQuotaWarning({ used: 10, hardLimit: 0 })).toBe(false);
  });
});

describe('formatQuotaBytes', () => {
  it('formats bytes in binary units with a readable precision', () => {
    expect(formatQuotaBytes(0)).toBe('0 B');
    expect(formatQuotaBytes(512)).toBe('512 B');
    expect(formatQuotaBytes(1536)).toBe('1.5 KB');
    expect(formatQuotaBytes(20 * 1024)).toBe('20 KB');
    expect(formatQuotaBytes(5 * 1024 ** 3)).toBe('5 GB');
  });
});
