import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

const mocks = vi.hoisted(() => ({
  getSession: vi.fn(),
  getMailProviderForAccount: vi.fn(),
  migrateLegacyScheduledMessages: vi.fn(),
  listMigratedScheduledMessages: vi.fn(),
  discardMigratedScheduledMessage: vi.fn(),
  retryMigratedScheduledMessage: vi.fn(),
}));

vi.mock('@/lib/session', () => ({ getSession: mocks.getSession }));
vi.mock('@/lib/get-provider', () => ({
  getMailProviderForAccount: mocks.getMailProviderForAccount,
}));
vi.mock('@/lib/scheduled-message-migration', () => ({
  migrateLegacyScheduledMessages: mocks.migrateLegacyScheduledMessages,
  listMigratedScheduledMessages: mocks.listMigratedScheduledMessages,
  discardMigratedScheduledMessage: mocks.discardMigratedScheduledMessage,
  retryMigratedScheduledMessage: mocks.retryMigratedScheduledMessage,
}));
vi.mock('@/lib/logger', () => ({
  logger: { error: vi.fn(), info: vi.fn(), warn: vi.fn() },
}));

import { GET, POST } from '@/app/api/mail/scheduled/route';
import { POST as cancelScheduled } from '@/app/api/mail/scheduled/[id]/cancel/route';
import { POST as sendScheduledNow } from '@/app/api/mail/scheduled/[id]/send-now/route';
import { ScheduledSendRecoveryError, SendUnknownError } from '@/providers/mail-provider';

const provider = {
  getDelayedSendCapability: vi.fn(),
  getScheduledSubmissions: vi.fn(),
  cancelScheduledSubmission: vi.fn(),
  sendScheduledSubmissionNow: vi.fn(),
};

