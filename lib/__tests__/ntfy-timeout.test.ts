import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  sendWakeUpPing: vi.fn(),
}));

vi.mock('@/lib/firebase-fcm', () => ({ sendWakeUpPing: mocks.sendWakeUpPing }));

import { sendPushNotification } from '@/lib/ntfy';
import { derivePushTopic } from '@/lib/push-topic';

describe('ntfy push requests', () => {
  beforeEach(() => {
    process.env.NTFY_URL = 'https://ntfy.example.test';
    process.env.NTFY_TOKEN = 'token';
    process.env.NTFY_TOPIC_PATTERN = 'homemail-user-{accountId}';
    mocks.sendWakeUpPing.mockResolvedValue(undefined);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    delete process.env.NTFY_URL;
    delete process.env.NTFY_TOKEN;
    delete process.env.NTFY_TOPIC_PATTERN;
  });

  /**
   * Publishes one notification and returns the fetch stub.
   *
   * Args:
   *   accountId: Account the notification belongs to.
   *
   * Returns:
   *   The stub standing in for the ntfy request.
   */
  async function publish(accountId = 'user@example.test') {
    const fetchMock = vi.fn().mockResolvedValue({ ok: true, text: async () => 'sent' });
    vi.stubGlobal('fetch', fetchMock);

    await sendPushNotification({
      accountId,
      messageId: 'message-1',
      subject: 'Subject',
      fromName: 'Sender',
    });

    return fetchMock;
  }

  it('publishes to the derived topic of an email account id', async () => {
    const topic = derivePushTopic('user@example.test');

    const fetchMock = await publish();

    expect(fetchMock.mock.calls[0]?.[0]).toBe(`https://ntfy.example.test/${topic}`);
    expect(mocks.sendWakeUpPing).toHaveBeenCalledWith({ topic });
  });

  it('publishes to the verbatim topic of a safe JMAP account id', async () => {
    const fetchMock = await publish('acc-1');

    expect(fetchMock.mock.calls[0]?.[0]).toBe('https://ntfy.example.test/homemail-user-acc-1');
    expect(mocks.sendWakeUpPing).toHaveBeenCalledWith({ topic: 'homemail-user-acc-1' });
  });

  it('gives the outbound request a timeout', async () => {
    const timeoutSpy = vi.spyOn(AbortSignal, 'timeout');

    const fetchMock = await publish();

    const options = fetchMock.mock.calls[0]?.[1] as RequestInit;
    expect(options.signal).toBeInstanceOf(AbortSignal);
    expect(timeoutSpy).toHaveBeenCalledWith(10_000);
  });

  it('keeps the delivery when the wake-up ping fails after ntfy accepted it', async () => {
    mocks.sendWakeUpPing.mockRejectedValue(new Error('fcm unavailable'));
    const fetchMock = vi.fn().mockResolvedValue({ ok: true, text: async () => 'sent' });
    vi.stubGlobal('fetch', fetchMock);

    await expect(
      sendPushNotification({
        accountId: 'user@example.test',
        messageId: 'message-1',
        subject: 'Subject',
        fromName: 'Sender',
      })
    ).resolves.toBe(true);

    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('reports a missing ntfy configuration without sending a request', async () => {
    delete process.env.NTFY_URL;
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);

    await expect(
      sendPushNotification({
        accountId: 'user@example.test',
        messageId: 'message-1',
        subject: 'Subject',
        fromName: 'Sender',
      })
    ).resolves.toBe(false);

    expect(fetchMock).not.toHaveBeenCalled();
  });

});
