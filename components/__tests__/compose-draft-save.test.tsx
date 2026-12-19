/**
 * Behaviour of the composer against a save whose response arrives late.
 *
 * The editor is driven without tiptap: the HTML it returns is a plain string the
 * test controls, while the save response is released by hand, which is exactly
 * the window where edits, tab switches and closing used to be lost.
 */

import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { toast } from 'sonner';
import type { Draft } from '@/lib/types';

const editorState = vi.hoisted(() => ({ html: '<p>Hello</p>' }));
const queryState = vi.hoisted(() => ({
  identities: [] as Array<{ id: string; email: string; name?: string }>,
  isLoading: false,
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
      commands: {
        setContent: (value: string) => {
          editorState.html = value;
        },
      },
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

const queryClientMock = vi.hoisted(() => ({ invalidateQueries: vi.fn() }));

vi.mock('@tanstack/react-query', () => ({
  useQuery: ({ queryKey }: { queryKey?: unknown[] }) => {
    if (queryKey?.[0] === 'send-capability') {
      return { data: { supported: true, maxDelayedSend: 86_400, futureRelease: true } };
    }
    return queryKey?.[0] === 'mail-identities'
      ? { data: queryState.identities, isLoading: queryState.isLoading }
      : { data: [] };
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

type SaveResponse = { success?: boolean; id: string; attachments?: unknown[] };

/** Saves requested by the composer, released by the test. */
let pendingSaves: Array<(response: SaveResponse) => void> = [];
/** Bodies of the save requests, in the order the composer sent them. */
let saveBodies: Array<Record<string, unknown>> = [];
/** Bodies of the send requests, in the order the composer sent them. */
let sendBodies: Array<Record<string, unknown>> = [];
/** URLs of draft delete requests. */
let deleteRequests: string[] = [];
/** Pending delete responses when a test holds the request in flight. */
let pendingDeletes: Array<(response: unknown) => void> = [];
/** Whether draft delete requests wait for the test to release them. */
let holdDeletes = false;

function jsonResponse(body: unknown) {
  return { ok: true, status: 200, json: async () => body } as unknown as Response;
}

function draft(overrides: Partial<Draft> = {}): Draft {
  return {
    id: 'draft-a',
    to: ['recipient@example.test'],
    subject: 'Original subject',
    html: '<p>Hello</p>',
    attachments: [],
    ...overrides,
  };
}

/** A restored attachment of a saved draft, addressed by its blob id. */
function attachment(blobId: string) {
  return { filename: 'report.pdf', mime: 'application/pdf', size: 9, blobId };
}

function renderCompose(options: {
  initialDraft?: Draft;
  tabId?: string;
  onClose?: () => void;
  onMinimize?: (draft: any) => void;
  onDraftSaved?: (saved: any) => void;
  onDraftDeleted?: (tabId: string) => void;
  identities?: Array<{ id: string; email: string; name?: string }>;
}) {
  return render(
    <Compose
      open
      tabId={options.tabId}
      initialDraft={options.initialDraft ?? draft()}
      onClose={options.onClose ?? (() => {})}
      onMinimize={options.onMinimize ?? (() => {})}
      onDraftSaved={options.onDraftSaved}
      onDraftDeleted={options.onDraftDeleted}
      identities={options.identities}
    />
  );
}

/**
 * Releases the save responses from `from` on, including the follow-up saves the
 * open editor starts for a revision that arrived mid-request.
 */
async function settleSaves(response: SaveResponse, from = 0) {
  for (let index = from; index < pendingSaves.length; index += 1) {
    await act(async () => {
      pendingSaves[index]!(response);
    });
    await flush();
  }
}

/** Picks a file through the composer's file input, as a user does. */
async function attachFile(name: string, content = 'hello') {
  const input = document.querySelector('input[type="file"]') as HTMLInputElement;
  const file = new File([content], name, { type: 'text/plain' });
  Object.defineProperty(input, 'files', { value: [file], configurable: true });

  fireEvent.change(input);
  // jsdom's FileReader reports `load` from the inner of two `setImmediate`s, which
  // runs in a different event-loop phase than a zero-delay timer, so no fixed number
  // of turns is safe. Wait for the chip the composer renders once the read settles.
  await waitFor(() => {
    expect(screen.getByText(name)).toBeInTheDocument();
  });
  // The composer publishes its attachments to `draftStateRef` in a passive effect,
  // which flushes after the commit that rendered that chip. A save starting now would
  // read the ref without the file, so drain the pending effects before interacting.
  await act(async () => {});
}

async function flush() {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
  });
}

describe('Compose draft saving', () => {
  beforeEach(() => {
    pendingSaves = [];
    saveBodies = [];
    sendBodies = [];
    deleteRequests = [];
    pendingDeletes = [];
    holdDeletes = false;
    queryState.identities = [];
    queryState.isLoading = false;
    editorState.html = '<p>Hello</p>';
    vi.mocked(toast.error).mockClear();
    vi.mocked(toast.success).mockClear();
    document.cookie = 'csrf_token=test-token';
    // The composer keeps `suppressDirtyRef` in a frame callback; running it at once
    // keeps the assertions independent of frame timing under a loaded test run.
    vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => {
      callback(0);
      return 0;
    });
    vi.stubGlobal('cancelAnimationFrame', () => {});
    vi.stubGlobal(
      'fetch',
      vi.fn((url: string, init?: RequestInit) => {
        if (url === '/api/mail/drafts') {
          saveBodies.push(JSON.parse(String(init?.body ?? '{}')));
          return new Promise<Response>((resolve) => {
            pendingSaves.push((body) => resolve(jsonResponse(body)));
          });
        }
        if (url.startsWith('/api/mail/drafts?id=') && init?.method === 'DELETE') {
          deleteRequests.push(String(url));
          if (holdDeletes) {
            return new Promise<Response>((resolve) => {
              pendingDeletes.push((body) => resolve(jsonResponse(body)));
            });
          }
          return Promise.resolve(jsonResponse({ success: true }));
        }
        if (url === '/api/mail/send') {
          sendBodies.push(JSON.parse(String(init?.body ?? '{}')));
          return Promise.resolve(jsonResponse({ success: true, messageId: 'sent-1' }));
        }
        return Promise.resolve(jsonResponse({}));
      })
    );
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('keeps the text typed while its save was still running', async () => {
    const onDraftSaved = vi.fn();
    const onMinimize = vi.fn();
    const { rerender } = renderCompose({ tabId: 'tab-a', onDraftSaved, onMinimize });

    fireEvent.click(screen.getByLabelText('close'));
    await flush();
    expect(pendingSaves).toHaveLength(1);

    fireEvent.change(screen.getByPlaceholderText('subjectPlaceholder'), {
      target: { value: 'Edited while saving' },
    });

    await act(async () => {
      pendingSaves[0]!({ id: 'draft-b', attachments: [] });
    });
    await flush();

    expect(onDraftSaved).toHaveBeenCalledWith(
      expect.objectContaining({
        tabId: 'tab-a',
        id: 'draft-b',
        subject: 'Original subject',
        html: '<p>Hello</p>',
      })
    );

    // The tab list follows the replacement and the parent hands it back; the
    // editor must keep the newer text instead of reloading the saved snapshot.
    rerender(
      <Compose
        open
        tabId="tab-a"
        initialDraft={draft({ id: 'draft-b' })}
        onClose={() => {}}
        onMinimize={onMinimize}
        onDraftSaved={onDraftSaved}
      />
    );
    await flush();

    expect(screen.getByDisplayValue('Edited while saving')).toBeInTheDocument();
    expect(onMinimize).not.toHaveBeenCalled();
  });

  it('updates the tab it saved when another draft is opened meanwhile', async () => {
    const onDraftSaved = vi.fn();
    const onClose = vi.fn();
    const { rerender } = renderCompose({ tabId: 'tab-a', onDraftSaved, onClose });

    fireEvent.click(screen.getByLabelText('close'));
    await flush();
    expect(pendingSaves).toHaveLength(1);

    rerender(
      <Compose
        open
        tabId="tab-b"
        initialDraft={draft({ id: 'draft-b', subject: 'Second draft' })}
        onClose={onClose}
        onMinimize={() => {}}
        onDraftSaved={onDraftSaved}
      />
    );
    await flush();

    await act(async () => {
      pendingSaves[0]!({ id: 'draft-a2', attachments: [] });
    });
    await flush();

    expect(onDraftSaved).toHaveBeenCalledWith(
      expect.objectContaining({ tabId: 'tab-a', id: 'draft-a2', subject: 'Original subject' })
    );

    expect(screen.getByDisplayValue('Second draft')).toBeInTheDocument();
    expect(onClose).not.toHaveBeenCalled();
  });
  it('takes the new draft id when the same tab is opened again before the answer', async () => {
    const tabA = { draft: draft({ attachments: [attachment('blob-a')] }) };
    const onDraftSaved = vi.fn((saved: any) => {
      tabA.draft = { ...tabA.draft, id: saved.id, attachments: saved.attachments };
    });
    const onMinimize = vi.fn();
    const { rerender } = renderCompose({
      tabId: 'tab-a',
      initialDraft: tabA.draft,
      onDraftSaved,
      onMinimize,
    });

    fireEvent.change(screen.getByPlaceholderText('subjectPlaceholder'), {
      target: { value: 'Saved subject' },
    });
    await attachFile('new.txt');
    expect(screen.getByText('new.txt')).toBeInTheDocument();

    fireEvent.click(screen.getByLabelText('close'));
    await flush();
    expect(pendingSaves).toHaveLength(1);
    expect(saveBodies[0]).toMatchObject({
      id: 'draft-a',
      subject: 'Saved subject',
      attachments: [
        { filename: 'report.pdf', mime: 'application/pdf', blobId: 'blob-a' },
        { filename: 'new.txt', mime: 'text/plain' },
      ],
    });

    // Another draft is opened, then the first one again, all before the answer.
    // The tab record of A predates the new file, so the reopened editor loses it.
    rerender(
      <Compose
        open
        tabId="tab-b"
        initialDraft={draft({ id: 'draft-b', subject: 'Second draft' })}
        onClose={() => {}}
        onMinimize={onMinimize}
        onDraftSaved={onDraftSaved}
      />
    );
    await flush();
    rerender(
      <Compose
        open
        tabId="tab-a"
        initialDraft={tabA.draft}
        onClose={() => {}}
        onMinimize={onMinimize}
        onDraftSaved={onDraftSaved}
      />
    );
    await flush();
    expect(screen.queryByText('new.txt')).not.toBeInTheDocument();
    expect(screen.getByDisplayValue('Original subject')).toBeInTheDocument();

    await attachFile('second.txt');
    expect(screen.getByText('second.txt')).toBeInTheDocument();
    editorState.html = '<p>Edited after returning</p>';

    await settleSaves({
      id: 'draft-a2',
      attachments: [attachment('blob-a2'), { ...attachment('blob-b2'), filename: 'new.txt' }],
    });

    expect(onDraftSaved).toHaveBeenCalledWith(
      expect.objectContaining({
        tabId: 'tab-a',
        id: 'draft-a2',
        attachments: [
          expect.objectContaining({ blobId: 'blob-a2' }),
          expect.objectContaining({ blobId: 'blob-b2' }),
        ],
      })
    );
    expect(screen.getByText('report.pdf')).toBeInTheDocument();
    expect(screen.getByText('new.txt')).toBeInTheDocument();
    expect(screen.getByText('second.txt')).toBeInTheDocument();
    expect(screen.getByDisplayValue('Saved subject')).toBeInTheDocument();
    expect(editorState.html).toBe('<p>Edited after returning</p>');

    fireEvent.change(screen.getByPlaceholderText('subjectPlaceholder'), {
      target: { value: 'Back on the first draft' },
    });
    await flush();
    fireEvent.click(screen.getByLabelText('close'));
    await flush();

    expect(saveBodies.at(-1)).toMatchObject({
      id: 'draft-a2',
      subject: 'Back on the first draft',
      html: '<p>Edited after returning</p>',
      attachments: [
        { filename: 'report.pdf', mime: 'application/pdf', blobId: 'blob-a2' },
        { filename: 'new.txt', mime: 'text/plain', blobId: 'blob-b2' },
        { filename: 'second.txt', mime: 'text/plain', data: expect.any(String) },
      ],
    });
  });
  it('keeps the attachment row of a reopened tab pointed at the live copy', async () => {
    const tabA = { draft: draft({ attachments: [attachment('blob-a')] }) };
    const onDraftSaved = vi.fn((saved: any) => {
      tabA.draft = { ...tabA.draft, id: saved.id, attachments: saved.attachments };
    });
    const onMinimize = vi.fn();
    const view = (extra: Record<string, unknown> = {}) => (
      <Compose
        open
        tabId="tab-a"
        initialDraft={tabA.draft}
        onClose={() => {}}
        onMinimize={onMinimize}
        onDraftSaved={onDraftSaved}
        {...extra}
      />
    );

    const { rerender } = render(view());
    fireEvent.click(screen.getByLabelText('close'));
    await flush();
    await settleSaves({ id: 'draft-a2', attachments: [attachment('blob-a2')] });

    expect(tabA.draft.attachments).toEqual([
      expect.objectContaining({ blobId: 'blob-a2', clientId: expect.any(String) }),
    ]);

    rerender(view());
    await flush();
    expect(screen.getByText('report.pdf')).toBeInTheDocument();

    fireEvent.change(screen.getByPlaceholderText('subjectPlaceholder'), {
      target: { value: 'Second save' },
    });
    fireEvent.click(screen.getByLabelText('close'));
    await flush();
    expect(saveBodies.at(-1)).toMatchObject({
      subject: 'Second save',
      attachments: [{ filename: 'report.pdf', mime: 'application/pdf', blobId: 'blob-a2' }],
    });

    rerender(
      <Compose
        open
        tabId="tab-b"
        initialDraft={draft({ id: 'draft-b', subject: 'Second draft' })}
        onClose={() => {}}
        onMinimize={onMinimize}
        onDraftSaved={onDraftSaved}
      />
    );
    await flush();
    rerender(view());
    await flush();
    await settleSaves({ id: 'draft-a3', attachments: [attachment('blob-a3')] });

    fireEvent.click(screen.getByLabelText('close'));
    await flush();
    expect(saveBodies.at(-1)).toMatchObject({
      attachments: [{ filename: 'report.pdf', mime: 'application/pdf', blobId: 'blob-a3' }],
    });
  });
  it('does not carry a hidden Cc field into the saved draft', async () => {
    const onDraftSaved = vi.fn();
    const initialDraft = draft({ cc: ['cc@example.test'] });
    const { rerender } = renderCompose({ tabId: 'tab-a', initialDraft, onDraftSaved });

    expect(screen.getByDisplayValue('cc@example.test')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'hide' }));
    await flush();

    fireEvent.click(screen.getByLabelText('close'));
    await flush();

    expect(saveBodies[0]).toMatchObject({ cc: [] });
    await settleSaves({ id: 'draft-a2', attachments: [] });

    const savedTab = onDraftSaved.mock.calls[0]![0] as { id: string; cc: string; showCc: boolean };
    expect(savedTab).toMatchObject({ id: 'draft-a2', cc: '', showCc: false });

    rerender(
      <Compose
        open
        tabId="tab-a"
        initialDraft={{ ...initialDraft, id: savedTab.id, cc: [] }}
        onClose={() => {}}
        onMinimize={() => {}}
        onDraftSaved={onDraftSaved}
      />
    );
    await flush();

    expect(screen.queryByDisplayValue('cc@example.test')).not.toBeInTheDocument();
    expect(screen.queryByPlaceholderText('ccPlaceholder')).not.toBeInTheDocument();
  });
  it('does not send a message with an empty subject', async () => {
    renderCompose({ initialDraft: draft({ subject: '   ' }) });

    fireEvent.click(screen.getByRole('button', { name: 'send' }));
    await flush();

    expect(sendBodies).toHaveLength(0);
    expect(toast.error).toHaveBeenCalledWith('subjectRequired');
  });

  it('does not send immediately when scheduled send has no date or time', async () => {
    renderCompose({});

    fireEvent.click(screen.getByRole('button', { name: 'advancedOptions' }));
    fireEvent.click(screen.getByLabelText('scheduleSend'));
    fireEvent.click(screen.getByRole('button', { name: 'scheduledSend' }));
    await flush();

    expect(sendBodies).toHaveLength(0);
    expect(toast.error).toHaveBeenCalledWith('scheduledDateTimeRequired');
  });

  it('deletes the saved draft through the drafts API', async () => {
    const onClose = vi.fn();
    const onDraftDeleted = vi.fn();
    renderCompose({ tabId: 'tab-a', onClose, onDraftDeleted });

    fireEvent.click(screen.getByRole('button', { name: 'deleteDraft' }));
    await flush();

    expect(deleteRequests).toEqual(['/api/mail/drafts?id=draft-a']);
    expect(onDraftDeleted).toHaveBeenCalledWith('tab-a');
    expect(onClose).toHaveBeenCalled();
  });

  it('saves and sends with the selected sender identity', async () => {
    const identities = [
      { id: 'identity-main', email: 'user@example.test', name: 'Main User' },
      { id: 'identity-alias', email: 'alias@example.test', name: 'Alias Name' },
    ];
    renderCompose({ tabId: 'tab-a', identities });

    fireEvent.change(screen.getByLabelText('fromLabel'), {
      target: { value: 'identity-alias' },
    });
    fireEvent.click(screen.getByLabelText('close'));
    await flush();
    expect(saveBodies[0]).toMatchObject({ identityId: 'identity-alias' });
    await settleSaves({ id: 'draft-a2', attachments: [] });

    fireEvent.click(screen.getByRole('button', { name: 'send' }));
    await flush();

    expect(sendBodies[0]).toMatchObject({ identityId: 'identity-alias' });
  });
  it('restores the From identity of a draft opened from the Drafts folder', async () => {
    queryState.identities = [
      { id: 'identity-main', email: 'user@example.test', name: 'Main User' },
      { id: 'identity-alias', email: 'alias@example.test', name: 'Alias Name' },
    ];
    renderCompose({
      tabId: 'tab-a',
      initialDraft: draft({ from: { email: 'alias@example.test', name: 'Alias Name' } }),
    });
    await flush();

    expect(screen.getByLabelText('fromLabel')).toHaveValue('identity-alias');

    fireEvent.click(screen.getByLabelText('close'));
    await flush();
    expect(saveBodies[0]).toMatchObject({ identityId: 'identity-alias' });
  });

  it('falls back to the default sender when the draft From alias was deleted', async () => {
    queryState.identities = [
      { id: 'identity-main', email: 'user@example.test', name: 'Main User' },
    ];
    renderCompose({
      tabId: 'tab-a',
      initialDraft: draft({ from: { email: 'removed-alias@example.test' } }),
    });
    await flush();

    expect(screen.getByLabelText('fromLabel')).toHaveValue('identity-main');
    expect(toast.error).toHaveBeenCalledWith('senderIdentityUnavailable');
  });

  it('blocks sending and saving while the draft delete request is in flight', async () => {
    holdDeletes = true;
    const onClose = vi.fn();
    renderCompose({ tabId: 'tab-a', onClose });

    fireEvent.change(screen.getByPlaceholderText('subjectPlaceholder'), {
      target: { value: 'Edited before delete' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'deleteDraft' }));
    await flush();

    expect(deleteRequests).toHaveLength(1);
    expect(screen.getByRole('button', { name: 'send' })).toBeDisabled();

    fireEvent.click(screen.getByRole('button', { name: 'send' }));
    fireEvent.click(screen.getByLabelText('close'));
    await flush();

    expect(sendBodies).toHaveLength(0);
    expect(saveBodies).toHaveLength(0);

    await act(async () => {
      pendingDeletes[0]!({ success: true });
    });
    await flush();

    expect(onClose).toHaveBeenCalled();
  });

  it('does not autosave over a draft being deleted', async () => {
    vi.useFakeTimers();
    try {
      holdDeletes = true;
      const onClose = vi.fn();
      renderCompose({ tabId: 'tab-a', onClose });

      fireEvent.change(screen.getByPlaceholderText('subjectPlaceholder'), {
        target: { value: 'Edited before delete' },
      });
      fireEvent.click(screen.getByRole('button', { name: 'deleteDraft' }));
      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(deleteRequests).toHaveLength(1);

      await act(async () => {
        await vi.advanceTimersByTimeAsync(15_000);
      });

      expect(saveBodies).toHaveLength(0);
    } finally {
      vi.useRealTimers();
    }
  });
  it('ignores a removed alias still present in stale settings when matching draft From', async () => {
    queryState.identities = [
      { id: 'identity-main', email: 'user@example.test', name: 'Main User' },
    ];
    renderCompose({
      tabId: 'tab-a',
      identities: [
        { id: 'stale-id', email: 'removed-alias@example.test', name: 'Removed' },
        { id: 'identity-main', email: 'user@example.test', name: 'Main User' },
      ],
      initialDraft: draft({ from: { email: 'removed-alias@example.test' } }),
    });
    await flush();

    expect(screen.getByLabelText('fromLabel')).toHaveValue('identity-main');
    expect(toast.error).toHaveBeenCalledWith('senderIdentityUnavailable');
  });
  it('does not send or save a draft with saved From while identities are loading', async () => {
    queryState.isLoading = true;
    renderCompose({
      tabId: 'tab-a',
      identities: [
        { id: 'identity-main', email: 'user@example.test', name: 'Main User' },
        { id: 'identity-alias', email: 'alias@example.test', name: 'Alias Name' },
      ],
      initialDraft: draft({ from: { email: 'alias@example.test' } }),
    });
    await flush();

    expect(screen.getByRole('button', { name: 'send' })).toBeDisabled();
    fireEvent.click(screen.getByRole('button', { name: 'send' }));
    fireEvent.click(screen.getByLabelText('close'));
    await flush();

    expect(sendBodies).toHaveLength(0);
    expect(saveBodies).toHaveLength(0);
  });

  it('shows senderIdentityUnavailable when the identities list loads empty for a draft From', async () => {
    queryState.identities = [];
    queryState.isLoading = false;
    renderCompose({
      tabId: 'tab-a',
      initialDraft: draft({ from: { email: 'alias@example.test' } }),
    });
    await flush();

    expect(toast.error).toHaveBeenCalledWith('senderIdentityUnavailable');
  });
  it('does not use a settings alias id as identityId when server identities failed to load', async () => {
    queryState.identities = [];
    queryState.isLoading = false;
    renderCompose({
      tabId: 'tab-a',
      identities: [
        { id: 'local-alias-id', email: 'alias@example.test', name: 'Local Alias' },
      ],
      initialDraft: draft({ from: { email: 'alias@example.test' } }),
    });
    await flush();

    expect(toast.error).toHaveBeenCalledWith('senderIdentityUnavailable');
    expect(screen.queryByLabelText('fromLabel')).not.toBeInTheDocument();

    fireEvent.click(screen.getByLabelText('close'));
    await flush();
    expect(saveBodies[0]).not.toHaveProperty('identityId');
  });

  it('warns when the message was sent but could not be moved to Sent', async () => {
    vi.mocked(toast.warning).mockClear();
    vi.stubGlobal(
      'fetch',
      vi.fn((url: string) => {
        if (url === '/api/mail/send') {
          return Promise.resolve(
            jsonResponse({ success: true, messageId: 'sent-1', sentFolderMoveFailed: true })
          );
        }
        return Promise.resolve(jsonResponse({}));
      })
    );

    renderCompose({});
    fireEvent.click(screen.getByRole('button', { name: 'send' }));
    await flush();

    expect(toast.warning).toHaveBeenCalledWith('sentFolderMoveFailed');
  });
});
