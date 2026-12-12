import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  send: vi.fn(),
}));

vi.mock('firebase-admin/app', () => ({
  cert: vi.fn(() => ({})),
  getApps: vi.fn(() => []),
  initializeApp: vi.fn(() => ({ name: 'mailclient-fcm' })),
}));

vi.mock('firebase-admin/messaging', () => ({
  getMessaging: vi.fn(() => ({ send: mocks.send })),
}));

import { sendWakeUpPing } from '@/lib/firebase-fcm';
import { derivePushTopic } from '@/lib/push-topic';

const SERVICE_ACCOUNT = {
  project_id: 'homemail-test',
  client_email: 'firebase@example.test',
  private_key: 'key',
};

describe('sendWakeUpPing', () => {
  beforeEach(() => {
    process.env.FIREBASE_SERVICE_ACCOUNT_JSON = JSON.stringify(SERVICE_ACCOUNT);
    mocks.send.mockResolvedValue('message-id');
  });

  afterEach(() => {
    delete process.env.FIREBASE_SERVICE_ACCOUNT_JSON;
    vi.clearAllMocks();
  });

  it('routes on the account topic and names the same topic in the payload', async () => {
    const topic = derivePushTopic('user@example.test');

    await sendWakeUpPing({ topic });

    expect(mocks.send).toHaveBeenCalledWith(
      expect.objectContaining({ topic, data: { topic } })
    );
  });

  it('routes a verbatim Android account topic unchanged', async () => {
    const topic = derivePushTopic('acc-1');

    await sendWakeUpPing({ topic });

    expect(mocks.send).toHaveBeenCalledWith(
      expect.objectContaining({ topic: 'homemail-user-acc-1', data: { topic: 'homemail-user-acc-1' } })
    );
  });

  it('sends nothing for an empty topic', async () => {
    await sendWakeUpPing({ topic: '   ' });

    expect(mocks.send).not.toHaveBeenCalled();
  });
});
