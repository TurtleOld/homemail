/**
 * Behaviour of the composer against a save whose response arrives late.
 *
 * The editor is driven without tiptap: the HTML it returns is a plain string the
 * test controls, while the save response is released by hand, which is exactly
 * the window where edits, tab switches and closing used to be lost.
 */

import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen } from '@testing-library/react';
import type { Draft } from '@/lib/types';

const editorState = vi.hoisted(() => ({ html: '<p>Hello</p>' }));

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

vi.mock('sonner', () => ({ toast: { error: vi.fn(), success: vi.fn() } }));

vi.mock('@tanstack/react-query', () => ({ useQuery: () => ({ data: [] }) }));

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
}) {
  return render(
    <Compose
      open
      tabId={options.tabId}
      initialDraft={options.initialDraft ?? draft()}
      onClose={options.onClose ?? (() => {})}
      onMinimize={options.onMinimize ?? (() => {})}
      onDraftSaved={options.onDraftSaved}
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

  await act(async () => {
    fireEvent.change(input);
    // FileReader settles in a task, not in a microtask.
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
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
    editorState.html = '<p>Hello</p>';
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

    // The user keeps editing while the request is on the wire.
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

    // The user switches to another minimized draft before the answer arrives.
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

    // The replaced draft still has a tab, so that tab is pointed at the copy the
    // server now holds — under the id of the tab that saved it.
    expect(onDraftSaved).toHaveBeenCalledWith(
      expect.objectContaining({ tabId: 'tab-a', id: 'draft-a2', subject: 'Original subject' })
    );

    // The draft that is open now keeps its own text, and its composer stays open.
    expect(screen.getByDisplayValue('Second draft')).toBeInTheDocument();
    expect(onClose).not.toHaveBeenCalled();
  });
  it('takes the new draft id when the same tab is opened again before the answer', async () => {
    // The tab of A, as the layout keeps it: every save reported for it lands here.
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

    // The subject typed in A and a file picked before leaving are part of the save
    // that is in flight; the tab record keeps the older subject and file list.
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

    // A file picked in the reopened tab, and a body typed there: their own edits,
    // kept while the fields this session never touched follow the saved revision.
    await attachFile('second.txt');
    expect(screen.getByText('second.txt')).toBeInTheDocument();
    editorState.html = '<p>Edited after returning</p>';

    // The copy the server made holds both attachments under new references.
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
    // The saved revision is the base, so the file the tab record lacked is back —
    // under the reference the server stored it with — and so is its subject.
    expect(screen.getByText('report.pdf')).toBeInTheDocument();
    expect(screen.getByText('new.txt')).toBeInTheDocument();
    expect(screen.getByText('second.txt')).toBeInTheDocument();
    expect(screen.getByDisplayValue('Saved subject')).toBeInTheDocument();
    // The body was typed in after the reopening, so the saved one does not replace it.
    expect(editorState.html).toBe('<p>Edited after returning</p>');

    // The open editor belongs to the replaced draft, so its next save addresses
    // the copy the server now holds — both attachment references included.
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
    // The tab of A as the layout keeps it: each reported save updates it.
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

    // The tab now holds the copy the server made, under a new reference.
    expect(tabA.draft.attachments).toEqual([
      expect.objectContaining({ blobId: 'blob-a2', clientId: expect.any(String) }),
    ]);

    // Reopening the tab brings the attachment back with the identity it had, so a
    // save of this session can still map its own answer onto the row.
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

    // Leaving the tab and coming back while that save runs must not lose the row.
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

    // A stale reference here would point at the draft the save just destroyed.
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

    // Cc is shown because the restored draft has a recipient there.
    expect(screen.getByDisplayValue('cc@example.test')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'hide' }));
    await flush();

    fireEvent.click(screen.getByLabelText('close'));
    await flush();

    // The message the server stores has no Cc, and the tab must not keep one.
    expect(saveBodies[0]).toMatchObject({ cc: [] });
    await settleSaves({ id: 'draft-a2', attachments: [] });

    const savedTab = onDraftSaved.mock.calls[0]![0] as { id: string; cc: string; showCc: boolean };
    expect(savedTab).toMatchObject({ id: 'draft-a2', cc: '', showCc: false });

    // Reopening the tab from that record leaves Cc hidden and empty.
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
});
