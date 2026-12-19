/**
 * Settings behavior for native auto-reply and managed forwarding.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';

const push = vi.fn();
let pathname = '/en/settings';

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push, replace: vi.fn(), refresh: vi.fn() }),
  usePathname: () => pathname,
}));

vi.mock('next-intl', () => ({
  useLocale: () => 'en',
  useTranslations: (namespace: string) => (key: string, values?: Record<string, unknown>) => {
    const label = `${namespace}.${key}`;
    return values ? `${label}:${Object.values(values).join(',')}` : label;
  },
}));

vi.mock('sonner', () => ({
  toast: { success: vi.fn(), error: vi.fn() },
}));

import { toast } from 'sonner';
import SettingsPage from '@/app/[locale]/settings/page';

function response(body: unknown, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
  } as unknown as Response;
}

function baseSettings(overrides: Record<string, unknown> = {}) {
  return {
    theme: 'light',
    signature: '',
    signatures: [],
    autoReply: { enabled: false, subject: '', message: '' },
    forwarding: { enabled: false, email: '', keepCopy: true },
    customTheme: undefined,
    ...overrides,
  };
}

function renderSettings(queryClient?: QueryClient) {
  const client =
    queryClient ??
    new QueryClient({
      defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
    });
  return render(
    <QueryClientProvider client={client}>
      <SettingsPage />
    </QueryClientProvider>
  );
}

describe('Settings auto-reply tab', () => {
  beforeEach(() => {
    push.mockClear();
    pathname = '/en/settings/autoReply';
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.clearAllMocks();
  });

  it('loads the server VacationResponse and saves edited values through the vacation API', async () => {
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      if (String(url) === '/api/mail/vacation') {
        if (init?.method === 'POST') {
          return response({ success: true });
        }
        return response({
          id: 'singleton',
          isEnabled: true,
          subject: 'Server subject',
          textBody: 'Server body',
          fromDate: null,
          toDate: null,
        });
      }
      return response(baseSettings());
    });
    vi.stubGlobal('fetch', fetchMock);

    renderSettings();

    const subject = await screen.findByLabelText('settings.autoReply.subjectLabel');
    expect(subject).toHaveValue('Server subject');
    expect(screen.getByLabelText('settings.autoReply.bodyLabel')).toHaveValue('Server body');
    expect(screen.getByLabelText('settings.autoReply.enable')).toBeChecked();

    fireEvent.change(subject, { target: { value: 'Updated subject' } });
    fireEvent.change(screen.getByLabelText('settings.autoReply.bodyLabel'), {
      target: { value: 'Updated body' },
    });
    fireEvent.click(screen.getByLabelText('settings.autoReply.schedule'));
    fireEvent.change(screen.getByLabelText('settings.autoReply.startDate'), {
      target: { value: '2026-12-20' },
    });
    fireEvent.change(screen.getByLabelText('settings.autoReply.endDate'), {
      target: { value: '2026-12-25' },
    });
    fireEvent.change(screen.getByLabelText('settings.autoReply.startTime'), {
      target: { value: '09:00' },
    });
    fireEvent.change(screen.getByLabelText('settings.autoReply.endTime'), {
      target: { value: '18:00' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'common.save' }));

    await waitFor(() => {
      const postCall = fetchMock.mock.calls.find(
        ([url, init]) => String(url) === '/api/mail/vacation' && init?.method === 'POST'
      );
      expect(postCall).toBeTruthy();
      expect(JSON.parse(String(postCall![1]?.body))).toEqual({
        isEnabled: true,
        subject: 'Updated subject',
        textBody: 'Updated body',
        fromDate: new Date('2026-12-20T09:00:00').toISOString(),
        toDate: new Date('2026-12-25T18:00:00').toISOString(),
      });
    });
    expect(
      fetchMock.mock.calls.some(
        ([url, init]) => String(url) === '/api/settings' && init?.method === 'POST'
      )
    ).toBe(false);
  });

  it('requires explicit confirmation with the active Sieve script id before enabling auto-reply', async () => {
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      if (String(url) === '/api/mail/vacation') {
        if (init?.method === 'POST') {
          const body = JSON.parse(String(init.body));
          if (body.confirmSwitchActiveScriptId !== 'script-user') {
            return response(
              {
                error: 'Another Sieve script is active',
                code: 'active_script_conflict',
                activeScript: { id: 'script-user', name: 'personal' },
              },
              409
            );
          }
          return response({ success: true });
        }
        return response({
          id: 'singleton',
          isEnabled: false,
          subject: '',
          textBody: '',
          fromDate: null,
          toDate: null,
        });
      }
      return response(baseSettings());
    });
    vi.stubGlobal('fetch', fetchMock);

    renderSettings();

    fireEvent.click(await screen.findByLabelText('settings.autoReply.enable'));
    fireEvent.click(screen.getByRole('button', { name: 'common.save' }));

    const confirm = await screen.findByRole('button', {
      name: 'settings.autoReply.conflictConfirm',
    });
    expect(
      screen.getByText('settings.autoReply.conflictDescription:personal')
    ).toBeInTheDocument();

    const firstPost = fetchMock.mock.calls.find(
      ([url, init]) => String(url) === '/api/mail/vacation' && init?.method === 'POST'
    );
    expect(JSON.parse(String(firstPost![1]?.body))).toEqual({
      isEnabled: true,
      subject: '',
      textBody: '',
      fromDate: null,
      toDate: null,
    });

    fireEvent.click(confirm);

    await waitFor(() => {
      const posts = fetchMock.mock.calls.filter(
        ([url, init]) => String(url) === '/api/mail/vacation' && init?.method === 'POST'
      );
      expect(posts).toHaveLength(2);
      expect(JSON.parse(String(posts[1]![1]?.body))).toEqual({
        isEnabled: true,
        subject: '',
        textBody: '',
        fromDate: null,
        toDate: null,
        confirmSwitchActiveScriptId: 'script-user',
      });
    });
  });

  it('refreshes auto-reply values from the server when the tab is reopened', async () => {
    let vacationReads = 0;
    const fetchMock = vi.fn(async (url: string) => {
      if (String(url) === '/api/mail/vacation') {
        vacationReads += 1;
        return response({
          id: 'singleton',
          isEnabled: true,
          subject: vacationReads === 1 ? 'Old subject' : 'Fresh subject',
          textBody: vacationReads === 1 ? 'Old body' : 'Fresh body',
          fromDate: null,
          toDate: null,
        });
      }
      return response(baseSettings());
    });
    vi.stubGlobal('fetch', fetchMock);
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
    });

    const firstRender = renderSettings(queryClient);
    expect(await screen.findByLabelText('settings.autoReply.subjectLabel')).toHaveValue(
      'Old subject'
    );
    firstRender.unmount();

    renderSettings(queryClient);

    await waitFor(() => {
      expect(screen.getByLabelText('settings.autoReply.subjectLabel')).toHaveValue(
        'Fresh subject'
      );
    });
    expect(screen.getByLabelText('settings.autoReply.bodyLabel')).toHaveValue('Fresh body');
    expect(vacationReads).toBe(2);
  });

  it('keeps unsaved auto-reply input when fresh server data arrives', async () => {
    let vacationReads = 0;
    const fetchMock = vi.fn(async (url: string) => {
      if (String(url) === '/api/mail/vacation') {
        vacationReads += 1;
        return response({
          id: 'singleton',
          isEnabled: true,
          subject: vacationReads === 1 ? 'Server subject' : 'Fresh server subject',
          textBody: 'Server body',
          fromDate: null,
          toDate: null,
        });
      }
      return response(baseSettings());
    });
    vi.stubGlobal('fetch', fetchMock);
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
    });

    renderSettings(queryClient);

    const subject = await screen.findByLabelText('settings.autoReply.subjectLabel');
    fireEvent.change(subject, { target: { value: 'Unsaved subject' } });
    await queryClient.invalidateQueries({ queryKey: ['vacation-response'] });

    await waitFor(() => {
      expect(vacationReads).toBe(2);
    });
    expect(screen.getByLabelText('settings.autoReply.subjectLabel')).toHaveValue(
      'Unsaved subject'
    );
  });

  it('blocks saving stale cached auto-reply values until the mount refetch completes', async () => {
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
    });
    queryClient.setQueryData(['vacation-response'], {
      available: true,
      response: {
        id: 'singleton',
        isEnabled: true,
        subject: 'Cached subject',
        textBody: 'Cached body',
        fromDate: null,
        toDate: null,
      },
    });
    let resolveVacation: (value: Response) => void = () => {};
    const vacationPromise = new Promise<Response>((resolve) => {
      resolveVacation = resolve;
    });
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        if (String(url) === '/api/mail/vacation') {
          return vacationPromise;
        }
        return response(baseSettings());
      })
    );

    renderSettings(queryClient);

    const subject = await screen.findByLabelText('settings.autoReply.subjectLabel');
    expect(subject).toHaveValue('Cached subject');
    const enableToggle = screen.getByLabelText('settings.autoReply.enable');
    const saveButton = screen.getByRole('button', { name: 'common.save' });
    expect(subject).toBeDisabled();
    expect(enableToggle).toBeDisabled();
    expect(saveButton).toBeDisabled();

    resolveVacation(
      response({
        id: 'singleton',
        isEnabled: true,
        subject: 'Fresh subject',
        textBody: 'Fresh body',
        fromDate: null,
        toDate: null,
      })
    );

    await waitFor(() => {
      expect(screen.getByLabelText('settings.autoReply.subjectLabel')).toHaveValue(
        'Fresh subject'
      );
    });
    expect(subject).toBeEnabled();
    expect(enableToggle).toBeEnabled();
    expect(saveButton).toBeEnabled();
  });

  it('notifies on state_mismatch, refreshes auto-reply data and keeps the draft', async () => {
    let vacationReads = 0;
    let postCount = 0;
    let resolveFresh: (value: Response) => void = () => {};
    const freshResponse = () =>
      response({
        id: 'singleton',
        isEnabled: true,
        subject: 'Fresh server subject',
        textBody: 'Fresh server body',
        fromDate: null,
        toDate: null,
      });
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      if (String(url) === '/api/mail/vacation') {
        if (init?.method === 'POST') {
          postCount += 1;
          if (postCount === 1) {
            return response(
              {
                error: 'Sieve script state changed. Reload and try again.',
                code: 'state_mismatch',
              },
              409
            );
          }
          return response({ success: true });
        }
        vacationReads += 1;
        if (vacationReads === 1) {
          return response({
            id: 'singleton',
            isEnabled: true,
            subject: 'Initial subject',
            textBody: 'Initial body',
            fromDate: null,
            toDate: null,
          });
        }
        if (vacationReads === 2) {
          return new Promise<Response>((resolve) => {
            resolveFresh = resolve;
          });
        }
        return freshResponse();
      }
      return response(baseSettings());
    });
    vi.stubGlobal('fetch', fetchMock);

    renderSettings();

    const subject = await screen.findByLabelText('settings.autoReply.subjectLabel');
    fireEvent.change(subject, { target: { value: 'My draft' } });
    const saveButton = screen.getByRole('button', { name: 'common.save' });
    await waitFor(() => {
      expect(saveButton).toBeEnabled();
    });
    fireEvent.click(saveButton);

    await waitFor(() => {
      expect(toast.error).toHaveBeenCalledWith('settings.autoReply.stateMismatch');
    });
    await waitFor(() => {
      expect(vacationReads).toBe(2);
      expect(saveButton).toBeDisabled();
    });
    expect(subject).toBeDisabled();

    resolveFresh(freshResponse());

    await waitFor(() => {
      expect(screen.getByLabelText('settings.autoReply.bodyLabel')).toHaveValue(
        'Fresh server body'
      );
    });
    expect(subject).toHaveValue('My draft');
    expect(screen.queryByText('settings.autoReply.conflictTitle')).not.toBeInTheDocument();

    await waitFor(() => {
      expect(saveButton).toBeEnabled();
    });
    fireEvent.click(saveButton);

    await waitFor(() => {
      const posts = fetchMock.mock.calls.filter(
        ([url, init]) => String(url) === '/api/mail/vacation' && init?.method === 'POST'
      );
      expect(posts).toHaveLength(2);
      expect(JSON.parse(String(posts[1]![1]?.body))).toEqual({
        isEnabled: true,
        subject: 'My draft',
        textBody: 'Fresh server body',
        fromDate: null,
        toDate: null,
      });
    });
  });

  it('disables auto-reply inputs while saving and keeps the submitted value', async () => {
    let resolvePost: (value: Response) => void = () => {};
    const postPromise = new Promise<Response>((resolve) => {
      resolvePost = resolve;
    });
    let current = {
      id: 'singleton',
      isEnabled: true,
      subject: 'Initial subject',
      textBody: 'Initial body',
      fromDate: null as string | null,
      toDate: null as string | null,
    };
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      if (String(url) === '/api/mail/vacation') {
        if (init?.method === 'POST') {
          const body = JSON.parse(String(init.body));
          current = {
            ...current,
            subject: body.subject,
            textBody: body.textBody,
          };
          return postPromise;
        }
        return response(current);
      }
      return response(baseSettings());
    });
    vi.stubGlobal('fetch', fetchMock);

    renderSettings();

    const subject = await screen.findByLabelText('settings.autoReply.subjectLabel');
    fireEvent.change(subject, { target: { value: 'Updated subject' } });
    const saveButton = screen.getByRole('button', { name: 'common.save' });
    await waitFor(() => {
      expect(saveButton).toBeEnabled();
    });
    fireEvent.click(saveButton);

    await waitFor(() => {
      expect(subject).toBeDisabled();
    });
    expect(subject).toHaveValue('Updated subject');

    resolvePost(response({ success: true }));

    await waitFor(() => {
      expect(subject).toBeEnabled();
    });
    await waitFor(() => {
      expect(subject).toHaveValue('Updated subject');
    });
  });

  it('rejects an auto-reply schedule whose start is after its end', async () => {
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      if (String(url) === '/api/mail/vacation') {
        if (init?.method === 'POST') return response({ success: true });
        return response({
          id: 'singleton',
          isEnabled: true,
          subject: 'Subject',
          textBody: 'Body',
          fromDate: null,
          toDate: null,
        });
      }
      return response(baseSettings());
    });
    vi.stubGlobal('fetch', fetchMock);

    renderSettings();

    await screen.findByLabelText('settings.autoReply.subjectLabel');
    fireEvent.click(screen.getByLabelText('settings.autoReply.schedule'));
    fireEvent.change(screen.getByLabelText('settings.autoReply.startDate'), {
      target: { value: '2026-12-25' },
    });
    fireEvent.change(screen.getByLabelText('settings.autoReply.endDate'), {
      target: { value: '2026-12-20' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'common.save' }));

    await waitFor(() => {
      expect(toast.error).toHaveBeenCalledWith('settings.autoReply.scheduleRangeInvalid');
    });
    expect(
      fetchMock.mock.calls.some(
        ([url, init]) => String(url) === '/api/mail/vacation' && init?.method === 'POST'
      )
    ).toBe(false);
  });

  it('rejects an auto-reply schedule time without a date', async () => {
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      if (String(url) === '/api/mail/vacation') {
        if (init?.method === 'POST') return response({ success: true });
        return response({
          id: 'singleton',
          isEnabled: true,
          subject: 'Subject',
          textBody: 'Body',
          fromDate: null,
          toDate: null,
        });
      }
      return response(baseSettings());
    });
    vi.stubGlobal('fetch', fetchMock);

    renderSettings();

    await screen.findByLabelText('settings.autoReply.subjectLabel');
    fireEvent.click(screen.getByLabelText('settings.autoReply.schedule'));
    fireEvent.change(screen.getByLabelText('settings.autoReply.startTime'), {
      target: { value: '09:00' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'common.save' }));

    await waitFor(() => {
      expect(toast.error).toHaveBeenCalledWith('settings.autoReply.scheduleDateRequired');
    });
    expect(
      fetchMock.mock.calls.some(
        ([url, init]) => String(url) === '/api/mail/vacation' && init?.method === 'POST'
      )
    ).toBe(false);
  });

  it('keeps submitted auto-reply values visible until the refetch completes', async () => {
    let vacationReads = 0;
    let resolveFresh: (value: Response) => void = () => {};
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      if (String(url) === '/api/mail/vacation') {
        if (init?.method === 'POST') return response({ success: true });
        vacationReads += 1;
        if (vacationReads === 1) {
          return response({
            id: 'singleton',
            isEnabled: true,
            subject: 'Old subject',
            textBody: 'Old body',
            fromDate: null,
            toDate: null,
          });
        }
        if (vacationReads === 2) {
          return new Promise<Response>((resolve) => {
            resolveFresh = resolve;
          });
        }
        return response({
          id: 'singleton',
          isEnabled: true,
          subject: 'Saved subject',
          textBody: 'Old body',
          fromDate: null,
          toDate: null,
        });
      }
      return response(baseSettings());
    });
    vi.stubGlobal('fetch', fetchMock);

    renderSettings();

    const subject = await screen.findByLabelText('settings.autoReply.subjectLabel');
    fireEvent.change(subject, { target: { value: 'Saved subject' } });
    const saveButton = screen.getByRole('button', { name: 'common.save' });
    await waitFor(() => expect(saveButton).toBeEnabled());
    fireEvent.click(saveButton);

    await waitFor(() => expect(vacationReads).toBe(2));
    expect(subject).toHaveValue('Saved subject');

    resolveFresh(
      response({
        id: 'singleton',
        isEnabled: true,
        subject: 'Saved subject',
        textBody: 'Old body',
        fromDate: null,
        toDate: null,
      })
    );
    await waitFor(() => expect(saveButton).toBeEnabled());
    expect(subject).toHaveValue('Saved subject');
  });

  it('keeps saved auto-reply values when the post-save refetch fails', async () => {
    let vacationReads = 0;
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      if (String(url) === '/api/mail/vacation') {
        if (init?.method === 'POST') return response({ success: true });
        vacationReads += 1;
        if (vacationReads === 1) {
          return response({
            id: 'singleton',
            isEnabled: true,
            subject: 'Old subject',
            textBody: 'Old body',
            fromDate: null,
            toDate: null,
          });
        }
        return response({ error: 'Failed to load auto-reply settings' }, 500);
      }
      return response(baseSettings());
    });
    vi.stubGlobal('fetch', fetchMock);

    renderSettings();

    const subject = await screen.findByLabelText('settings.autoReply.subjectLabel');
    fireEvent.change(subject, { target: { value: 'Saved subject' } });
    fireEvent.change(screen.getByLabelText('settings.autoReply.bodyLabel'), {
      target: { value: 'Saved body' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'common.save' }));

    await waitFor(() => expect(vacationReads).toBeGreaterThanOrEqual(2));
    await waitFor(() => {
      expect(screen.getByLabelText('settings.autoReply.subjectLabel')).toHaveValue(
        'Saved subject'
      );
    });
    expect(screen.getByLabelText('settings.autoReply.bodyLabel')).toHaveValue('Saved body');
  });

  it('clears the auto-reply conflict banner when settings are edited', async () => {
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      if (String(url) === '/api/mail/vacation') {
        if (init?.method === 'POST') {
          return response(
            {
              error: 'Another Sieve script is active',
              code: 'active_script_conflict',
              activeScript: { id: 'script-user', name: 'personal' },
            },
            409
          );
        }
        return response({
          id: 'singleton',
          isEnabled: false,
          subject: '',
          textBody: '',
          fromDate: null,
          toDate: null,
        });
      }
      return response(baseSettings());
    });
    vi.stubGlobal('fetch', fetchMock);

    renderSettings();

    fireEvent.click(await screen.findByLabelText('settings.autoReply.enable'));
    fireEvent.click(screen.getByRole('button', { name: 'common.save' }));
    await screen.findByText('settings.autoReply.conflictTitle');

    fireEvent.change(screen.getByLabelText('settings.autoReply.subjectLabel'), {
      target: { value: 'Changed' },
    });
    expect(
      screen.queryByText('settings.autoReply.conflictTitle')
    ).not.toBeInTheDocument();
  });

  it('invalidates forwarding and Sieve caches after saving auto-reply', async () => {
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
    });
    queryClient.setQueryData(['forwarding-state'], {
      enabled: false,
      email: '',
      keepCopy: true,
      activeScript: null,
      conflict: false,
    });
    queryClient.setQueryData(['sieve-scripts'], []);
    const invalidateSpy = vi.spyOn(queryClient, 'invalidateQueries');
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      if (String(url) === '/api/mail/vacation') {
        if (init?.method === 'POST') return response({ success: true });
        return response({
          id: 'singleton',
          isEnabled: true,
          subject: 'Subject',
          textBody: 'Body',
          fromDate: null,
          toDate: null,
        });
      }
      return response(baseSettings());
    });
    vi.stubGlobal('fetch', fetchMock);

    renderSettings(queryClient);

    await screen.findByLabelText('settings.autoReply.subjectLabel');
    fireEvent.click(screen.getByRole('button', { name: 'common.save' }));

    await waitFor(() => {
      const keys = invalidateSpy.mock.calls.map(
        ([options]) => (options as { queryKey?: unknown[] } | undefined)?.queryKey?.[0]
      );
      expect(keys).toEqual(
        expect.arrayContaining(['vacation-response', 'forwarding-state', 'sieve-scripts'])
      );
    });
  });

  it('shows an unavailable status when the server lacks the vacationresponse capability', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        if (String(url) === '/api/mail/vacation') {
          return response({ error: 'Auto-reply is not supported by this server' }, 501);
        }
        return response(baseSettings());
      })
    );

    renderSettings();

    expect(await screen.findByText('settings.autoReply.unavailable')).toBeInTheDocument();
    expect(
      screen.getByText('settings.autoReply.unavailableDescription')
    ).toBeInTheDocument();
  });
});

describe('Settings forwarding tab', () => {
  beforeEach(() => {
    push.mockClear();
    pathname = '/en/settings/advanced';
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.clearAllMocks();
  });

  it('saves the undo send window when forwarding is unavailable', async () => {
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      if (String(url) === '/api/mail/forwarding') {
        return response({ error: 'Forwarding is not supported by this server' }, 501);
      }
      if (String(url) === '/api/settings' && init?.method === 'POST') {
        return response({ ...baseSettings(), undoSendSeconds: 10 });
      }
      return response({ ...baseSettings(), undoSendSeconds: 5 });
    });
    vi.stubGlobal('fetch', fetchMock);

    renderSettings();

    await screen.findByText('settings.advanced.forwardingUnavailable');
    const select = screen.getByLabelText('settings.advanced.undoSendLabel');
    const saveButton = screen.getByRole('button', { name: 'common.save' });
    expect(saveButton).toBeEnabled();

    fireEvent.change(select, { target: { value: '10' } });
    fireEvent.click(saveButton);

    await waitFor(() => {
      const postCall = fetchMock.mock.calls.find(
        ([url, init]) => String(url) === '/api/settings' && init?.method === 'POST'
      );
      expect(postCall).toBeTruthy();
      expect(JSON.parse(String(postCall![1]?.body))).toMatchObject({ undoSendSeconds: 10 });
    });
    expect(
      fetchMock.mock.calls.some(
        ([url, init]) => String(url) === '/api/mail/forwarding' && init?.method === 'POST'
      )
    ).toBe(false);
    expect(toast.success).toHaveBeenCalledTimes(1);
    expect(toast.error).not.toHaveBeenCalled();
  });

  it('saves the undo send window when Sieve state failed to load', async () => {
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      if (String(url) === '/api/mail/forwarding') {
        return response({ error: 'Failed to load forwarding settings' }, 500);
      }
      if (String(url) === '/api/settings' && init?.method === 'POST') {
        return response({ ...baseSettings(), undoSendSeconds: 15 });
      }
      return response({ ...baseSettings(), undoSendSeconds: 5 });
    });
    vi.stubGlobal('fetch', fetchMock);

    renderSettings();

    await screen.findByText('settings.advanced.forwardingLoadError');
    const select = screen.getByLabelText('settings.advanced.undoSendLabel');
    const saveButton = screen.getByRole('button', { name: 'common.save' });
    expect(saveButton).toBeEnabled();

    fireEvent.change(select, { target: { value: '15' } });
    fireEvent.click(saveButton);

    await waitFor(() => {
      const postCall = fetchMock.mock.calls.find(
        ([url, init]) => String(url) === '/api/settings' && init?.method === 'POST'
      );
      expect(postCall).toBeTruthy();
      expect(JSON.parse(String(postCall![1]?.body))).toMatchObject({ undoSendSeconds: 15 });
    });
    expect(toast.success).toHaveBeenCalledTimes(1);
    expect(toast.error).not.toHaveBeenCalled();
  });

  it('does not rewrite forwarding when only the undo send window changed', async () => {
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      if (String(url) === '/api/mail/forwarding') {
        return response({
          enabled: false,
          email: '',
          keepCopy: true,
          activeScript: null,
          conflict: false,
        });
      }
      if (String(url) === '/api/settings' && init?.method === 'POST') {
        return response({ ...baseSettings(), undoSendSeconds: 10 });
      }
      return response({ ...baseSettings(), undoSendSeconds: 5 });
    });
    vi.stubGlobal('fetch', fetchMock);

    renderSettings();

    const select = await screen.findByLabelText('settings.advanced.undoSendLabel');
    const saveButton = screen.getByRole('button', { name: 'common.save' });
    await waitFor(() => expect(saveButton).toBeEnabled());
    fireEvent.change(select, { target: { value: '10' } });
    fireEvent.click(saveButton);

    await waitFor(() => {
      expect(
        fetchMock.mock.calls.some(
          ([url, init]) => String(url) === '/api/settings' && init?.method === 'POST'
        )
      ).toBe(true);
    });
    expect(
      fetchMock.mock.calls.some(
        ([url, init]) => String(url) === '/api/mail/forwarding' && init?.method === 'POST'
      )
    ).toBe(false);
    expect(toast.success).toHaveBeenCalledTimes(1);
    expect(toast.error).not.toHaveBeenCalled();
  });

  it('reports a forwarding save error without a success toast', async () => {
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      if (String(url) === '/api/mail/forwarding') {
        if (init?.method === 'POST') {
          return response({ error: 'Failed to save forwarding settings' }, 500);
        }
        return response({
          enabled: false,
          email: '',
          keepCopy: true,
          activeScript: null,
          conflict: false,
        });
      }
      return response(baseSettings());
    });
    vi.stubGlobal('fetch', fetchMock);

    renderSettings();

    const enabledToggle = await screen.findByLabelText('settings.advanced.forwardingEnable');
    const saveButton = screen.getByRole('button', { name: 'settings.advanced.forwardingSave' });
    await waitFor(() => expect(saveButton).toBeEnabled());
    fireEvent.click(enabledToggle);
    fireEvent.change(screen.getByLabelText('settings.advanced.forwardingEmail'), {
      target: { value: 'destination@example.test' },
    });
    fireEvent.click(saveButton);

    await waitFor(() => {
      expect(toast.error).toHaveBeenCalledWith('settings.advanced.saveError');
    });
    expect(toast.success).not.toHaveBeenCalled();
    expect(toast.error).toHaveBeenCalledTimes(1);
  });

  it('requires explicit confirmation before switching from another active Sieve script', async () => {
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      if (String(url) === '/api/mail/forwarding') {
        if (init?.method === 'POST') {
          const body = JSON.parse(String(init.body));
          if (body.confirmSwitchActiveScriptId !== 'script-user') {
            return response(
              {
                error: 'Another Sieve script is active',
                code: 'active_script_conflict',
                activeScript: { id: 'script-user', name: 'personal' },
              },
              409
            );
          }
          return response({
            enabled: true,
            email: body.email,
            keepCopy: body.keepCopy,
            activeScript: { id: 'script-managed', name: 'homemail-forwarding' },
            conflict: false,
          });
        }
        return response({
          enabled: false,
          email: '',
          keepCopy: true,
          activeScript: { id: 'script-user', name: 'personal' },
          conflict: true,
        });
      }
      return response(baseSettings());
    });
    vi.stubGlobal('fetch', fetchMock);

    renderSettings();

    const enabledToggle = await screen.findByLabelText('settings.advanced.forwardingEnable');
    fireEvent.click(enabledToggle);
    fireEvent.change(screen.getByLabelText('settings.advanced.forwardingEmail'), {
      target: { value: 'destination@example.test' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'settings.advanced.forwardingSave' }));

    const confirm = await screen.findByRole('button', {
      name: 'settings.advanced.forwardingConflictConfirm',
    });
    expect(
      screen.getByText('settings.advanced.forwardingConflictDescription:personal')
    ).toBeInTheDocument();

    const firstPost = fetchMock.mock.calls.find(
      ([url, init]) => String(url) === '/api/mail/forwarding' && init?.method === 'POST'
    );
    expect(JSON.parse(String(firstPost![1]?.body))).toEqual({
      enabled: true,
      email: 'destination@example.test',
      keepCopy: true,
    });
    expect(toast.success).not.toHaveBeenCalled();

    fireEvent.click(confirm);

    await waitFor(() => {
      const posts = fetchMock.mock.calls.filter(
        ([url, init]) => String(url) === '/api/mail/forwarding' && init?.method === 'POST'
      );
      expect(posts).toHaveLength(2);
      expect(JSON.parse(String(posts[1]![1]?.body))).toEqual({
        enabled: true,
        email: 'destination@example.test',
        keepCopy: true,
        confirmSwitchActiveScriptId: 'script-user',
      });
    });
  });

  it('clears the forwarding conflict banner when settings are edited', async () => {
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      if (String(url) === '/api/mail/forwarding') {
        if (init?.method === 'POST') {
          return response(
            {
              error: 'Another Sieve script is active',
              code: 'active_script_conflict',
              activeScript: { id: 'script-user', name: 'personal' },
            },
            409
          );
        }
        return response({
          enabled: false,
          email: '',
          keepCopy: true,
          activeScript: null,
          conflict: false,
        });
      }
      return response(baseSettings());
    });
    vi.stubGlobal('fetch', fetchMock);

    renderSettings();

    const enabledToggle = await screen.findByLabelText('settings.advanced.forwardingEnable');
    const saveButton = screen.getByRole('button', { name: 'settings.advanced.forwardingSave' });
    await waitFor(() => expect(saveButton).toBeEnabled());
    fireEvent.click(enabledToggle);
    fireEvent.change(screen.getByLabelText('settings.advanced.forwardingEmail'), {
      target: { value: 'destination@example.test' },
    });
    fireEvent.click(saveButton);

    await screen.findByText('settings.advanced.forwardingConflictTitle');
    fireEvent.change(screen.getByLabelText('settings.advanced.forwardingEmail'), {
      target: { value: 'other@example.test' },
    });
    expect(
      screen.queryByText('settings.advanced.forwardingConflictTitle')
    ).not.toBeInTheDocument();
  });

  it('invalidates auto-reply and Sieve caches after saving forwarding', async () => {
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
    });
    queryClient.setQueryData(['vacation-response'], { available: false });
    queryClient.setQueryData(['sieve-scripts'], []);
    const invalidateSpy = vi.spyOn(queryClient, 'invalidateQueries');
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      if (String(url) === '/api/mail/forwarding') {
        if (init?.method === 'POST') {
          return response({
            enabled: true,
            email: 'destination@example.test',
            keepCopy: true,
            activeScript: { id: 'script-managed', name: 'homemail-forwarding' },
            conflict: false,
          });
        }
        return response({
          enabled: false,
          email: '',
          keepCopy: true,
          activeScript: null,
          conflict: false,
        });
      }
      return response(baseSettings());
    });
    vi.stubGlobal('fetch', fetchMock);

    renderSettings(queryClient);

    const enabledToggle = await screen.findByLabelText('settings.advanced.forwardingEnable');
    const saveButton = screen.getByRole('button', { name: 'settings.advanced.forwardingSave' });
    await waitFor(() => expect(saveButton).toBeEnabled());
    fireEvent.click(enabledToggle);
    fireEvent.change(screen.getByLabelText('settings.advanced.forwardingEmail'), {
      target: { value: 'destination@example.test' },
    });
    fireEvent.click(saveButton);

    await waitFor(() => {
      const keys = invalidateSpy.mock.calls.map(
        ([options]) => (options as { queryKey?: unknown[] } | undefined)?.queryKey?.[0]
      );
      expect(keys).toEqual(
        expect.arrayContaining(['vacation-response', 'forwarding-state', 'sieve-scripts'])
      );
    });
  });

  it('restores enabled forwarding from the server and disables it through the API', async () => {
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      if (String(url) === '/api/mail/forwarding') {
        if (init?.method === 'POST') {
          return response({
            enabled: false,
            email: '',
            keepCopy: true,
            activeScript: null,
            conflict: false,
          });
        }
        return response({
          enabled: true,
          email: 'archive@example.test',
          keepCopy: true,
          activeScript: { id: 'script-managed', name: 'homemail-forwarding' },
          conflict: false,
        });
      }
      return response(baseSettings());
    });
    vi.stubGlobal('fetch', fetchMock);

    renderSettings();

    const enabledToggle = await screen.findByLabelText('settings.advanced.forwardingEnable');
    await waitFor(() => {
      expect(enabledToggle).toBeChecked();
      expect(screen.getByLabelText('settings.advanced.forwardingEmail')).toHaveValue(
        'archive@example.test'
      );
    });

    fireEvent.click(enabledToggle);
    fireEvent.click(screen.getByRole('button', { name: 'settings.advanced.forwardingSave' }));

    await waitFor(() => {
      const postCall = fetchMock.mock.calls.find(
        ([url, init]) => String(url) === '/api/mail/forwarding' && init?.method === 'POST'
      );
      expect(postCall).toBeTruthy();
      expect(JSON.parse(String(postCall![1]?.body))).toEqual({
        enabled: false,
        email: '',
        keepCopy: true,
      });
    });
  });

  it('blocks saving stale cached forwarding values until the mount refetch completes', async () => {
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
    });
    queryClient.setQueryData(['forwarding-state'], {
      enabled: true,
      email: 'cached@example.test',
      keepCopy: true,
      activeScript: { id: 'script-managed', name: 'homemail-forwarding' },
      conflict: false,
    });
    let resolveForwarding: (value: Response) => void = () => {};
    const forwardingPromise = new Promise<Response>((resolve) => {
      resolveForwarding = resolve;
    });
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        if (String(url) === '/api/mail/forwarding') {
          return forwardingPromise;
        }
        return response(baseSettings());
      })
    );

    renderSettings(queryClient);

    const emailInput = await screen.findByLabelText('settings.advanced.forwardingEmail');
    expect(emailInput).toHaveValue('cached@example.test');
    const enabledToggle = screen.getByLabelText('settings.advanced.forwardingEnable');
    const saveButton = screen.getByRole('button', { name: 'settings.advanced.forwardingSave' });
    expect(emailInput).toBeDisabled();
    expect(enabledToggle).toBeDisabled();
    expect(saveButton).toBeDisabled();

    resolveForwarding(
      response({
        enabled: true,
        email: 'fresh@example.test',
        keepCopy: true,
        activeScript: { id: 'script-managed', name: 'homemail-forwarding' },
        conflict: false,
      })
    );

    await waitFor(() => {
      expect(screen.getByLabelText('settings.advanced.forwardingEmail')).toHaveValue(
        'fresh@example.test'
      );
    });
    expect(emailInput).toBeEnabled();
    expect(enabledToggle).toBeEnabled();
    expect(saveButton).toBeEnabled();
  });

  it('notifies on state_mismatch, refreshes forwarding data and keeps the draft', async () => {
    let forwardingReads = 0;
    let postCount = 0;
    let resolveFresh: (value: Response) => void = () => {};
    const freshResponse = () =>
      response({
        enabled: true,
        email: 'fresh@example.test',
        keepCopy: false,
        activeScript: { id: 'script-managed', name: 'homemail-forwarding' },
        conflict: false,
      });
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      if (String(url) === '/api/mail/forwarding') {
        if (init?.method === 'POST') {
          postCount += 1;
          if (postCount === 1) {
            return response(
              {
                error: 'Sieve script state changed. Reload and try again.',
                code: 'state_mismatch',
              },
              409
            );
          }
          return response({
            enabled: true,
            email: 'my-draft@example.test',
            keepCopy: false,
            activeScript: { id: 'script-managed', name: 'homemail-forwarding' },
            conflict: false,
          });
        }
        forwardingReads += 1;
        if (forwardingReads === 1) {
          return response({
            enabled: true,
            email: 'initial@example.test',
            keepCopy: true,
            activeScript: { id: 'script-managed', name: 'homemail-forwarding' },
            conflict: false,
          });
        }
        if (forwardingReads === 2) {
          return new Promise<Response>((resolve) => {
            resolveFresh = resolve;
          });
        }
        return freshResponse();
      }
      return response(baseSettings());
    });
    vi.stubGlobal('fetch', fetchMock);

    renderSettings();

    const emailInput = await screen.findByLabelText('settings.advanced.forwardingEmail');
    fireEvent.change(emailInput, { target: { value: 'my-draft@example.test' } });
    const saveButton = screen.getByRole('button', { name: 'settings.advanced.forwardingSave' });
    await waitFor(() => {
      expect(saveButton).toBeEnabled();
    });
    fireEvent.click(saveButton);

    await waitFor(() => {
      expect(toast.error).toHaveBeenCalledWith(
        'settings.advanced.forwardingStateMismatch'
      );
    });
    await waitFor(() => {
      expect(forwardingReads).toBe(2);
      expect(saveButton).toBeDisabled();
    });
    expect(emailInput).toBeDisabled();

    resolveFresh(freshResponse());

    await waitFor(() => {
      expect(screen.getByLabelText('settings.advanced.keepCopy')).not.toBeChecked();
    });
    expect(emailInput).toHaveValue('my-draft@example.test');
    expect(
      screen.queryByText('settings.advanced.forwardingConflictTitle')
    ).not.toBeInTheDocument();

    await waitFor(() => {
      expect(saveButton).toBeEnabled();
    });
    fireEvent.click(saveButton);

    await waitFor(() => {
      const posts = fetchMock.mock.calls.filter(
        ([url, init]) => String(url) === '/api/mail/forwarding' && init?.method === 'POST'
      );
      expect(posts).toHaveLength(2);
      expect(JSON.parse(String(posts[1]![1]?.body))).toEqual({
        enabled: true,
        email: 'my-draft@example.test',
        keepCopy: false,
      });
    });
  });

  it('disables forwarding inputs while saving and keeps the submitted value', async () => {
    let resolvePost: (value: Response) => void = () => {};
    const postPromise = new Promise<Response>((resolve) => {
      resolvePost = resolve;
    });
    let current = {
      enabled: true,
      email: 'initial@example.test',
      keepCopy: true,
      activeScript: { id: 'script-managed', name: 'homemail-forwarding' },
      conflict: false,
    };
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      if (String(url) === '/api/mail/forwarding') {
        if (init?.method === 'POST') {
          const body = JSON.parse(String(init.body));
          current = {
            ...current,
            enabled: body.enabled,
            email: body.email,
            keepCopy: body.keepCopy,
          };
          return postPromise;
        }
        return response(current);
      }
      return response(baseSettings());
    });
    vi.stubGlobal('fetch', fetchMock);

    renderSettings();

    const emailInput = await screen.findByLabelText('settings.advanced.forwardingEmail');
    fireEvent.change(emailInput, { target: { value: 'updated@example.test' } });
    const saveButton = screen.getByRole('button', { name: 'settings.advanced.forwardingSave' });
    await waitFor(() => {
      expect(saveButton).toBeEnabled();
    });
    fireEvent.click(saveButton);

    await waitFor(() => {
      expect(emailInput).toBeDisabled();
    });
    expect(emailInput).toHaveValue('updated@example.test');

    resolvePost(response(current));

    await waitFor(() => {
      expect(emailInput).toBeEnabled();
    });
    await waitFor(() => {
      expect(emailInput).toHaveValue('updated@example.test');
    });
  });

  it('saves the undo send window before a forwarding write finishes', async () => {
    let resolveForwarding: (value: Response) => void = () => {};
    const forwardingWrite = new Promise<Response>((resolve) => {
      resolveForwarding = resolve;
    });
    const initialForwarding = {
      enabled: false,
      email: '',
      keepCopy: true,
      activeScript: null,
      conflict: false,
    };
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      if (url === '/api/mail/forwarding') {
        return init?.method === 'POST' ? forwardingWrite : response(initialForwarding);
      }
      if (url === '/api/settings' && init?.method === 'POST') {
        return response({ ...baseSettings(), undoSendSeconds: 10 });
      }
      return response({ ...baseSettings(), undoSendSeconds: 5 });
    });
    vi.stubGlobal('fetch', fetchMock);

    renderSettings();
    const forwardingToggle = await screen.findByLabelText('settings.advanced.forwardingEnable');
    fireEvent.click(forwardingToggle);
    fireEvent.change(screen.getByLabelText('settings.advanced.forwardingEmail'), {
      target: { value: 'destination@example.test' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'settings.advanced.forwardingSave' }));
    await waitFor(() => expect(forwardingToggle).toBeDisabled());

    fireEvent.change(screen.getByLabelText('settings.advanced.undoSendLabel'), {
      target: { value: '10' },
    });
    const saveUndo = screen.getByRole('button', { name: 'common.save' });
    expect(saveUndo).toBeEnabled();
    fireEvent.click(saveUndo);
    await waitFor(() => expect(toast.success).toHaveBeenCalledTimes(1));
    const settingsPost = fetchMock.mock.calls.find(
      ([url, init]) => url === '/api/settings' && init?.method === 'POST'
    );
    expect(JSON.parse(String(settingsPost?.[1]?.body))).toMatchObject({ undoSendSeconds: 10 });
    resolveForwarding(response(initialForwarding));
    await waitFor(() => expect(toast.success).toHaveBeenCalledTimes(2));
  });

  it('saves the undo send window while forwarding is still loading', async () => {
    let resolveForwarding: (value: Response) => void = () => {};
    const forwardingPromise = new Promise<Response>((resolve) => {
      resolveForwarding = resolve;
    });
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      if (String(url) === '/api/mail/forwarding') {
        return forwardingPromise;
      }
      if (String(url) === '/api/settings' && init?.method === 'POST') {
        return response({ ...baseSettings(), undoSendSeconds: 10 });
      }
      return response({ ...baseSettings(), undoSendSeconds: 5 });
    });
    vi.stubGlobal('fetch', fetchMock);

    renderSettings();

    const select = await screen.findByLabelText('settings.advanced.undoSendLabel');
    const saveButton = screen.getByRole('button', { name: 'common.save' });
    fireEvent.change(select, { target: { value: '10' } });
    expect(saveButton).toBeEnabled();
    fireEvent.click(saveButton);

    await waitFor(() => {
      const postCall = fetchMock.mock.calls.find(
        ([url, init]) => String(url) === '/api/settings' && init?.method === 'POST'
      );
      expect(postCall).toBeTruthy();
      expect(JSON.parse(String(postCall![1]?.body))).toMatchObject({ undoSendSeconds: 10 });
    });
    expect(
      fetchMock.mock.calls.some(
        ([url, init]) => String(url) === '/api/mail/forwarding' && init?.method === 'POST'
      )
    ).toBe(false);
    expect(toast.success).toHaveBeenCalledTimes(1);
    expect(toast.error).not.toHaveBeenCalled();
    resolveForwarding(
      response({
        enabled: false,
        email: '',
        keepCopy: true,
        activeScript: null,
        conflict: false,
      })
    );
  });

  it('shows an unavailable status when the server lacks Sieve support', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        if (String(url) === '/api/mail/forwarding') {
          return response({ error: 'Forwarding is not supported by this server' }, 501);
        }
        return response(baseSettings());
      })
    );

    renderSettings();

    expect(
      await screen.findByText('settings.advanced.forwardingUnavailable')
    ).toBeInTheDocument();
  });
});

describe('Settings Sieve tab', () => {
  beforeEach(() => {
    push.mockClear();
    pathname = '/en/settings/sieve';
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.clearAllMocks();
  });

  it('invalidates auto-reply and forwarding caches after deleting a script', async () => {
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
    });
    queryClient.setQueryData(['vacation-response'], { available: false });
    queryClient.setQueryData(['forwarding-state'], {
      enabled: false,
      email: '',
      keepCopy: true,
      activeScript: null,
      conflict: false,
    });
    const invalidateSpy = vi.spyOn(queryClient, 'invalidateQueries');
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      if (String(url) === '/api/mail/sieve' && init?.method === 'DELETE') {
        return response({ success: true });
      }
      if (String(url) === '/api/mail/sieve') {
        return response([
          { id: 'script-1', name: 'personal', isActive: true, content: 'keep;' },
        ]);
      }
      return response(baseSettings());
    });
    vi.stubGlobal('fetch', fetchMock);

    renderSettings(queryClient);

    const scriptName = await screen.findByText('personal');
    const row = scriptName.closest('div.justify-between') as HTMLElement | null;
    expect(row).toBeTruthy();
    const buttons = within(row!).getAllByRole('button');
    fireEvent.click(buttons[buttons.length - 1]!);

    await waitFor(() => {
      const keys = invalidateSpy.mock.calls.map(
        ([options]) => (options as { queryKey?: unknown[] } | undefined)?.queryKey?.[0]
      );
      expect(keys).toEqual(
        expect.arrayContaining(['vacation-response', 'forwarding-state', 'sieve-scripts'])
      );
    });
  });
});
