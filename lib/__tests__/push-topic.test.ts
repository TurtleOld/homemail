import { describe, expect, it } from 'vitest';
import { derivePushTopic } from '@/lib/push-topic';

/** ntfy accepts only these characters and at most 64 of them. */
const NTFY_TOPIC = /^[-_A-Za-z0-9]{1,64}$/;

describe('derivePushTopic account compatibility', () => {
  it('keeps a safe JMAP account id verbatim for the Android client', () => {
    expect(derivePushTopic('acc-1')).toBe('homemail-user-acc-1');
    expect(derivePushTopic('c')).toBe('homemail-user-c');
  });

  it('preserves the exact case of a safe account id', () => {
    expect(derivePushTopic('Acc-1')).toBe('homemail-user-Acc-1');
  });

  it('replaces an email account id with a topic ntfy accepts', () => {
    const topic = derivePushTopic('user@example.test');

    expect(topic).toMatch(NTFY_TOPIC);
    expect(topic).not.toContain('@');
    expect(topic).not.toContain('.');
  });

  it('keeps accounts whose readable names would collide on separate topics', () => {
    expect(derivePushTopic('a-b@c.example')).not.toBe(derivePushTopic('a@b-c.example'));
  });

  it('derives the same topic for one account however it is spelled', () => {
    expect(derivePushTopic(' user@example.test ')).toBe(derivePushTopic('user@example.test'));
  });

  it('fills the configured pattern with the account part', () => {
    expect(derivePushTopic('acc-1', 'mail-{accountId}')).toBe('mail-acc-1');
    expect(derivePushTopic('user@example.test', 'mail-{accountId}')).toMatch(/^mail-h-[0-9a-f]{40}$/);
  });

  it('falls back to a valid topic when a long pattern cannot hold the account', () => {
    const longPrefix = 'homemail-user-with-a-very-long-prefix-for-testing-{accountId}';

    expect(derivePushTopic('user@example.test', longPrefix)).toBe(
      derivePushTopic('user@example.test', 'homemail-{accountId}')
    );
  });
});

describe('derivePushTopic pattern isolation', () => {
  it('ignores a pattern without the account placeholder', () => {
    expect(derivePushTopic('first@example.test', 'shared')).toBe(
      derivePushTopic('first@example.test', 'homemail-user-{accountId}')
    );
    expect(derivePushTopic('first@example.test', 'shared')).not.toBe(
      derivePushTopic('second@example.test', 'shared')
    );
  });

  it('ignores a pattern with more than one account placeholder', () => {
    expect(derivePushTopic('first@example.test', '{accountId}-{accountId}')).not.toBe(
      derivePushTopic('second@example.test', '{accountId}-{accountId}')
    );
  });

  it('ignores a pattern with characters ntfy refuses', () => {
    expect(derivePushTopic('acc-1', 'mail user-{accountId}')).toBe('homemail-user-acc-1');
  });
});
