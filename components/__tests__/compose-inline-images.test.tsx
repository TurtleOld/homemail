/**
 * Inline image behaviour of the composer.
 *
 * The editor is replaced by a small fake that records inserted nodes and the
 * HTML it returns, so paste, drop, the toolbar picker and the saved payload can
 * be checked without a browser selection model.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { toast } from 'sonner';
import type { Draft } from '@/lib/types';
import { MAX_INLINE_IMAGE_BYTES } from '@/lib/mail-request-limits';
import { signImageResourceToken } from '@/lib/protected-message-content';

const editorState = vi.hoisted(() => ({
  html: '',
  inserted: [] as Array<{ src?: string; alt?: string; cid?: string }>,
  editorProps: null as any,
}));

vi.mock('@tiptap/starter-kit', () => ({ default: { configure: () => ({}) } }));

vi.mock('@tiptap/react', () => {
  function readAttr(tag: string, name: string): string | null {
    const match = tag.match(new RegExp(`\\s${name}\\s*=\\s*(["'])([\\s\\S]*?)\\1`, 'i'));
    return match?.[2] ?? null;
  }

  const chainable: any = new Proxy(function () {}, {
    get: (_target, property) => {
      if (property === 'insertContent') {
        return (content: any) => {
          if (typeof content === 'string') {
            editorState.html += content;
            for (const match of content.matchAll(/<img\b[^>]*>/gi)) {
              editorState.inserted.push({
                src: readAttr(match[0], 'src') ?? undefined,
                alt: readAttr(match[0], 'alt') ?? undefined,
                cid: readAttr(match[0], 'data-cid') ?? undefined,
              });
            }
            return chainable;
          }
          const nodes = Array.isArray(content) ? content : [content];
          for (const node of nodes) {
            if (typeof node === 'string') {
              editorState.html += node;
              continue;
            }
            const attrs = node?.attrs ?? node ?? {};
            editorState.inserted.push(attrs);
            editorState.html += `<img src="${attrs.src ?? ''}" alt="${attrs.alt ?? ''}" data-cid="${attrs.cid ?? ''}">`;
          }
          return chainable;
        };
      }
      if (property === 'run') return () => true;
      return () => chainable;
    },
  });

  const state = {
    get doc() {
      return {
        descendants(callback: (node: any, pos: number) => void) {
          let pos = 0;
          for (const match of editorState.html.matchAll(/<img\b[^>]*>/gi)) {
            callback(
              {
                type: { name: 'image' },
                attrs: {
                  src: readAttr(match[0], 'src'),
                  alt: readAttr(match[0], 'alt'),
                  cid: readAttr(match[0], 'data-cid'),
                },
              },
              pos
            );
            pos += 1;
          }
        },
      };
    },
    get tr() {
      const edits = new Map<number, Record<string, unknown>>();
      const transaction = {
        edits,
        setNodeMarkup(pos: number, _type: unknown, attrs: Record<string, unknown>) {
          edits.set(pos, attrs);
          return transaction;
        },
      };
      return transaction;
    },
  };

  const view = {
    dispatch(transaction: { edits: Map<number, Record<string, unknown>> }) {
      let pos = 0;
      editorState.html = editorState.html.replace(/<img\b[^>]*>/gi, (tag) => {
        const attrs = transaction.edits.get(pos);
        pos += 1;
        if (!attrs) return tag;
        return tag.replace(
          /(\bsrc\s*=\s*)(["'])([\s\S]*?)\2/i,
          (_whole, prefix: string, quote: string) => `${prefix}${quote}${String(attrs.src)}${quote}`
        );
      });
    },
  };

  return {
    useEditor: (options: { editorProps?: unknown }) => {
      editorState.editorProps = options?.editorProps;
      return {
        getHTML: () => editorState.html,
        state,
        view,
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
      };
    },
    EditorContent: () => null,
  };
});

vi.mock('next-intl', () => ({
  useTranslations: () => (key: string, values?: Record<string, unknown>) =>
    values ? `${key}:${JSON.stringify(values)}` : key,
}));

vi.mock('sonner', () => ({
  toast: { error: vi.fn(), success: vi.fn(), warning: vi.fn() },
}));

const queryClientMock = vi.hoisted(() => ({ invalidateQueries: vi.fn() }));

vi.mock('@tanstack/react-query', () => ({
  useQuery: ({ queryKey }: { queryKey?: unknown[] }) =>
    queryKey?.[0] === 'send-capability'
      ? { data: { supported: true, maxDelayedSend: 86_400, futureRelease: true } }
      : { data: [], isLoading: false },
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

let pendingSaves: Array<(response: { id: string; attachments?: unknown[] }) => void> = [];
let saveBodies: Array<Record<string, any>> = [];
let sendBodies: Array<Record<string, any>> = [];

function jsonResponse(body: unknown) {
  return { ok: true, status: 200, json: async () => body } as unknown as Response;
}

function draft(overrides: Partial<Draft> = {}): Draft {
  return {
    id: 'draft-a',
    to: ['recipient@example.test'],
    subject: 'Subject',
    html: '<p>Hello</p>',
    attachments: [],
    ...overrides,
  };
}

function renderCompose(
  draftValue: Draft,
  options: { onDraftSaved?: (saved: any) => void; onMinimize?: (draft: any) => void } = {}
) {
  return render(
    <Compose
      open
      tabId="tab-a"
      initialDraft={draftValue}
      onClose={() => {}}
      onMinimize={options.onMinimize ?? (() => {})}
      onDraftSaved={options.onDraftSaved}
      onDraftDeleted={() => {}}
    />
  );
}

async function flush() {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
  });
}

/** Picks an image through the composer's inline image input. */
function pickInlineImage(file: File) {
  const input = document.querySelector(
    'input[type="file"][accept*="image/png"]'
  ) as HTMLInputElement;
  Object.defineProperty(input, 'files', { value: [file], configurable: true });
  fireEvent.change(input);
}