describe('scheduled mail routes', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    mocks.getSession.mockResolvedValue({ accountId: 'account-1' });
    mocks.getMailProviderForAccount.mockReturnValue(provider);
    mocks.migrateLegacyScheduledMessages.mockResolvedValue(undefined);
    mocks.listMigratedScheduledMessages.mockResolvedValue([]);
    mocks.discardMigratedScheduledMessage.mockResolvedValue(undefined);
    mocks.retryMigratedScheduledMessage.mockResolvedValue('queued');
    provider.getDelayedSendCapability.mockResolvedValue({
      supported: true,
      maxDelayedSend: 86_400,
      futureRelease: true,
    });
    provider.getScheduledSubmissions.mockResolvedValue([
      {
        id: 'sub-1',
        emailId: 'email-1',
        sendAt: '2026-12-20T10:00:00Z',
        undoStatus: 'pending',
        subject: 'Later',
        to: [{ email: 'recipient@example.test' }],
      },
    ]);
    provider.cancelScheduledSubmission.mockResolvedValue(undefined);
    provider.sendScheduledSubmissionNow.mockResolvedValue('email-1');
  });

  it('returns pending submissions, capabilities and migrated records', async () => {
    mocks.listMigratedScheduledMessages.mockResolvedValue([
      { id: 'old-1', subject: 'Old', to: [], sendAt: '2026-12-20T10:00:00Z', status: 'retained' },
    ]);

    const response = await GET();

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      items: [
        {
          id: 'sub-1',
          emailId: 'email-1',
          sendAt: '2026-12-20T10:00:00Z',
          undoStatus: 'pending',
          subject: 'Later',
          to: [{ email: 'recipient@example.test' }],
        },
      ],
      capability: { supported: true, maxDelayedSend: 86_400, futureRelease: true },
      migrated: [
        { id: 'old-1', subject: 'Old', to: [], sendAt: '2026-12-20T10:00:00Z', status: 'retained' },
      ],
    });
    expect(mocks.migrateLegacyScheduledMessages).toHaveBeenCalledWith('account-1', provider);
  });

  it('reports the feature unavailable when the provider exposes no delayed sending', async () => {
    mocks.getMailProviderForAccount.mockReturnValue({});

    const response = await GET();

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      items: [],
      capability: {
        supported: false,
        maxDelayedSend: 0,
        futureRelease: false,
        reason: 'capability-missing',
      },
      migrated: [],
    });
  });

  it('requires a session for the scheduled list', async () => {
    mocks.getSession.mockResolvedValue(null);
    const response = await GET();
    expect(response.status).toBe(401);
  });

  it('hides provider details when listing scheduled submissions fails', async () => {
    provider.getScheduledSubmissions.mockRejectedValue(new Error('secret upstream detail'));
    const response = await GET();
    expect(response.status).toBe(500);
    expect(await response.json()).toEqual({ error: 'Failed to load scheduled messages' });
  });

  it('discards a migrated record', async () => {
    const request = new NextRequest('https://app.example.test/api/mail/scheduled', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ action: 'discard', id: 'old-1' }),
    });

    const response = await POST(request);

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ success: true });
    expect(mocks.discardMigratedScheduledMessage).toHaveBeenCalledWith('account-1', 'old-1');
  });

  it('reports a migrated outcome when retry clears the migration record', async () => {
    mocks.listMigratedScheduledMessages.mockResolvedValue([]);
    const request = new NextRequest('https://app.example.test/api/mail/scheduled', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ action: 'retry', id: 'old-1' }),
    });

    const response = await POST(request);

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ success: true, outcome: 'migrated' });
    expect(mocks.retryMigratedScheduledMessage).toHaveBeenCalledWith('account-1', 'old-1');
    expect(mocks.migrateLegacyScheduledMessages).toHaveBeenCalledWith('account-1', provider);
  });

  it('returns not found when retry targets an already deleted record', async () => {
    mocks.retryMigratedScheduledMessage.mockResolvedValue('not_found');
    const request = new NextRequest('https://app.example.test/api/mail/scheduled', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ action: 'retry', id: 'old-1' }),
    });

    const response = await POST(request);

    expect(response.status).toBe(404);
    expect(await response.json()).toMatchObject({ code: 'not_found' });
    expect(mocks.migrateLegacyScheduledMessages).not.toHaveBeenCalled();
  });

  it.each([
    ['retained', 'retained'],
    ['failed', 'failed'],
    ['needs_review', 'failed'],
  ] as const)('reports the %s retry outcome with the updated record', async (status, outcome) => {
    const record = {
      id: 'old-1',
      subject: 'Old',
      to: ['recipient@example.test'],
      sendAt: '2026-12-20T10:00:00Z',
      status,
    };
    mocks.listMigratedScheduledMessages.mockResolvedValue([record]);
    const request = new NextRequest('https://app.example.test/api/mail/scheduled', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ action: 'retry', id: 'old-1' }),
    });

    const response = await POST(request);

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ success: true, outcome, record });
  });

  it('rejects an unknown migrated-record action', async () => {
    const request = new NextRequest('https://app.example.test/api/mail/scheduled', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ action: 'send', id: 'old-1' }),
    });
    const response = await POST(request);
    expect(response.status).toBe(400);
  });

  it('cancels a scheduled submission', async () => {
    const response = await cancelScheduled(
      new Request('https://app.example.test/api/mail/scheduled/sub-1/cancel', {
        method: 'POST',
      }),
      { params: Promise.resolve({ id: 'sub-1' }) }
    );

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ success: true });
    expect(provider.cancelScheduledSubmission).toHaveBeenCalledWith('account-1', 'sub-1');
  });

  it('reports a submission that can no longer be canceled as a conflict', async () => {
    provider.cancelScheduledSubmission.mockRejectedValue(
      new Error('Email submission could not be canceled: cannotUnsend')
    );
    const response = await cancelScheduled(
      new Request('https://app.example.test/api/mail/scheduled/sub-1/cancel', {
        method: 'POST',
      }),
      { params: Promise.resolve({ id: 'sub-1' }) }
    );

    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({
      error: 'Scheduled message can no longer be canceled',
      code: 'cannot_unsend',
    });
  });

  it('reports a stale cancel as a conflict when the submission is no longer pending', async () => {
    provider.cancelScheduledSubmission.mockRejectedValue(
      Object.assign(new Error('Scheduled message has already been canceled'), {
        name: 'SubmissionConflictError',
      })
    );
    const response = await cancelScheduled(
      new Request('https://app.example.test/api/mail/scheduled/sub-1/cancel', {
        method: 'POST',
      }),
      { params: Promise.resolve({ id: 'sub-1' }) }
    );

    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({
      error: 'Scheduled message can no longer be canceled',
      code: 'cannot_unsend',
    });
  });

  it('reports a canceled scheduled submission whose Drafts recovery failed', async () => {
    provider.cancelScheduledSubmission.mockRejectedValue(new ScheduledSendRecoveryError(true));
    const response = await cancelScheduled(
      new Request('https://app.example.test/api/mail/scheduled/sub-1/cancel', {
        method: 'POST',
      }),
      { params: Promise.resolve({ id: 'sub-1' }) }
    );

    expect(response.status).toBe(502);
    expect(await response.json()).toEqual({
      error: 'Scheduled send canceled. The message is in Drafts.',
      code: 'scheduled_send_canceled',
    });
  });

  it('reports a missing scheduled submission as not found', async () => {
    provider.cancelScheduledSubmission.mockRejectedValue(
      new Error('Scheduled submission not found')
    );
    const response = await cancelScheduled(
      new Request('https://app.example.test/api/mail/scheduled/missing/cancel', {
        method: 'POST',
      }),
      { params: Promise.resolve({ id: 'missing' }) }
    );
    expect(response.status).toBe(404);
  });

  it('reports a conflict when send-now targets a submission that is no longer pending', async () => {
    const conflict = Object.assign(new Error('Scheduled message has already been canceled'), {
      name: 'SubmissionConflictError',
    });
    provider.sendScheduledSubmissionNow.mockRejectedValue(conflict);

    const response = await sendScheduledNow(
      new Request('https://app.example.test/api/mail/scheduled/sub-1/send-now', {
        method: 'POST',
      }),
      { params: Promise.resolve({ id: 'sub-1' }) }
    );

    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({
      error: 'Scheduled message is no longer pending',
      code: 'submission_conflict',
    });
  });

  it('reports an unknown send outcome from send-now as 502', async () => {
    provider.sendScheduledSubmissionNow.mockRejectedValue(
      new SendUnknownError('connection dropped after submission')
    );

    const response = await sendScheduledNow(
      new NextRequest('https://app.example.test/api/mail/scheduled/sub-1/send-now', {
        method: 'POST',
      }),
      { params: Promise.resolve({ id: 'sub-1' }) }
    );

    expect(response.status).toBe(502);
    expect(await response.json()).toEqual({
      error: 'Send outcome is unknown; check Sent before retrying',
      code: 'send_outcome_unknown',
    });
  });

  it('tells the user where to find the message after recovering it to Drafts', async () => {
    provider.sendScheduledSubmissionNow.mockRejectedValue(new ScheduledSendRecoveryError(true));

    const response = await sendScheduledNow(
      new Request('https://app.example.test/api/mail/scheduled/sub-1/send-now', {
        method: 'POST',
      }),
      { params: Promise.resolve({ id: 'sub-1' }) }
    );

    expect(response.status).toBe(502);
    expect(await response.json()).toEqual({
      error: 'Scheduled send canceled. The message is in Drafts.',
      code: 'scheduled_send_canceled',
    });
  });

  it('sends a scheduled submission immediately', async () => {
    const response = await sendScheduledNow(
      new Request('https://app.example.test/api/mail/scheduled/sub-1/send-now', {
        method: 'POST',
      }),
      { params: Promise.resolve({ id: 'sub-1' }) }
    );

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ success: true, messageId: 'email-1' });
    expect(provider.sendScheduledSubmissionNow).toHaveBeenCalledWith('account-1', 'sub-1');
  });
});
