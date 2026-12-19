/**
 * Undo Send and scheduled-send behaviour of the composer.
 *
 * The capability query is supplied synchronously so each test controls whether
 * the account supports FUTURERELEASE, while the send and undo requests are
 * observed through a fetch stub.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { toast } from 'sonner';
import type { Draft } from '@/lib/types';

const editorState = vi.hoisted(() => ({ html: '<p>Hello</p>' }));
const queryClientMock = vi.hoisted(() => ({ invalidateQueries: vi.fn() }));
const queryState = vi.hoisted(() => ({
  capability: null as
    | { supported: boolean; maxDelayedSend: number; futureRelease: boolean; reason?: string }
    | null,
  capabilityPending: false,
  refetchCapability: undefined as
    | undefined
    | (() => Promise<{ data: unknown }>),
}));

vi.mock('@tiptap/starter-kit', () => ({ default: { configure: () => ({}) } }));

vi.mock('@tiptap/react', () => {
  const chainable: any = new Proxy(function () {}, {
    get: () => () => chainable,
    apply: () => chainable,
  });
  return {
    useEditor: () => ({
      getHTML: () => editorState.html,
      commands: { setContent: (value: string) => { editorState.html = value; } },
      on: () => {},
      off: () => {},
      isActive: () => false,
      can: () => chainable,
      chain: () => chainable,
    }),
    EditorContent: () => null,
  };
});

vi.mock('next-intl', () => ({ useTranslations: () => (key: string) => key }));

vi.mock('sonner', () => ({
  toast: { error: vi.fn(), success: vi.fn(), warning: vi.fn() },
}));

vi.mock('@tanstack/react-query', () => ({
  useQuery: ({ queryKey }: { queryKey?: unknown[] }) => {
    if (queryKey?.[0] === 'send-capability') {
      return {
        data: queryState.capability,
        isPending: queryState.capabilityPending,
        refetch: queryState.refetchCapability,
      };
    }
    return { data: [] };
  },
  useQueryClient: () => queryClientMock,
}));

vi.mock('@/components/contact-autocomplete', () => ({
  ContactAutocomplete: ({
    value,
    onChange,
    placeholder,
  }: {
    value: string;
    onChange: (value: string) => void;
    placeholder: string;
  }) => (
    <input
      aria-label={placeholder}
      value={value}
      onChange={(event) => onChange(event.target.value)}
    />
  ),
}));

import { Compose } from '@/components/compose';

let sendBodies: Array<Record<string, unknown>> = [];
let requestUrls: Array<{ url: string; method?: string }> = [];
let sendResponse: Record<string, unknown> = {
  success: true,
  messageId: 'sent-1',
  submissionId: 'sub-1',
  undoHoldApplied: true,
  holdForSeconds: 5,
};
let sendResponses: Array<{ status: number; body: unknown }> = [];

function jsonResponse(body: unknown) {
  return { ok: true, status: 200, json: async () => body } as unknown as Response;
}

function jsonErrorResponse(body: unknown, status = 400) {
  return { ok: false, status, json: async () => body } as unknown as Response;
}

async function flushMicrotasks() {
  await act(async () => {
    for (let index = 0; index < 10; index += 1) {
      await Promise.resolve();
    }
  });
}

const draft: Draft = {
  id: 'draft-a',
  to: ['recipient@example.test'],
  subject: 'Hello',
  html: '<p>Hello</p>',
  attachments: [],
};

function renderCompose(undoSendSeconds = 5) {
  return render(
    <Compose
      open
      initialDraft={draft}
      onClose={() => {}}
      undoSendSeconds={undoSendSeconds}
    />
  );
}

function futureScheduleSlot() {
  const sendAt = new Date(Date.now() + 60 * 60 * 1000);
  const pad = (value: number) => String(value).padStart(2, '0');
  return {
    date: `${sendAt.getFullYear()}-${pad(sendAt.getMonth() + 1)}-${pad(sendAt.getDate())}`,
    time: `${pad(sendAt.getHours())}:${pad(sendAt.getMinutes())}`,
  };
}

function undoToastOptions() {
  const call = vi
    .mocked(toast.success)
    .mock.calls.find(([message]) => message === 'undoSendToast');
  expect(call).toBeTruthy();
  return call![1] as {
    duration: number;
    action: { label: string; onClick: () => void };
    cancel: { label: string; onClick: () => void };
  };
}

async function flush() {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
  });
}

describe('Compose Undo Send', () => {
  beforeEach(() => {
    sendBodies = [];
    requestUrls = [];
    sendResponses = [];
    queryState.capabilityPending = false;
    queryState.refetchCapability = vi.fn(async () => ({ data: queryState.capability }));
    sendResponse = {
      success: true,
      messageId: 'sent-1',
      submissionId: 'sub-1',
      undoHoldApplied: true,
      holdForSeconds: 5,
    };
    editorState.html = '<p>Hello</p>';
    queryState.capability = {
      supported: true,
      maxDelayedSend: 86_400,
      futureRelease: true,
    };
    document.cookie = 'csrf_token=test-token';
    vi.mocked(toast.error).mockClear();
    vi.mocked(toast.success).mockClear();
    vi.mocked(toast.warning).mockClear();
    queryClientMock.invalidateQueries.mockClear();
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init?: RequestInit) => {
        requestUrls.push({ url: String(url), method: init?.method });
        if (url === '/api/mail/send') {
          sendBodies.push(JSON.parse(String(init?.body ?? '{}')));
          const next = sendResponses.shift();
          if (next) {
            return next.status === 200
              ? jsonResponse(next.body)
              : jsonErrorResponse(next.body, next.status);
          }
          return jsonResponse(sendResponse);
        }
        if (String(url).startsWith('/api/mail/scheduled/')) {
          return jsonResponse({ success: true });
        }
        return jsonResponse({});
      })
    );
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('holds an immediate send on the server and cancels it from the undo toast', async () => {
    renderCompose(5);

    fireEvent.click(screen.getByRole('button', { name: 'send' }));
    await waitFor(() => expect(sendBodies).toHaveLength(1));

    expect(sendBodies[0]).toMatchObject({ holdForSeconds: 5 });
    const options = undoToastOptions();
    expect(options.cancel.label).toBe('undoSend');
    expect(options.action.label).toBe('sendNow');

    await act(async () => {
      options.cancel.onClick();
    });

    await waitFor(() => {
      expect(requestUrls).toEqual(
        expect.arrayContaining([
          { url: '/api/mail/scheduled/sub-1/cancel', method: 'POST' },
        ])
      );
    });
    expect(toast.success).toHaveBeenCalledWith('undoSendCanceled');
    const invalidated = queryClientMock.invalidateQueries.mock.calls.map(
      ([options]) => (options as { queryKey?: unknown[] } | undefined)?.queryKey?.[0]
    );
    expect(invalidated).toEqual(
      expect.arrayContaining(['folders', 'messages', 'scheduled-messages'])
    );
  });

  it('releases a held send immediately from the undo toast', async () => {
    renderCompose(5);

    fireEvent.click(screen.getByRole('button', { name: 'send' }));
    await waitFor(() => expect(sendBodies).toHaveLength(1));

    const options = undoToastOptions();
    await act(async () => {
      options.action.onClick();
    });

    await waitFor(() => {
      expect(requestUrls).toEqual(
        expect.arrayContaining([
          { url: '/api/mail/scheduled/sub-1/send-now', method: 'POST' },
        ])
      );
    });
    const invalidated = queryClientMock.invalidateQueries.mock.calls.map(
      ([options]) => (options as { queryKey?: unknown[] } | undefined)?.queryKey?.[0]
    );
    expect(invalidated).toEqual(
      expect.arrayContaining(['folders', 'messages', 'scheduled-messages'])
    );
  });

  it('ignores a second toast action while the first undo request runs', async () => {
    let cancelCalls = 0;
    let sendNowCalls = 0;
    let resolveCancel: (value: Response) => void = () => {};
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init?: RequestInit) => {
        if (url === '/api/mail/send') {
          sendBodies.push(JSON.parse(String(init?.body ?? '{}')));
          return jsonResponse(sendResponse);
        }
        if (url === '/api/mail/scheduled/sub-1/cancel') {
          cancelCalls += 1;
          return new Promise<Response>((resolve) => {
            resolveCancel = resolve;
          });
        }
        if (url === '/api/mail/scheduled/sub-1/send-now') {
          sendNowCalls += 1;
          return jsonResponse({ success: true });
        }
        return jsonResponse({});
      })
    );

    renderCompose(5);
    fireEvent.click(screen.getByRole('button', { name: 'send' }));
    await waitFor(() => expect(sendBodies).toHaveLength(1));
    const options = undoToastOptions();

    await act(async () => {
      options.cancel.onClick();
      options.cancel.onClick();
      options.action.onClick();
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(cancelCalls).toBe(1);
    expect(sendNowCalls).toBe(0);
    await act(async () => {
      resolveCancel(jsonResponse({ success: true }));
      await Promise.resolve();
    });
  });

  it('invalidates mail caches after scheduling a delayed message', async () => {
    sendResponse = {
      success: true,
      messageId: 'scheduled-1',
      scheduled: true,
      sendAt: new Date(Date.now() + 60 * 60 * 1000).toISOString(),
    };
    const onClose = vi.fn();
    render(
      <Compose open initialDraft={draft} onClose={onClose} undoSendSeconds={5} />
    );

    fireEvent.click(screen.getByRole('button', { name: 'advancedOptions' }));
    fireEvent.click(screen.getByLabelText('scheduleSend'));
    const { date, time } = futureScheduleSlot();
    fireEvent.change(screen.getByLabelText('dateLabel'), { target: { value: date } });
    fireEvent.change(screen.getByLabelText('timeLabel'), { target: { value: time } });
    fireEvent.click(screen.getByRole('button', { name: 'scheduledSend' }));
    await flush();

    expect(sendBodies).toHaveLength(1);
    expect(sendBodies[0]).toMatchObject({ scheduledSend: { enabled: true } });
    expect(onClose).toHaveBeenCalled();
    const invalidated = queryClientMock.invalidateQueries.mock.calls.map(
      ([options]) => (options as { queryKey?: unknown[] } | undefined)?.queryKey?.[0]
    );
    expect(invalidated).toEqual(
      expect.arrayContaining(['folders', 'messages', 'scheduled-messages'])
    );
  });

  it('closes without waiting for contact autosave after a held send', async () => {
    let resolveContacts: (value: Response) => void = () => {};
    const contactsPosts: Array<Record<string, unknown>> = [];
    const onClose = vi.fn();
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init?: RequestInit) => {
        if (url === '/api/mail/send') {
          sendBodies.push(JSON.parse(String(init?.body ?? '{}')));
          return jsonResponse(sendResponse);
        }
        if (url === '/api/contacts') {
          contactsPosts.push(JSON.parse(String(init?.body ?? '{}')));
          return new Promise<Response>((resolve) => {
            resolveContacts = resolve;
          });
        }
        return jsonResponse({});
      })
    );

    render(<Compose open initialDraft={draft} onClose={onClose} undoSendSeconds={5} />);
    fireEvent.click(screen.getByRole('button', { name: 'send' }));

    await waitFor(() => expect(onClose).toHaveBeenCalled());
    await waitFor(() => expect(contactsPosts).toHaveLength(1));
    expect(contactsPosts[0]).toMatchObject({ email: 'recipient@example.test' });
    resolveContacts(jsonResponse({}));
  });

  it('saves contacts for a scheduled message without delaying the close', async () => {
    sendResponse = {
      success: true,
      messageId: 'scheduled-1',
      scheduled: true,
      sendAt: new Date(Date.now() + 60 * 60 * 1000).toISOString(),
    };
    let resolveContacts: (value: Response) => void = () => {};
    const contactsPosts: Array<Record<string, unknown>> = [];
    const onClose = vi.fn();
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init?: RequestInit) => {
        if (url === '/api/mail/send') {
          sendBodies.push(JSON.parse(String(init?.body ?? '{}')));
          return jsonResponse(sendResponse);
        }
        if (url === '/api/contacts') {
          contactsPosts.push(JSON.parse(String(init?.body ?? '{}')));
          return new Promise<Response>((resolve) => {
            resolveContacts = resolve;
          });
        }
        return jsonResponse({});
      })
    );

    render(<Compose open initialDraft={draft} onClose={onClose} undoSendSeconds={5} />);
    fireEvent.click(screen.getByRole('button', { name: 'advancedOptions' }));
    fireEvent.click(screen.getByLabelText('scheduleSend'));
    const { date, time } = futureScheduleSlot();
    fireEvent.change(screen.getByLabelText('dateLabel'), { target: { value: date } });
    fireEvent.change(screen.getByLabelText('timeLabel'), { target: { value: time } });
    fireEvent.click(screen.getByRole('button', { name: 'scheduledSend' }));

    await waitFor(() => expect(onClose).toHaveBeenCalled());
    await waitFor(() => expect(contactsPosts).toHaveLength(1));
    expect(contactsPosts[0]).toMatchObject({ email: 'recipient@example.test' });
    resolveContacts(jsonResponse({}));
  });

  it('saves the draft when the inline composer unmounts during the client undo window', async () => {
    Element.prototype.scrollIntoView = vi.fn();
    queryState.capability = {
      supported: false,
      maxDelayedSend: 0,
      futureRelease: false,
      reason: 'future-release-unsupported',
    };
    sendResponse = { success: true, messageId: 'sent-1' };
    const draftBodies: Array<Record<string, unknown>> = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init?: RequestInit) => {
        if (url === '/api/mail/send') {
          sendBodies.push(JSON.parse(String(init?.body ?? '{}')));
          return jsonResponse(sendResponse);
        }
        if (url === '/api/mail/drafts') {
          draftBodies.push(JSON.parse(String(init?.body ?? '{}')));
          return jsonResponse({ success: true, id: 'draft-saved', attachments: [] });
        }
        return jsonResponse({});
      })
    );

    const { unmount } = render(
      <Compose open mode="inline" initialDraft={draft} onClose={() => {}} undoSendSeconds={5} />
    );
    fireEvent.click(screen.getByRole('button', { name: 'send' }));
    await waitFor(() => expect(undoToastOptions()).toBeTruthy());
    expect(sendBodies).toHaveLength(0);

    unmount();
    await flush();

    expect(draftBodies).toHaveLength(1);
    expect(draftBodies[0]).toMatchObject({ subject: 'Hello', html: '<p>Hello</p>' });
    expect(sendBodies).toHaveLength(0);
  });

  it('falls back to a client timer with beforeunload when the server lacks FUTURERELEASE', async () => {
    queryState.capability = {
      supported: false,
      maxDelayedSend: 0,
      futureRelease: false,
      reason: 'future-release-unsupported',
    };
    const addSpy = vi.spyOn(window, 'addEventListener');
    const removeSpy = vi.spyOn(window, 'removeEventListener');
    sendResponse = { success: true, messageId: 'sent-1' };

    renderCompose(5);
    fireEvent.click(screen.getByRole('button', { name: 'send' }));
    await act(async () => {
      for (let index = 0; index < 6; index += 1) {
        await Promise.resolve();
      }
    });

    expect(undoToastOptions()).toBeTruthy();
    expect(sendBodies).toHaveLength(0);
    expect(addSpy).toHaveBeenCalledWith('beforeunload', expect.any(Function));

    const options = undoToastOptions();
    await act(async () => {
      options.cancel.onClick();
    });
    await act(async () => {
      await Promise.resolve();
    });

    expect(sendBodies).toHaveLength(0);
    expect(removeSpy).toHaveBeenCalledWith('beforeunload', expect.any(Function));
    expect(toast.success).toHaveBeenCalledWith('undoSendCanceled');
    addSpy.mockRestore();
    removeSpy.mockRestore();
  });

  it('sends after the client undo window expires', async () => {
    vi.useFakeTimers();
    queryState.capability = {
      supported: false,
      maxDelayedSend: 0,
      futureRelease: false,
      reason: 'future-release-unsupported',
    };
    sendResponse = { success: true, messageId: 'sent-1' };

    renderCompose(5);
    fireEvent.click(screen.getByRole('button', { name: 'send' }));
    await act(async () => {
      for (let index = 0; index < 6; index += 1) {
        await Promise.resolve();
      }
    });
    expect(undoToastOptions()).toBeTruthy();
    expect(sendBodies).toHaveLength(0);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(5_000);
      for (let index = 0; index < 6; index += 1) {
        await Promise.resolve();
      }
    });

    expect(sendBodies).toHaveLength(1);
    expect(sendBodies[0]).not.toHaveProperty('holdForSeconds');
  });

  it('waits for the capability answer before sending with Undo Send', async () => {
    queryState.capability = null;
    queryState.capabilityPending = true;
    let resolveRefetch!: (value: { data: unknown }) => void;
    queryState.refetchCapability = vi.fn(
      () =>
        new Promise<{ data: unknown }>((resolve) => {
          resolveRefetch = resolve;
        }),
    );

    renderCompose(5);
    fireEvent.click(screen.getByRole('button', { name: 'send' }));
    await flushMicrotasks();

    expect(sendBodies).toHaveLength(0);

    await act(async () => {
      resolveRefetch({
        data: { supported: true, maxDelayedSend: 86_400, futureRelease: true },
      });
      for (let index = 0; index < 10; index += 1) {
        await Promise.resolve();
      }
    });

    await waitFor(() => expect(sendBodies).toHaveLength(1));
    expect(sendBodies[0]).toMatchObject({ holdForSeconds: 5 });
  });

  it('uses the client timer when the capability is still unknown after loading', async () => {
    vi.useFakeTimers();
    queryState.capability = null;
    queryState.capabilityPending = true;
    queryState.refetchCapability = vi.fn(async () => ({ data: null }));
    sendResponse = { success: true, messageId: 'sent-1' };

    renderCompose(5);
    fireEvent.click(screen.getByRole('button', { name: 'send' }));
    await flushMicrotasks();

    expect(sendBodies).toHaveLength(0);
    expect(undoToastOptions()).toBeTruthy();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(5_000);
      for (let index = 0; index < 10; index += 1) {
        await Promise.resolve();
      }
    });

    expect(sendBodies).toHaveLength(1);
    expect(sendBodies[0]).not.toHaveProperty('holdForSeconds');
  });

  it('switches to the client timer when the server rejects HOLDFOR', async () => {
    vi.useFakeTimers();
    sendResponses = [
      {
        status: 400,
        body: {
          error: 'The mail server rejected delayed sending; enable futureRelease in SMTP settings',
          code: 'future_release_unsupported',
        },
      },
      { status: 200, body: { success: true, messageId: 'sent-1' } },
    ];

    renderCompose(5);
    fireEvent.click(screen.getByRole('button', { name: 'send' }));
    await flushMicrotasks();

    expect(sendBodies).toHaveLength(1);
    expect(sendBodies[0]).toMatchObject({ holdForSeconds: 5 });
    expect(undoToastOptions()).toBeTruthy();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(5_000);
      for (let index = 0; index < 10; index += 1) {
        await Promise.resolve();
      }
    });

    expect(sendBodies).toHaveLength(2);
    expect(sendBodies[1]).not.toHaveProperty('holdForSeconds');
  });

  it('shows the futureRelease hint when the server rejects a scheduled send', async () => {
    sendResponses = [
      {
        status: 400,
        body: {
          error: 'The mail server rejected delayed sending; enable futureRelease in SMTP settings',
          code: 'future_release_unsupported',
        },
      },
    ];

    renderCompose(5);
    fireEvent.click(screen.getByRole('button', { name: 'advancedOptions' }));
    fireEvent.click(screen.getByLabelText('scheduleSend'));
    const { date, time } = futureScheduleSlot();
    fireEvent.change(screen.getByLabelText('dateLabel'), { target: { value: date } });
    fireEvent.change(screen.getByLabelText('timeLabel'), { target: { value: time } });
    fireEvent.click(screen.getByRole('button', { name: 'scheduledSend' }));
    await flushMicrotasks();

    expect(sendBodies).toHaveLength(1);
    expect(toast.error).toHaveBeenCalledWith('scheduledSendUnavailableHint');
    expect(await screen.findByText('scheduledSendUnavailableHint')).toBeInTheDocument();
  });

  it('warns and blocks resend when the send request loses its response', async () => {
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      if (url === '/api/mail/send') {
        sendBodies.push(JSON.parse(String(init?.body ?? '{}')));
        throw new TypeError('Failed to fetch');
      }
      return jsonResponse({});
    });
    vi.stubGlobal('fetch', fetchMock);

    renderCompose(5);
    fireEvent.click(screen.getByRole('button', { name: 'send' }));
    await flushMicrotasks();

    expect(sendBodies).toHaveLength(1);
    expect(screen.getByRole('alert')).toHaveTextContent('sendOutcomeUnknown');
    expect(screen.getByRole('button', { name: 'send' })).toBeDisabled();
    expect(toast.warning).toHaveBeenCalledWith('sendOutcomeUnknown');
  });

  it('warns and blocks resend when the send response JSON is truncated', async () => {
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      if (url === '/api/mail/send') {
        sendBodies.push(JSON.parse(String(init?.body ?? '{}')));
        return {
          ok: true,
          status: 200,
          json: async () => {
            throw new SyntaxError('Unexpected end of JSON input');
          },
        } as unknown as Response;
      }
      return jsonResponse({});
    });
    vi.stubGlobal('fetch', fetchMock);

    renderCompose(5);
    fireEvent.click(screen.getByRole('button', { name: 'send' }));
    await flushMicrotasks();

    expect(sendBodies).toHaveLength(1);
    expect(screen.getByRole('alert')).toHaveTextContent('sendOutcomeUnknown');
    expect(screen.getByRole('button', { name: 'send' })).toBeDisabled();
  });

  it('keeps the unknown outcome on the sending tab after switching before POST starts', async () => {
    let rejectSend!: (reason: unknown) => void;
    const pending = new Promise<Response>((_, reject) => {
      rejectSend = reject;
    });
    let resolveCapability!: (value: { data: unknown }) => void;
    queryState.capability = null;
    queryState.capabilityPending = true;
    queryState.refetchCapability = vi.fn(
      () =>
        new Promise<{ data: unknown }>((resolve) => {
          resolveCapability = resolve;
        }),
    );
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      if (url === '/api/mail/send') {
        sendBodies.push(JSON.parse(String(init?.body ?? '{}')));
        return pending;
      }
      return jsonResponse({});
    });
    vi.stubGlobal('fetch', fetchMock);
    const noop = () => {};
    const view = (tabId: string, draftToUse: Draft) => (
      <Compose
        open
        initialDraft={draftToUse}
        tabId={tabId}
        onClose={noop}
        undoSendSeconds={5}
      />
    );

    const { rerender } = render(view('tab-a', draft));
    fireEvent.click(screen.getByRole('button', { name: 'send' }));
    await flushMicrotasks();
    expect(sendBodies).toHaveLength(0);

    rerender(
      view('tab-b', {
        ...draft,
        id: 'draft-b',
        to: ['other@example.test'],
        subject: 'Other',
      }),
    );
    await flushMicrotasks();

    await act(async () => {
      resolveCapability({
        data: { supported: true, maxDelayedSend: 86_400, futureRelease: true },
      });
      for (let index = 0; index < 10; index += 1) {
        await Promise.resolve();
      }
    });
    await flushMicrotasks();
    expect(sendBodies).toHaveLength(1);

    await act(async () => {
      rejectSend(new TypeError('Failed to fetch'));
      for (let index = 0; index < 10; index += 1) {
        await Promise.resolve();
      }
    });
    await flushMicrotasks();

    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'send' })).not.toBeDisabled();

    rerender(view('tab-a', draft));
    await flushMicrotasks();

    expect(screen.getByRole('alert')).toHaveTextContent('sendOutcomeUnknown');
    expect(screen.getByRole('button', { name: 'send' })).toBeDisabled();
  });

  it('warns and blocks resend when the send outcome is unknown', async () => {
    sendResponses = [
      {
        status: 502,
        body: {
          error: 'Send outcome is unknown; check Sent before retrying',
          code: 'send_outcome_unknown',
        },
      },
    ];

    renderCompose(5);
    fireEvent.click(screen.getByRole('button', { name: 'send' }));
    await flushMicrotasks();

    expect(sendBodies).toHaveLength(1);
    expect(screen.getByRole('alert')).toHaveTextContent('sendOutcomeUnknown');
    expect(screen.getByRole('button', { name: 'send' })).toBeDisabled();
    expect(toast.warning).toHaveBeenCalledWith('sendOutcomeUnknown');

    fireEvent.click(screen.getByRole('button', { name: 'send' }));
    await flushMicrotasks();
    expect(sendBodies).toHaveLength(1);

    fireEvent.click(screen.getByRole('button', { name: 'sendOutcomeUnknownAck' }));
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'send' })).not.toBeDisabled();
  });

  it('resets advanced, scheduling and minimized state when closed and reopened', async () => {
    const noop = () => {};
    const view = (open: boolean) => (
      <Compose open={open} initialDraft={draft} onClose={noop} undoSendSeconds={0} />
    );
    const { rerender } = render(view(true));

    fireEvent.click(screen.getByRole('button', { name: 'advancedOptions' }));
    fireEvent.click(screen.getByLabelText('scheduleSend'));
    const { date, time } = futureScheduleSlot();
    fireEvent.change(screen.getByLabelText('dateLabel'), { target: { value: date } });
    fireEvent.change(screen.getByLabelText('timeLabel'), { target: { value: time } });
    fireEvent.click(screen.getByLabelText('readReceipt'));
    fireEvent.click(screen.getByLabelText('minimize'));
    expect(screen.getByLabelText('restoreSize')).toBeInTheDocument();

    rerender(view(false));
    await flush();
    rerender(view(true));
    await flush();

    const advanced = screen.getByRole('button', { name: 'advancedOptions' });
    expect(advanced).toHaveAttribute('aria-expanded', 'false');
    expect(screen.queryByLabelText('scheduleSend')).not.toBeInTheDocument();
    expect(screen.getByLabelText('minimize')).toBeInTheDocument();

    fireEvent.click(advanced);
    expect(screen.getByLabelText('scheduleSend')).not.toBeChecked();
    expect(screen.getByLabelText('readReceipt')).not.toBeChecked();
    fireEvent.click(screen.getByLabelText('scheduleSend'));
    expect(screen.getByLabelText('dateLabel')).toHaveValue('');
    expect(screen.getByLabelText('timeLabel')).toHaveValue('');
  });

  it('resets advanced, scheduling and minimized state when another draft opens in the same composer', async () => {
    const noop = () => {};
    const view = (draftId: string) => (
      <Compose
        open
        tabId={draftId === 'draft-a' ? 'tab-a' : 'tab-b'}
        initialDraft={{ ...draft, id: draftId }}
        onClose={noop}
        undoSendSeconds={0}
      />
    );
    const { rerender } = render(view('draft-a'));

    fireEvent.click(screen.getByRole('button', { name: 'advancedOptions' }));
    fireEvent.click(screen.getByLabelText('scheduleSend'));
    const { date, time } = futureScheduleSlot();
    fireEvent.change(screen.getByLabelText('dateLabel'), { target: { value: date } });
    fireEvent.change(screen.getByLabelText('timeLabel'), { target: { value: time } });
    fireEvent.click(screen.getByLabelText('readReceipt'));
    fireEvent.click(screen.getByLabelText('minimize'));
    expect(screen.getByLabelText('restoreSize')).toBeInTheDocument();

    rerender(view('draft-b'));
    await flush();

    const advanced = screen.getByRole('button', { name: 'advancedOptions' });
    expect(advanced).toHaveAttribute('aria-expanded', 'false');
    expect(screen.getByLabelText('minimize')).toBeInTheDocument();
    expect(screen.queryByLabelText('scheduleSend')).not.toBeInTheDocument();

    fireEvent.click(advanced);
    expect(screen.getByLabelText('scheduleSend')).not.toBeChecked();
    expect(screen.getByLabelText('readReceipt')).not.toBeChecked();
    fireEvent.click(screen.getByLabelText('scheduleSend'));
    expect(screen.getByLabelText('dateLabel')).toHaveValue('');
    expect(screen.getByLabelText('timeLabel')).toHaveValue('');
  });

  it('uses the local calendar date as the minimum for scheduled send', () => {
    const originalTimezone = process.env.TZ;
    process.env.TZ = 'America/Los_Angeles';
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-03-10T06:00:00Z'));
    try {
      renderCompose(0);
      fireEvent.click(screen.getByRole('button', { name: 'advancedOptions' }));
      fireEvent.click(screen.getByLabelText('scheduleSend'));
      expect(screen.getByLabelText('dateLabel')).toHaveAttribute('min', '2026-03-09');
    } finally {
      vi.useRealTimers();
      if (originalTimezone === undefined) {
        delete process.env.TZ;
      } else {
        process.env.TZ = originalTimezone;
      }
    }
  });

  it('shows a hint and refuses scheduled send when FUTURERELEASE is disabled', async () => {
    queryState.capability = {
      supported: false,
      maxDelayedSend: 0,
      futureRelease: false,
      reason: 'future-release-unsupported',
    };
    renderCompose(5);

    fireEvent.click(screen.getByRole('button', { name: 'advancedOptions' }));
    fireEvent.click(screen.getByLabelText('scheduleSend'));

    expect(screen.getByText('scheduledSendUnavailableHint')).toBeInTheDocument();

    const { date, time } = futureScheduleSlot();
    fireEvent.change(screen.getByLabelText('dateLabel'), { target: { value: date } });
    fireEvent.change(screen.getByLabelText('timeLabel'), { target: { value: time } });
    fireEvent.click(screen.getByRole('button', { name: 'scheduledSend' }));
    await flush();

    expect(sendBodies).toHaveLength(0);
    expect(toast.error).toHaveBeenCalledWith('scheduledSendUnavailableHint');
  });
});