beforeEach(() => {
  pendingSaves = [];
  saveBodies = [];
  sendBodies = [];
  editorState.html = '<p>Hello</p>';
  editorState.inserted = [];
  editorState.editorProps = null;
  vi.mocked(toast.error).mockClear();
  vi.mocked(toast.success).mockClear();
  vi.mocked(toast.warning).mockClear();
  document.cookie = 'csrf_token=test-token';
  Element.prototype.scrollIntoView = vi.fn();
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
          pendingSaves.push((response) => resolve(jsonResponse({ success: true, ...response })));
        });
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

describe('Compose inline images', () => {
  it('inserts a picked image into the body and saves it as a cid reference', async () => {
    renderCompose(draft());

    pickInlineImage(new File(['png-bytes'], 'inline.png', { type: 'image/png' }));

    await waitFor(() => expect(editorState.inserted).toHaveLength(1));
    expect(editorState.inserted[0]!.src).toMatch(/^data:image\/png;base64,/);

    fireEvent.click(screen.getByLabelText('close'));
    await flush();

    expect(saveBodies).toHaveLength(1);
    const inline = saveBodies[0]!.attachments[0];
    expect(inline).toMatchObject({
      filename: 'inline.png',
      mime: 'image/png',
      disposition: 'inline',
      contentId: expect.any(String),
    });
    expect(inline).not.toHaveProperty('previewSrc');
    expect(saveBodies[0]!.html).toContain(`src="cid:${inline.contentId}"`);
    expect(saveBodies[0]!.html).not.toContain('data:image/png');
  });

  it('refuses an image type the image pipeline cannot serve', async () => {
    renderCompose(draft());

    pickInlineImage(new File(['<svg/>'], 'bad.svg', { type: 'image/svg+xml' }));
    await flush();

    expect(editorState.inserted).toHaveLength(0);
    expect(toast.error).toHaveBeenCalledWith('inlineImageUnsupported:{"filename":"bad.svg"}');
  });

  it('refuses an image larger than one inline image may carry', async () => {
    renderCompose(draft());
    const file = new File(['tiny'], 'huge.png', { type: 'image/png' });
    Object.defineProperty(file, 'size', { value: MAX_INLINE_IMAGE_BYTES + 1 });

    pickInlineImage(file);
    await flush();

    expect(editorState.inserted).toHaveLength(0);
    expect(toast.error).toHaveBeenCalledWith(
      'fileTooLarge:{"filename":"huge.png","size":"8"}'
    );
  });

  it('inserts images pasted into the editor', async () => {
    renderCompose(draft());
    const file = new File(['png-bytes'], 'pasted.png', { type: 'image/png' });
    const preventDefault = vi.fn();

    const handled = editorState.editorProps.handlePaste(
      {},
      {
        preventDefault,
        clipboardData: {
          items: [{ kind: 'file', type: 'image/png', getAsFile: () => file }],
          files: [file],
        },
      }
    );

    expect(handled).toBe(true);
    expect(preventDefault).toHaveBeenCalled();
    await waitFor(() => expect(editorState.inserted).toHaveLength(1));

    fireEvent.click(screen.getByLabelText('close'));
    await flush();
    expect(saveBodies[0]!.html).toMatch(/src="cid:[^"]+"/);
  });

  it('inserts images dropped onto the editor', async () => {
    renderCompose(draft());
    const file = new File(['png-bytes'], 'dropped.png', { type: 'image/png' });
    const preventDefault = vi.fn();
    const stopPropagation = vi.fn();

    const handled = editorState.editorProps.handleDrop(
      {},
      {
        preventDefault,
        stopPropagation,
        dataTransfer: { files: [file] },
      }
    );

    expect(handled).toBe(true);
    expect(preventDefault).toHaveBeenCalled();
    await waitFor(() => expect(editorState.inserted).toHaveLength(1));

    fireEvent.click(screen.getByLabelText('close'));
    await flush();
    expect(saveBodies[0]!.html).toMatch(/src="cid:[^"]+"/);
  });

  it('turns the protected preview of a reopened draft back into its cid link on save', async () => {
    const environment = {
      SESSION_SECRET: 'test-secret-that-is-longer-than-thirty-two-characters',
    };
    const token = signImageResourceToken(
      {
        kind: 'cid',
        accountId: 'account-1',
        messageId: 'draft-a',
        attachmentId: 'blob-logo',
        contentId: 'logo@homemail',
      },
      { environment }
    );
    const src = `/api/mail/resources/image/${token}`;
    editorState.html = `<p><img src="${src}"></p>`;

    renderCompose(
      draft({
        html: `<p><img src="${src}"></p>`,
        inReplyTo: 'original@example.test',
        references: ['root@example.test', 'original@example.test'],
        attachments: [
          {
            filename: 'logo.png',
            mime: 'image/png',
            size: 12,
            blobId: 'blob-logo',
            disposition: 'inline',
            contentId: 'logo@homemail',
          },
        ],
      })
    );

    fireEvent.click(screen.getByLabelText('close'));
    await flush();

    expect(saveBodies).toHaveLength(1);
    expect(saveBodies[0]!.html).toContain('src="cid:logo@homemail"');
    expect(saveBodies[0]!.html).not.toContain('/api/mail/resources/image/');
    expect(saveBodies[0]!.attachments).toEqual([
      expect.objectContaining({
        blobId: 'blob-logo',
        disposition: 'inline',
        contentId: 'logo@homemail',
      }),
    ]);
    expect(saveBodies[0]!).toMatchObject({
      inReplyTo: 'original@example.test',
      references: ['root@example.test', 'original@example.test'],
    });
  });

  it('sends a reopened reply draft with its threading headers and cid image', async () => {
    editorState.html = '<p><img src="cid:logo@homemail"></p>';
    renderCompose(
      draft({
        html: '<p><img src="cid:logo@homemail"></p>',
        inReplyTo: 'original@example.test',
        references: ['root@example.test', 'original@example.test'],
        attachments: [
          {
            filename: 'logo.png',
            mime: 'image/png',
            size: 12,
            blobId: 'blob-logo',
            disposition: 'inline',
            contentId: 'logo@homemail',
          },
        ],
      })
    );

    fireEvent.click(screen.getByRole('button', { name: 'send' }));
    await flush();

    expect(sendBodies).toHaveLength(1);
    expect(sendBodies[0]!.html).toContain('cid:logo@homemail');
    expect(sendBodies[0]!).toMatchObject({
      inReplyTo: 'original@example.test',
      references: ['root@example.test', 'original@example.test'],
      attachments: [
        expect.objectContaining({
          blobId: 'blob-logo',
          disposition: 'inline',
          contentId: 'logo@homemail',
        }),
      ],
    });
  });

  it('keeps inline cid attachments when forwarding a message with a protected preview', async () => {
    const environment = {
      SESSION_SECRET: 'test-secret-that-is-longer-than-thirty-two-characters',
    };
    const token = signImageResourceToken(
      {
        kind: 'cid',
        accountId: 'account-1',
        messageId: 'original-1',
        attachmentId: 'blob-source',
        contentId: 'logo@homemail',
      },
      { environment }
    );
    const body = `<p>Forwarded text</p><p><img src="/api/mail/resources/image/${token}"></p>`;
    render(
      <Compose
        open
        mode="inline"
        tabId="tab-forward"
        onClose={() => {}}
        onDraftDeleted={() => {}}
        forwardFrom={{
          subject: 'Original',
          body,
          attachments: [
            {
              filename: 'logo.png',
              mime: 'image/png',
              size: 3,
              data: 'AQID',
              disposition: 'inline',
              contentId: 'logo@homemail',
            },
          ],
        }}
      />
    );
    await flush();

    expect(editorState.html).toContain('/api/mail/resources/image/');
    fireEvent.click(screen.getByLabelText('close'));
    await flush();

    expect(saveBodies).toHaveLength(1);
    expect(saveBodies[0]!.html).toContain('src="cid:logo@homemail"');
    expect(saveBodies[0]!.html).not.toContain('/api/mail/resources/image/');
    expect(saveBodies[0]!.attachments).toEqual([
      expect.objectContaining({
        filename: 'logo.png',
        mime: 'image/png',
        data: 'AQID',
        disposition: 'inline',
        contentId: 'logo@homemail',
      }),
    ]);
  });

  it('keeps inline cid attachments when replying to a message with a protected preview', async () => {
    const environment = {
      SESSION_SECRET: 'test-secret-that-is-longer-than-thirty-two-characters',
    };
    const token = signImageResourceToken(
      {
        kind: 'cid',
        accountId: 'account-1',
        messageId: 'original-1',
        attachmentId: 'blob-source',
        contentId: 'logo@homemail',
      },
      { environment }
    );
    const body = `<p>Quoted text</p><p><img src="/api/mail/resources/image/${token}"></p>`;
    render(
      <Compose
        open
        mode="inline"
        tabId="tab-reply"
        onClose={() => {}}
        onDraftDeleted={() => {}}
        replyTo={{
          subject: 'Original',
          from: { email: 'sender@example.test' },
          body,
          attachments: [
            {
              filename: 'logo.png',
              mime: 'image/png',
              size: 3,
              data: 'AQID',
              disposition: 'inline',
              contentId: 'logo@homemail',
            },
          ],
        }}
      />
    );
    await flush();

    expect(editorState.html).toContain('/api/mail/resources/image/');
    fireEvent.click(screen.getByLabelText('close'));
    await flush();

    expect(saveBodies).toHaveLength(1);
    expect(saveBodies[0]!.html).toContain('src="cid:logo@homemail"');
    expect(saveBodies[0]!.html).not.toContain('/api/mail/resources/image/');
    expect(saveBodies[0]!.attachments).toEqual([
      expect.objectContaining({
        filename: 'logo.png',
        mime: 'image/png',
        data: 'AQID',
        disposition: 'inline',
        contentId: 'logo@homemail',
      }),
    ]);
  });

  it('refreshes signed preview URLs after a save replaces the draft', async () => {
    const environment = {
      SESSION_SECRET: 'test-secret-that-is-longer-than-thirty-two-characters',
    };
    const token = signImageResourceToken(
      {
        kind: 'cid',
        accountId: 'account-1',
        messageId: 'draft-a',
        attachmentId: 'blob-logo',
        contentId: 'logo@homemail',
      },
      { environment }
    );
    const oldSrc = `/api/mail/resources/image/${token}`;
    const newSrc = '/api/mail/resources/image/refreshed-token.sig';
    const saved: any[] = [];
    const minimized: any[] = [];

    renderCompose(
      draft({
        html: `<p><img src="${oldSrc}"></p>`,
        attachments: [
          {
            filename: 'logo.png',
            mime: 'image/png',
            size: 12,
            blobId: 'blob-logo',
            disposition: 'inline',
            contentId: 'logo@homemail',
          },
        ],
      }),
      {
        onDraftSaved: (value) => saved.push(value),
        onMinimize: (value) => minimized.push(value),
      }
    );
    await flush();

    fireEvent.click(screen.getByLabelText('close'));
    await flush();
    expect(saveBodies).toHaveLength(1);
    expect(saveBodies[0]!.html).toContain('cid:logo@homemail');

    pendingSaves[0]!({
      id: 'draft-b',
      attachments: [
        {
          filename: 'logo.png',
          mime: 'image/png',
          size: 12,
          blobId: 'blob-logo-new',
          disposition: 'inline',
          contentId: 'logo@homemail',
          previewSrc: newSrc,
        },
      ],
    });
    await flush();

    expect(saved[0]).toMatchObject({ id: 'draft-b' });
    expect(saved[0].html).toContain(newSrc);
    expect(saved[0].html).not.toContain(oldSrc);
    expect(saved[0].attachments[0].previewSrc).toBe(newSrc);
    expect(editorState.html).toContain(newSrc);
    expect(editorState.html).not.toContain(oldSrc);
    await waitFor(() => expect(minimized).toHaveLength(1));
    expect(minimized[0].html).toContain(newSrc);
    expect(minimized[0].attachments[0].previewSrc).toBe(newSrc);
  });

  it('keeps identical inserted images mapped by data-cid', async () => {
    renderCompose(draft());
    const file = new File(['png-bytes'], 'same.png', { type: 'image/png' });

    pickInlineImage(file);
    await waitFor(() => expect(editorState.inserted).toHaveLength(1));
    pickInlineImage(file);
    await waitFor(() => expect(editorState.inserted).toHaveLength(2));

    const [first, second] = editorState.inserted;
    expect(first!.cid).toBeTruthy();
    expect(second!.cid).toBeTruthy();
    expect(first!.cid).not.toBe(second!.cid);
    expect(first!.src).toBe(second!.src);

    fireEvent.click(screen.getByLabelText('close'));
    await flush();

    const body = saveBodies[0]!;
    expect(body.html).toContain(`src="cid:${first!.cid}"`);
    expect(body.html).toContain(`src="cid:${second!.cid}"`);
    expect(body.html).not.toContain('data-cid');
    expect(body.attachments).toHaveLength(2);
    expect(body.attachments.map((item: any) => item.contentId)).toEqual([
      first!.cid,
      second!.cid,
    ]);
  });

  it('prunes inline parts deleted from the body before saving and sending', async () => {
    const environment = {
      SESSION_SECRET: 'test-secret-that-is-longer-than-thirty-two-characters',
    };
    const token = signImageResourceToken(
      {
        kind: 'cid',
        accountId: 'account-1',
        messageId: 'draft-a',
        attachmentId: 'blob-logo',
        contentId: 'logo@homemail',
      },
      { environment }
    );
    const src = `/api/mail/resources/image/${token}`;
    const initialDraft = draft({
      html: `<p><img src="${src}"></p>`,
      attachments: [
        {
          filename: 'logo.png',
          mime: 'image/png',
          size: 12,
          blobId: 'blob-logo',
          disposition: 'inline',
          contentId: 'logo@homemail',
        },
      ],
    });

    renderCompose(initialDraft);
    await flush();
    editorState.html = '<p>Hello</p>';
    fireEvent.click(screen.getByLabelText('close'));
    await flush();

    expect(saveBodies).toHaveLength(1);
    expect(saveBodies[0]!.html).toBe('<p>Hello</p>');
    expect(saveBodies[0]!.attachments).toBeUndefined();
  });

  it('does not send an inline part whose image was removed from the body', async () => {
    const environment = {
      SESSION_SECRET: 'test-secret-that-is-longer-than-thirty-two-characters',
    };
    const token = signImageResourceToken(
      {
        kind: 'cid',
        accountId: 'account-1',
        messageId: 'draft-a',
        attachmentId: 'blob-logo',
        contentId: 'logo@homemail',
      },
      { environment }
    );
    const src = `/api/mail/resources/image/${token}`;
    renderCompose(
      draft({
        html: `<p><img src="${src}"></p>`,
        attachments: [
          {
            filename: 'logo.png',
            mime: 'image/png',
            size: 12,
            blobId: 'blob-logo',
            disposition: 'inline',
            contentId: 'logo@homemail',
          },
        ],
      })
    );
    await flush();
    editorState.html = '<p>Hello</p>';

    fireEvent.click(screen.getByRole('button', { name: 'send' }));
    await flush();

    expect(sendBodies).toHaveLength(1);
    expect(sendBodies[0]!.html).toBe('<p>Hello</p>');
    expect(sendBodies[0]!.attachments).toBeUndefined();
  });

  it('converts pasted HTML data images through the inline file path', async () => {
    renderCompose(draft());
    const preventDefault = vi.fn();
    const html = '<p>Hello<img src="data:image/png;base64,cG5n" alt="pasted.png">World</p>';

    const handled = editorState.editorProps.handlePaste(
      {},
      {
        preventDefault,
        clipboardData: {
          items: [],
          files: [],
          getData: (type: string) => (type === 'text/html' ? html : ''),
        },
      }
    );

    expect(handled).toBe(true);
    expect(preventDefault).toHaveBeenCalled();
    await waitFor(() => expect(editorState.inserted).toHaveLength(1));
    expect(editorState.inserted[0]!.cid).toBeTruthy();

    fireEvent.click(screen.getByLabelText('close'));
    await flush();
    expect(saveBodies[0]!.html).toContain(`src="cid:${editorState.inserted[0]!.cid}"`);
    expect(saveBodies[0]!.html).not.toContain('data:image');
    expect(saveBodies[0]!.attachments[0]).toMatchObject({
      filename: 'pasted.png',
      mime: 'image/png',
      disposition: 'inline',
      contentId: editorState.inserted[0]!.cid,
    });
  });

  it('strips pasted internal HomeMail image paths without an inline part', async () => {
    renderCompose(draft());
    const preventDefault = vi.fn();

    const handled = editorState.editorProps.handlePaste(
      {},
      {
        preventDefault,
        clipboardData: {
          items: [],
          files: [],
          getData: (type: string) =>
            type === 'text/html'
              ? '<p><img src="/api/mail/resources/image/token.sig">Safe</p>'
              : '',
        },
      }
    );

    expect(handled).toBe(true);
    expect(preventDefault).toHaveBeenCalled();
    expect(editorState.html).not.toContain('/api/mail/resources/image/');
    expect(editorState.html).toContain('Safe');

    fireEvent.click(screen.getByLabelText('close'));
    await flush();
    expect(saveBodies[0]!.html).not.toContain('/api/mail/resources/image/');
    expect(saveBodies[0]!.html).not.toContain('data:image');
  });

  it('refreshes identical preview sources by data-cid instead of the old src', async () => {
    const saved: any[] = [];
    renderCompose(draft(), { onDraftSaved: (value) => saved.push(value) });
    const file = new File(['png-bytes'], 'same.png', { type: 'image/png' });

    pickInlineImage(file);
    await waitFor(() => expect(editorState.inserted).toHaveLength(1));
    pickInlineImage(file);
    await waitFor(() => expect(editorState.inserted).toHaveLength(2));
    const [first, second] = editorState.inserted;

    fireEvent.click(screen.getByLabelText('close'));
    await flush();
    expect(saveBodies).toHaveLength(1);

    pendingSaves[0]!({
      id: 'draft-b',
      attachments: [
        {
          filename: 'same.png',
          mime: 'image/png',
          size: 9,
          blobId: 'blob-second',
          disposition: 'inline',
          contentId: second!.cid,
          previewSrc: '/api/mail/resources/image/second.sig',
        },
        {
          filename: 'same.png',
          mime: 'image/png',
          size: 9,
          blobId: 'blob-first',
          disposition: 'inline',
          contentId: first!.cid,
          previewSrc: '/api/mail/resources/image/first.sig',
        },
      ],
    });
    await flush();

    const tagFor = (html: string, cid: string) =>
      [...html.matchAll(/<img\b[^>]*>/gi)]
        .map((match) => match[0])
        .find((tag) => tag.includes(`data-cid="${cid}"`));

    expect(tagFor(saved[0].html, first!.cid!)).toContain('first.sig');
    expect(tagFor(saved[0].html, second!.cid!)).toContain('second.sig');
    expect(tagFor(editorState.html, first!.cid!)).toContain('first.sig');
    expect(tagFor(editorState.html, second!.cid!)).toContain('second.sig');
  });

  it('prefers pasted HTML images over the clipboard file representation', async () => {
    renderCompose(draft());
    const preventDefault = vi.fn();
    const file = new File(['png-bytes'], 'duplicate.png', { type: 'image/png' });
    const html =
      '<p>Before</p><img src="data:image/png;base64,cG5nLWJ5dGVz" alt="from-html.png"><p>After</p>';

    const handled = editorState.editorProps.handlePaste(
      {},
      {
        preventDefault,
        clipboardData: {
          items: [{ kind: 'file', type: 'image/png', getAsFile: () => file }],
          files: [file],
          getData: (type: string) => (type === 'text/html' ? html : ''),
        },
      }
    );

    expect(handled).toBe(true);
    expect(editorState.inserted).toHaveLength(1);
    const insertedImage = editorState.inserted[0]!;
    expect(editorState.html.indexOf('Before')).toBeLessThan(
      editorState.html.indexOf(insertedImage.cid!)
    );
    expect(editorState.html.indexOf(insertedImage.cid!)).toBeLessThan(
      editorState.html.indexOf('After')
    );
    await flush();
    expect(editorState.inserted).toHaveLength(1);

    fireEvent.click(screen.getByLabelText('close'));
    await flush();
    expect(saveBodies[0]!.attachments).toHaveLength(1);
    expect(saveBodies[0]!.attachments[0]).toMatchObject({
      filename: 'from-html.png',
      disposition: 'inline',
      contentId: insertedImage.cid,
    });
    expect(saveBodies[0]!.html).toContain(`src="cid:${insertedImage.cid}"`);
    expect(saveBodies[0]!.html).not.toContain('duplicate.png');
  });

  it('counts an in-flight file read against the attachment limit during HTML paste', async () => {
    const existing = Array.from({ length: 19 }, (_, index) => ({
      filename: `file-${index}.pdf`,
      mime: 'application/pdf',
      size: 4,
      blobId: `blob-${index}`,
    }));
    renderCompose(draft({ attachments: existing }));
    await flush();

    const realFileReader = globalThis.FileReader;
    const readers: Array<{ fire: () => void }> = [];
    class DeferredFileReader {
      result: string | null = null;
      onload: (() => void) | null = null;
      onerror: ((error: unknown) => void) | null = null;
      readAsDataURL() {
        readers.push({
          fire: () => {
            this.result = 'data:image/png;base64,cG5nLWJ5dGVz';
            this.onload?.();
          },
        });
      }
    }
    vi.stubGlobal('FileReader', DeferredFileReader);
    try {
      pickInlineImage(new File(['picked'], 'picked.png', { type: 'image/png' }));
      await waitFor(() => expect(readers).toHaveLength(1));

      const preventDefault = vi.fn();
      const handled = editorState.editorProps.handlePaste(
        {},
        {
          preventDefault,
          clipboardData: {
            items: [],
            files: [],
            getData: (type: string) =>
              type === 'text/html'
                ? '<p>Before</p><img src="data:image/png;base64,cG5nLWJ5dGVz" alt="pasted.png"><p>After</p>'
                : '',
          },
        }
      );

      expect(handled).toBe(true);
      expect(toast.error).toHaveBeenCalledWith('tooManyAttachments:{"count":20}');
      expect(editorState.html).not.toContain('data:image');

      await act(async () => {
        readers[0]!.fire();
        await Promise.resolve();
      });
      await waitFor(() => expect(editorState.html).toMatch(/data-cid="inline-/));

      fireEvent.click(screen.getByLabelText('close'));
      await flush();
      expect(saveBodies).toHaveLength(1);
      expect(saveBodies[0]!.attachments).toHaveLength(20);
      expect(saveBodies[0]!.attachments.map((item: any) => item.filename)).toContain(
        'picked.png'
      );
      expect(saveBodies[0]!.attachments.map((item: any) => item.filename)).not.toContain(
        'pasted.png'
      );
    } finally {
      vi.stubGlobal('FileReader', realFileReader);
    }
  });

  it('keeps pasted images between paragraphs instead of moving them to the end', async () => {
    renderCompose(draft({ html: '<p>Start</p>' }));
    const preventDefault = vi.fn();

    const handled = editorState.editorProps.handlePaste(
      {},
      {
        preventDefault,
        clipboardData: {
          items: [],
          files: [],
          getData: (type: string) =>
            type === 'text/html'
              ? '<p>Before</p><img src="data:image/png;base64,cG5nLWJ5dGVz" alt="mid.png"><p>After</p>'
              : '',
        },
      }
    );

    expect(handled).toBe(true);
    const insertedImage = editorState.inserted[0];
    expect(insertedImage?.cid).toBeTruthy();
    expect(editorState.html.indexOf('Before')).toBeLessThan(
      editorState.html.indexOf(insertedImage!.cid!)
    );
    expect(editorState.html.indexOf(insertedImage!.cid!)).toBeLessThan(
      editorState.html.indexOf('After')
    );

    fireEvent.click(screen.getByLabelText('close'));
    await flush();
    const bodyHtml = saveBodies[0]!.html;
    expect(bodyHtml).toContain(`cid:${insertedImage!.cid}`);
    expect(bodyHtml.indexOf('Before')).toBeLessThan(bodyHtml.indexOf(`cid:${insertedImage!.cid}`));
    expect(bodyHtml.indexOf(`cid:${insertedImage!.cid}`)).toBeLessThan(
      bodyHtml.indexOf('After')
    );
    expect(bodyHtml).not.toContain('data:image');
  });

  it('appends picked files to attachments refreshed by a save during reading', async () => {
    const environment = {
      SESSION_SECRET: 'test-secret-that-is-longer-than-thirty-two-characters',
    };
    const token = signImageResourceToken(
      {
        kind: 'cid',
        accountId: 'account-1',
        messageId: 'draft-a',
        attachmentId: 'blob-logo',
        contentId: 'logo@homemail',
      },
      { environment }
    );
    const oldSrc = `/api/mail/resources/image/${token}`;
    const newSrc = '/api/mail/resources/image/refreshed-token.sig';
    const saved: any[] = [];
    renderCompose(
      draft({
        html: `<p><img src="${oldSrc}"></p>`,
        attachments: [
          {
            filename: 'logo.png',
            mime: 'image/png',
            size: 12,
            blobId: 'blob-logo',
            disposition: 'inline',
            contentId: 'logo@homemail',
          },
        ],
      }),
      { onDraftSaved: (value) => saved.push(value) }
    );
    await flush();

    const realFileReader = globalThis.FileReader;
    const readers: Array<{ fire: () => void }> = [];
    class DeferredFileReader {
      result: string | null = null;
      onload: (() => void) | null = null;
      onerror: ((error: unknown) => void) | null = null;
      readAsDataURL() {
        readers.push({
          fire: () => {
            this.result = 'data:image/png;base64,cG5nLWJ5dGVz';
            this.onload?.();
          },
        });
      }
    }
    vi.stubGlobal('FileReader', DeferredFileReader);
    try {
      pickInlineImage(new File(['png-bytes'], 'new.png', { type: 'image/png' }));
      await waitFor(() => expect(readers).toHaveLength(1));

      fireEvent.click(screen.getByLabelText('close'));
      await flush();
      expect(saveBodies).toHaveLength(1);
      pendingSaves[0]!({
        id: 'draft-b',
        attachments: [
          {
            filename: 'logo.png',
            mime: 'image/png',
            size: 12,
            blobId: 'blob-logo-new',
            disposition: 'inline',
            contentId: 'logo@homemail',
            previewSrc: newSrc,
          },
        ],
      });
      await waitFor(() => expect(saved).toHaveLength(1));
      expect(saved[0].attachments[0].previewSrc).toBe(newSrc);

      await act(async () => {
        readers[0]!.fire();
        await Promise.resolve();
      });
      await waitFor(() => expect(editorState.html).toMatch(/data-cid="inline-/));

      fireEvent.click(screen.getByLabelText('close'));
      await flush();
      expect(saveBodies).toHaveLength(2);
      expect(saveBodies[1]!.attachments).toHaveLength(2);
      expect(saveBodies[1]!.attachments[0]).toMatchObject({
        filename: 'logo.png',
        blobId: 'blob-logo-new',
        disposition: 'inline',
        contentId: 'logo@homemail',
      });
      const newContentId = saveBodies[1]!.attachments[1].contentId;
      pendingSaves[1]!({
        id: 'draft-c',
        attachments: [
          {
            filename: 'logo.png',
            mime: 'image/png',
            size: 12,
            blobId: 'blob-logo-final',
            disposition: 'inline',
            contentId: 'logo@homemail',
          },
          {
            filename: 'new.png',
            mime: 'image/png',
            size: 9,
            blobId: 'blob-new',
            disposition: 'inline',
            contentId: newContentId,
          },
        ],
      });
      await waitFor(() => expect(saved).toHaveLength(2));
      expect(saved[1].attachments[0].previewSrc).toBe(newSrc);
    } finally {
      vi.stubGlobal('FileReader', realFileReader);
    }
  });
});
